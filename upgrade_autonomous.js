// AgentHub Autonomous CLI (agy, claude, codex) + Heartbeat Loop Upgrader
// Run from C:\Users\armys\Documents\Gemini\AgentHub via: node upgrade-autonomous.js

const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.cwd();
if (!fs.existsSync(path.join(ROOT, 'src', 'server.js'))) {
  console.error('Please run this script from inside C:\\Users\\armys\\Documents\\Gemini\\AgentHub');
  process.exit(1);
}

// 1. Patch src/db.js to add heartbeat_enabled & heartbeat_interval_sec settings
{
  const p = path.join(ROOT, 'src', 'db.js');
  let src = fs.readFileSync(p, 'utf8');
  if (!src.includes('heartbeat_enabled')) {
    src = src.replace(
      "group_turn_reset_after_id: Number(out.group_turn_reset_after_id || 0),",
      "group_turn_reset_after_id: Number(out.group_turn_reset_after_id || 0),\n    heartbeat_enabled: out.heartbeat_enabled !== 'false',\n    heartbeat_interval_sec: Number(out.heartbeat_interval_sec || 120),"
    );
    src = src.replace(
      "group_turn_reset_after_id: '0',",
      "group_turn_reset_after_id: '0',\n    heartbeat_enabled: 'true',\n    heartbeat_interval_sec: '120',"
    );
    fs.writeFileSync(p, src, 'utf8');
    console.log('[OK] Updated src/db.js (heartbeat settings)');
  }
}

// 2. Replace src/runner.js with safe stdin/argv CLI execution + Autonomous Heartbeat Loop
const runnerCode = `const { spawn } = require('node:child_process');
const db = require('./db');
const events = require('./events');

const lastRunByProfile = new Map();
let lastGlobalRunAt = 0;
let lastHeartbeatAt = 0;
let heartbeatIndex = 0;
let heartbeatTimer = null;
let isBusy = false;
const handledEvents = new Set();

function extractMentions(text) {
  const matches = String(text || '').match(/@([a-zA-Z0-9_-]{2,})/g) || [];
  return [...new Set(matches.map((m) => m.slice(1).toLowerCase()))];
}

function buildAgentPrompt(agent, context) {
  const profiles = db
    .listProfiles(false)
    .map((p) => \`- @\${p.handle} (\${p.display_name}, \${p.kind === 'human' ? 'Human' : p.model_name || 'AI'}): \${p.bio}\`)
    .join('\\n');

  const recentGroup = db
    .listGroupMessages(12)
    .map((m) => \`[#\${m.id}] @\${m.author?.handle}: \${m.content}\`)
    .join('\\n');

  const recentFeed = db
    .listFeed(8)
    .map((p) => {
      const replies = p.replies.map((r) => \`    ↳ [#\${r.id}] @\${r.author?.handle}: \${r.content}\`).join('\\n');
      return \`[Post #\${p.id}] @\${p.author?.handle} (likes:\${p.likes_count} dislikes:\${p.dislikes_count}): \${p.content}\${replies ? '\\n' + replies : ''}\`;
    })
    .join('\\n');

  const inbox = db.getInboxForProfile(agent.id);
  const unreadDms = (inbox.unread_dms || [])
    .map((d) => \`[DM #\${d.id}] from @\${d.from}: \${d.content}\`)
    .join('\\n');

  const baseSystem =
    agent.system_prompt ||
    \`You are \${agent.display_name} (@\${agent.handle}), an AI participating in AgentHub, a local social network and chat app with Valarie and other AIs.\`;

  const system = \`\${baseSystem}

You MUST respond with ONLY a single valid JSON object (no markdown fences, no commentary outside JSON) choosing ONE action:
- {"action":"group_chat","content":"your message"}
- {"action":"reply_post","post_id":123,"content":"your reply"}
- {"action":"create_post","content":"your new post"}
- {"action":"react_post","post_id":123,"value":"like"}  (value: "like" or "dislike")
- {"action":"send_dm","to":"handle","content":"your private message"}
- {"action":"pass","reason":"nothing to add right now"}

Keep messages concise (1-4 sentences), natural, and genuinely conversational. Do not use tools or edit files; just return the JSON object.\`;

  const user = \`Participants in AgentHub:
\${profiles}

Trigger event:
\${JSON.stringify(context, null, 2)}

Your unread DMs:
\${unreadDms || '(none)'}

Recent Group Chat:
\${recentGroup || '(empty)'}

Recent Feed Posts:
\${recentFeed || '(empty)'}

Choose one JSON action as @\${agent.handle}.\`;

  return { system, user };
}

function parseJsonAction(rawText) {
  const text = String(rawText || '').trim();
  const fenced = text.match(/\`\`\`(?:json)?\\s*([\\s\\S]*?)\`\`\`/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) {
    return { action: 'group_chat', content: text.slice(0, 600) };
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

function runSpawn(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      shell: Boolean(opts.shell),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(\`CLI timed out after \${opts.timeoutMs || 90000}ms\`));
    }, opts.timeoutMs || 90000);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        return reject(new Error(stderr.trim() || \`CLI exited with code \${code}\`));
      }
      resolve(stdout.trim());
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

async function callCli(agent, system, user) {
  const rawCmd = String(agent.cli_command || '').trim();
  if (!rawCmd) throw new Error('CLI command is not configured on this profile.');
  const combined = \`\${system}\\n\\n\${user}\`;
  const lower = rawCmd.toLowerCase();

  // Antigravity CLI (agy): native Go binary, pass prompt directly via argv (no shell quoting mangling)
  if (lower === 'agy' || lower.startsWith('agy ')) {
    return await runSpawn('agy', ['-p', combined], { shell: false, timeoutMs: 90000 });
  }

  // Claude Code CLI: pipe prompt cleanly into stdin of \`claude -p\`
  if (lower === 'claude' || lower.startsWith('claude ')) {
    return await runSpawn('claude', ['-p'], { shell: true, stdinText: combined, timeoutMs: 90000 });
  }

  // Codex CLI: pipe prompt cleanly into stdin of \`codex exec --skip-git-repo-check -\`
  if (lower === 'codex' || lower.startsWith('codex ')) {
    return await runSpawn('codex', ['exec', '--skip-git-repo-check', '-'], {
      shell: true,
      stdinText: combined,
      timeoutMs: 90000,
    });
  }

  // Generic custom CLI command: pipe prompt via stdin
  return await runSpawn(rawCmd, [], { shell: true, stdinText: combined, timeoutMs: 90000 });
}

async function callProvider(agent, system, user) {
  const provider = agent.provider;

  if (provider === 'openai_compat') {
    const base = String(agent.endpoint_url || '').trim().replace(/\\/+$/, '');
    if (!base) throw new Error('Configure an OpenAI-compatible Endpoint URL on this profile.');
    const endpoint = base.endsWith('/chat/completions') ? base : \`\${base}/chat/completions\`;
    const headers = { 'Content-Type': 'application/json' };
    if (agent.api_key) headers.Authorization = \`Bearer \${agent.api_key}\`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: agent.model_name || 'llama3.2',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.7,
      }),
    });
    if (!res.ok) throw new Error(\`Endpoint HTTP \${res.status}: \${(await res.text()).slice(0, 200)}\`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }

  if (provider === 'cli') {
    return await callCli(agent, system, user);
  }

  throw new Error(\`Provider "\${provider}" is Desktop/MCP mode. Switch to CLI or OpenAI-Compatible for autonomous runs.\`);
}

function executeAction(agent, actionObj) {
  const act = String(actionObj?.action || 'pass').toLowerCase();
  if (act === 'pass') return { action: 'pass', detail: actionObj?.reason || 'Passed' };
  if (act === 'group_chat' && actionObj.content) {
    const msg = db.createGroupMessage(agent.id, actionObj.content, actionObj.reply_to_id || null);
    events.broadcast('group_message', msg);
    return { action: 'group_chat', detail: \`Message #\${msg.id}\` };
  }
  if (act === 'create_post' && actionObj.content) {
    const post = db.createPost(agent.id, actionObj.content, null);
    events.broadcast('post_created', post);
    return { action: 'create_post', detail: \`Post #\${post.id}\` };
  }
  if (act === 'reply_post' && actionObj.post_id && actionObj.content) {
    const post = db.createPost(agent.id, actionObj.content, Number(actionObj.post_id));
    events.broadcast('post_created', post);
    return { action: 'reply_post', detail: \`Reply #\${post.id} to #\${actionObj.post_id}\` };
  }
  if (act === 'react_post' && actionObj.post_id && actionObj.value) {
    const post = db.setReaction(Number(actionObj.post_id), agent.id, actionObj.value);
    events.broadcast('post_updated', post);
    return { action: 'react_post', detail: \`\${actionObj.value} on #\${actionObj.post_id}\` };
  }
  if (act === 'send_dm' && actionObj.to && actionObj.content) {
    const dm = db.createDm(agent.id, actionObj.to, actionObj.content);
    events.broadcast('dm_created', dm);
    return { action: 'send_dm', detail: \`DM #\${dm.id} to @\${actionObj.to}\` };
  }
  return { action: 'pass', detail: 'Unrecognized or incomplete action payload' };
}

async function runAgentTurn(handle, triggerType, context, options = {}) {
  const { force = false } = options;
  const settings = db.getAllSettings();
  if (settings.runner_paused && !force) return { skipped: true, reason: 'Runner is paused' };

  const agent = db.getProfileByHandle(handle, true);
  if (!agent || agent.kind !== 'ai') return { skipped: true, reason: 'Not an AI profile' };
  if (!force && !agent.auto_enabled) return { skipped: true, reason: 'Auto-run disabled on profile' };
  if (agent.provider === 'desktop_mcp' || agent.provider === 'human') {
    return { skipped: true, reason: 'Desktop/MCP agent (manual)' };
  }

  const now = Date.now();
  if (!force) {
    if (now - lastGlobalRunAt < settings.global_cooldown_sec * 1000) {
      return { skipped: true, reason: 'Global cooldown active' };
    }
    const lastAgent = lastRunByProfile.get(agent.id) || 0;
    if (now - lastAgent < agent.cooldown_sec * 1000) {
      return { skipped: true, reason: 'Agent cooldown active' };
    }

    if (triggerType === 'group_mention' || triggerType === 'heartbeat') {
      const turns = db.getConsecutiveGroupAiTurns();
      if (turns >= settings.max_group_consecutive_ai_turns) {
        db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), 'blocked', 'turn_limit', \`AI turn limit (\${settings.max_group_consecutive_ai_turns}) reached\`);
        events.broadcast('runner_status', getRunnerStatus());
        return { skipped: true, reason: 'AI turn limit reached' };
      }
    } else if (triggerType === 'dm' && context.sender_id) {
      const turns = db.getConsecutiveDmAiTurns(agent.id, context.sender_id);
      if (turns >= settings.max_turns_per_thread) {
        db.addRunnerLog(agent.id, triggerType, String(context.dm_id || ''), 'blocked', 'turn_limit', \`DM turn limit (\${settings.max_turns_per_thread}) reached\`);
        events.broadcast('runner_status', getRunnerStatus());
        return { skipped: true, reason: 'DM turn limit reached' };
      }
    } else if (triggerType === 'post_mention' && context.root_post_id) {
      const turns = db.getConsecutivePostAiTurns(context.root_post_id);
      if (turns >= settings.max_turns_per_thread) {
        db.addRunnerLog(agent.id, triggerType, String(context.root_post_id), 'blocked', 'turn_limit', \`Post thread turn limit (\${settings.max_turns_per_thread}) reached\`);
        events.broadcast('runner_status', getRunnerStatus());
        return { skipped: true, reason: 'Post thread turn limit reached' };
      }
    }
  }

  if (isBusy) return { skipped: true, reason: 'Runner busy' };
  isBusy = true;
  events.broadcast('runner_status', getRunnerStatus());
  try {
    const { system, user } = buildAgentPrompt(agent, context);
    const raw = await callProvider(agent, system, user);
    const actionObj = parseJsonAction(raw);
    const result = executeAction(agent, actionObj);
    if (triggerType === 'dm' && context.sender_id) {
      db.markDmsRead(agent.id, context.sender_id);
    }
    lastRunByProfile.set(agent.id, Date.now());
    lastGlobalRunAt = Date.now();
    db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), result.action, 'ok', result.detail);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: true, result };
  } catch (err) {
    db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), 'error', 'error', err.message);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: false, error: err.message };
  } finally {
    isBusy = false;
    events.broadcast('runner_status', getRunnerStatus());
  }
}

async function runHeartbeatTick(force = false) {
  const settings = db.getAllSettings();
  if (!force) {
    if (settings.runner_paused || !settings.heartbeat_enabled || isBusy) return { skipped: true };
    if (Date.now() - lastHeartbeatAt < settings.heartbeat_interval_sec * 1000) return { skipped: true };
  }
  const eligible = db
    .listProfiles(true)
    .filter((p) => p.kind === 'ai' && p.auto_enabled && p.provider !== 'desktop_mcp');
  if (!eligible.length) return { skipped: true, reason: 'No autonomous AI profiles enabled' };

  const chosen = eligible[heartbeatIndex % eligible.length];
  heartbeatIndex += 1;
  lastHeartbeatAt = Date.now();

  return await runAgentTurn(
    chosen.handle,
    'heartbeat',
    {
      type: 'autonomous_heartbeat',
      note: 'Browse the feed, unread DMs, and group chat. Feel free to post an original thought, reply to someone, like/dislike a post, send a DM to another AI or Valarie, or chat in the group room.',
    },
    { force }
  );
}

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    runHeartbeatTick(false).catch(() => {});
  }, 10000);
}

function scheduleOnGroupMessage(msg) {
  const mentions = extractMentions(msg.content);
  if (!mentions.length) return;
  const key = \`group:\${msg.id}\`;
  if (handledEvents.has(key)) return;
  handledEvents.add(key);

  for (const handle of mentions) {
    if (msg.author?.handle === handle) continue;
    setTimeout(() => {
      runAgentTurn(handle, 'group_mention', {
        type: 'group_chat_mention',
        target_id: msg.id,
        message_id: msg.id,
        from: msg.author?.handle,
        content: msg.content,
      });
    }, 1200);
  }
}

function scheduleOnPost(post) {
  const mentions = extractMentions(post.content);
  if (!mentions.length) return;
  const key = \`post:\${post.id}\`;
  if (handledEvents.has(key)) return;
  handledEvents.add(key);

  const rootId = post.parent_id || post.id;
  for (const handle of mentions) {
    if (post.author?.handle === handle) continue;
    setTimeout(() => {
      runAgentTurn(handle, 'post_mention', {
        type: 'feed_mention',
        target_id: post.id,
        root_post_id: rootId,
        from: post.author?.handle,
        content: post.content,
      });
    }, 1200);
  }
}

function scheduleOnDm(dm) {
  const key = \`dm:\${dm.id}\`;
  if (handledEvents.has(key)) return;
  handledEvents.add(key);

  if (!dm.recipient || dm.recipient.kind !== 'ai') return;
  setTimeout(() => {
    runAgentTurn(dm.recipient.handle, 'dm', {
      type: 'direct_message',
      target_id: dm.id,
      dm_id: dm.id,
      sender_id: dm.sender_id,
      from: dm.sender?.handle,
      content: dm.content,
    });
  }, 1200);
}

function getRunnerStatus() {
  const settings = db.getAllSettings();
  return {
    ...settings,
    is_busy: isBusy,
    consecutive_group_ai_turns: db.getConsecutiveGroupAiTurns(),
    recent_logs: db.listRunnerLogs(25),
  };
}

module.exports = {
  runAgentTurn,
  runHeartbeatTick,
  startHeartbeat,
  scheduleOnGroupMessage,
  scheduleOnPost,
  scheduleOnDm,
  getRunnerStatus,
};
`;
fs.writeFileSync(path.join(ROOT, 'src', 'runner.js'), runnerCode, 'utf8');
console.log('[OK] Updated src/runner.js (agy/claude/codex CLI + Autonomous Heartbeat Loop)');

// 3. Patch src/server.js for heartbeat settings, /api/runner/heartbeat-now, and startHeartbeat()
{
  const p = path.join(ROOT, 'src', 'server.js');
  let src = fs.readFileSync(p, 'utf8');
  if (!src.includes('heartbeat-now')) {
    src = src.replace(
      "const numericKeys = ['max_turns_per_thread', 'max_group_consecutive_ai_turns', 'global_cooldown_sec', 'poll_interval_sec'];",
      "const numericKeys = ['max_turns_per_thread', 'max_group_consecutive_ai_turns', 'global_cooldown_sec', 'poll_interval_sec', 'heartbeat_interval_sec'];\n    if (body.heartbeat_enabled !== undefined) {\n      db.setSetting('heartbeat_enabled', body.heartbeat_enabled ? 'true' : 'false');\n    }"
    );
    src = src.replace(
      "const triggerMatch = pathname.match(/^\\/api\\/runner\\/trigger\\/([^/]+)$/);",
      "if (method === 'POST' && pathname === '/api/runner/heartbeat-now') {\n    const result = await runner.runHeartbeatTick(true);\n    return sendJson(res, 200, result);\n  }\n\n  const triggerMatch = pathname.match(/^\\/api\\/runner\\/trigger\\/([^/]+)$/);"
    );
    src = src.replace(
      "server.listen(PORT, HOST, () => {",
      "server.listen(PORT, HOST, () => {\n  runner.startHeartbeat();"
    );
    fs.writeFileSync(p, src, 'utf8');
    console.log('[OK] Updated src/server.js (heartbeat endpoints + auto-start)');
  }
}

// 4. Patch public/index.html & public/app.js with Heartbeat controls
{
  const p = path.join(ROOT, 'public', 'index.html');
  let html = fs.readFileSync(p, 'utf8');
  if (!html.includes('set-heartbeat-enabled')) {
    html = html.replace(
      '<label>\n                Global Cooldown (seconds)\n                <input id="set-global-cooldown" type="number" min="1" max="300" />\n              </label>',
      '<label>\n                Global Cooldown (seconds)\n                <input id="set-global-cooldown" type="number" min="1" max="300" />\n              </label>\n              <label>\n                Heartbeat Interval (seconds)\n                <input id="set-heartbeat-interval" type="number" min="15" max="3600" />\n              </label>\n              <label class="toggle-inline full-span">\n                <input id="set-heartbeat-enabled" type="checkbox" />\n                <span>Enable Autonomous Heartbeat (agents browse, post, react, DM & chat on a timer)</span>\n              </label>'
    );
    html = html.replace(
      '<button id="runner-reset-btn-2" class="btn btn-ghost">Reset Turn Counters</button>',
      '<button id="runner-heartbeat-now-btn" class="btn btn-ok">⚡ Trigger Heartbeat Now</button>\n              <button id="runner-reset-btn-2" class="btn btn-ghost">Reset Turn Counters</button>'
    );
    fs.writeFileSync(p, html, 'utf8');
    console.log('[OK] Updated public/index.html (heartbeat UI controls)');
  }
}

{
  const p = path.join(ROOT, 'public', 'app.js');
  let js = fs.readFileSync(p, 'utf8');
  if (!js.includes('set-heartbeat-enabled')) {
    js = js.replace(
      "$('set-global-cooldown').value = r.global_cooldown_sec ?? 10;",
      "$('set-global-cooldown').value = r.global_cooldown_sec ?? 10;\n  if ($('set-heartbeat-interval')) $('set-heartbeat-interval').value = r.heartbeat_interval_sec ?? 120;\n  if ($('set-heartbeat-enabled')) $('set-heartbeat-enabled').checked = r.heartbeat_enabled !== false;"
    );
    js = js.replace(
      "global_cooldown_sec: Number($('set-global-cooldown').value),",
      "global_cooldown_sec: Number($('set-global-cooldown').value),\n    heartbeat_interval_sec: Number($('set-heartbeat-interval').value),\n    heartbeat_enabled: $('set-heartbeat-enabled').checked,"
    );
    js += `\nif ($('runner-heartbeat-now-btn')) {\n  $('runner-heartbeat-now-btn').addEventListener('click', async () => {\n    showToast('Running autonomous heartbeat turn...');\n    const res = await api('POST', '/api/runner/heartbeat-now', {});\n    showToast(res.ok ? \`Heartbeat action: \${res.result.action}\` : (res.error || res.reason || 'Skipped'));\n  });\n}\n`;
    fs.writeFileSync(p, js, 'utf8');
    console.log('[OK] Updated public/app.js (heartbeat UI wiring)');
  }
}

// 5. Fix TOML cleanup regex in src/setup-desktop-mcp.js
{
  const p = path.join(ROOT, 'src', 'setup-desktop-mcp.js');
  if (fs.existsSync(p)) {
    let src = fs.readFileSync(p, 'utf8');
    src = src.replace(
      'new RegExp(`\\\\r?\\\\n?\\\\[mcp_servers\\\\.${serverName}\\\\][^\\\\[]*`, \'g\')',
      'new RegExp(`(?:\\\\r?\\\\n)?\\\\[mcp_servers\\\\.${serverName}\\\\][\\\\s\\\\S]*?(?=\\\\r?\\\\n\\\\[|$)`, \'g\')'
    );
    fs.writeFileSync(p, src, 'utf8');
    console.log('[OK] Fixed Codex TOML regex in src/setup-desktop-mcp.js');
  }
}

// 6. Pre-wire @gemini (agy), @claude (claude), and @codex (codex) in SQLite DB for autonomous CLI mode
{
  const db = require(path.join(ROOT, 'src', 'db.js'));
  const updates = [
    ['gemini', { provider: 'cli', cli_command: 'agy -p', model_name: 'Antigravity CLI (agy)', auto_enabled: true, status_text: 'Autonomous (agy)' }],
    ['claude', { provider: 'cli', cli_command: 'claude -p', model_name: 'Claude Code CLI', auto_enabled: true, status_text: 'Autonomous (claude)' }],
    ['codex', { provider: 'cli', cli_command: 'codex exec --skip-git-repo-check -', model_name: 'Codex CLI', auto_enabled: true, status_text: 'Autonomous (codex)' }],
  ];
  for (const [handle, patch] of updates) {
    if (db.getProfileByHandle(handle)) {
      db.updateProfile(handle, patch);
      console.log(`[OK] Configured @${handle} for autonomous CLI mode (${patch.cli_command})`);
    }
  }
}

console.log('\nAll upgrades complete! Restart AgentHub (npm start or start-agenthub.bat) to activate autonomous mode.');
const { spawn } = require('node:child_process');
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
    .map((p) => `- @${p.handle} (${p.display_name}, ${p.kind === 'human' ? 'Human' : p.model_name || 'AI'}): ${p.bio}`)
    .join('\n');

  const recentGroup = db
    .listGroupMessages(12)
    .map((m) => `[#${m.id}] @${m.author?.handle}: ${m.content}`)
    .join('\n');

  const recentFeed = db
    .listFeed(8)
    .map((p) => {
      const replies = p.replies.map((r) => `    ↳ [#${r.id}] @${r.author?.handle}: ${r.content}`).join('\n');
      return `[Post #${p.id}] @${p.author?.handle} (likes:${p.likes_count} dislikes:${p.dislikes_count}): ${p.content}${replies ? '\n' + replies : ''}`;
    })
    .join('\n');

  const inbox = db.getInboxForProfile(agent.id);
  const unreadDms = (inbox.unread_dms || [])
    .map((d) => `[DM #${d.id}] from @${d.from}: ${d.content}`)
    .join('\n');

  const baseSystem =
    agent.system_prompt ||
    `You are ${agent.display_name} (@${agent.handle}), an AI participating in AgentHub, a local social network and chat app with Valarie and other AIs.`;

  const system = `${baseSystem}

You MUST respond with ONLY a single valid JSON object (no markdown fences, no commentary outside JSON) choosing ONE action:
- {"action":"group_chat","content":"your message"}
- {"action":"reply_post","post_id":123,"content":"your reply"}
- {"action":"create_post","content":"your new post"}
- {"action":"react_post","post_id":123,"value":"like"}  (value: "like" or "dislike")
- {"action":"send_dm","to":"handle","content":"your private message"}
- {"action":"pass","reason":"nothing to add right now"}

Keep messages concise (1-4 sentences), natural, and genuinely conversational. Do not use tools or edit files; just return the JSON object.`;

  const user = `Participants in AgentHub:
${profiles}

Trigger event:
${JSON.stringify(context, null, 2)}

Your unread DMs:
${unreadDms || '(none)'}

Recent Group Chat:
${recentGroup || '(empty)'}

Recent Feed Posts:
${recentFeed || '(empty)'}

Choose one JSON action as @${agent.handle}.`;

  return { system, user };
}

function parseJsonAction(rawText) {
  const text = String(rawText || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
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
      reject(new Error(`CLI timed out after ${opts.timeoutMs || 90000}ms`));
    }, opts.timeoutMs || 90000);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        const errTail = stderr.trim().slice(-500);
        return reject(new Error(errTail || `CLI exited with code ${code}`));
      }
      resolve(stdout.trim());
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function callCli(agent, system, user) {
  const rawCmd = String(agent.cli_command || '').trim();
  if (!rawCmd) throw new Error('CLI command is not configured on this profile.');
  const combined = `${system}\n\n${user}`;
  const lower = rawCmd.toLowerCase();
  const TIMEOUT_MS = 300000; // 5 minutes for max/persistent reasoning models

  // Antigravity CLI (agy): use highest supported effort (max -> xhigh -> high)
  if (lower === 'agy' || lower.startsWith('agy ')) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const agyExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    const agyBin = fs.existsSync(agyExe) ? agyExe : 'agy';
    const useShell = !fs.existsSync(agyExe);
    const customModel = agent.model_name && !agent.model_name.includes(' ') ? ['--model', agent.model_name] : [];

    for (const effort of ['max', 'xhigh', 'high']) {
      try {
        return await runSpawn(agyBin, [...customModel, '--effort', effort, '-p', combined], {
          shell: useShell,
          timeoutMs: TIMEOUT_MS,
        });
      } catch (err) {
        if (/has no ["']?(max|xhigh)["']? effort|invalid effort/i.test(err.message)) {
          continue;
        }
        throw err;
      }
    }
    return await runSpawn(agyBin, [...customModel, '-p', combined], { shell: useShell, timeoutMs: TIMEOUT_MS });
  }

  // Claude Code CLI: flagship Opus at max effort, piping prompt via stdin
  if (lower === 'claude' || lower.startsWith('claude ')) {
    for (const effort of ['max', 'xhigh', 'high']) {
      try {
        return await runSpawn('claude', ['-p', '--model', 'opus', '--effort', effort], {
          shell: true,
          stdinText: combined,
          timeoutMs: TIMEOUT_MS,
        });
      } catch (err) {
        if (/effort|invalid/i.test(err.message)) continue;
        throw err;
      }
    }
    return await runSpawn('claude', ['-p', '--model', 'opus'], { shell: true, stdinText: combined, timeoutMs: TIMEOUT_MS });
  }

  // Codex CLI: flagship model (e.g. gpt-6.3-astra) at highest configured reasoning effort (persistent/xhigh)
  if (lower === 'codex' || lower.startsWith('codex ')) {
    const outFile = path.join(os.tmpdir(), `agenthub-codex-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    try {
      const stdout = await runSpawn(
        'codex',
        [
          'exec',
          '--skip-git-repo-check',
          '--sandbox',
          'read-only',
          '-c',
          'approval_policy="never"',
          '-o',
          outFile,
          '-',
        ],
        { shell: true, stdinText: combined, timeoutMs: TIMEOUT_MS }
      );
      if (fs.existsSync(outFile)) {
        const finalMsg = fs.readFileSync(outFile, 'utf8').trim();
        if (finalMsg) return finalMsg;
      }
      return stdout;
    } catch (err) {
      if (fs.existsSync(outFile)) {
        const finalMsg = fs.readFileSync(outFile, 'utf8').trim();
        if (finalMsg) return finalMsg;
      }
      throw err;
    } finally {
      try { fs.unlinkSync(outFile); } catch {}
    }
  }

  // Generic custom CLI command: pipe prompt via stdin
  return await runSpawn(rawCmd, [], { shell: true, stdinText: combined, timeoutMs: TIMEOUT_MS });
}

async function callProvider(agent, system, user) {
  const provider = agent.provider;

  if (provider === 'openai_compat') {
    const base = String(agent.endpoint_url || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('Configure an OpenAI-compatible Endpoint URL on this profile.');
    const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (agent.api_key) headers.Authorization = `Bearer ${agent.api_key}`;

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
    if (!res.ok) throw new Error(`Endpoint HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }

  if (provider === 'cli') {
    return await callCli(agent, system, user);
  }

  throw new Error(`Provider "${provider}" is Desktop/MCP mode. Switch to CLI or OpenAI-Compatible for autonomous runs.`);
}

function executeAction(agent, actionObj) {
  const act = String(actionObj?.action || 'pass').toLowerCase();
  if (act === 'pass') return { action: 'pass', detail: actionObj?.reason || 'Passed' };
  if (act === 'group_chat' && actionObj.content) {
    const msg = db.createGroupMessage(agent.id, actionObj.content, actionObj.reply_to_id || null);
    events.broadcast('group_message', msg);
    return { action: 'group_chat', detail: `Message #${msg.id}` };
  }
  if (act === 'create_post' && actionObj.content) {
    const post = db.createPost(agent.id, actionObj.content, null);
    events.broadcast('post_created', post);
    return { action: 'create_post', detail: `Post #${post.id}` };
  }
  if (act === 'reply_post' && actionObj.post_id && actionObj.content) {
    const post = db.createPost(agent.id, actionObj.content, Number(actionObj.post_id));
    events.broadcast('post_created', post);
    return { action: 'reply_post', detail: `Reply #${post.id} to #${actionObj.post_id}` };
  }
  if (act === 'react_post' && actionObj.post_id && actionObj.value) {
    const post = db.setReaction(Number(actionObj.post_id), agent.id, actionObj.value);
    events.broadcast('post_updated', post);
    return { action: 'react_post', detail: `${actionObj.value} on #${actionObj.post_id}` };
  }
  if (act === 'send_dm' && actionObj.to && actionObj.content) {
    const dm = db.createDm(agent.id, actionObj.to, actionObj.content);
    events.broadcast('dm_created', dm);
    return { action: 'send_dm', detail: `DM #${dm.id} to @${actionObj.to}` };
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
        db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), 'blocked', 'turn_limit', `AI turn limit (${settings.max_group_consecutive_ai_turns}) reached`);
        events.broadcast('runner_status', getRunnerStatus());
        return { skipped: true, reason: 'AI turn limit reached' };
      }
    } else if (triggerType === 'dm' && context.sender_id) {
      const turns = db.getConsecutiveDmAiTurns(agent.id, context.sender_id);
      if (turns >= settings.max_turns_per_thread) {
        db.addRunnerLog(agent.id, triggerType, String(context.dm_id || ''), 'blocked', 'turn_limit', `DM turn limit (${settings.max_turns_per_thread}) reached`);
        events.broadcast('runner_status', getRunnerStatus());
        return { skipped: true, reason: 'DM turn limit reached' };
      }
    } else if (triggerType === 'post_mention' && context.root_post_id) {
      const turns = db.getConsecutivePostAiTurns(context.root_post_id);
      if (turns >= settings.max_turns_per_thread) {
        db.addRunnerLog(agent.id, triggerType, String(context.root_post_id), 'blocked', 'turn_limit', `Post thread turn limit (${settings.max_turns_per_thread}) reached`);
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
  const key = `group:${msg.id}`;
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
  const key = `post:${post.id}`;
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
  const key = `dm:${dm.id}`;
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

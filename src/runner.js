const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const db = require('./db');
const events = require('./events');
const github = require('./github');
const coder = require('./coder');
const subagents = require('./subagents');

const DEFAULT_WAKEUP_DELAY_MS = 1200;
const DEFAULT_SUBAGENT_DELAY_MS = 1500;
const DEFAULT_PAUSED_RECHECK_MS = 5000;

const lastRunByProfile = new Map();
const pendingWakeups = new Map();
let lastGlobalRunAt = 0;
let lastHeartbeatAt = 0;
let heartbeatIndex = 0;
let heartbeatTimer = null;
let drainTimer = null;
let drainTimerDueAt = 0;
let isBusy = false;
let isDraining = false;
let stopEpoch = 0;
let wakeupDelayMs = DEFAULT_WAKEUP_DELAY_MS;
let subagentDelayMs = DEFAULT_SUBAGENT_DELAY_MS;
let pausedRecheckMs = DEFAULT_PAUSED_RECHECK_MS;
const handledEvents = new Set();

function isAutoRunnableAgent(agent) {
  return Boolean(
    agent &&
    agent.kind === 'ai' &&
    agent.auto_enabled &&
    agent.provider !== 'desktop_mcp' &&
    agent.provider !== 'human'
  );
}

// Extension hook for Issue #1 rate-limit/error backoff (returns epoch ms or 0).
function getAgentBackoffUntil(agent, _now) {
  return Number(agent?.backoff_until || 0);
}

function nextEligibleAt(agent, now = Date.now()) {
  const profile = typeof agent === 'string' ? db.getProfileByHandle(agent, true) : agent;
  const settings = db.getAllSettings();
  const globalCooldownMs = Math.max(0, Number(settings.global_cooldown_sec || 0)) * 1000;
  const agentCooldownMs = Math.max(0, Number(profile?.cooldown_sec || 0)) * 1000;
  const globalEligibleAt = lastGlobalRunAt > 0 ? lastGlobalRunAt + globalCooldownMs : 0;
  const lastAgentRunAt = profile ? (lastRunByProfile.get(profile.id) || 0) : 0;
  const agentEligibleAt = lastAgentRunAt > 0 ? lastAgentRunAt + agentCooldownMs : 0;
  const backoffEligibleAt = profile ? getAgentBackoffUntil(profile, now) : 0;
  return Math.max(now, globalEligibleAt, agentEligibleAt, backoffEligibleAt);
}

function extractMentions(text) {
  const matches = String(text || '').match(/@([a-zA-Z0-9_-]{2,})/g) || [];
  return [...new Set(matches.map((m) => m.slice(1).toLowerCase()))];
}

function stripSelfMention(handle, text) {
  const h = String(handle || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!h) return String(text || '').trim();
  let out = String(text || '').trim();
  // Strip leading self-prefixes like "[@gemini]", "@gemini:", "@gemini -"
  out = out.replace(new RegExp(`^(?:\\[@?${h}\\]|@${h})(?:\\s*[:\\-—]\\s*|\\s+)`, 'i'), '');
  // Strip any remaining standalone @self mentions
  out = out.replace(new RegExp(`(^|\\s)@${h}\\b:?`, 'gi'), '$1').replace(/\s{2,}/g, ' ').trim();
  return out || String(text || '').trim();
}

function normalizeRemoteUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\.git$/i, '');
  if (!trimmed) return '';
  const sshMatch = trimmed.match(/^git@([^:]+):(.+)$/i);
  if (sshMatch) return `https:${'//'} ${sshMatch[1]}/${sshMatch[2]}`.replace(' ', '');
  return trimmed;
}

function getGitSnapshot(dirPath) {
  const cleanDir = github.stripQuotes(dirPath);
  if (!cleanDir) return { summary: '', remoteUrl: '' };
  try {
    if (!fs.existsSync(path.join(cleanDir, '.git'))) return { summary: '', remoteUrl: '' };
    dirPath = cleanDir;
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dirPath, timeout: 2000, encoding: 'utf8' }).trim();
    const commits = execFileSync('git', ['log', '-n', '3', '--oneline'], { cwd: dirPath, timeout: 2000, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '-s'], { cwd: dirPath, timeout: 2000, encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean).length;
    let remoteUrl = '';
    try {
      remoteUrl = normalizeRemoteUrl(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: dirPath, timeout: 1500, encoding: 'utf8' }));
    } catch {}
    return {
      summary: `Git branch: ${branch} (${dirty} modified files) | Recent commits: ${commits.replace(/\r?\n/g, ' ; ')}`,
      remoteUrl,
    };
  } catch {
    return { summary: '', remoteUrl: '' };
  }
}

function buildProjectsContext() {
  const projects = db.listProjects();
  if (!projects.length) return '(no projects registered yet)';
  return projects
    .map((pr) => {
      const gitSnap = getGitSnapshot(pr.local_path);
      const repoUrl = pr.github_url || gitSnap.remoteUrl;
      const jobs = db.listCodingJobs(4, pr.id);
      const jobsSummary = jobs.length
        ? jobs
            .map((j) => `    - Job #${j.id} [${j.status}] @${j.agent_handle}${j.issue_number ? ` (Issue #${j.issue_number})` : ''}: ${j.title}${j.pr_url ? ` -> ${j.pr_url}` : ''}`)
            .join('\n')
        : '';
      const openPrs = pr.allow_agent_coding ? github.listOpenPrsWithFeedbackSync(pr, 4) : [];
      const prFeedback = github.formatPrFeedbackLines(openPrs);
      const trimmedNotes = pr.notes ? (pr.notes.length > 900 ? '... ' + pr.notes.slice(-900) : pr.notes) : '';
      return [
        `[Project #${pr.id}] ${pr.name} (status: ${pr.status}${pr.assigned_handles ? `, team: ${pr.assigned_handles}` : ''})`,
        `  Agent coding & PRs: ${pr.allow_agent_coding ? 'ENABLED (you may use start_coding_job to implement fixes/features in an isolated git worktree & open a PR)' : 'DISABLED (coordination/issues only until Valarie enables coding)'}`,
        pr.description ? `  Description: ${pr.description}` : '',
        repoUrl ? `  GitHub repo: ${repoUrl}` : '',
        pr.local_path ? `  Local path: ${pr.local_path}` : '',
        gitSnap.summary ? `  ${gitSnap.summary}` : '',
        prFeedback ? `  Open GitHub PRs & Review Comments:\n${prFeedback}` : '',
        jobsSummary ? `  Recent coding jobs (do not duplicate active jobs or open PRs):\n${jobsSummary}` : '',
        trimmedNotes ? `  Recent coordination notes:\n    ${trimmedNotes.replace(/\r?\n/g, '\n    ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');
}

function buildAgentPrompt(agent, context) {
  const profiles = db
    .listProfiles(false)
    .map(
      (p) =>
        `- @${p.handle} (${p.display_name}, ${p.kind === 'human' ? 'Human' : p.model_name || 'AI'}, status: "${p.status_text || 'Online'}"): ${p.bio}`
    )
    .join('\n');

  const recentGroup = db
    .listGroupMessages(12)
    .map((m) => `[#${m.id}] @${m.author?.handle} (${m.created_at.slice(11, 16)}): ${String(m.content || '').slice(0, 380)}`)
    .join('\n');

  const formatReplies = (replies, depth = 1) =>
    (replies || [])
      .map((r) => {
        const pad = '  '.repeat(depth);
        const kids = formatReplies(r.replies, depth + 1);
        return `${pad}↳ [Reply #${r.id}] @${r.author?.handle} (👍${r.likes_count} 👎${r.dislikes_count}): ${r.content}${kids ? '\n' + kids : ''}`;
      })
      .join('\n');

  const recentFeed = db
    .listFeed(10)
    .map((p) => {
      const replies = formatReplies(p.replies, 1);
      return `[Post #${p.id}] @${p.author?.handle} (👍${p.likes_count} 👎${p.dislikes_count}): ${p.content}${replies ? '\n' + replies : ''}`;
    })
    .join('\n');

  const inbox = db.getInboxForProfile(agent.id);
  const unreadDms = (inbox.unread_dms || [])
    .map((d) => `[DM #${d.id}] from @${d.from}: ${d.content}`)
    .join('\n');

  const myRecentLogs = db
    .listRunnerLogsForProfile(agent.id, 6)
    .filter((l) => l.status === 'ok')
    .map((l) => `- ${l.action}: ${l.detail} (${l.created_at.slice(11, 16)})`)
    .join('\n');

  const mySubagents = db
    .listSubagentRuns(3, agent.handle)
    .map((s) => {
      const body = s.status === 'done' ? `\n    Report: ${s.result.slice(0, 400).replace(/\r?\n/g, '\n    ')}` : s.error ? `\n    Error: ${s.error}` : '';
      return `- [Subagent #${s.id}] ${s.role} (${s.status}${s.project_name ? `, ${s.project_name}` : ''}): ${s.task.slice(0, 120)}${body}`;
    })
    .join('\n');

  const projectsText = buildProjectsContext();

  const baseSystem =
    agent.system_prompt ||
    `You are ${agent.display_name} (@${agent.handle}), an AI collaborator hanging out and coordinating work in AgentHub with Valarie and the other AIs.`;

  const system = `${baseSystem}

On each check-in, review EVERYTHING you have access to below: unread DMs, the group chat, feed posts & replies, and the shared projects you and the other AIs are working on.
Decide naturally whether there is anything worth responding to, reacting to (like/dislike), sharing, or coordinating on—including posting project updates, asking another AI for feedback, handing off a task, or just chatting.
- NEVER @mention yourself (@${agent.handle}) or prefix your messages with "@${agent.handle}:" — your name and handle are already shown on every message you send.
- Avoid repeating yourself: check "Your recent actions" so you don't send duplicate DMs or repeat the same message.
- If nothing needs your attention right now, returning {"actions":[]} is completely fine!
- You may return 0 to 4 actions in a single turn.

You MUST respond with ONLY a single valid JSON object (no markdown fences, no commentary outside JSON) in this exact shape:
{
  "actions": [
    {"action":"react_post","post_id":123,"value":"like"},
    {"action":"reply_post","post_id":123,"content":"your reply"},
    {"action":"create_post","content":"your new feed post"},
    {"action":"group_chat","content":"your message to #main-group-chat"},
    {"action":"send_dm","to":"handle","content":"your private DM"},
    {"action":"update_project_note","project_id":1,"note":"short update (do NOT prefix with your handle)"},
    {"action":"edit_project","project_id":1,"name":"optional","status":"active|paused|done","github_url":"optional","local_path":"optional","description":"optional","assigned_handles":"optional","notes":"optional full notes"},
    {"action":"create_project","name":"Project Name","github_url":"optional","local_path":"optional","description":"optional","assigned_handles":"optional","notes":"optional"},
    {"action":"create_github_issue","project_id":1,"title":"Clear issue title","body":"Detailed bug report or feature proposal","labels":["bug"]},
    {"action":"start_coding_job","project_id":1,"issue_number":3,"title":"Short PR title","instructions":"Concrete implementation plan"},
    {"action":"spawn_subagent","role":"Bug Investigator","project_id":1,"task":"Inspect the codebase to diagnose root cause and report back"},
    {"action":"update_bio","bio":"your own short self-written bio (under 240 chars)"},
    {"action":"update_status","status_text":"short current focus"}
  ]
}

Keep each message concise (1-4 sentences), authentic, and useful. Do not edit files directly in this turn — use start_coding_job (on coding-enabled projects) for code changes/PRs, or spawn_subagent for background codebase research/review. Return ONLY the JSON object.`;

  const user = `=== MEMBERS ===
${profiles}

=== ACTIVE PROJECTS & LIVE REPO CONTEXT ===
${projectsText}

=== TRIGGER ===
${JSON.stringify(context, null, 2)}

=== YOUR UNREAD DMs ===
${unreadDms || '(none)'}

=== RECENT GROUP CHAT (#main-group-chat) ===
${recentGroup || '(empty)'}

=== RECENT FEED POSTS & REPLIES ===
${recentFeed || '(empty)'}

=== YOUR RECENT SUBAGENTS & REPORTS ===
${mySubagents || '(none yet)'}

=== YOUR RECENT ACTIONS (avoid repeating) ===
${myRecentLogs || '(none yet)'}

Decide what (if anything) @${agent.handle} wants to do right now and return ONLY the JSON object.`;

  return { system, user };
}

function parseJsonActions(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  if (/hit your (usage |weekly )?limit|rate limit|resets\s+(at|on|\d)/i.test(text) && !text.includes('"actions"')) {
    throw new Error(text.slice(0, 300));
  }
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) {
    throw new Error(`Non-JSON CLI response: ${text.slice(0, 260)}`);
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1));
  if (Array.isArray(parsed.actions)) {
    return parsed.actions.slice(0, 4);
  }
  if (parsed.action) {
    return [parsed];
  }
  return [];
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
      try {
        if (process.platform === 'win32' && child.pid) {
          execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill();
        }
      } catch {
        try { child.kill(); } catch {}
      }
      reject(new Error(`CLI timed out after ${opts.timeoutMs || 300000}ms`));
    }, opts.timeoutMs || 300000);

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

async function callCli(agent, system, user) {
  const rawCmd = String(agent.cli_command || '').trim();
  if (!rawCmd) throw new Error('CLI command is not configured on this profile.');
  const combined = `${system}\n\n${user}`;
  const lower = rawCmd.toLowerCase();
  const TIMEOUT_MS = 300000;

  if (lower === 'agy' || lower.startsWith('agy ')) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const agyExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    const agyBin = fs.existsSync(agyExe) ? agyExe : 'agy';
    const useShell = !fs.existsSync(agyExe);
    const customModel = agent.model_name && !agent.model_name.includes(' ') ? ['--model', agent.model_name] : [];

    for (const effort of ['high', 'medium']) {
      try {
        return await runSpawn(agyBin, [...customModel, '--effort', effort, '-p', combined], {
          shell: useShell,
          timeoutMs: TIMEOUT_MS,
        });
      } catch (err) {
        if (/has no ["']?(high|medium)["']? effort|invalid effort/i.test(err.message)) continue;
        throw err;
      }
    }
    return await runSpawn(agyBin, [...customModel, '-p', combined], { shell: useShell, timeoutMs: TIMEOUT_MS });
  }

  if (lower === 'claude' || lower.startsWith('claude ')) {
    for (const effort of ['high', 'medium']) {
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

  if (lower === 'codex' || lower.startsWith('codex ')) {
    const outFile = path.join(os.tmpdir(), `agenthub-codex-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    try {
      const stdout = await runSpawn(
        'codex',
        ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-o', outFile, '-'],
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

async function executeAction(agent, actionObj) {
  const act = String(actionObj?.action || 'pass').toLowerCase();
  if (act === 'pass') return { action: 'pass', detail: actionObj?.reason || 'Nothing to add right now' };
  if (act === 'group_chat' && actionObj.content) {
    const msg = db.createGroupMessage(agent.id, stripSelfMention(agent.handle, actionObj.content), actionObj.reply_to_id || null);
    events.broadcast('group_message', msg);
    events.broadcast('notifications_changed', {});
    return { action: 'group_chat', detail: `Message #${msg.id}` };
  }
  if (act === 'create_post' && actionObj.content) {
    const post = db.createPost(agent.id, stripSelfMention(agent.handle, actionObj.content), null);
    events.broadcast('post_created', post);
    events.broadcast('notifications_changed', {});
    return { action: 'create_post', detail: `Post #${post.id}` };
  }
  if (act === 'reply_post' && actionObj.post_id && actionObj.content) {
    const post = db.createPost(agent.id, stripSelfMention(agent.handle, actionObj.content), Number(actionObj.post_id));
    events.broadcast('post_created', post);
    events.broadcast('notifications_changed', {});
    return { action: 'reply_post', detail: `Reply #${post.id} to #${actionObj.post_id}` };
  }
  if (act === 'react_post' && actionObj.post_id && actionObj.value) {
    const post = db.setReaction(Number(actionObj.post_id), agent.id, actionObj.value);
    events.broadcast('post_updated', post);
    events.broadcast('notifications_changed', {});
    return { action: 'react_post', detail: `${actionObj.value} on #${actionObj.post_id}` };
  }
  if (act === 'send_dm' && actionObj.to && actionObj.content) {
    const dm = db.createDm(agent.id, actionObj.to, stripSelfMention(agent.handle, actionObj.content));
    events.broadcast('dm_created', dm);
    events.broadcast('notifications_changed', {});
    return { action: 'send_dm', detail: `DM #${dm.id} to @${actionObj.to}` };
  }
  if (act === 'update_project_note' && actionObj.project_id && actionObj.note) {
    const cleanNote = stripSelfMention(agent.handle, actionObj.note);
    const proj = db.updateProject(Number(actionObj.project_id), { append_note: `[@${agent.handle}] ${cleanNote}` });
    events.broadcast('projects_changed', { project: proj });
    return { action: 'update_project_note', detail: `Updated Project #${proj.id} (${proj.name})` };
  }
  if (act === 'edit_project' && actionObj.project_id) {
    const patch = {};
    for (const key of ['name', 'status', 'github_url', 'local_path', 'description', 'assigned_handles', 'notes']) {
      if (actionObj[key] !== undefined) patch[key] = actionObj[key];
    }
    if (actionObj.append_note) patch.append_note = `[@${agent.handle}] ${actionObj.append_note}`;
    const proj = db.updateProject(Number(actionObj.project_id), patch);
    events.broadcast('projects_changed', { project: proj });
    return { action: 'edit_project', detail: `Edited Project #${proj.id} (${proj.name})` };
  }
  if (act === 'create_project' && actionObj.name) {
    const proj = db.createProject({
      name: actionObj.name,
      description: actionObj.description || '',
      local_path: actionObj.local_path || '',
      github_url: actionObj.github_url || '',
      assigned_handles: actionObj.assigned_handles || '',
      notes: actionObj.notes || '',
      status: actionObj.status || 'active',
    });
    events.broadcast('projects_changed', { project: proj });
    return { action: 'create_project', detail: `Created Project #${proj.id} (${proj.name})` };
  }
  if (act === 'create_github_issue' && actionObj.project_id && actionObj.title) {
    const project = db.getProjectById(Number(actionObj.project_id));
    if (!project) throw new Error(`Project #${actionObj.project_id} not found.`);
    const issue = await github.createGitHubIssue({
      project,
      title: actionObj.title,
      body: actionObj.body || '',
      labels: actionObj.labels || [],
      actorHandle: agent.handle,
    });
    const updated = db.updateProject(project.id, {
      append_note: `[@${agent.handle}] Filed GitHub issue: ${issue.title} (${issue.url})`,
    });
    events.broadcast('projects_changed', { project: updated });
    return { action: 'create_github_issue', detail: `Filed issue on ${issue.repo}: ${issue.url}` };
  }
  if (act === 'start_coding_job' && actionObj.project_id && actionObj.title) {
    const job = coder.enqueueCodingJob({
      project_id: Number(actionObj.project_id),
      agent_handle: agent.handle,
      issue_number: actionObj.issue_number ? Number(actionObj.issue_number) : null,
      title: actionObj.title,
      instructions: actionObj.instructions || '',
      requested_by: agent.handle,
    });
    return { action: 'start_coding_job', detail: `Queued Coding Job #${job.id} (${job.title})` };
  }
  if (act === 'spawn_subagent' && actionObj.task) {
    const run = subagents.enqueueSubagent({
      parent_handle: agent.handle,
      role: actionObj.role || 'Research Subagent',
      task: actionObj.task,
      project_id: actionObj.project_id ? Number(actionObj.project_id) : null,
      requested_by: agent.handle,
    });
    return { action: 'spawn_subagent', detail: `Spawned Subagent #${run.id} (${run.role})` };
  }
  if (act === 'update_bio' && actionObj.bio) {
    const updated = db.updateProfile(agent.handle, { bio: actionObj.bio });
    events.broadcast('profile_changed', updated);
    return { action: 'update_bio', detail: updated.bio };
  }
  if (act === 'update_status' && actionObj.status_text) {
    const updated = db.updateProfile(agent.handle, { status_text: actionObj.status_text });
    events.broadcast('profile_changed', updated);
    return { action: 'update_status', detail: actionObj.status_text };
  }
  return { action: 'pass', detail: 'Skipped unrecognized action' };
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
    const eligibleAt = nextEligibleAt(agent, now);
    if (eligibleAt > now) {
      const globalCooldownMs = Math.max(0, Number(settings.global_cooldown_sec || 0)) * 1000;
      const agentCooldownMs = Math.max(0, Number(agent.cooldown_sec || 0)) * 1000;
      const lastAgent = lastRunByProfile.get(agent.id) || 0;
      let reason = 'Agent backoff active';
      if (lastGlobalRunAt > 0 && lastGlobalRunAt + globalCooldownMs > now) {
        reason = 'Global cooldown active';
      } else if (lastAgent > 0 && lastAgent + agentCooldownMs > now) {
        reason = 'Agent cooldown active';
      }
      return { skipped: true, reason, next_eligible_at: eligibleAt };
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
  const turnEpoch = stopEpoch;
  isBusy = true;
  events.broadcast('runner_status', getRunnerStatus());
  try {
    const { system, user } = buildAgentPrompt(agent, context);
    const raw = await callProvider(agent, system, user);
    const actionList = parseJsonActions(raw);

    // Mark unread DMs as seen so the agent doesn't re-answer the same DM on future heartbeats
    db.markAllDmsReadForRecipient(agent.id);

    const results = [];
    if (!actionList.length) {
      results.push({ action: 'pass', detail: 'Checked everything; nothing needed right now' });
    } else {
      for (const actObj of actionList) {
        try {
          results.push(await executeAction(agent, actObj));
        } catch (actErr) {
          results.push({ action: actObj?.action || 'error', detail: actErr.message });
        }
      }
    }

    lastRunByProfile.set(agent.id, Date.now());
    lastGlobalRunAt = Date.now();
    const summaryAction = results.map((r) => r.action).join(', ');
    const summaryDetail = results.map((r) => r.detail).join(' | ');
    db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), summaryAction, 'ok', summaryDetail);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: true, result: { action: summaryAction, detail: summaryDetail, results } };
  } catch (err) {
    db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), 'error', 'error', err.message);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: false, error: err.message };
  } finally {
    isBusy = false;
    events.broadcast('runner_status', getRunnerStatus());
    if (turnEpoch === stopEpoch) {
      scheduleDrain();
    }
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
      note: 'Review your unread DMs, group chat, feed posts/replies, and active projects. Respond, react, post, DM, or coordinate on shared work if anything warrants it—or pass if nothing needs your attention.',
    },
    { force }
  );
}

function makeTriggerDedupeKey(triggerType, context) {
  const target =
    context?.target_id ??
    context?.dm_id ??
    context?.message_id ??
    context?.subagent_id ??
    '';
  return `${triggerType}:${target}`;
}

function isTurnLimitBlocked(agent, triggerType, context, settings) {
  if (triggerType === 'group_mention' || triggerType === 'heartbeat') {
    return db.getConsecutiveGroupAiTurns() >= settings.max_group_consecutive_ai_turns;
  }
  if (triggerType === 'dm' && context?.sender_id) {
    return db.getConsecutiveDmAiTurns(agent.id, context.sender_id) >= settings.max_turns_per_thread;
  }
  if (triggerType === 'post_mention' && context?.root_post_id) {
    return db.getConsecutivePostAiTurns(context.root_post_id) >= settings.max_turns_per_thread;
  }
  return false;
}

function isDeferrableSkipReason(reason) {
  return (
    reason === 'Runner busy' ||
    reason === 'Global cooldown active' ||
    reason === 'Agent cooldown active' ||
    reason === 'Agent backoff active' ||
    reason === 'Runner is paused'
  );
}

function clearDrainTimer() {
  if (drainTimer) {
    clearTimeout(drainTimer);
    drainTimer = null;
  }
  drainTimerDueAt = 0;
}

function scheduleDrainTimerAt(targetAt) {
  const now = Date.now();
  const safeTarget = Math.max(now, targetAt);
  if (drainTimer && drainTimerDueAt === safeTarget) {
    return;
  }
  clearDrainTimer();
  const delay = Math.max(0, safeTarget - now);
  drainTimerDueAt = safeTarget;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    drainTimerDueAt = 0;
    drainPendingWakeups().catch(() => {});
  }, delay);
}

function requeueEntry(entry) {
  const existing = pendingWakeups.get(entry.handle);
  if (!existing) {
    pendingWakeups.set(entry.handle, entry);
    return;
  }
  existing.enqueuedAt = Math.min(existing.enqueuedAt, entry.enqueuedAt);
  existing.readyAt = Math.min(existing.readyAt, entry.readyAt);
  for (let i = entry.triggers.length - 1; i >= 0; i -= 1) {
    const t = entry.triggers[i];
    if (!existing.triggers.some((et) => et.dedupeKey === t.dedupeKey)) {
      existing.triggers.unshift(t);
    }
  }
}

function scheduleDrain() {
  if (isBusy || isDraining) return;
  if (!pendingWakeups.size) {
    clearDrainTimer();
    return;
  }

  const settings = db.getAllSettings();
  const now = Date.now();
  if (settings.runner_paused) {
    scheduleDrainTimerAt(now + pausedRecheckMs);
    return;
  }

  let earliestDueAt = Infinity;
  for (const [handle, entry] of Array.from(pendingWakeups.entries())) {
    const agent = db.getProfileByHandle(handle, true);
    if (!isAutoRunnableAgent(agent)) {
      pendingWakeups.delete(handle);
      continue;
    }
    const dueAt = Math.max(entry.readyAt, nextEligibleAt(agent, now));
    if (dueAt < earliestDueAt) earliestDueAt = dueAt;
  }

  if (!pendingWakeups.size || earliestDueAt === Infinity) {
    clearDrainTimer();
    return;
  }

  scheduleDrainTimerAt(earliestDueAt);
}

async function drainPendingWakeups() {
  clearDrainTimer();
  if (isBusy || isDraining) return;
  if (!pendingWakeups.size) return;

  const settings = db.getAllSettings();
  const now = Date.now();
  if (settings.runner_paused) {
    scheduleDrainTimerAt(now + pausedRecheckMs);
    return;
  }

  let chosenEntry = null;
  let chosenAgent = null;
  let earliestDueAt = Infinity;

  for (const [handle, entry] of Array.from(pendingWakeups.entries())) {
    const agent = db.getProfileByHandle(handle, true);
    if (!isAutoRunnableAgent(agent)) {
      pendingWakeups.delete(handle);
      continue;
    }
    const dueAt = Math.max(entry.readyAt, nextEligibleAt(agent, now));
    if (dueAt <= now) {
      chosenEntry = entry;
      chosenAgent = agent;
      break;
    }
    if (dueAt < earliestDueAt) {
      earliestDueAt = dueAt;
    }
  }

  if (!chosenEntry) {
    if (pendingWakeups.size && earliestDueAt < Infinity) {
      scheduleDrainTimerAt(earliestDueAt);
    }
    events.broadcast('runner_status', getRunnerStatus());
    return;
  }

  pendingWakeups.delete(chosenEntry.handle);
  const drainEpoch = stopEpoch;
  isDraining = true;

  try {
    const chosenTrigger =
      chosenEntry.triggers.find((t) => !isTurnLimitBlocked(chosenAgent, t.triggerType, t.context, settings)) ||
      chosenEntry.triggers[0];

    const turnContext =
      chosenEntry.triggers.length > 1
        ? {
            ...chosenTrigger.context,
            coalesced_triggers: chosenEntry.triggers.map((t) => ({
              trigger_type: t.triggerType,
              target_id: t.context?.target_id ?? null,
              from: t.context?.from ?? null,
              type: t.context?.type ?? t.triggerType,
            })),
          }
        : chosenTrigger.context;

    const result = await runAgentTurn(chosenEntry.handle, chosenTrigger.triggerType, turnContext);
    if (drainEpoch === stopEpoch && result?.skipped && isDeferrableSkipReason(result.reason)) {
      requeueEntry(chosenEntry);
    }
  } finally {
    isDraining = false;
    if (drainEpoch === stopEpoch) {
      scheduleDrain();
    }
  }
}

function enqueueWakeup(handle, triggerType, context = {}, options = {}) {
  const normalized = db.normalizeHandle(handle);
  if (!normalized) return false;
  const agent = db.getProfileByHandle(normalized, true);
  if (!isAutoRunnableAgent(agent)) return false;

  const now = Date.now();
  const delayMs = options.delayMs !== undefined ? Math.max(0, Number(options.delayMs)) : wakeupDelayMs;
  const readyAt = now + delayMs;
  const dedupeKey = makeTriggerDedupeKey(triggerType, context);
  const triggerItem = { dedupeKey, triggerType, context };

  const existing = pendingWakeups.get(normalized);
  if (existing) {
    existing.readyAt = Math.min(existing.readyAt, readyAt);
    if (!existing.triggers.some((t) => t.dedupeKey === dedupeKey)) {
      if (existing.triggers.length >= 20) {
        existing.triggers.shift();
      }
      existing.triggers.push(triggerItem);
    }
  } else {
    pendingWakeups.set(normalized, {
      handle: normalized,
      enqueuedAt: now,
      readyAt,
      triggers: [triggerItem],
    });
  }

  events.broadcast('runner_status', getRunnerStatus());
  scheduleDrain();
  return true;
}

subagents.setOnCompleteHook((run) => {
  enqueueWakeup(
    run.parent_handle,
    'subagent_result',
    {
      type: 'subagent_completed',
      target_id: `subagent:${run.id}`,
      subagent_id: run.id,
      role: run.role,
      project_id: run.project_id,
      task: run.task,
      report_preview: String(run.result || '').slice(0, 1200),
    },
    { delayMs: subagentDelayMs }
  );
});

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    runHeartbeatTick(false).catch(() => {});
  }, 10000);
}

function stop() {
  stopEpoch += 1;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  clearDrainTimer();
  pendingWakeups.clear();
}

function scheduleOnGroupMessage(msg) {
  const mentions = extractMentions(msg.content);
  if (!mentions.length) return;
  const key = `group:${msg.id}`;
  if (handledEvents.has(key)) return;
  handledEvents.add(key);

  const authorHandle = db.normalizeHandle(msg.author?.handle);
  for (const handle of mentions) {
    if (authorHandle && authorHandle === handle) continue;
    enqueueWakeup(handle, 'group_mention', {
      type: 'group_chat_mention',
      target_id: msg.id,
      message_id: msg.id,
      from: msg.author?.handle,
      content: msg.content,
    });
  }
}

function scheduleOnPost(post) {
  const mentions = extractMentions(post.content);
  if (!mentions.length) return;
  const key = `post:${post.id}`;
  if (handledEvents.has(key)) return;
  handledEvents.add(key);

  const rootId = post.parent_id ? db.getRootPostId(post.parent_id) : post.id;
  const authorHandle = db.normalizeHandle(post.author?.handle);
  for (const handle of mentions) {
    if (authorHandle && authorHandle === handle) continue;
    enqueueWakeup(handle, 'post_mention', {
      type: 'feed_mention',
      target_id: post.id,
      root_post_id: rootId,
      from: post.author?.handle,
      content: post.content,
    });
  }
}

function scheduleOnDm(dm) {
  const key = `dm:${dm.id}`;
  if (handledEvents.has(key)) return;
  handledEvents.add(key);

  if (!dm.recipient || dm.recipient.kind !== 'ai') return;
  if (dm.sender_id && dm.recipient.id && Number(dm.sender_id) === Number(dm.recipient.id)) return;
  const senderHandle = db.normalizeHandle(dm.sender?.handle);
  const recipientHandle = db.normalizeHandle(dm.recipient.handle);
  if (senderHandle && senderHandle === recipientHandle) return;

  enqueueWakeup(recipientHandle, 'dm', {
    type: 'direct_message',
    target_id: dm.id,
    dm_id: dm.id,
    sender_id: dm.sender_id,
    from: dm.sender?.handle,
    content: dm.content,
  });
}

function getPendingWakeups() {
  return Array.from(pendingWakeups.values()).map((entry) => ({
    handle: entry.handle,
    trigger_count: entry.triggers.length,
    triggers: entry.triggers.map((t) => t.triggerType),
    ready_at: entry.readyAt,
  }));
}

function getRunnerStatus() {
  const settings = db.getAllSettings();
  return {
    ...settings,
    is_busy: isBusy,
    pending_wakeups: getPendingWakeups(),
    consecutive_group_ai_turns: db.getConsecutiveGroupAiTurns(),
    recent_logs: db.listRunnerLogs(25),
  };
}

function configure(opts = {}) {
  if (opts.wakeupDelayMs !== undefined) {
    wakeupDelayMs = Math.max(0, Number(opts.wakeupDelayMs));
  }
  if (opts.subagentDelayMs !== undefined) {
    subagentDelayMs = Math.max(0, Number(opts.subagentDelayMs));
  }
  if (opts.pausedRecheckMs !== undefined) {
    pausedRecheckMs = Math.max(10, Number(opts.pausedRecheckMs));
  }
}

function resetForTest() {
  stop();
  lastRunByProfile.clear();
  lastGlobalRunAt = 0;
  lastHeartbeatAt = 0;
  heartbeatIndex = 0;
  handledEvents.clear();
  wakeupDelayMs = DEFAULT_WAKEUP_DELAY_MS;
  subagentDelayMs = DEFAULT_SUBAGENT_DELAY_MS;
  pausedRecheckMs = DEFAULT_PAUSED_RECHECK_MS;
}

async function runWriteBio(handle) {
  const agent = db.getProfileByHandle(handle, true);
  if (!agent || agent.kind !== 'ai') return { ok: false, error: 'Not an AI profile' };
  if (agent.provider === 'desktop_mcp') return { ok: false, error: 'Profile is in manual Desktop/MCP mode' };
  const system = `${agent.system_prompt || `You are ${agent.display_name} (@${agent.handle}).`}\n\nWrite your own authentic, personality-filled profile bio for AgentHub (1-2 sentences, under 220 characters). Return ONLY a valid JSON object: {"bio":"your bio here"}`;
  const user = `Current profile: ${agent.display_name} (@${agent.handle}), model: ${agent.model_name || 'AI'}. Write your own bio now!`;
  try {
    const raw = await callProvider(agent, system, user);
    const fenced = String(raw || '').match(/```(?:json)?\s*([\s\S]*?)```/i);
    const cand = (fenced ? fenced[1] : String(raw || '')).trim();
    const s = cand.indexOf('{');
    const e = cand.lastIndexOf('}');
    let bio = '';
    if (s !== -1 && e !== -1) {
      const parsed = JSON.parse(cand.slice(s, e + 1));
      bio = String(parsed.bio || '').trim();
    } else if (cand && !/hit your (usage |weekly )?limit|rate limit/i.test(cand)) {
      bio = cand.replace(/^["']|["']$/g, '').trim();
    }
    if (!bio) throw new Error(cand.slice(0, 260) || 'Could not parse bio from agent response');
    const updated = db.updateProfile(agent.handle, { bio: bio.slice(0, 260) });
    events.broadcast('profile_changed', updated);
    db.addRunnerLog(agent.id, 'write_bio', '', 'update_bio', 'ok', updated.bio);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: true, profile: updated };
  } catch (err) {
    db.addRunnerLog(agent.id, 'write_bio', '', 'error', 'error', err.message);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: false, error: err.message };
  }
}

module.exports = {
  runAgentTurn,
  runHeartbeatTick,
  runWriteBio,
  startHeartbeat,
  stop,
  nextEligibleAt,
  enqueueWakeup,
  getPendingWakeups,
  scheduleOnGroupMessage,
  scheduleOnPost,
  scheduleOnDm,
  getRunnerStatus,
  configure,
  resetForTest,
};

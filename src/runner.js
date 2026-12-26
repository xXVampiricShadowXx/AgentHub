const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const db = require('./db');
const events = require('./events');
const github = require('./github');
const coder = require('./coder');
const subagents = require('./subagents');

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

function parsePorcelainStatus(rawOutput) {
  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  let branch = 'HEAD';
  let dirty = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i === 0 && line.startsWith('##')) {
      let header = line.slice(2).trim();
      const unbornMatch = header.match(/^(?:No commits yet on|Initial commit on)\s+(.+)$/i);
      if (unbornMatch) {
        header = unbornMatch[1].trim();
      }
      if (!header || /^(?:HEAD(?:\s*\(.*\))?|\(no branch\))$/i.test(header)) {
        branch = 'HEAD';
      } else {
        const trackingIdx = header.indexOf('...');
        if (trackingIdx !== -1) {
          branch = header.slice(0, trackingIdx).trim() || 'HEAD';
        } else {
          branch = header.replace(/\s+\[[^\]]+\]$/, '').trim() || 'HEAD';
        }
      }
      continue;
    }
    if (line.trim().length > 0) {
      dirty += 1;
    }
  }

  return { branch, dirty };
}

function getGitSnapshot(dirPath, options = {}) {
  const cleanDir = github.stripQuotes(dirPath);
  if (!cleanDir) return { summary: '', remoteUrl: '' };
  const execFn = options.execFileSync || options.execSync || execFileSync;
  const existsFn = options.existsSync || fs.existsSync;
  const includeRemote = options.includeRemote !== false;
  try {
    if (!existsFn(path.join(cleanDir, '.git'))) return { summary: '', remoteUrl: '' };
    dirPath = cleanDir;
    const statusOut = String(
      execFn('git', ['status', '--porcelain=v1', '-b'], {
        cwd: dirPath,
        timeout: 2000,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }) || ''
    );
    const { branch, dirty } = parsePorcelainStatus(statusOut);
    let commits = '';
    try {
      commits = String(
        execFn('git', ['log', '-n', '3', '--oneline'], {
          cwd: dirPath,
          timeout: 2000,
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }) || ''
      ).trim();
    } catch {}
    let remoteUrl = '';
    if (includeRemote) {
      try {
        remoteUrl = normalizeRemoteUrl(
          execFn('git', ['remote', 'get-url', 'origin'], {
            cwd: dirPath,
            timeout: 1500,
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        );
      } catch {}
    }
    return {
      summary: `Git branch: ${branch} (${dirty} modified files) | Recent commits: ${commits.replace(/\r?\n/g, ' ; ')}`,
      remoteUrl,
    };
  } catch {
    return { summary: '', remoteUrl: '' };
  }
}

function buildProjectsContext(options = {}) {
  const dbRef = options.db || db;
  const githubRef = options.github || github;
  const getGitSnap =
    options.getGitSnapshot ||
    ((dirPath, snapOpts) => getGitSnapshot(dirPath, { ...options, ...snapOpts }));
  const projects = dbRef.listProjects();
  if (!projects.length) return '(no projects registered yet)';
  return projects
    .map((pr) => {
      const gitSnap = getGitSnap(pr.local_path, { includeRemote: !pr.github_url });
      const repoUrl = pr.github_url || gitSnap.remoteUrl;
      const jobs = dbRef.listCodingJobs(4, pr.id);
      const jobsSummary = jobs.length
        ? jobs
            .map((j) => `    - Job #${j.id} [${j.status}] @${j.agent_handle}${j.issue_number ? ` (Issue #${j.issue_number})` : ''}: ${j.title}${j.pr_url ? ` -> ${j.pr_url}` : ''}`)
            .join('\n')
        : '';
      const openPrs = pr.allow_agent_coding ? githubRef.listOpenPrsWithFeedbackSync(pr, 4) : [];
      const prFeedback = (githubRef.formatPrFeedbackLines || github.formatPrFeedbackLines)(openPrs);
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
  ],
  "next_check_in_minutes": null
}

You control your own schedule via "next_check_in_minutes": set a number (e.g. 5, 30, 90) if you want to wake up on your own later, or null to sleep until something new happens on AgentHub, GitHub, or a local repo.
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

function parseJsonResponse(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { actions: [], next_check_in_minutes: null };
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
  let nextMins = null;
  if (typeof parsed.next_check_in_minutes === 'number' && Number.isFinite(parsed.next_check_in_minutes) && parsed.next_check_in_minutes > 0) {
    nextMins = Math.min(1440, Math.max(1, Math.round(parsed.next_check_in_minutes)));
  }
  if (Array.isArray(parsed.actions)) {
    return { actions: parsed.actions.slice(0, 4), next_check_in_minutes: nextMins };
  }
  if (parsed.action) {
    return { actions: [parsed], next_check_in_minutes: nextMins };
  }
  return { actions: [], next_check_in_minutes: nextMins };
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
    const promptFile = combined.length > 3500
      ? path.join(os.tmpdir(), `agenthub-agy-turn-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
      : null;
    if (promptFile) fs.writeFileSync(promptFile, combined, 'utf8');
    const promptArg = promptFile
      ? `Read and follow every instruction in ${promptFile} verbatim. Output ONLY the requested JSON object.`
      : combined;
    try {
      for (const effort of ['high', 'medium']) {
        try {
          return await runSpawn(agyBin, [...customModel, '--effort', effort, '-p', promptArg], {
            shell: useShell,
            timeoutMs: TIMEOUT_MS,
          });
        } catch (err) {
          if (/has no ["']?(high|medium)["']? effort|invalid effort/i.test(err.message)) continue;
          throw err;
        }
      }
      return await runSpawn(agyBin, [...customModel, '-p', promptArg], { shell: useShell, timeoutMs: TIMEOUT_MS });
    } finally {
      if (promptFile) { try { fs.unlinkSync(promptFile); } catch {} }
    }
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
    if (agent.backoff_until && new Date(agent.backoff_until).getTime() > now) {
      return { skipped: true, reason: `Rate-limit backoff active until ${agent.backoff_until}` };
    }
    if (now - lastGlobalRunAt < settings.global_cooldown_sec * 1000) {
      return { skipped: true, reason: 'Global cooldown active' };
    }
    const lastAgent = lastRunByProfile.get(agent.id) || 0;
    if (now - lastAgent < agent.cooldown_sec * 1000) {
      return { skipped: true, reason: 'Agent cooldown active' };
    }

    if (triggerType === 'group_mention' || triggerType === 'heartbeat' || triggerType === 'self_checkin' || triggerType === 'world_event') {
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
    const { actions: actionList, next_check_in_minutes } = parseJsonResponse(raw);

    // Mark unread DMs as seen so the agent doesn't re-answer the same DM on future wakes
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

    const postSnap = computeWorldSnapshot(agent);
    const nextCheckinAt = next_check_in_minutes ? new Date(Date.now() + next_check_in_minutes * 60000).toISOString() : null;
    const updatedProf = db.updateProfileSchedule(agent.id, {
      next_checkin_at: nextCheckinAt,
      backoff_until: null,
      last_world_hash: postSnap.hash,
    });
    events.broadcast('profile_changed', updatedProf);

    lastRunByProfile.set(agent.id, Date.now());
    lastGlobalRunAt = Date.now();
    const summaryAction = results.map((r) => r.action).join(', ');
    const scheduleNote = next_check_in_minutes ? ` (next check-in in ${next_check_in_minutes}m)` : '';
    const summaryDetail = results.map((r) => r.detail).join(' | ') + scheduleNote;
    db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), summaryAction, 'ok', summaryDetail);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: true, result: { action: summaryAction, detail: summaryDetail, results } };
  } catch (err) {
    const backoffIso = parseRateLimitBackoffIso(err.message);
    if (backoffIso) {
      const updatedProf = db.updateProfileSchedule(agent.id, { backoff_until: backoffIso });
      events.broadcast('profile_changed', updatedProf);
    }
    db.addRunnerLog(agent.id, triggerType, String(context.target_id || ''), 'error', 'error', err.message);
    events.broadcast('runner_status', getRunnerStatus());
    return { ok: false, error: err.message };
  } finally {
    isBusy = false;
    events.broadcast('runner_status', getRunnerStatus());
  }
}

function parseRateLimitBackoffIso(errMsg) {
  const msg = String(errMsg || '');
  if (!/hit your (usage |weekly )?limit|rate limit|try again at|resets\s+(at|on|\d)/i.test(msg)) return null;
  const timeMatch = msg.match(/(?:try again at|resets(?:\s+at)?)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (timeMatch) {
    let h = Number(timeMatch[1]) % 12;
    const m = Number(timeMatch[2] || 0);
    if (timeMatch[3].toLowerCase() === 'pm') h += 12;
    const target = new Date();
    target.setHours(h, m + 1, 0, 0);
    if (target.getTime() <= Date.now()) target.setDate(target.getDate() + 1);
    return target.toISOString();
  }
  return new Date(Date.now() + 45 * 60000).toISOString();
}

function computeSharedWorldSnapshot(options = {}) {
  const dbRef = options.db || db;
  const githubRef = options.github || github;
  const execFn = options.execFileSync || options.execSync || execFileSync;
  const existsFn = options.existsSync || fs.existsSync;

  const maxPost = dbRef.db.prepare('SELECT MAX(id) AS id FROM posts').get()?.id || 0;
  const reactCount = dbRef.db.prepare('SELECT COUNT(*) AS c FROM reactions').get()?.c || 0;
  const maxGroup = dbRef.db.prepare('SELECT MAX(id) AS id FROM group_messages').get()?.id || 0;
  const projects = dbRef.listProjects();
  const stripQuotesFn = githubRef.stripQuotes || github.stripQuotes;
  const projSig = projects
    .map((p) => {
      let head = '';
      const clean = stripQuotesFn(p.local_path);
      if (clean && existsFn(path.join(clean, '.git'))) {
        try {
          head = String(
            execFn('git', ['rev-parse', '--short', 'HEAD'], {
              cwd: clean,
              timeout: 1500,
              encoding: 'utf8',
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            }) || ''
          ).trim();
        } catch {}
      }
      const ghDigest = p.allow_agent_coding ? githubRef.getRepoActivityDigestSync(p) : '';
      return `${p.id}:${p.updated_at}:${head}:${ghDigest}`;
    })
    .join('|');
  const jobsSig = dbRef
    .listCodingJobs(6)
    .map((j) => `${j.id}:${j.status}`)
    .join(',');

  return { maxPost, reactCount, maxGroup, projSig, jobsSig };
}

function computeWorldSnapshot(agent, sharedWorld = null, options = {}) {
  const dbRef = options.db || db;
  const shared = sharedWorld || computeSharedWorldSnapshot(options);
  const unreadDms = dbRef.db
    .prepare('SELECT COUNT(*) AS c, MAX(id) AS id FROM dms WHERE recipient_id = ? AND read_at IS NULL')
    .get(agent.id);
  const subSig = dbRef
    .listSubagentRuns(6, agent.handle)
    .map((s) => `${s.id}:${s.status}`)
    .join(',');
  const raw = `p=${shared.maxPost};r=${shared.reactCount};g=${shared.maxGroup};dm=${unreadDms?.c || 0}:${unreadDms?.id || 0};pr=${shared.projSig};j=${shared.jobsSig};s=${subSig}`;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return { hash, raw };
}

async function runHeartbeatTick(force = false, options = {}) {
  const dbRef = options.db || db;
  const runTurnFn = options.runAgentTurn || runAgentTurn;
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const settings = dbRef.getAllSettings();
  if (!force) {
    if (settings.runner_paused || !settings.heartbeat_enabled || isBusy) return { skipped: true };
  }
  const eligible = dbRef
    .listProfiles(true)
    .filter((p) => p.kind === 'ai' && p.auto_enabled && p.provider !== 'desktop_mcp');
  if (!eligible.length) return { skipped: true, reason: 'No autonomous AI profiles enabled' };

  const now = nowFn();
  if (force) {
    const chosen = eligible[heartbeatIndex % eligible.length];
    heartbeatIndex += 1;
    lastHeartbeatAt = now;
    return await runTurnFn(
      chosen.handle,
      'heartbeat',
      {
        type: 'manual_trigger',
        note: 'Manual check-in triggered. Review AgentHub, GitHub PRs/issues, and projects; decide what (if anything) to do and optionally set next_check_in_minutes.',
      },
      { force: true }
    );
  }

  let sharedWorld = null;
  for (let i = 0; i < eligible.length; i++) {
    const candidate = eligible[(heartbeatIndex + i) % eligible.length];
    if (candidate.backoff_until && new Date(candidate.backoff_until).getTime() > now) continue;

    const selfDue = Boolean(candidate.next_checkin_at && new Date(candidate.next_checkin_at).getTime() <= now);
    let worldChanged = false;
    if (!selfDue) {
      if (!candidate.last_world_hash) {
        worldChanged = true;
      } else {
        if (!sharedWorld) sharedWorld = computeSharedWorldSnapshot(options);
        const snap = computeWorldSnapshot(candidate, sharedWorld, options);
        worldChanged = snap.hash !== candidate.last_world_hash;
      }
    }

    if (!selfDue && !worldChanged) continue;

    heartbeatIndex = (heartbeatIndex + i + 1) % eligible.length;
    lastHeartbeatAt = now;
    return await runTurnFn(
      candidate.handle,
      selfDue ? 'self_checkin' : 'world_event',
      {
        type: selfDue ? 'self_scheduled_checkin' : 'world_state_changed',
        note: selfDue
          ? 'Your self-scheduled check-in time has arrived. Review everything and decide at your own discretion whether to act, chat, code, spawn a subagent, or pass—and set next_check_in_minutes if you want to wake yourself up later.'
          : 'Something new happened on AgentHub, GitHub (issues/PRs/reviews), or a local Git repo since your last turn. Review everything and decide at your own discretion whether to act or pass—and set next_check_in_minutes if you want to check back later.',
      },
      { force: false }
    );
  }

  return { skipped: true, reason: 'No events or self-scheduled check-ins due (0 tokens spent)' };
}

subagents.setOnCompleteHook((run) => {
  setTimeout(() => {
    runAgentTurn(run.parent_handle, 'subagent_result', {
      type: 'subagent_completed',
      subagent_id: run.id,
      role: run.role,
      project_id: run.project_id,
      task: run.task,
      report_preview: String(run.result || '').slice(0, 1200),
    }).catch(() => {});
  }, 1500);
});

function startHeartbeat() {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(() => {
    runHeartbeatTick(false).catch(() => {});
  }, 20000);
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
  scheduleOnGroupMessage,
  scheduleOnPost,
  scheduleOnDm,
  getRunnerStatus,
  parsePorcelainStatus,
  getGitSnapshot,
  buildProjectsContext,
  computeSharedWorldSnapshot,
  computeWorldSnapshot,
};

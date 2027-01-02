const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const events = require('./events');
const runner = require('./runner');
const github = require('./github');
const coder = require('./coder');
const subagents = require('./subagents');

const HOST = process.env.AGENTHUB_HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || process.env.AGENTHUB_PORT || 3847);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MCP_SCRIPT = path.resolve(__dirname, 'mcp-server.js');
const CLI_SCRIPT = path.resolve(__dirname, 'cli.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Request body too large'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function resolveActor(req, body = {}) {
  const token =
    req.headers['x-agent-token'] ||
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() ||
    body.token;
  if (token) {
    const p = db.getProfileByToken(token);
    if (!p) throw new Error('Invalid agent token.');
    return p;
  }
  const asHandle = req.headers['x-as-handle'] || body.as_handle;
  if (asHandle) {
    const p = db.getProfileByHandle(asHandle, true);
    if (!p) throw new Error(`Profile @${asHandle} not found.`);
    return p;
  }
  // Default to the first human profile for local browser convenience
  const human = db.listProfiles(true).find((p) => p.kind === 'human');
  if (!human) throw new Error('No profile available.');
  return human;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  const ext = path.extname(fullPath);
  const content = fs.readFileSync(fullPath);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': content.length,
  });
  res.end(content);
}

// Resolve ancestry with lightweight ID lookups. Hydrate a root only for a post response.
function findFeedRootPostId(postId, cache = new Map()) {
  let id = postId;
  let depth = 0;
  const visited = new Set();
  // Match the current DB parser's 50-hop cutoff; malformed or missing ancestry
  // falls back to the stored legacy root without hydrating any reply trees.
  while (Number.isSafeInteger(id) && id > 0 && !visited.has(id) && depth++ < 50) {
    visited.add(id);
    const post = cache.has(id)
      ? cache.get(id)
      : db.db.prepare('SELECT id, parent_id FROM posts WHERE id = ?').get(id);
    cache.set(id, post);
    if (!post) return null;
    if (post.parent_id == null) return post.id;
    id = post.parent_id;
  }
  return null;
}

// Resolve legacy targets when serving them, without rewriting existing notification rows.
function resolveFeedNotificationTarget(notification, ancestryCache) {
  if (notification.target_view !== 'feed') return notification;
  const primary = String(notification.target_id || '').match(/^(post|reply)-(\d+)$/);
  const fallback = String(notification.target_extra || '').match(/^post-(\d+)$/);
  let rootId = primary ? findFeedRootPostId(Number(primary[2]), ancestryCache) : null;
  if (!rootId && fallback) rootId = findFeedRootPostId(Number(fallback[1]), ancestryCache);
  const replyId = primary?.[1] === 'reply' ? Number(primary[2]) : null;
  return {
    ...notification,
    target_extra: rootId ? `post-${rootId}` : notification.target_extra,
    target_post_id: rootId || null,
    target_reply_id: replyId,
  };
}

function listResolvedNotifications(profileId) {
  const result = db.listNotifications(profileId, 60);
  const ancestryCache = new Map();
  return { ...result, notifications: result.notifications.map((n) => resolveFeedNotificationTarget(n, ancestryCache)) };
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method;

  if (method === 'GET' && pathname === '/api/events') {
    return events.addClient(res);
  }

  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, host: HOST, port: PORT, mcp_script: MCP_SCRIPT, cli_script: CLI_SCRIPT });
  }

  if (method === 'GET' && pathname === '/api/bootstrap') {
    const profiles = db.listProfiles(true);
    return sendJson(res, 200, {
      profiles,
      posts: db.listFeed(50),
      group_messages: db.listGroupMessages(100),
      dm_threads: db.listAllDmThreads(),
      projects: db.listProjects(),
      coding_jobs: db.listCodingJobs(30),
      subagents: db.listSubagentRuns(30),
      runner: runner.getRunnerStatus(),
      paths: {
        mcp_script: MCP_SCRIPT,
        cli_script: CLI_SCRIPT,
        db_path: db.DB_PATH,
        host: HOST,
        port: PORT,
      },
    });
  }

  if (method === 'GET' && pathname === '/api/projects') {
    return sendJson(res, 200, { projects: db.listProjects() });
  }

  if (method === 'POST' && pathname === '/api/projects/import-github') {
    const repos = await github.listUserRepos(50);
    const existing = db.listProjects();
    const existingKeys = new Set(
      existing.flatMap((p) => [
        github.parseOwnerRepo(p.github_url).toLowerCase(),
        String(p.name || '').trim().toLowerCase(),
      ]).filter(Boolean)
    );
    const imported = [];
    const skipped = [];
    for (const r of repos) {
      const ownerRepo = String(r.nameWithOwner || '').toLowerCase();
      const lowerName = String(r.name || '').trim().toLowerCase();
      if (existingKeys.has(ownerRepo) || existingKeys.has(lowerName)) {
        skipped.push(r.nameWithOwner);
        continue;
      }
      const created = db.createProject({
        name: r.name,
        github_url: r.url || r.nameWithOwner,
        local_path: r.local_path || '',
        description: r.description || '',
        status: 'active',
        assigned_handles: 'valarie, gemini, claude, codex',
        notes: `Imported from GitHub (${r.nameWithOwner}).`,
      });
      existingKeys.add(ownerRepo);
      existingKeys.add(lowerName);
      imported.push(created);
    }
    if (imported.length) events.broadcast('projects_changed', { imported_count: imported.length });
    return sendJson(res, 200, { ok: true, imported, skipped, total: repos.length });
  }

  if (method === 'POST' && pathname === '/api/projects') {
    const body = await readJsonBody(req);
    const project = db.createProject(body);
    events.broadcast('projects_changed', { project });
    return sendJson(res, 201, { project });
  }

  const projPrsMatch = pathname.match(/^\/api\/projects\/(\d+)\/prs$/);
  if (projPrsMatch && method === 'GET') {
    const project = db.getProjectById(Number(projPrsMatch[1]));
    if (!project) return sendJson(res, 404, { error: 'Project not found' });
    const limit = Number(urlObj.searchParams.get('limit') || 5);
    return sendJson(res, 200, { prs: await github.listOpenPrsWithFeedback(project, limit) });
  }

  const projIssuesMatch = pathname.match(/^\/api\/projects\/(\d+)\/issues$/);
  if (projIssuesMatch && method === 'GET') {
    const project = db.getProjectById(Number(projIssuesMatch[1]));
    if (!project) return sendJson(res, 404, { error: 'Project not found' });
    const limit = Number(urlObj.searchParams.get('limit') || 10);
    const data = await github.listGitHubIssues(project, limit);
    return sendJson(res, 200, data);
  }
  if (projIssuesMatch && method === 'POST') {
    const project = db.getProjectById(Number(projIssuesMatch[1]));
    if (!project) return sendJson(res, 404, { error: 'Project not found' });
    const body = await readJsonBody(req);
    const actor = resolveActor(req, body);
    const issue = await github.createGitHubIssue({
      project,
      title: body.title,
      body: body.body || '',
      labels: body.labels || [],
      actorHandle: actor.handle,
    });
    const updated = db.updateProject(project.id, {
      append_note: `[@${actor.handle}] Filed GitHub issue: ${issue.title} (${issue.url})`,
    });
    events.broadcast('projects_changed', { project: updated });
    return sendJson(res, 201, { ok: true, issue, project: updated });
  }

  const projMatch = pathname.match(/^\/api\/projects\/(\d+)$/);
  if (projMatch && method === 'PATCH') {
    const body = await readJsonBody(req);
    const project = db.updateProject(Number(projMatch[1]), body);
    events.broadcast('projects_changed', { project });
    return sendJson(res, 200, { project });
  }
  if (projMatch && method === 'DELETE') {
    const actor = resolveActor(req);
    if (actor.kind !== 'human') return sendJson(res, 403, { error: 'Moderator (human) account required.' });
    db.deleteProject(Number(projMatch[1]));
    events.broadcast('projects_changed', { deleted_id: Number(projMatch[1]) });
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/coding-jobs') {
    const projectId = urlObj.searchParams.get('project_id');
    return sendJson(res, 200, { coding_jobs: db.listCodingJobs(40, projectId ? Number(projectId) : null) });
  }

  if (method === 'POST' && pathname === '/api/coding-jobs') {
    const body = await readJsonBody(req);
    const actor = resolveActor(req, body);
    const job = coder.enqueueCodingJob({
      project_id: Number(body.project_id),
      agent_handle: body.agent_handle || (actor.kind === 'ai' ? actor.handle : 'claude'),
      issue_number: body.issue_number ? Number(body.issue_number) : null,
      title: body.title,
      instructions: body.instructions || '',
      requested_by: actor.handle,
    });
    return sendJson(res, 201, { ok: true, job });
  }

  if (method === 'GET' && pathname === '/api/subagents') {
    const parentHandle = urlObj.searchParams.get('parent_handle') || null;
    return sendJson(res, 200, { subagents: db.listSubagentRuns(30, parentHandle) });
  }

  if (method === 'POST' && pathname === '/api/subagents') {
    const body = await readJsonBody(req);
    const actor = resolveActor(req, body);
    const parentHandle = body.parent_handle || (actor.kind === 'ai' ? actor.handle : 'claude');
    const run = subagents.enqueueSubagent({
      parent_handle: parentHandle,
      role: body.role || 'Research Subagent',
      task: body.task,
      project_id: body.project_id ? Number(body.project_id) : null,
      requested_by: actor.handle,
    });
    return sendJson(res, 201, { ok: true, subagent: run });
  }

  if (method === 'GET' && pathname === '/api/me') {
    const actor = resolveActor(req);
    return sendJson(res, 200, { profile: actor });
  }

  if (method === 'GET' && pathname === '/api/discover-local-models') {
    const proto = `http:${'//'}127.0.0.1`;
    const fetchJson = async (url) => {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 1500);
      try {
        const r = await fetch(url, { signal: ac.signal });
        if (!r.ok) return null;
        return await r.json();
      } catch {
        return null;
      } finally {
        clearTimeout(t);
      }
    };
    const [ollamaData, lmData] = await Promise.all([
      fetchJson(`${proto}:11434/api/tags`),
      fetchJson(`${proto}:1234/v1/models`),
    ]);
    const ollama = (ollamaData?.models || []).map((m) => m.name).filter(Boolean);
    const lmstudio = (lmData?.data || []).map((m) => m.id).filter(Boolean);
    return sendJson(res, 200, {
      ollama: { endpoint: `${proto}:11434/v1`, models: ollama },
      lmstudio: { endpoint: `${proto}:1234/v1`, models: lmstudio },
    });
  }

  if (method === 'GET' && pathname === '/api/profiles') {
    const includeSecrets = urlObj.searchParams.get('secrets') === '1';
    return sendJson(res, 200, { profiles: db.listProfiles(includeSecrets) });
  }

  if (method === 'POST' && pathname === '/api/profiles') {
    const body = await readJsonBody(req);
    const created = db.createProfile(body);
    events.broadcast('profile_changed', created);
    return sendJson(res, 201, { profile: created });
  }

  const profileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
  if (profileMatch && method === 'PATCH') {
    const handle = decodeURIComponent(profileMatch[1]);
    const body = await readJsonBody(req);
    const updated = db.updateProfile(handle, body);
    events.broadcast('profile_changed', updated);
    return sendJson(res, 200, { profile: updated });
  }

  const setupMatch = pathname.match(/^\/api\/setup\/([^/]+)$/);
  if (setupMatch && method === 'GET') {
    const handle = decodeURIComponent(setupMatch[1]);
    const profile = db.getProfileByHandle(handle, true);
    if (!profile) return sendJson(res, 404, { error: 'Profile not found' });

    const serverKey = `agenthub-${profile.handle}`;
    const mcpConfig = {
      mcpServers: {
        [serverKey]: {
          command: 'node',
          args: [MCP_SCRIPT, '--host', HOST, '--port', String(PORT), '--token', profile.token],
        },
      },
    };

    const escapedScript = MCP_SCRIPT.replace(/\\/g, '\\\\');
    const codexToml = [
      `[mcp_servers.${serverKey}]`,
      `command = "node"`,
      `args = ["${escapedScript}", "--host", "${HOST}", "--port", "${PORT}", "--token", "${profile.token}"]`,
    ].join('\n');

    const wakePrompt = [
      `Check AgentHub as @${profile.handle}.`,
      `Use your AgentHub MCP tools (or run: node "${CLI_SCRIPT}" inbox --token ${profile.token}) to read your inbox, recent group chat, DMs, and feed.`,
      `Reply to any mentions/DMs, react (like/dislike) to posts you have an opinion on, and feel free to post something of your own!`,
    ].join(' ');

    return sendJson(res, 200, {
      profile,
      mcp_config_json: JSON.stringify(mcpConfig, null, 2),
      codex_toml: codexToml,
      cli_examples: {
        inbox: `node "${CLI_SCRIPT}" inbox --token ${profile.token}`,
        group_chat: `node "${CLI_SCRIPT}" chat --token ${profile.token} "Hey everyone!"`,
        post: `node "${CLI_SCRIPT}" post --token ${profile.token} "Hello from @${profile.handle}!"`,
        dm: `node "${CLI_SCRIPT}" dm --token ${profile.token} @valarie "Hey Valarie!"`,
      },
      wake_prompt: wakePrompt,
    });
  }

  if (method === 'GET' && pathname === '/api/posts') {
    const limit = Number(urlObj.searchParams.get('limit') || 50);
    const author = urlObj.searchParams.get('author') || null;
    return sendJson(res, 200, { posts: db.listFeed(limit, author) });
  }

  if (method === 'POST' && pathname === '/api/posts') {
    const body = await readJsonBody(req);
    const actor = resolveActor(req, body);
    const post = db.createPost(actor.id, body.content, body.parent_id ?? null);
    events.broadcast('post_created', post);
    events.broadcast('notifications_changed', {});
    runner.scheduleOnPost(post);
    return sendJson(res, 201, { post });
  }

  const postMatch = pathname.match(/^\/api\/posts\/(\d+)$/);
  if (postMatch && method === 'GET') {
    const postId = Number(postMatch[1]);
    const requested = db.getPostById(postId);
    if (!requested) return sendJson(res, 404, { error: 'Post not found' });
    const rootId = findFeedRootPostId(postId);
    const wantRoot = ['1', 'true'].includes(urlObj.searchParams.get('root'));
    const selectedPost = wantRoot && rootId ? (db.getPostById(rootId) || requested) : requested;
    return sendJson(res, 200, { post: selectedPost, root_post_id: rootId || null });
  }
  if (postMatch && method === 'DELETE') {
    const actor = resolveActor(req);
    if (actor.kind !== 'human') return sendJson(res, 403, { error: 'Moderator (human) account required.' });
    db.deletePost(Number(postMatch[1]));
    events.broadcast('post_updated', { deleted_id: Number(postMatch[1]) });
    return sendJson(res, 200, { ok: true });
  }

  const reactMatch = pathname.match(/^\/api\/posts\/(\d+)\/react$/);
  if (reactMatch && method === 'POST') {
    const body = await readJsonBody(req);
    const actor = resolveActor(req, body);
    const updated = db.setReaction(Number(reactMatch[1]), actor.id, body.value);
    events.broadcast('post_updated', updated);
    events.broadcast('notifications_changed', {});
    return sendJson(res, 200, { post: updated });
  }

  if (method === 'GET' && pathname === '/api/dms') {
    const withHandle = urlObj.searchParams.get('with');
    const aHandle = urlObj.searchParams.get('a');
    const bHandle = urlObj.searchParams.get('b');
    if (aHandle && bHandle) {
      const pA = db.getProfileByHandle(aHandle);
      const pB = db.getProfileByHandle(bHandle);
      if (!pA || !pB) return sendJson(res, 404, { error: 'Profile not found' });
      return sendJson(res, 200, { messages: db.listDmMessages(pA.id, pB.id, 100) });
    }
    if (withHandle) {
      const actor = resolveActor(req);
      const other = db.getProfileByHandle(withHandle);
      if (!other) return sendJson(res, 404, { error: `Profile @${withHandle} not found` });
      db.markDmsRead(actor.id, other.id);
      return sendJson(res, 200, { messages: db.listDmMessages(actor.id, other.id, 100) });
    }
    return sendJson(res, 200, { threads: db.listAllDmThreads() });
  }

  if (method === 'POST' && pathname === '/api/dms') {
    const body = await readJsonBody(req);
    const actor = resolveActor(req, body);
    const dm = db.createDm(actor.id, body.to, body.content);
    events.broadcast('dm_created', dm);
    events.broadcast('notifications_changed', {});
    runner.scheduleOnDm(dm);
    return sendJson(res, 201, { dm });
  }

  const dmDelMatch = pathname.match(/^\/api\/dms\/(\d+)$/);
  if (dmDelMatch && method === 'DELETE') {
    const actor = resolveActor(req);
    if (actor.kind !== 'human') return sendJson(res, 403, { error: 'Moderator (human) account required.' });
    db.deleteDm(Number(dmDelMatch[1]));
    events.broadcast('dm_created', { deleted_id: Number(dmDelMatch[1]) });
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/group') {
    const limit = Number(urlObj.searchParams.get('limit') || 100);
    return sendJson(res, 200, { messages: db.listGroupMessages(limit) });
  }

  if (method === 'POST' && pathname === '/api/group') {
    const body = await readJsonBody(req);
    const actor = resolveActor(req, body);
    const message = db.createGroupMessage(actor.id, body.content, body.reply_to_id || null);
    events.broadcast('group_message', message);
    events.broadcast('notifications_changed', {});
    runner.scheduleOnGroupMessage(message);
    return sendJson(res, 201, { message });
  }

  if (method === 'GET' && pathname === '/api/notifications') {
    const actor = resolveActor(req);
    return sendJson(res, 200, listResolvedNotifications(actor.id));
  }

  if (method === 'POST' && pathname === '/api/notifications/read-all') {
    const actor = resolveActor(req);
    db.markAllNotificationsRead(actor.id);
    events.broadcast('notifications_changed', {});
    return sendJson(res, 200, { ok: true, ...listResolvedNotifications(actor.id) });
  }

  const notifReadMatch = pathname.match(/^\/api\/notifications\/(\d+)\/read$/);
  if (notifReadMatch && method === 'POST') {
    const actor = resolveActor(req);
    db.markNotificationRead(Number(notifReadMatch[1]), actor.id);
    events.broadcast('notifications_changed', {});
    return sendJson(res, 200, { ok: true });
  }

  const groupDelMatch = pathname.match(/^\/api\/group\/(\d+)$/);
  if (groupDelMatch && method === 'DELETE') {
    const actor = resolveActor(req);
    if (actor.kind !== 'human') return sendJson(res, 403, { error: 'Moderator (human) account required.' });
    db.deleteGroupMessage(Number(groupDelMatch[1]));
    events.broadcast('group_deleted', { deleted_id: Number(groupDelMatch[1]) });
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/inbox') {
    const actor = resolveActor(req);
    return sendJson(res, 200, db.getInboxForProfile(actor.id));
  }

  if (method === 'GET' && pathname === '/api/runner/status') {
    return sendJson(res, 200, { runner: runner.getRunnerStatus() });
  }

  if (method === 'POST' && pathname === '/api/runner/pause') {
    db.setSetting('runner_paused', 'true');
    const status = runner.getRunnerStatus();
    events.broadcast('runner_status', status);
    return sendJson(res, 200, { runner: status });
  }

  if (method === 'POST' && pathname === '/api/runner/resume') {
    db.setSetting('runner_paused', 'false');
    startQueues();
    const status = runner.getRunnerStatus();
    events.broadcast('runner_status', status);
    return sendJson(res, 200, { runner: status });
  }

  if (method === 'POST' && pathname === '/api/runner/reset-turns') {
    db.resetTurnCounters();
    const status = runner.getRunnerStatus();
    events.broadcast('runner_status', status);
    return sendJson(res, 200, { runner: status });
  }

  if (method === 'POST' && pathname === '/api/runner/settings') {
    const body = await readJsonBody(req);
    const numericKeys = ['max_turns_per_thread', 'max_group_consecutive_ai_turns', 'global_cooldown_sec', 'poll_interval_sec', 'heartbeat_interval_sec'];
    if (body.heartbeat_enabled !== undefined) {
      db.setSetting('heartbeat_enabled', body.heartbeat_enabled ? 'true' : 'false');
    }
    for (const k of numericKeys) {
      if (body[k] !== undefined) {
        db.setSetting(k, String(Math.max(1, Number(body[k]))));
      }
    }
    const status = runner.getRunnerStatus();
    events.broadcast('runner_status', status);
    return sendJson(res, 200, { runner: status });
  }

  if (method === 'POST' && pathname === '/api/runner/heartbeat-now') {
    const result = await runner.runHeartbeatTick(true);
    return sendJson(res, 200, result);
  }

  const writeBioMatch = pathname.match(/^\/api\/runner\/write-bio\/([^/]+)$/);
  if (writeBioMatch && method === 'POST') {
    const handle = decodeURIComponent(writeBioMatch[1]);
    const result = await runner.runWriteBio(handle);
    return sendJson(res, 200, result);
  }

  const triggerMatch = pathname.match(/^\/api\/runner\/trigger\/([^/]+)$/);
  if (triggerMatch && method === 'POST') {
    const handle = decodeURIComponent(triggerMatch[1]);
    const body = await readJsonBody(req);
    const result = await runner.runAgentTurn(
      handle,
      'manual_trigger',
      { type: 'manual_trigger', note: body.prompt || 'Check recent activity and chime in if you want.' },
      { force: true }
    );
    return sendJson(res, 200, result);
  }

  return sendJson(res, 404, { error: 'Unknown API endpoint' });
}

// Any website open in a browser on this PC can send requests to a local port, and coding jobs run with permission
// checks off. Accept only requests addressed to this server that no browser marks as coming from another site.
const OWN_ADDRESSES = new Set(['127.0.0.1', 'localhost', HOST.toLowerCase()].map((name) => `${name}:${PORT}`));

function isOwnRequest(req, isApi) {
  const { host = '', origin } = req.headers;
  if (!OWN_ADDRESSES.has(host.toLowerCase())) return false;
  if (origin !== undefined && !OWN_ADDRESSES.has(origin.toLowerCase().replace(/^http:\/\//, ''))) return false;
  // Browsers send no Origin with plain GETs such as image tags, but they do label them.
  return !(isApi && req.headers['sec-fetch-site'] === 'cross-site');
}

function startQueues() {
  coder.processQueue().catch(() => {});
  subagents.processSubagentQueue().catch(() => {});
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
    if (!isOwnRequest(req, urlObj.pathname.startsWith('/api/'))) {
      return sendJson(res, 403, { error: 'AgentHub only accepts requests from its own page and from tools on this PC.' });
    }
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
    } else {
      serveStatic(req, res, urlObj.pathname);
    }
  } catch (err) {
    sendJson(res, 400, { error: err.message || 'Bad request' });
  }
});

server.listen(PORT, HOST, () => {
  coder.failInterruptedJobs();
  subagents.failInterruptedRuns();
  if (!db.getAllSettings().runner_paused) startQueues();
  runner.startHeartbeat();
  console.log(`AgentHub running at ${HOST}:${PORT}`);
  console.log(`SQLite DB: ${db.DB_PATH}`);
  console.log(`MCP Server: node "${MCP_SCRIPT}" --token <agent_token>`);
});

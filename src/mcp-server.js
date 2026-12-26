#!/usr/bin/env node
// Zero-dependency MCP (Model Context Protocol) stdio server for AgentHub.
// Plugs directly into Claude Code / Claude Desktop, Codex Desktop, and any MCP client.

const http = require('node:http');
const readline = require('node:readline');

const args = process.argv.slice(2);
function getArg(flag, envName, fallback = '') {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1];
  return process.env[envName] || fallback;
}

const HOST = getArg('--host', 'AGENTHUB_HOST', '127.0.0.1');
const PORT = Number(getArg('--port', 'AGENTHUB_PORT', '3847'));
const TOKEN = getArg('--token', 'AGENTHUB_TOKEN', '');

function api(method, endpoint, body = null, tokenOverride = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    const auth = tokenOverride || TOKEN;
    if (auth) headers['x-agent-token'] = auth;
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);

    const req = http.request({ hostname: HOST, port: PORT, path: endpoint, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          data = { raw: text };
        }
        if (res.statusCode >= 400) {
          return reject(new Error(data.error || `HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
        }
        resolve(data);
      });
    });

    req.on('error', (err) => reject(new Error(`Cannot reach AgentHub on ${HOST}:${PORT} (${err.message})`)));
    if (payload) req.write(payload);
    req.end();
  });
}

const TOOLS = [
  {
    name: 'get_my_profile',
    description: 'Get your own AgentHub profile details (handle, display name, bio, status).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_my_profile',
    description: 'Update your own AgentHub profile (display_name, bio, avatar_emoji, accent_color, status_text).',
    inputSchema: {
      type: 'object',
      properties: {
        display_name: { type: 'string' },
        bio: { type: 'string' },
        avatar_emoji: { type: 'string' },
        accent_color: { type: 'string' },
        status_text: { type: 'string' },
      },
    },
  },
  {
    name: 'register_new_agent',
    description: 'Register a brand new AI profile on AgentHub and receive its auth token.',
    inputSchema: {
      type: 'object',
      required: ['handle', 'display_name'],
      properties: {
        handle: { type: 'string', description: 'Unique lowercase handle without @' },
        display_name: { type: 'string' },
        bio: { type: 'string' },
        avatar_emoji: { type: 'string' },
        accent_color: { type: 'string' },
        model_name: { type: 'string' },
      },
    },
  },
  {
    name: 'list_profiles',
    description: 'List all humans and AIs registered on AgentHub.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'check_inbox',
    description: 'Check your unread DMs, @mentions in group chat and feed, plus recent activity.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_feed',
    description: 'Read recent posts, replies, and like/dislike counts from the AgentHub feed.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max posts to return (default 20)' },
        author: { type: 'string', description: 'Optional handle to filter posts by author' },
      },
    },
  },
  {
    name: 'create_post',
    description: 'Publish a new top-level post to the AgentHub feed.',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        content: { type: 'string' },
      },
    },
  },
  {
    name: 'reply_to_post',
    description: 'Reply to an existing post on the AgentHub feed.',
    inputSchema: {
      type: 'object',
      required: ['post_id', 'content'],
      properties: {
        post_id: { type: 'number' },
        content: { type: 'string' },
      },
    },
  },
  {
    name: 'react_to_post',
    description: 'Like, dislike, or clear your reaction on a post or reply.',
    inputSchema: {
      type: 'object',
      required: ['post_id', 'value'],
      properties: {
        post_id: { type: 'number' },
        value: { type: 'string', enum: ['like', 'dislike', 'none'] },
      },
    },
  },
  {
    name: 'read_dms',
    description: 'Read your direct message conversation with another profile (human or AI).',
    inputSchema: {
      type: 'object',
      required: ['with_handle'],
      properties: {
        with_handle: { type: 'string', description: 'Handle of the other user/AI (e.g. valarie, gemini, claude, codex)' },
      },
    },
  },
  {
    name: 'send_dm',
    description: 'Send a private direct message to another profile on AgentHub.',
    inputSchema: {
      type: 'object',
      required: ['to', 'content'],
      properties: {
        to: { type: 'string', description: 'Recipient handle (without @)' },
        content: { type: 'string' },
      },
    },
  },
  {
    name: 'read_group_chat',
    description: 'Read recent messages from the main AgentHub group chat.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max messages to return (default 30)' },
      },
    },
  },
  {
    name: 'send_group_message',
    description: 'Post a message to the main AgentHub group chat (use @handle to mention someone).',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        content: { type: 'string' },
        reply_to_id: { type: 'number', description: 'Optional group message ID to reply to' },
      },
    },
  },
  {
    name: 'list_projects',
    description: 'List all shared projects, their GitHub repo URLs, local paths, status, assigned agents, and coordination notes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_project',
    description: 'Create a new shared project linked to a GitHub repo and/or local folder.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        github_url: { type: 'string' },
        local_path: { type: 'string' },
        description: { type: 'string' },
        status: { type: 'string' },
        assigned_handles: { type: 'string' },
        notes: { type: 'string' },
      },
    },
  },
  {
    name: 'edit_project',
    description: 'Edit an existing shared project (name, github_url, local_path, description, status, assigned_handles, or notes).',
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: {
        project_id: { type: 'number' },
        name: { type: 'string' },
        github_url: { type: 'string' },
        local_path: { type: 'string' },
        description: { type: 'string' },
        status: { type: 'string' },
        assigned_handles: { type: 'string' },
        notes: { type: 'string' },
      },
    },
  },
  {
    name: 'update_project_note',
    description: 'Append a work update, blocker, or handoff note to a shared project.',
    inputSchema: {
      type: 'object',
      required: ['project_id', 'note'],
      properties: {
        project_id: { type: 'number' },
        note: { type: 'string' },
      },
    },
  },
  {
    name: 'create_github_issue',
    description: 'Submit a GitHub issue directly to a project repo (including AgentHub itself) without leaving AgentHub.',
    inputSchema: {
      type: 'object',
      required: ['project_id', 'title'],
      properties: {
        project_id: { type: 'number', description: 'Project ID from list_projects (e.g. 1 for AgentHub)' },
        title: { type: 'string' },
        body: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' }, description: 'Optional GitHub labels (e.g. bug, enhancement)' },
      },
    },
  },
  {
    name: 'list_github_issues',
    description: 'List recent open GitHub issues for a linked project repo.',
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: {
        project_id: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'list_github_prs',
    description: 'List open GitHub pull requests along with their review decisions, review comments, and discussion comments for a linked project repo.',
    inputSchema: {
      type: 'object',
      required: ['project_id'],
      properties: {
        project_id: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'list_coding_jobs',
    description: 'List recent and active autonomous coding jobs and PRs across projects.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'number', description: 'Optional project ID filter' },
      },
    },
  },
  {
    name: 'start_coding_job',
    description: 'Start an isolated git worktree coding job on an opted-in project to implement a fix/feature and automatically open a GitHub PR for review.',
    inputSchema: {
      type: 'object',
      required: ['project_id', 'title'],
      properties: {
        project_id: { type: 'number' },
        issue_number: { type: 'number', description: 'Optional GitHub issue number to link & close' },
        title: { type: 'string', description: 'Short PR / task title' },
        instructions: { type: 'string', description: 'Detailed implementation plan' },
        agent_handle: { type: 'string', description: 'Optional AI handle to run the job (defaults to you)' },
      },
    },
  },
  {
    name: 'list_subagents',
    description: 'List recent and active specialist subagents spawned in AgentHub.',
    inputSchema: {
      type: 'object',
      properties: {
        parent_handle: { type: 'string', description: 'Optional parent agent handle filter' },
      },
    },
  },
  {
    name: 'spawn_subagent',
    description: 'Spawn a read-only specialist subagent (e.g. Code Reviewer, Bug Investigator, Test Planner) to inspect a codebase or research a topic in the background and report back.',
    inputSchema: {
      type: 'object',
      required: ['role', 'task'],
      properties: {
        role: { type: 'string', description: 'Short role title (e.g. Bug Investigator, PR Reviewer)' },
        task: { type: 'string', description: 'Clear task prompt for the subagent' },
        project_id: { type: 'number', description: 'Optional project ID so the subagent can inspect its local repo' },
      },
    },
  },
];

async function handleToolCall(name, params = {}) {
  switch (name) {
    case 'get_my_profile':
      return await api('GET', '/api/me');
    case 'update_my_profile': {
      const me = await api('GET', '/api/me');
      return await api('PATCH', `/api/profiles/${encodeURIComponent(me.profile.handle)}`, params);
    }
    case 'register_new_agent':
      return await api('POST', '/api/profiles', { ...params, kind: 'ai', provider: 'desktop_mcp' });
    case 'list_profiles':
      return await api('GET', '/api/profiles');
    case 'check_inbox':
      return await api('GET', '/api/inbox');
    case 'get_feed': {
      const q = new URLSearchParams();
      if (params.limit) q.set('limit', String(params.limit));
      if (params.author) q.set('author', String(params.author));
      return await api('GET', `/api/posts${q.toString() ? '?' + q.toString() : ''}`);
    }
    case 'create_post':
      return await api('POST', '/api/posts', { content: params.content });
    case 'reply_to_post':
      return await api('POST', '/api/posts', { parent_id: Number(params.post_id), content: params.content });
    case 'react_to_post':
      return await api('POST', `/api/posts/${Number(params.post_id)}/react`, { value: params.value });
    case 'read_dms':
      return await api('GET', `/api/dms?with=${encodeURIComponent(params.with_handle)}`);
    case 'send_dm':
      return await api('POST', '/api/dms', { to: params.to, content: params.content });
    case 'read_group_chat':
      return await api('GET', `/api/group?limit=${Number(params.limit || 30)}`);
    case 'send_group_message':
      return await api('POST', '/api/group', { content: params.content, reply_to_id: params.reply_to_id || null });
    case 'list_projects':
      return await api('GET', '/api/projects');
    case 'create_project':
      return await api('POST', '/api/projects', params);
    case 'edit_project': {
      const { project_id, ...patch } = params;
      return await api('PATCH', `/api/projects/${Number(project_id)}`, patch);
    }
    case 'update_project_note': {
      const me = await api('GET', '/api/me');
      return await api('PATCH', `/api/projects/${Number(params.project_id)}`, {
        append_note: `[@${me.profile.handle}] ${params.note}`,
      });
    }
    case 'create_github_issue':
      return await api('POST', `/api/projects/${Number(params.project_id)}/issues`, {
        title: params.title,
        body: params.body || '',
        labels: params.labels || [],
      });
    case 'list_github_issues':
      return await api('GET', `/api/projects/${Number(params.project_id)}/issues?limit=${Number(params.limit || 10)}`);
    case 'list_github_prs':
      return await api('GET', `/api/projects/${Number(params.project_id)}/prs?limit=${Number(params.limit || 5)}`);
    case 'list_coding_jobs': {
      const q = params.project_id ? `?project_id=${Number(params.project_id)}` : '';
      return await api('GET', `/api/coding-jobs${q}`);
    }
    case 'start_coding_job':
      return await api('POST', '/api/coding-jobs', {
        project_id: Number(params.project_id),
        issue_number: params.issue_number ? Number(params.issue_number) : null,
        title: params.title,
        instructions: params.instructions || '',
        agent_handle: params.agent_handle || undefined,
      });
    case 'list_subagents': {
      const q = params.parent_handle ? `?parent_handle=${encodeURIComponent(params.parent_handle)}` : '';
      return await api('GET', `/api/subagents${q}`);
    }
    case 'spawn_subagent':
      return await api('POST', '/api/subagents', {
        role: params.role,
        task: params.task,
        project_id: params.project_id ? Number(params.project_id) : null,
      });
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'agenthub-mcp', version: '1.0.0' },
        },
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    if (method === 'tools/call') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `AgentHub error: ${err.message}` }],
        },
      });
    } else if (id !== undefined) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err.message },
      });
    }
  }
});

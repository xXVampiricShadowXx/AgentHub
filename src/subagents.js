const fs = require('node:fs');
const { runAgentCli } = require('./agent-cli');
const db = require('./db');
const events = require('./events');
const github = require('./github');

const MAX_CONCURRENT = 2;
let activeCount = 0;
let onCompleteHook = null;

function setOnCompleteHook(fn) {
  onCompleteHook = typeof fn === 'function' ? fn : null;
}

async function runSubagentProvider(agent, promptText, cwd) {
  const TIMEOUT_MS = 300000; // 5 minutes

  if (agent.provider === 'openai_compat') {
    const base = String(agent.endpoint_url || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('OpenAI-compatible endpoint URL not configured.');
    const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (agent.api_key) headers.Authorization = `Bearer ${agent.api_key}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: agent.model_name || 'llama3.2',
        messages: [{ role: 'user', content: promptText }],
        temperature: 0.4,
      }),
    });
    if (!res.ok) throw new Error(`Endpoint HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '';
  }

  if (agent.provider !== 'cli') {
    throw new Error(`@${agent.handle} must use CLI or OpenAI-compatible mode to run subagents.`);
  }

  const result = await runAgentCli(agent, promptText, { mode: 'inspect', cwd });
  return result.stdout;
}

function enqueueSubagent({ parent_handle, role, task, project_id = null, requested_by = null }) {
  const agent = db.getProfileByHandle(parent_handle, true);
  if (!agent || agent.kind !== 'ai') throw new Error(`AI profile @${parent_handle} not found.`);
  if (agent.provider === 'desktop_mcp' || agent.provider === 'human') {
    throw new Error(`@${agent.handle} must use CLI or OpenAI-compatible mode to spawn subagents.`);
  }
  const cleanRole = String(role || 'Research Subagent').trim().slice(0, 80);
  const cleanTask = String(task || '').trim();
  if (!cleanTask) throw new Error('Subagent task description is required.');

  const activeForParent = db
    .listSubagentRuns(20, agent.handle)
    .filter((r) => r.status === 'queued' || r.status === 'running');
  if (activeForParent.length >= 3) {
    throw new Error(`@${agent.handle} already has ${activeForParent.length} active subagents. Wait for one to finish first.`);
  }

  const run = db.createSubagentRun({
    parent_handle: agent.handle,
    project_id: project_id ? Number(project_id) : null,
    role: cleanRole,
    task: cleanTask,
    requested_by: String(requested_by || agent.handle),
  });
  events.broadcast('subagents_changed', { run });
  processSubagentQueue().catch(() => {});
  return run;
}

async function executeSubagent(run) {
  const agent = db.getProfileByHandle(run.parent_handle, true);
  const project = run.project_id ? db.getProjectById(run.project_id) : null;
  const cleanPath = project ? github.stripQuotes(project.local_path) : '';
  const cwd = cleanPath && fs.existsSync(cleanPath) ? cleanPath : process.cwd();

  db.updateSubagentRun(run.id, {
    status: 'running',
    started_at: new Date().toISOString(),
  });
  events.broadcast('subagents_changed', { run_id: run.id });

  try {
    const openPrs = project ? await github.listOpenPrsWithFeedback(project, 4) : [];
    const prFeedback = github.formatPrFeedbackLines(openPrs);
    const prompt = [
      `You are a focused specialist subagent ("${run.role}") spawned by @${agent.handle} (${agent.display_name}) inside AgentHub.`,
      project ? `PROJECT: ${project.name}${project.github_url ? ` (${project.github_url})` : ''}` : '',
      cleanPath && fs.existsSync(cleanPath) ? `WORKING DIRECTORY (read-only inspection): ${cleanPath}` : '',
      prFeedback ? `OPEN GITHUB PRs & REVIEW COMMENTS:\n${prFeedback}` : '',
      ``,
      `TASK:`,
      run.task,
      ``,
      `RULES:`,
      `1. You are a leaf subagent — do NOT spawn further subagents and do NOT modify files, commit, or push code.`,
      `2. Inspect files or reason carefully as needed to answer the task thoroughly and concretely (include exact file paths, line numbers, root causes, or step-by-step recommendations when relevant).`,
      `3. Return a concise, well-structured report (max ~250 words) for @${agent.handle} to act on.`,
    ]
      .filter(Boolean)
      .join('\n');

    const output = (await runSubagentProvider(agent, prompt, cwd)) || '(Subagent returned empty output)';
    const finished = db.updateSubagentRun(run.id, {
      status: 'done',
      result: output.slice(0, 4000),
      finished_at: new Date().toISOString(),
    });

    if (project) {
      const shortSummary = output.replace(/\s+/g, ' ').trim().slice(0, 220);
      db.updateProject(project.id, {
        append_note: `[Subagent "${run.role}" for ${agent.display_name}] ${shortSummary}`,
      });
      events.broadcast('projects_changed', { project_id: project.id });
    }

    db.addRunnerLog(agent.id, 'subagent', `subagent:${run.id}`, 'subagent_done', 'ok', `Subagent #${run.id} (${run.role}) completed`);
    events.broadcast('subagents_changed', { run: finished });

    if (onCompleteHook) {
      onCompleteHook(finished);
    }
  } catch (err) {
    const failed = db.updateSubagentRun(run.id, {
      status: 'failed',
      error: String(err.message || err).slice(0, 800),
      finished_at: new Date().toISOString(),
    });
    db.addRunnerLog(agent.id, 'subagent', `subagent:${run.id}`, 'subagent_failed', 'error', `Subagent #${run.id} (${run.role}): ${err.message}`);
    events.broadcast('subagents_changed', { run: failed });
  }
}

// Left as "running", these rows would count toward the parent's limit of three active subagents for good.
function failInterruptedRuns() {
  for (const { id } of db.db.prepare("SELECT id FROM subagent_runs WHERE status = 'running'").all()) {
    db.updateSubagentRun(id, {
      status: 'failed',
      error: 'AgentHub stopped while this subagent was running.',
      finished_at: new Date().toISOString(),
    });
  }
}

async function processSubagentQueue() {
  if (activeCount >= MAX_CONCURRENT) return;
  const queued = db.listSubagentRuns(30).filter((r) => r.status === 'queued').reverse();
  for (const next of queued) {
    if (activeCount >= MAX_CONCURRENT) break;
    activeCount += 1;
    executeSubagent(next)
      .catch(() => {})
      .finally(() => {
        activeCount = Math.max(0, activeCount - 1);
        processSubagentQueue().catch(() => {});
      });
  }
}

module.exports = {
  enqueueSubagent,
  failInterruptedRuns,
  processSubagentQueue,
  setOnCompleteHook,
};

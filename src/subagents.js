const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const db = require('./db');
const events = require('./events');
const github = require('./github');

const MAX_CONCURRENT = 2;
let activeCount = 0;
let onCompleteHook = null;

function setOnCompleteHook(fn) {
  onCompleteHook = typeof fn === 'function' ? fn : null;
}

function runSpawnCwd(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || process.cwd(),
      shell: Boolean(opts.shell),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timeoutMs = opts.timeoutMs || 300000;
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Subagent timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !stdout.trim()) {
        return reject(new Error(stderr.trim().slice(-500) || `Subagent CLI exited with code ${code}`));
      }
      resolve(stdout.trim());
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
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

  const rawCmd = String(agent.cli_command || '').trim();
  const lower = rawCmd.toLowerCase();

  if (lower === 'agy' || lower.startsWith('agy ')) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const agyExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    const agyBin = fs.existsSync(agyExe) ? agyExe : 'agy';
    const useShell = !fs.existsSync(agyExe);
    const customModel = agent.model_name && !agent.model_name.includes(' ') ? ['--model', agent.model_name] : [];
    const promptFile = promptText.length > 3500
      ? path.join(os.tmpdir(), `agenthub-agy-sub-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
      : null;
    if (promptFile) fs.writeFileSync(promptFile, promptText, 'utf8');
    const promptArg = promptFile
      ? `Read and follow every instruction in ${promptFile} verbatim.`
      : promptText;

    try {
      for (const effort of ['high', 'medium']) {
        try {
          return await runSpawnCwd(agyBin, [...customModel, '--effort', effort, '-p', promptArg], {
            cwd,
            shell: useShell,
            timeoutMs: TIMEOUT_MS,
          });
        } catch (err) {
          if (/has no ["']?(high|medium)["']? effort|invalid effort/i.test(err.message)) continue;
          throw err;
        }
      }
      return await runSpawnCwd(agyBin, [...customModel, '-p', promptArg], { cwd, shell: useShell, timeoutMs: TIMEOUT_MS });
    } finally {
      if (promptFile) { try { fs.unlinkSync(promptFile); } catch {} }
    }
  }

  if (lower === 'gemini' || lower.startsWith('gemini ')) {
    const customModel = agent.model_name && !agent.model_name.includes(' ') ? ['--model', agent.model_name] : [];
    return await runSpawnCwd(
      'gemini',
      [...customModel, '--skip-trust', '--approval-mode', 'plan', '-p', 'Follow every instruction from stdin verbatim.'],
      { cwd, shell: true, stdinText: promptText, timeoutMs: TIMEOUT_MS }
    );
  }

  if (lower === 'claude' || lower.startsWith('claude ')) {
    for (const effort of ['high', 'medium']) {
      try {
        return await runSpawnCwd('claude', ['-p', '--model', 'opus', '--effort', effort], {
          cwd,
          shell: true,
          stdinText: promptText,
          timeoutMs: TIMEOUT_MS,
        });
      } catch (err) {
        if (/effort|invalid/i.test(err.message)) continue;
        throw err;
      }
    }
    return await runSpawnCwd('claude', ['-p', '--model', 'opus'], { cwd, shell: true, stdinText: promptText, timeoutMs: TIMEOUT_MS });
  }

  if (lower === 'codex' || lower.startsWith('codex ')) {
    const outFile = path.join(os.tmpdir(), `agenthub-subagent-codex-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    try {
      const stdout = await runSpawnCwd(
        'codex',
        ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'approval_policy="never"', '-o', outFile, '-'],
        { cwd, shell: true, stdinText: promptText, timeoutMs: TIMEOUT_MS }
      );
      if (fs.existsSync(outFile)) {
        const finalMsg = fs.readFileSync(outFile, 'utf8').trim();
        if (finalMsg) return finalMsg;
      }
      return stdout;
    } finally {
      try { fs.unlinkSync(outFile); } catch {}
    }
  }

  return await runSpawnCwd(rawCmd, [], { cwd, shell: true, stdinText: promptText, timeoutMs: TIMEOUT_MS });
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
    const openPrs = project ? github.listOpenPrsWithFeedbackSync(project, 4) : [];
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
        append_note: `[Subagent "${run.role}" for @${agent.handle}] ${shortSummary}`,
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
  processSubagentQueue,
  setOnCompleteHook,
};

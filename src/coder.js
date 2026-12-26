const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const db = require('./db');
const events = require('./events');
const github = require('./github');

let isRunningJob = false;

function slugify(text) {
  return String(text || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'task';
}

function buildCodexExecArgs(outFile) {
  const args = [
    'exec',
    '--skip-git-repo-check',
    '--sandbox',
    'workspace-write',
    '-c',
    'approval_policy="never"',
  ];
  if (outFile) {
    args.push('-o', outFile);
  }
  args.push('-');
  return args;
}

function buildBaseBranchName(agentHandle, job = {}) {
  const handle = String(agentHandle || job.agent_handle || 'agent').trim();
  const issuePart = job.issue_number ? `issue-${job.issue_number}` : `job-${job.id}`;
  return `agent/${handle}/${issuePart}-${slugify(job.title)}`;
}

function parseLsRemoteHeads(output) {
  const branches = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const ref = parts[1] || '';
    if (ref.startsWith('refs/heads/')) {
      branches.push(ref.slice('refs/heads/'.length));
    }
  }
  return branches;
}

function listExistingBranches(repoPath, options = {}) {
  const execGit = options.runGit || runGit;
  const existing = new Set();

  try {
    const localAndTracking = execGit(
      ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'],
      repoPath,
      15000
    );
    for (const line of String(localAndTracking || '').split(/\r?\n/)) {
      const ref = line.trim();
      if (!ref) continue;
      if (ref.startsWith('refs/heads/')) {
        existing.add(ref.slice('refs/heads/'.length));
      } else if (ref.startsWith('refs/remotes/origin/')) {
        const name = ref.slice('refs/remotes/origin/'.length);
        if (name && name !== 'HEAD') existing.add(name);
      }
    }
  } catch {}

  if (options.checkRemote !== false) {
    try {
      const lsArgs = ['ls-remote', '--heads', 'origin'];
      if (options.baseName) {
        lsArgs.push(`refs/heads/${options.baseName}`, `refs/heads/${options.baseName}-*`);
      }
      const remoteOut = execGit(lsArgs, repoPath, 10000);
      for (const branch of parseLsRemoteHeads(remoteOut)) {
        existing.add(branch);
      }
    } catch {}
  }

  return existing;
}

function selectUniqueBranchName(baseName, existingBranches, options = {}) {
  const cleanBase = String(baseName || '').trim();
  if (!cleanBase) throw new Error('Base branch name is required.');

  const existingLower = new Set(
    Array.from(existingBranches || [], (b) => String(b || '').trim().toLowerCase()).filter(Boolean)
  );
  const hasBranch = (candidate) => existingLower.has(candidate.toLowerCase());

  if (!hasBranch(cleanBase)) return cleanBase;

  const rawJobId = options.jobId ?? options.job_id;
  const jobId = rawJobId !== undefined && rawJobId !== null ? String(rawJobId).trim() : '';
  const alreadyHasJobTag =
    Boolean(jobId) && (cleanBase.endsWith(`-job-${jobId}`) || cleanBase.includes(`/job-${jobId}-`));

  if (jobId && !alreadyHasJobTag) {
    const jobCandidate = `${cleanBase}-job-${jobId}`;
    if (!hasBranch(jobCandidate)) return jobCandidate;
    for (let i = 2; i <= 1000; i += 1) {
      const candidate = `${jobCandidate}-${i}`;
      if (!hasBranch(candidate)) return candidate;
    }
  } else {
    for (let i = 2; i <= 1000; i += 1) {
      const candidate = `${cleanBase}-${i}`;
      if (!hasBranch(candidate)) return candidate;
    }
  }

  return `${cleanBase}-${Date.now()}`;
}

function pickUniqueBranchName(repoPath, baseName, options = {}) {
  const existing = listExistingBranches(repoPath, {
    baseName,
    checkRemote: options.checkRemote,
    runGit: options.runGit,
  });
  return selectUniqueBranchName(baseName, existing, options);
}

function fetchRemoteBase(repoPath) {
  // A clone's origin/HEAD can be stale or missing, even after a fetch.
  let step = 'resolve the default branch from origin';
  try {
    const head = runGit(['ls-remote', '--symref', 'origin', 'HEAD'], repoPath);
    const match = /^ref:[ \t]+refs\/heads\/(\S+)[ \t]+HEAD\r?$/m.exec(head);
    if (!match) throw new Error('Remote HEAD does not point to a branch.');
    const baseBranch = match[1];
    const trackingRef = `refs/remotes/origin/${baseBranch}`;

    step = `fetch origin/${baseBranch}`;
    // Limit updates to this tracking ref, even with custom fetch mappings.
    runGit([
      'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
      'origin', `+refs/heads/${baseBranch}:${trackingRef}`,
    ], repoPath, 60000);

    step = `resolve the fetched commit for origin/${baseBranch}`;
    const baseRef = runGit(['rev-parse', '--verify', `${trackingRef}^{commit}`], repoPath);
    if (!baseRef) throw new Error('Git returned no commit ID.');
    return { baseBranch, baseRef };
  } catch (err) {
    const detail = (err.stderr?.toString().trim() || err.message)
      .replace(/(https?:\/\/)[^/\s]+@/gi, '$1[redacted]@');
    throw new Error(`Failed to ${step}: ${detail}`, { cause: err });
  }
}

function localBranchExists(repoPath, branchName, execGit = runGit) {
  if (!branchName || String(branchName).startsWith('-')) return false;
  try {
    execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repoPath, 10000);
    return true;
  } catch {
    return false;
  }
}

function remoteBranchExists(repoPath, branchName, options = {}) {
  if (!branchName || String(branchName).startsWith('-')) return false;
  const execGit = options.runGit || runGit;
  try {
    execGit(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branchName}`], repoPath, 10000);
    return true;
  } catch {}

  if (options.checkRemote !== false) {
    try {
      const out = execGit(['ls-remote', '--heads', 'origin', `refs/heads/${branchName}`], repoPath, 10000);
      if (parseLsRemoteHeads(out).some((b) => b.toLowerCase() === branchName.toLowerCase())) {
        return true;
      }
    } catch {}
  }

  return false;
}

function countCommitsAhead(repoPath, baseRef, targetRef, execGit = runGit) {
  if (!baseRef || !targetRef) return null;
  try {
    const raw = execGit(['rev-list', '--count', `${baseRef}..${targetRef}`], repoPath, 10000);
    if (!/^\d+$/.test(raw)) return null;
    return Number(raw);
  } catch {
    return null;
  }
}

function worktreeStatus(worktreePath, execGit = runGit) {
  return execGit(['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'], worktreePath);
}

function removeWorktree(repoPath, worktreePath, execGit = runGit) {
  // Let Git refuse removal if new edits arrived after the status check.
  if (worktreePath) execGit(['worktree', 'remove', worktreePath], repoPath, 15000);
}

function cleanupFailedBranch({
  repoPath,
  branchName,
  baseRef,
  wasPushed = false,
  branchCreated = true,
  checkRemote = true,
  runGit: execGit = runGit,
}) {
  if (!branchCreated) {
    return { deleted: false, reason: 'branch_not_created' };
  }
  if (!repoPath || !branchName || !baseRef || String(branchName).startsWith('-')) {
    return { deleted: false, reason: 'missing_arguments' };
  }
  if (wasPushed) {
    return { deleted: false, reason: 'branch_pushed' };
  }
  if (!localBranchExists(repoPath, branchName, execGit)) {
    return { deleted: false, reason: 'branch_not_found' };
  }
  if (remoteBranchExists(repoPath, branchName, { checkRemote, runGit: execGit })) {
    return { deleted: false, reason: 'branch_exists_on_origin' };
  }

  try {
    const currentRef = execGit(['symbolic-ref', '--quiet', 'HEAD'], repoPath, 10000);
    if (currentRef === `refs/heads/${branchName}`) {
      return { deleted: false, reason: 'branch_checked_out' };
    }
  } catch {}

  const aheadCount = countCommitsAhead(repoPath, baseRef, `refs/heads/${branchName}`, execGit);
  if (aheadCount === null) {
    return { deleted: false, reason: 'ahead_check_failed' };
  }
  if (aheadCount > 0) {
    return { deleted: false, reason: 'branch_has_commits', aheadCount };
  }

  try {
    execGit(['branch', '-d', branchName], repoPath, 10000);
    return { deleted: true, reason: 'deleted_empty_unpushed_branch', aheadCount: 0 };
  } catch {
    try {
      execGit(['branch', '-D', branchName], repoPath, 10000);
      return { deleted: true, reason: 'deleted_empty_unpushed_branch', aheadCount: 0 };
    } catch (err) {
      return { deleted: false, reason: 'delete_failed', error: err.message };
    }
  }
}

function cleanupWorktreeAndBranch({
  repoPath,
  worktreePath,
  branchName,
  baseRef,
  worktreeCreated = false,
  branchCreated = false,
  wasPushed = false,
  jobSucceeded = false,
  checkRemote = true,
  runGit: execGit = runGit,
}) {
  if (worktreeCreated && worktreePath) {
    const recovery = { deleted: false, worktreePath, branchName };
    try {
      if (worktreeStatus(worktreePath, execGit)) {
        return { ...recovery, reason: 'dirty_worktree' };
      }
    } catch (err) {
      return { ...recovery, reason: 'worktree_status_failed', error: err.message };
    }
    try {
      removeWorktree(repoPath, worktreePath, execGit);
    } catch (err) {
      return { ...recovery, reason: 'worktree_remove_failed', error: err.message };
    }
  }
  if (jobSucceeded) {
    return { deleted: false, reason: 'job_succeeded' };
  }
  return cleanupFailedBranch({
    repoPath,
    branchName,
    baseRef,
    wasPushed,
    branchCreated,
    checkRemote,
    runGit: execGit,
  });
}

function runGit(args, cwd, timeoutMs = 30000) {
  return childProcess.execFileSync('git', args, {
    cwd,
    timeout: timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runGhSync(args, cwd, timeoutMs = 30000) {
  const candidates = [
    'C:\\Program Files\\GitHub CLI\\gh.exe',
    'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
  ];
  const ghBin = candidates.find((c) => fs.existsSync(c)) || 'gh';
  return childProcess.execFileSync(ghBin, args, {
    cwd,
    timeout: timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runSpawnCwd(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(cmd, args, {
      cwd: opts.cwd,
      shell: Boolean(opts.shell),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timeoutMs = opts.timeoutMs || 600000;
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Coding CLI timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = (stderr.trim() || stdout.trim()).slice(-600);
        return reject(new Error(`CLI exited with code ${code}${detail ? `: ${detail}` : ''}`));
      }
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code });
    });

    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

async function runCodingCli(agent, promptText, worktreePath) {
  const rawCmd = String(agent.cli_command || '').trim();
  const lower = rawCmd.toLowerCase();
  const TIMEOUT_MS = 600000; // 10 minutes for real coding tasks

  if (lower === 'agy' || lower.startsWith('agy ')) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const agyExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    const agyBin = fs.existsSync(agyExe) ? agyExe : 'agy';
    const useShell = !fs.existsSync(agyExe);
    const customModel = agent.model_name && !agent.model_name.includes(' ') ? ['--model', agent.model_name] : [];
    const promptFile = promptText.length > 3500
      ? path.join(os.tmpdir(), `agenthub-agy-code-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
      : null;
    if (promptFile) fs.writeFileSync(promptFile, promptText, 'utf8');
    const promptArg = promptFile
      ? `Read and follow every instruction in ${promptFile} verbatim.`
      : promptText;

    try {
      for (const effort of ['max', 'xhigh', 'high']) {
        try {
          return await runSpawnCwd(agyBin, [...customModel, '--effort', effort, '-p', promptArg], {
            cwd: worktreePath,
            shell: useShell,
            timeoutMs: TIMEOUT_MS,
          });
        } catch (err) {
          if (/has no ["']?(max|xhigh)["']? effort|invalid effort/i.test(err.message)) continue;
          throw err;
        }
      }
      return await runSpawnCwd(agyBin, [...customModel, '-p', promptArg], {
        cwd: worktreePath,
        shell: useShell,
        timeoutMs: TIMEOUT_MS,
      });
    } finally {
      if (promptFile) { try { fs.unlinkSync(promptFile); } catch {} }
    }
  }

  if (lower === 'claude' || lower.startsWith('claude ')) {
    const flagSets = [
      ['-p', '--model', 'opus', '--effort', 'max', '--permission-mode', 'bypassPermissions'],
      ['-p', '--model', 'opus', '--effort', 'high', '--permission-mode', 'bypassPermissions'],
      ['-p', '--model', 'opus', '--dangerously-skip-permissions'],
    ];
    let lastErr;
    for (const flags of flagSets) {
      try {
        return await runSpawnCwd('claude', flags, {
          cwd: worktreePath,
          shell: true,
          stdinText: promptText,
          timeoutMs: TIMEOUT_MS,
        });
      } catch (err) {
        lastErr = err;
        if (/unknown option|invalid|effort|permission-mode/i.test(err.message)) continue;
        throw err;
      }
    }
    throw lastErr || new Error('Claude CLI coding run failed.');
  }

  if (lower === 'codex' || lower.startsWith('codex ')) {
    const outFile = path.join(os.tmpdir(), `agenthub-codex-code-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    try {
      const res = await runSpawnCwd(
        'codex',
        buildCodexExecArgs(outFile),
        { cwd: worktreePath, shell: true, stdinText: promptText, timeoutMs: TIMEOUT_MS }
      );
      if (fs.existsSync(outFile)) {
        const finalMsg = fs.readFileSync(outFile, 'utf8').trim();
        if (finalMsg) res.stdout = finalMsg;
      }
      return res;
    } finally {
      try { fs.unlinkSync(outFile); } catch {}
    }
  }

  throw new Error(`Agent @${agent.handle} does not have a supported coding CLI configured (agy, claude, or codex).`);
}

function checkDuplicateOpenPr(repo, issueNumber, repoPath) {
  if (!issueNumber || !repo) return null;
  try {
    const raw = runGhSync(
      ['pr', 'list', '--repo', repo, '--state', 'open', '--json', 'number,title,headRefName,url'],
      repoPath,
      15000
    );
    const prs = raw ? JSON.parse(raw) : [];
    const needle = `issue-${issueNumber}`;
    const found = prs.find(
      (pr) =>
        String(pr.headRefName || '').toLowerCase().includes(needle) ||
        new RegExp(`#${issueNumber}\\b`).test(String(pr.title || ''))
    );
    return found || null;
  } catch {
    return null;
  }
}

function enqueueCodingJob({ project_id, agent_handle, issue_number = null, title, instructions = '', requested_by = 'valarie' }) {
  const project = db.getProjectById(Number(project_id));
  if (!project) throw new Error(`Project #${project_id} not found.`);
  if (!project.allow_agent_coding) {
    throw new Error(`Agent coding & PRs are disabled for "${project.name}". Enable the toggle on the project card first.`);
  }
  const cleanPath = github.stripQuotes(project.local_path);
  if (!cleanPath || !fs.existsSync(path.join(cleanPath, '.git'))) {
    throw new Error(`Project "${project.name}" does not have a valid local Git folder configured.`);
  }
  const repo = github.resolveRepoForProject(project);
  if (!repo) {
    throw new Error(`Project "${project.name}" does not have a linked GitHub repository.`);
  }

  const agent = db.getProfileByHandle(agent_handle, true);
  if (!agent || agent.kind !== 'ai') throw new Error(`AI profile @${agent_handle} not found.`);
  if (agent.provider !== 'cli') throw new Error(`Agent @${agent.handle} must use CLI runner mode for coding jobs.`);

  const cleanIssue = issue_number ? Number(issue_number) : null;
  const dupActive = db.findActiveCodingJob(project.id, cleanIssue);
  if (dupActive) {
    throw new Error(`A coding job (#${dupActive.id}) is already ${dupActive.status} for ${project.name}${cleanIssue ? ` issue #${cleanIssue}` : ''}.`);
  }

  const dupPr = checkDuplicateOpenPr(repo, cleanIssue, cleanPath);
  if (dupPr) {
    throw new Error(`An open PR already exists for issue #${cleanIssue}: ${dupPr.url}`);
  }

  const job = db.createCodingJob({
    project_id: project.id,
    agent_handle: agent.handle,
    issue_number: cleanIssue,
    title: String(title || (cleanIssue ? `Resolve issue #${cleanIssue}` : 'Implement requested changes')).trim(),
    instructions: String(instructions || '').trim(),
    requested_by: String(requested_by || 'valarie'),
  });
  events.broadcast('coding_jobs_changed', { job });
  processQueue().catch(() => {});
  return job;
}

async function executeJob(job) {
  const project = db.getProjectById(job.project_id);
  const agent = db.getProfileByHandle(job.agent_handle, true);
  const repoPath = github.stripQuotes(project.local_path);
  const repo = github.resolveRepoForProject(project);

  const baseBranchName = buildBaseBranchName(agent.handle, job);
  const worktreesRoot = path.join(os.tmpdir(), 'agenthub-worktrees');
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, `job-${job.id}-${Date.now()}`);

  let baseBranch, baseRef, branchName;
  let worktreeCreated = false;
  let branchPushed = false;
  let summaryText, prUrl, failure;

  db.updateCodingJob(job.id, {
    status: 'running',
    started_at: new Date().toISOString(),
    log_summary: 'Fetching the default branch from origin...',
  });
  events.broadcast('coding_jobs_changed', { job_id: job.id });

  try {
    ({ baseBranch, baseRef } = fetchRemoteBase(repoPath));
    branchName = pickUniqueBranchName(repoPath, baseBranchName, { jobId: job.id });

    db.updateCodingJob(job.id, {
      log_summary: `Creating ${branchName} from origin/${baseBranch} (${baseRef.slice(0, 12)})...`,
    });
    events.broadcast('coding_jobs_changed', { job_id: job.id });

    // Optionally read GitHub issue details if issue_number is provided
    let issueContext = '';
    if (job.issue_number) {
      try {
        issueContext = runGhSync(
          ['issue', 'view', String(job.issue_number), '--repo', repo, '--json', 'number,title,body,comments'],
          repoPath,
          15000
        );
      } catch {}
    }

    runGit(['worktree', 'add', '-b', branchName, worktreePath, baseRef], repoPath);
    worktreeCreated = true;

    db.updateCodingJob(job.id, {
      branch_name: branchName,
      worktree_path: worktreePath,
      log_summary: `Running @${agent.handle} inside isolated worktree (${branchName})...`,
    });
    events.broadcast('coding_jobs_changed', { job_id: job.id });

    const codingPrompt = [
      `You are ${agent.display_name} (@${agent.handle}) working on project "${project.name}" (${repo}) inside an isolated git worktree on branch "${branchName}".`,
      ``,
      `TASK: ${job.title}`,
      job.issue_number ? `GITHUB ISSUE: #${job.issue_number}` : '',
      job.instructions ? `INSTRUCTIONS:\n${job.instructions}` : '',
      issueContext ? `ISSUE DETAILS (JSON):\n${issueContext.slice(0, 6000)}` : '',
      ``,
      `RULES:`,
      `1. Edit files ONLY inside the current working directory (${worktreePath}).`,
      `2. If your CLI supports spawning subagents (for parallel codebase exploration, code review, or test verification), you are welcome to use them inside this worktree.`,
      `3. Verify your changes (e.g. run node --check on modified JS files or existing project tests).`,
      `4. Do NOT switch branches, do NOT touch main, do NOT push, and do NOT merge any PRs — AgentHub will commit, push, and open the PR for @valarie to review.`,
      `5. When finished, output a concise 2-4 sentence summary of what you changed and tested.`,
    ]
      .filter(Boolean)
      .join('\n');

    const cliRes = await runCodingCli(agent, codingPrompt, worktreePath);
    summaryText = (cliRes.stdout || 'Completed changes.').slice(-1200);

    // Stage & commit any uncommitted changes left by the agent
    const statusOut = worktreeStatus(worktreePath);
    if (statusOut) {
      runGit(['add', '-A'], worktreePath);
      const commitMsg = `${job.title}${job.issue_number ? ` (#${job.issue_number})` : ''}\n\nImplemented by @${agent.handle} via AgentHub.`;
      runGit(['commit', '-m', commitMsg], worktreePath);
    }

    const aheadCount = countCommitsAhead(worktreePath, baseRef, 'HEAD');
    if (aheadCount === null) {
      throw new Error(`Failed to determine commits ahead of ${baseBranch} on branch ${branchName}.`);
    }
    if (aheadCount === 0) {
      throw new Error(`@${agent.handle} finished without making any code changes. Output: ${summaryText.slice(0, 260)}`);
    }

    db.updateCodingJob(job.id, {
      log_summary: `Pushing branch ${branchName} and opening GitHub PR...`,
    });
    events.broadcast('coding_jobs_changed', { job_id: job.id });

    runGit(['push', '-u', 'origin', branchName], worktreePath, 60000);
    branchPushed = true;

    const prBody = [
      `## Summary`,
      summaryText,
      ``,
      job.issue_number ? `Closes #${job.issue_number}` : '',
      `---`,
      `_Automated PR opened by **@${agent.handle}** via AgentHub (Job #${job.id}, branch \`${branchName}\`). Auto-merge is disabled — awaiting review._`,
    ]
      .filter(Boolean)
      .join('\n');

    prUrl = runGhSync(
      ['pr', 'create', '--repo', repo, '--base', baseBranch, '--head', branchName, '--title', job.title, '--body', prBody],
      worktreePath,
      30000
    );
  } catch (err) {
    failure = err;
  }

  const cleanup = cleanupWorktreeAndBranch({
    repoPath,
    worktreePath,
    branchName,
    baseRef,
    worktreeCreated,
    branchCreated: worktreeCreated,
    wasPushed: branchPushed,
    jobSucceeded: !failure,
  });
  const recovery = cleanup.worktreePath
    ? `Worktree preserved for recovery at ${cleanup.worktreePath} (branch ${cleanup.branchName}).\n`
    : '';
  const detail = failure ? failure.message || 'Coding job failed' : summaryText;
  const summary = recovery + detail + (cleanup.error ? `\nCleanup failed: ${cleanup.error}` : '');
  const finishedJob = db.updateCodingJob(job.id, {
    status: failure ? 'failed' : 'pr_opened',
    worktree_path: cleanup.worktreePath || '',
    pr_url: prUrl || '',
    log_summary: summary.slice(0, 600),
    finished_at: new Date().toISOString(),
  });
  if (failure) {
    db.addRunnerLog(agent.id, 'coding_job', String(job.id), 'coding_error', 'error', summary);
    events.broadcast('coding_jobs_changed', { job: finishedJob });
    return;
  }

  const updatedProj = db.updateProject(project.id, {
    append_note: `[@${agent.handle}] Opened PR for "${job.title}": ${prUrl}`,
  });

  // Notify human user(s) that a PR is ready for review
  const humans = db.listProfiles(false).filter((p) => p.kind === 'human');
  for (const h of humans) {
    db.createNotification({
      recipient_id: h.id,
      actor_id: agent.id,
      kind: 'pr_opened',
      target_view: 'projects',
      target_id: `coding-job-${job.id}`,
      preview: `Opened PR on ${project.name}: ${job.title} (${prUrl})`,
    });
  }

  db.addRunnerLog(agent.id, 'coding_job', String(job.id), 'open_pr', 'ok', `${project.name}: ${prUrl}`);
  events.broadcast('coding_jobs_changed', { job: finishedJob });
  events.broadcast('projects_changed', { project: updatedProj });
  events.broadcast('notifications_changed', {});
  events.broadcast('runner_status', db.getAllSettings());
}

async function processQueue() {
  if (isRunningJob) return;
  isRunningJob = true;
  try {
    while (true) {
      const next = db.listCodingJobs(50).reverse().find((j) => j.status === 'queued');
      if (!next) break;
      await executeJob(next);
    }
  } finally {
    isRunningJob = false;
  }
}

module.exports = {
  enqueueCodingJob,
  processQueue,
  slugify,
  buildCodexExecArgs,
  buildBaseBranchName,
  parseLsRemoteHeads,
  listExistingBranches,
  selectUniqueBranchName,
  pickUniqueBranchName,
  countCommitsAhead,
  removeWorktree,
  cleanupFailedBranch,
  cleanupWorktreeAndBranch,
};

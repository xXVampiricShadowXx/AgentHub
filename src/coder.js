const { stripVTControlCharacters } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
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

const PR_REPORT_PREFIX = 'AGENTHUB_PR:';

function readPrReport({ finalMessage, stdout } = {}) {
  // Codex has a dedicated last-message file. In a CLI transcript, accept only a marked report.
  const final = finalMessage?.trim();
  const output = stripVTControlCharacters(final || stdout || '');
  const line = output.split(/\r?\n/).findLast((s) => s.trimStart().startsWith(PR_REPORT_PREFIX));
  if (!final && !line) return {};
  try {
    return JSON.parse(line ? line.trimStart().slice(PR_REPORT_PREFIX.length) : output) ?? {};
  } catch {
    return {};
  }
}

const LOCAL_LINK = /!?\[([^\]\n]+)\]\(\s*<?(?:file:|vscode:|[a-z]:[\\/]|~?[\\/])(?:[^()\n]|\([^()\n]*\))*\)/gi;
const LOCAL_PATH = /\b(?:file|vscode|[a-z]):[\\/]|\\\\|(?:~|\$HOME|agenthub-worktrees)[\\/]/i;
const UNIX_PATH = /(?:^|[\s`"'(<:=])\/(?:users|home|tmp|private|var|mnt|opt|root|etc|workspaces?)\//i;
const BROKEN_LINK = /\[[^\]\n]*$|\]\((?:[^()\n]|\([^()\n]*\))*$/m;
const NON_REPORT_LINE = /^\s*(?:#{1,6} |---|```|\*{3} |Closes #|OpenAI Codex |tokens used|diff --git |workdir:)|\0/im;

function cleanPrText(value) {
  // Bound individual items before parsing. Never clip a sentence or Markdown link.
  if (typeof value !== 'string' || value.length > 2000) return '';
  const text = stripVTControlCharacters(value).replace(/\r\n?/g, '\n').trim()
    .replace(LOCAL_LINK, '$1');
  if (LOCAL_PATH.test(text) || UNIX_PATH.test(text) || NON_REPORT_LINE.test(text)) return '';
  if (BROKEN_LINK.test(text) || (text.match(/`/g) || []).length % 2) return '';
  return text;
}

function prBullets(items, fallback) {
  const bullets = [];
  let length = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const text = cleanPrText(item);
    if (!text) continue;
    // Leave room for the remaining sections and arguments to gh on Windows.
    length += text.length + 3;
    if (length > 5000) {
      bullets.push('- Additional details omitted for length.');
      break;
    }
    bullets.push(`- ${text}`);
  }
  return bullets.join('\n') || `- ${fallback}`;
}

function buildPullRequestBody({ job, agentHandle, branchName, cliResult }) {
  const report = readPrReport(cliResult);
  const sections = [
    '## Summary',
    cleanPrText(report.summary) || cleanPrText(job.title) || 'No summary was provided.',
    '## Changes',
    prBullets(report.changes, 'See the Files changed tab for details.'),
    '## Verification',
    prBullets(report.verification, 'No verification results were reported.'),
  ];
  if (job.issue_number) sections.push(`Closes #${job.issue_number}`);
  sections.push(
    '---',
    `_Automated PR opened by **@${agentHandle}** via AgentHub (Job #${job.id}, branch \`${branchName}\`). Auto-merge is disabled — awaiting review._`
  );
  return sections.join('\n\n');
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

function removeWorktree(repoPath, worktreePath, execGit = runGit) {
  if (!worktreePath) return;
  try {
    execGit(['worktree', 'remove', '--force', worktreePath], repoPath, 15000);
  } catch {
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch {}
    try { execGit(['worktree', 'prune'], repoPath, 15000); } catch {}
  }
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
    removeWorktree(repoPath, worktreePath, execGit);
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
  return execFileSync('git', args, {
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
  return execFileSync(ghBin, args, {
    cwd,
    timeout: timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runSpawnCwd(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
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
      if (code !== 0 && !stdout.trim()) {
        return reject(new Error(stderr.trim().slice(-600) || `CLI exited with code ${code}`));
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
        res.finalMessage = fs.readFileSync(outFile, 'utf8').trim();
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

  let baseBranch = 'main';
  let baseRef = '';
  let branchName = baseBranchName;
  let worktreeCreated = false;
  let branchCreated = false;
  let branchPushed = false;
  let jobSucceeded = false;

  db.updateCodingJob(job.id, {
    status: 'running',
    branch_name: branchName,
    worktree_path: worktreePath,
    started_at: new Date().toISOString(),
    log_summary: `Preparing isolated git worktree...`,
  });
  events.broadcast('coding_jobs_changed', { job_id: job.id });

  try {
    const detectedBase = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
    baseBranch = detectedBase && detectedBase !== 'HEAD' ? detectedBase : 'main';
    baseRef = runGit(['rev-parse', 'HEAD'], repoPath);
    branchName = pickUniqueBranchName(repoPath, baseBranchName, { jobId: job.id });

    db.updateCodingJob(job.id, {
      branch_name: branchName,
      log_summary: `Creating isolated git worktree on branch ${branchName}...`,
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
    branchCreated = true;

    db.updateCodingJob(job.id, {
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
      `5. Finish with one line starting with ${PR_REPORT_PREFIX} followed by a JSON object for the PR.`,
      `Use "summary" (one sentence), "changes" (array of short descriptions) and "verification" (array of checks and results, including failures or what was not run).`,
      `Use repository-relative filenames only. Omit CLI logs, local paths, headings and issue-closing lines.`,
    ]
      .filter(Boolean)
      .join('\n');

    // The stdout tail is for local job diagnostics only. The PR uses the full report.
    const cliRes = await runCodingCli(agent, codingPrompt, worktreePath);
    const summaryText = (cliRes.stdout || 'Completed changes.').slice(-1200);

    // Stage & commit any uncommitted changes left by the agent
    const statusOut = runGit(['status', '--porcelain'], worktreePath);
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

    const prBody = buildPullRequestBody({ job, agentHandle: agent.handle, branchName, cliResult: cliRes });

    const prUrl = runGhSync(
      ['pr', 'create', '--repo', repo, '--base', baseBranch, '--head', branchName, '--title', job.title, '--body', prBody],
      worktreePath,
      30000
    );
    jobSucceeded = true;

    const finishedJob = db.updateCodingJob(job.id, {
      status: 'pr_opened',
      pr_url: prUrl,
      log_summary: summaryText.slice(0, 600),
      finished_at: new Date().toISOString(),
    });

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
  } catch (err) {
    const failedJob = db.updateCodingJob(job.id, {
      status: 'failed',
      log_summary: String(err.message || 'Coding job failed').slice(0, 600),
      finished_at: new Date().toISOString(),
    });
    db.addRunnerLog(agent.id, 'coding_job', String(job.id), 'coding_error', 'error', err.message);
    events.broadcast('coding_jobs_changed', { job: failedJob });
  } finally {
    cleanupWorktreeAndBranch({
      repoPath,
      worktreePath,
      branchName,
      baseRef,
      worktreeCreated,
      branchCreated,
      wasPushed: branchPushed,
      jobSucceeded,
    });
  }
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
  buildPullRequestBody,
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

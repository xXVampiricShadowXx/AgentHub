const { stripVTControlCharacters } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runAgentCli, buildCodexExecArgs } = require('./agent-cli');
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

const PR_REPORT_PREFIX = 'AGENTHUB_PR:';

function readPrReport({ stdout } = {}) {
  const output = stripVTControlCharacters(String(stdout || '')).trim();
  const line = output.split(/\r?\n/).findLast((text) => text.trimStart().startsWith(PR_REPORT_PREFIX));
  if (!line) return { summary: output };
  try {
    const report = JSON.parse(line.trimStart().slice(PR_REPORT_PREFIX.length));
    return report && typeof report === 'object' && !Array.isArray(report) ? report : {};
  } catch {
    return {};
  }
}

// Local links keep their useful label. A remaining local path rejects the
// whole item so ordinary words, Windows commands, and issue references survive.
const LOCAL_LINK = /!?\[([^\]\n]+)\]\(\s*<?(?:[a-z]:[\\/]|\\\\|file:|~[\\/]|\/(?:home|tmp|private|var|mnt|opt|root|etc|usr)\/)(?:[^()\n]|\([^()\n]*\))*\)/i;
const LOCAL_PATH = /\b[a-z]:[\\/]|\\\\\S|\bfile:\S|(?:^|[\s`"'(<:=])~[\\/]\S|(?:^|[\s`"'(<:=])\/(?:home|tmp|private|var|mnt|opt|root|etc|usr)\/\S/im;

function normalizePrText(value, limit = 1200) {
  if (typeof value !== 'string') return '';
  let text = stripVTControlCharacters(value).replace(/\r\n?/g, '\n').trim();
  // Discard a local link's target, not the useful repository-relative label.
  // An only-partially-parsed link discards the entire item instead of leaking it.
  const localLink = new RegExp(LOCAL_LINK.source, 'gi');
  text = text.replace(localLink, '$1').trim();
  if (!text || text.length > limit || LOCAL_PATH.test(text) || text.includes('\0')) return '';
  return text;
}

function isBalancedPrMarkdown(text) {
  let codeFence = null;
  for (const line of text.split('\n')) {
    const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (codeFence) {
      if (!fence || fence[2].trim()) continue;
      if (fence[1][0] !== codeFence.marker || fence[1].length < codeFence.length) return false;
      codeFence = null;
      continue;
    }
    if (fence) {
      codeFence = { marker: fence[1][0], length: fence[1].length };
      continue;
    }

    const brackets = [];
    let inInlineCode = false;
    let codeTicks = 0;
    let closedBracket = false;
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === '\\') { i += 1; continue; }
      const char = line[i];
      if (char === '`') {
        const length = line.slice(i).match(/^`+/)[0].length;
        if (!inInlineCode) { codeTicks = length; inInlineCode = true; }
        else if (codeTicks === length) { inInlineCode = false; codeTicks = 0; }
        i += length - 1;
        continue;
      }
      if (inInlineCode) continue;
      if (char === '(' && closedBracket) {
        // Span parentheses inside links but keep an incomplete link invalid.
        const close = closingParenthesis(line, i);
        if (close < 0) return false;
        i = close;
        closedBracket = false;
        continue;
      }
      closedBracket = false;
      if (char === '[') brackets.push({ image: line[i - 1] === '!' });
      if (char === ']') {
        if (!brackets.length) return false;
        brackets.pop();
        closedBracket = true;
      }
    }
    if (inInlineCode || brackets.length) return false;
  }
  return !codeFence;
}

function closingParenthesis(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '\\') { i += 1; continue; }
    if (text[i] === '(') depth += 1;
    if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

function prBullets(items, fallback) {
  const output = [];
  let length = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const text = normalizePrText(item);
    if (!text || !isBalancedPrMarkdown(text)) continue;
    const [firstLine, ...continuationLines] = text.split('\n');
    const rendered = [
      `- ${firstLine}`,
      ...continuationLines.map(line => line.trim() ? `  ${line}` : ''),
    ].join('\n');
    if (length + rendered.length > 5000) break;
    output.push(rendered);
    length += rendered.length + 1;
  }
  return output.join('\n') || `- ${fallback}`;
}

function buildPullRequestBody({ job, agentHandle, branchName, cliResult }) {
  const report = readPrReport(cliResult);
  const candidate = normalizePrText(report.summary);
  const summary = isBalancedPrMarkdown(candidate) && candidate
    ? candidate : normalizePrText(job.title) || 'No usable summary was returned by the agent.';
  const sections = [
    '## Summary', summary,
    '## Changes', prBullets(report.changes, 'See the Files changed tab for details.'),
    '## Verification', prBullets(report.verification, 'No verification results were reported.'),
    job.issue_number ? `Closes #${job.issue_number}` : '',
    '---',
    `_Automated PR opened by **@${agentHandle}** via AgentHub (Job #${job.id}, branch \`${branchName}\`). Auto-merge is disabled — awaiting review._`,
  ];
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

function fetchRemoteBase(repoPath) {
  // Resolve origin itself instead of trusting a stale or missing origin/HEAD.
  let step = 'resolve the default branch from origin';
  try {
    const head = runGit(['ls-remote', '--symref', 'origin', 'HEAD'], repoPath);
    const match = /^ref:[ \t]+refs\/heads\/(\S+)[ \t]+HEAD\r?$/m.exec(head);
    if (!match) throw new Error('Remote HEAD does not point to a branch.');
    const baseBranch = match[1];
    const trackingRef = `refs/remotes/origin/${baseBranch}`;

    step = `fetch origin/${baseBranch}`;
    // Update only this tracking ref. Do not alter HEAD, FETCH_HEAD, or any worktree.
    runGit([
      'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
      'origin', `+refs/heads/${baseBranch}:${trackingRef}`,
    ], repoPath, 60000);

    step = `resolve the fetched commit for origin/${baseBranch}`;
    const baseRef = runGit(['rev-parse', '--verify', `${trackingRef}^{commit}`], repoPath);
    if (!baseRef) throw new Error('Git returned no commit ID.');
    return { baseBranch, baseRef };
  } catch (err) {
    const detail = String(err.stderr?.toString().trim() || err.message)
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
  // Never discard edits: Git also rechecks for changes made after our status call.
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

function runCodingCli(agent, promptText, worktreePath) {
  return runAgentCli(agent, promptText, { mode: 'code', cwd: worktreePath });
}

// Anyone can open or comment on an issue in a public repo, and the agent that reads it runs with permission checks
// off. Pass on only what people with access to the repo wrote.
function trustedIssueText(issue, comments) {
  const trusted = (item) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(item.author_association);
  const { title, body } = issue;
  return JSON.stringify({
    ...(trusted(issue) ? { title, body } : { note: 'Opened by someone without access to this repo, so its text is left out.' }),
    comments: comments.filter(trusted).map((comment) => ({ author: comment.user?.login, body: comment.body })),
  });
}

function checkDuplicateOpenPr(repo, issueNumber, repoPath, execGh = runGhSync) {
  if (!issueNumber || !repo) return null;
  try {
    const raw = execGh(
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

function createCheckedJob({ project_id, agent_handle, issue_number = null, title, instructions = '', requested_by = 'valarie' }, options = {}) {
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

  const dupPr = checkDuplicateOpenPr(repo, cleanIssue, cleanPath, options.runGhSync);
  if (dupPr) {
    throw new Error(`An open PR already exists for issue #${cleanIssue}: ${dupPr.url}`);
  }

  return db.createCodingJob({
    project_id: project.id,
    agent_handle: agent.handle,
    issue_number: cleanIssue,
    title: String(title || (cleanIssue ? `Resolve issue #${cleanIssue}` : 'Implement requested changes')).trim(),
    instructions: String(instructions || '').trim(),
    requested_by: String(requested_by || 'valarie'),
  });
}

function enqueueCodingJob(data) {
  const job = createCheckedJob(data);
  events.broadcast('coding_jobs_changed', { job });
  processQueue().catch(() => {});
  return job;
}

// Local verification exercises the actual worktree, provider and commit code.
// Never expose a queued job to the separate publishing worker, even on restart.
async function runLocalCodingCheck(data, verify) {
  if (isRunningJob) throw new Error('A coding job is already running.');
  let job;
  db.db.exec('BEGIN IMMEDIATE');
  try {
    job = createCheckedJob({ ...data, issue_number: null });
    job = db.updateCodingJob(job.id, { status: 'running' });
    db.db.exec('COMMIT');
  } catch (err) {
    db.db.exec('ROLLBACK');
    throw err;
  }
  await executeJob(job, { localOnly: true, verify });
  return db.getCodingJobById(job.id);
}

async function executeJob(job, { localOnly = false, verify, dependencies = {} } = {}) {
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
  let failure;

  db.updateCodingJob(job.id, {
    status: 'running',
    branch_name: '',
    worktree_path: '',
    started_at: new Date().toISOString(),
    log_summary: localOnly ? 'Preparing isolated git worktree...' : 'Fetching the default branch from origin...',
  });
  events.broadcast('coding_jobs_changed', { job_id: job.id });

  try {
    if (localOnly) {
      // Local verification is intentionally independent of a GitHub remote.
      const detectedBase = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
      baseBranch = detectedBase && detectedBase !== 'HEAD' ? detectedBase : 'main';
      baseRef = runGit(['rev-parse', 'HEAD'], repoPath);
    } else {
      ({ baseBranch, baseRef } = fetchRemoteBase(repoPath));
    }
    branchName = pickUniqueBranchName(repoPath, baseBranchName, { jobId: job.id, checkRemote: !localOnly });

    db.updateCodingJob(job.id, {
      branch_name: branchName,
      log_summary: `Creating ${branchName} from ${localOnly ? baseBranch : `origin/${baseBranch}`} (${baseRef.slice(0, 12)})...`,
    });
    events.broadcast('coding_jobs_changed', { job_id: job.id });

    // Optionally read GitHub issue details if issue_number is provided
    let issueContext = '';
    if (job.issue_number) {
      try {
        const read = (route) => JSON.parse((dependencies.runGhSync || runGhSync)(['api', `repos/${repo}/issues/${job.issue_number}${route}`], repoPath, 15000));
        issueContext = trustedIssueText(read(''), read('/comments?per_page=100'));
      } catch {}
    }

    runGit(['worktree', 'add', '-b', branchName, worktreePath, baseRef], repoPath);
    worktreeCreated = true;
    branchCreated = true;

    db.updateCodingJob(job.id, {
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
      localOnly
        ? '4. This is a local check. Do not commit, switch branches, touch main, push, send messages or open/merge PRs. AgentHub will make a local commit only.'
        : '4. Do not switch branches, touch main, push, merge or enable auto-merge. AgentHub will commit, push, and open a PR for Valarie to review.',
      `5. When finished, output one line starting with ${PR_REPORT_PREFIX} followed by a JSON object. Use "summary" (2-4 sentences about the issue and implementation), "changes" (an array of short description strings), and "verification" (an array of short strings, each naming a check and its result, including failures or checks not run). Use repository-relative filenames only. Do not use headings, local links or paths, logs, recovery worktree details, or issue-closing lines in the JSON values.`,
    ]
      .filter(Boolean)
      .join('\n');

    const cliRes = await (dependencies.runCodingCli || runCodingCli)(agent, codingPrompt, worktreePath);
    const summaryText = (cliRes.stdout || cliRes.stderr || '').trim() || 'The CLI returned no summary.';
    if (localOnly && verify) await verify({ worktreePath, baseRef, branchName, summaryText });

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

    if (localOnly) {
      const sha = runGit(['rev-parse', 'HEAD'], worktreePath);
      const finished = db.updateCodingJob(job.id, {
        status: 'local_complete',
        log_summary: ('Local only ' + sha + '\n' + summaryText).slice(0, 600),
        finished_at: new Date().toISOString(),
      });
      db.addRunnerLog(agent.id, 'coding_job', String(job.id), 'local_complete', 'ok', project.name + ': ' + sha);
      events.broadcast('coding_jobs_changed', { job: finished });
      jobSucceeded = true;
      return;
    }

    db.updateCodingJob(job.id, {
      log_summary: `Pushing branch ${branchName} and opening GitHub PR...`,
    });
    events.broadcast('coding_jobs_changed', { job_id: job.id });

    runGit(['push', '-u', 'origin', branchName], worktreePath, 60000);
    branchPushed = true;

    const prBody = buildPullRequestBody({ job, agentHandle: agent.handle, branchName, cliResult: cliRes });
    const prUrl = (dependencies.runGhSync || runGhSync)(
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
      append_note: `[${agent.display_name}] Opened PR for "${job.title}": ${prUrl}`,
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
    failure = err;
  } finally {
    const cleanup = cleanupWorktreeAndBranch({
      repoPath,
      worktreePath,
      branchName,
      baseRef,
      worktreeCreated,
      branchCreated,
      wasPushed: branchPushed,
      jobSucceeded,
      checkRemote: !localOnly,
    });
    if (failure) {
      const noBranch = ['branch_not_created', 'branch_not_found', 'missing_arguments'];
      const recovery = cleanup.worktreePath
        ? `Worktree preserved for recovery at ${cleanup.worktreePath} (branch ${cleanup.branchName}).\n`
        : !cleanup.deleted && !noBranch.includes(cleanup.reason)
          ? `Branch ${branchName} preserved for recovery.\n`
          : '';
      const detail = String(failure.message || 'Coding job failed');
      const summary = recovery + detail + (cleanup.error ? `\nCleanup: ${cleanup.error}` : '');
      const failedJob = db.updateCodingJob(job.id, {
        status: 'failed',
        worktree_path: cleanup.worktreePath || '',
        log_summary: summary.slice(0, 600),
        finished_at: new Date().toISOString(),
      });
      db.addRunnerLog(agent.id, 'coding_job', String(job.id), 'coding_error', 'error', summary);
      events.broadcast('coding_jobs_changed', { job: failedJob });
    }
  }
}

// A job stops with the server that ran it. Left as "running", its row would block new jobs for that project for good.
function failInterruptedJobs() {
  for (const { id, worktree_path: folder } of db.db.prepare("SELECT id, worktree_path FROM coding_jobs WHERE status = 'running'").all()) {
    const edits = folder && fs.existsSync(folder) ? ` Its unfinished edits are still in ${folder}` : '';
    db.updateCodingJob(id, {
      status: 'failed',
      log_summary: `AgentHub stopped while this job was running.${edits}`,
      finished_at: new Date().toISOString(),
    });
  }
}

async function processQueue(dependencies = {}) {
  if (isRunningJob) return;
  isRunningJob = true;
  try {
    while (true) {
      const next = db.listCodingJobs(50).reverse().find((j) => j.status === 'queued');
      if (!next) break;
      await executeJob(next, { dependencies });
    }
  } finally {
    isRunningJob = false;
  }
}

module.exports = {
  enqueueCodingJob,
  createCheckedJob,
  runLocalCodingCheck,
  failInterruptedJobs,
  trustedIssueText,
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

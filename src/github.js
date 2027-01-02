const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

function stripQuotes(str) {
  return String(str || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

function parseOwnerRepo(raw) {
  const cleaned = stripQuotes(raw).replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!cleaned) return '';
  const ssh = cleaned.match(/^git@github\.com:([^/]+\/[^/]+)$/i);
  if (ssh) return ssh[1];
  const gh = cleaned.match(/github\.com\/([^/]+\/[^/]+)/i);
  if (gh) return gh[1];
  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(cleaned)) return cleaned;
  return '';
}

function detectRemoteOwnerRepo(localPath) {
  const cleanPath = stripQuotes(localPath);
  if (!cleanPath) return '';
  try {
    if (!fs.existsSync(path.join(cleanPath, '.git'))) return '';
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: cleanPath,
      timeout: 2000,
      encoding: 'utf8',
    }).trim();
    return parseOwnerRepo(remote);
  } catch {
    return '';
  }
}

function resolveRepoForProject(project) {
  if (!project) return '';
  return parseOwnerRepo(project.github_url) || detectRemoteOwnerRepo(project.local_path);
}

function findGhBinary() {
  const candidates = [
    'C:\\Program Files\\GitHub CLI\\gh.exe',
    'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'gh';
}

function runGh(args, cwd) {
  return new Promise((resolve, reject) => {
    const ghBin = findGhBinary();
    execFile(
      ghBin,
      args,
      {
        cwd: cwd || process.cwd(),
        timeout: 30000,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || stdout || err.message || '').trim();
          if (/not logged into any GitHub hosts|gh auth login/i.test(msg)) {
            return reject(new Error('GitHub CLI is not logged in. Run "gh auth login" once in PowerShell.'));
          }
          if (/ENOENT/i.test(msg)) {
            return reject(new Error('GitHub CLI (gh) was not found on this PC.'));
          }
          return reject(new Error(msg || 'GitHub CLI command failed.'));
        }
        resolve((stdout || '').trim());
      }
    );
  });
}

async function createGitHubIssue({ project, title, body, labels, actorHandle }) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('Issue title is required.');

  const repo = resolveRepoForProject(project);
  if (!repo) {
    throw new Error(
      `No GitHub repo linked to "${project?.name || 'this project'}". Click Edit on the project and add its GitHub Repo URL (e.g. owner/repo) or configure a git remote origin.`
    );
  }

  const footer = `\n\n---\n_Submitted from AgentHub by @${actorHandle || 'valarie'}_`;
  const fullBody = `${String(body || '').trim() || '(No description provided)'}${footer}`;

  const args = ['issue', 'create', '--repo', repo, '--title', cleanTitle, '--body', fullBody];
  const labelList = Array.isArray(labels)
    ? labels
    : String(labels || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  for (const lbl of labelList) {
    args.push('--label', lbl);
  }

  const cleanCwd = stripQuotes(project?.local_path);
  const cwd = cleanCwd && fs.existsSync(cleanCwd) ? cleanCwd : process.cwd();
  const url = await runGh(args, cwd);
  return { ok: true, repo, title: cleanTitle, url };
}

async function listGitHubIssues(project, limit = 10) {
  const repo = resolveRepoForProject(project);
  if (!repo) return { repo: '', issues: [] };
  const raw = await runGh(
    ['issue', 'list', '--repo', repo, '--limit', String(limit), '--json', 'number,title,state,url,labels,createdAt'],
    process.cwd()
  );
  return { repo, issues: raw ? JSON.parse(raw) : [] };
}

function findLocalCloneForRepo(repoName, nameWithOwner) {
  const home = os.homedir();
  const roots = [
    path.join(home, 'Documents', 'AgentSandbox', 'repos'),
    path.join(home, 'Documents', 'GitHub'),
    path.join(home, 'Documents', 'Gemini'),
    path.join(home, 'source', 'repos'),
    path.join(home, 'Projects'),
  ];
  const targetOwnerRepo = String(nameWithOwner || '').toLowerCase();
  const targetName = String(repoName || '').toLowerCase();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const direct = path.join(root, repoName);
    if (fs.existsSync(path.join(direct, '.git'))) return direct;
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(root, entry.name);
        if (!fs.existsSync(path.join(candidate, '.git'))) continue;
        const remote = detectRemoteOwnerRepo(candidate).toLowerCase();
        if (remote && remote === targetOwnerRepo) return candidate;
        if (entry.name.toLowerCase() === targetName) return candidate;
      }
    } catch {}
  }
  return '';
}

async function listUserRepos(limit = 50) {
  const raw = await runGh(
    ['repo', 'list', '--limit', String(limit), '--json', 'name,nameWithOwner,description,url,isPrivate,updatedAt'],
    process.cwd()
  );
  const repos = raw ? JSON.parse(raw) : [];
  return repos.map((r) => ({
    name: r.name,
    nameWithOwner: r.nameWithOwner,
    description: r.description || '',
    url: r.url || '',
    isPrivate: Boolean(r.isPrivate),
    local_path: findLocalCloneForRepo(r.name, r.nameWithOwner),
  }));
}

const prFeedbackCache = new Map();
const PR_FEEDBACK_MIN_FETCH = 5;
const PR_FEEDBACK_TTL_MS = 60_000;

function cachedPrsForLimit(cache, limit) {
  if (!cache) return null;
  if (!cache.complete && cache.prs.length < limit) return null;
  return cache.prs.slice(0, limit);
}

function clearPrFeedbackCache() {
  prFeedbackCache.clear();
}

async function listOpenPrsWithFeedback(project, limit = 5, requireFresh = false, { now = Date.now, gh = runGh } = {}) {
  const repo = resolveRepoForProject(project);
  if (!repo) return [];
  const requestedLimit = Math.max(1, Math.floor(Number(limit) || PR_FEEDBACK_MIN_FETCH));
  const fetchLimit = Math.max(requestedLimit, PR_FEEDBACK_MIN_FETCH);
  const cacheKey = repo;
  const cached = prFeedbackCache.get(cacheKey);
  if (cached && now() - cached.ts < PR_FEEDBACK_TTL_MS) {
    const cachedPrs = cachedPrsForLimit(cached, requestedLimit);
    if (cachedPrs) return cachedPrs;
  }

  try {
    const cleanPath = stripQuotes(project.local_path);
    const cwd = cleanPath && fs.existsSync(cleanPath) ? cleanPath : process.cwd();
    const raw = await gh(
      ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(fetchLimit), '--json', 'number,title,url,headRefName,reviewDecision,comments,reviews'],
      cwd
    );
    const prs = (raw ? JSON.parse(raw) : []).map((pr) => {
      const feedback = [];
      for (const r of (pr.reviews || []).slice(-4)) {
        const body = String(r.body || '').replace(/\s+/g, ' ').trim();
        if (!body && !r.state) continue;
        feedback.push({
          kind: 'review',
          state: r.state || '',
          author: r.author?.login || 'reviewer',
          body: body.slice(0, 260),
        });
      }
      for (const c of (pr.comments || []).slice(-4)) {
        const body = String(c.body || '').replace(/\s+/g, ' ').trim();
        if (!body) continue;
        feedback.push({
          kind: 'comment',
          state: '',
          author: c.author?.login || 'commenter',
          body: body.slice(0, 260),
        });
      }
      return {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        headRefName: pr.headRefName || '',
        reviewDecision: pr.reviewDecision || '',
        feedback: feedback.slice(-5),
      };
    });
    prFeedbackCache.set(cacheKey, { ts: now(), prs, complete: prs.length < fetchLimit });
    return prs.slice(0, requestedLimit);
  } catch (error) {
    if (requireFresh) throw error;
    return cached ? cached.prs.slice(0, requestedLimit) : [];
  }
}

function formatPrFeedbackLines(prs) {
  if (!prs || !prs.length) return '';
  return prs
    .map((pr) => {
      const head = `    - PR #${pr.number} [${pr.reviewDecision || 'OPEN'}] (${pr.headRefName}): ${pr.title}`;
      const fb = (pr.feedback || [])
        .map((f) => `      * ${f.kind}${f.state ? ` (${f.state})` : ''} by @${f.author}: ${f.body || '(no comment text)'}`)
        .join('\n');
      return fb ? `${head}\n${fb}` : head;
    })
    .join('\n');
}

const repoActivityCache = new Map();
let nextLoginProbe = 0;

async function getRepoActivity(project) {
  const repo = resolveRepoForProject(project);
  if (!repo) return null;
  const cached = repoActivityCache.get(repo);
  if (cached && Date.now() - cached.ts < (cached.unavailable ? 30000 : 120000)) return cached;
  // All projects use the same CLI login. A signed-out laptop needs only one
  // probe per interval, even with many private and public repositories.
  if (Date.now() < nextLoginProbe) {
    return { digest: '', issues: [], prs: [], ...cached, unavailable: true };
  }

  try {
    const issuesRaw = await runGh(
      ['issue', 'list', '--repo', repo, '--state', 'open', '--limit', '8', '--json', 'number,title,updatedAt']
    );
    const prs = await listOpenPrsWithFeedback(project, 5, true);
    const prDigest = prs.map((p) => `pr${p.number}:${p.reviewDecision}:${(p.feedback || []).length}:${(p.feedback || []).slice(-1)[0]?.body?.slice(0, 30) || ''}`).join('|');
    const issues = issuesRaw ? JSON.parse(issuesRaw) : [];
    const issueDigest = issues.map((i) => `i${i.number}:${i.updatedAt}`).join('|');
    const digest = `${repo}[${issueDigest}][${prDigest}]`;
    const activity = { ts: Date.now(), digest, issues, prs, unavailable: false };
    repoActivityCache.set(repo, activity);
    return activity;
  } catch (error) {
    if (/not logged in|gh auth login/i.test(error.message)) nextLoginProbe = Date.now() + 30000;
    const unavailable = { digest: '', issues: [], prs: [], ...cached, ts: Date.now(), unavailable: true };
    repoActivityCache.set(repo, unavailable);
    return unavailable;
  }
}

function formatIssueSummary(activity) {
  const issues = activity.issues.map(i => '#' + i.number + ' ' + String(i.title).replace(/\s+/g, ' ').slice(0, 120));
  if (activity.unavailable && !activity.digest) return 'GitHub issues and PRs unavailable. Do not assume there are none.';
  const prefix = activity.unavailable ? 'GitHub unavailable. Last known ' : 'GitHub ';
  return prefix + 'open issues (up to 8): ' + (issues.join(' | ') || 'none') +
    ' | Open PRs (up to 5): ' + activity.prs.length;
}

module.exports = {
  stripQuotes,
  parseOwnerRepo,
  resolveRepoForProject,
  createGitHubIssue,
  listGitHubIssues,
  listUserRepos,
  listOpenPrsWithFeedback,
  clearPrFeedbackCache,
  formatPrFeedbackLines,
  getRepoActivity,
  formatIssueSummary,
};

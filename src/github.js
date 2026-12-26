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
  return candidates.find((c) => fs.existsSync(c)) || 'gh';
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

const PR_FEEDBACK_CACHE_TTL_MS = 60000;
const REPO_ACTIVITY_CACHE_TTL_MS = 120000;

const prFeedbackCache = new Map();

function clearPrFeedbackCache() {
  prFeedbackCache.clear();
}

function listOpenPrsWithFeedbackSync(project, limit = 5, options = {}) {
  const repo = resolveRepoForProject(project);
  if (!repo) return [];
  const parsedLimit = Number(limit);
  const requestedLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : 5;
  const fetchLimit = Math.max(requestedLimit, 5);
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const execFn = options.execFileSync || options.execSync || execFileSync;

  const cached = prFeedbackCache.get(repo);
  const now = nowFn();
  if (cached && now - cached.ts < PR_FEEDBACK_CACHE_TTL_MS && cached.limit >= requestedLimit) {
    return cached.prs.slice(0, requestedLimit);
  }

  try {
    const cleanPath = stripQuotes(project.local_path);
    const cwd = cleanPath && fs.existsSync(cleanPath) ? cleanPath : process.cwd();
    const raw = String(
      execFn(
        options.ghBin || findGhBinary(),
        ['pr', 'list', '--repo', repo, '--state', 'open', '--limit', String(fetchLimit), '--json', 'number,title,url,headRefName,reviewDecision,comments,reviews'],
        { cwd, timeout: 6000, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      ) || ''
    ).trim();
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
    prFeedbackCache.set(repo, { ts: nowFn(), limit: fetchLimit, prs });
    return prs.slice(0, requestedLimit);
  } catch {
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

function clearRepoActivityCache() {
  repoActivityCache.clear();
}

function clearCaches() {
  clearPrFeedbackCache();
  clearRepoActivityCache();
}

function getRepoActivityDigestSync(project, options = {}) {
  const repo = resolveRepoForProject(project);
  if (!repo) return '';
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const execFn = options.execFileSync || options.execSync || execFileSync;

  const cached = repoActivityCache.get(repo);
  const now = nowFn();
  if (cached && now - cached.ts < REPO_ACTIVITY_CACHE_TTL_MS) return cached.digest;

  try {
    const cleanPath = stripQuotes(project.local_path);
    const cwd = cleanPath && fs.existsSync(cleanPath) ? cleanPath : process.cwd();
    const issuesRaw = String(
      execFn(
        options.ghBin || findGhBinary(),
        ['issue', 'list', '--repo', repo, '--state', 'open', '--limit', '8', '--json', 'number,updatedAt'],
        { cwd, timeout: 5000, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      ) || ''
    ).trim();
    const prs = listOpenPrsWithFeedbackSync(project, 5, options);
    const prDigest = prs.map((p) => `pr${p.number}:${p.reviewDecision}:${(p.feedback || []).length}:${(p.feedback || []).slice(-1)[0]?.body?.slice(0, 30) || ''}`).join('|');
    const issues = issuesRaw ? JSON.parse(issuesRaw) : [];
    const issueDigest = issues.map((i) => `i${i.number}:${i.updatedAt}`).join('|');
    const digest = `${repo}[${issueDigest}][${prDigest}]`;
    repoActivityCache.set(repo, { ts: nowFn(), digest });
    return digest;
  } catch {
    return cached ? cached.digest : '';
  }
}

module.exports = {
  PR_FEEDBACK_CACHE_TTL_MS,
  REPO_ACTIVITY_CACHE_TTL_MS,
  stripQuotes,
  parseOwnerRepo,
  resolveRepoForProject,
  findGhBinary,
  createGitHubIssue,
  listGitHubIssues,
  listUserRepos,
  listOpenPrsWithFeedbackSync,
  formatPrFeedbackLines,
  getRepoActivityDigestSync,
  clearPrFeedbackCache,
  clearRepoActivityCache,
  clearCaches,
};

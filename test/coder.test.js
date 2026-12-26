const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');
const { execFileSync } = childProcess;

const coder = require('../src/coder');
const db = require('../src/db');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-coder-test-'));
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });

  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.email', 'test@example.com'], repoPath);
  git(['config', 'user.name', 'AgentHub Test'], repoPath);

  fs.writeFileSync(path.join(repoPath, 'README.md'), '# test repo\n', 'utf8');
  git(['add', 'README.md'], repoPath);
  git(['commit', '-m', 'Initial commit'], repoPath);

  const baseRef = git(['rev-parse', 'HEAD'], repoPath);
  return {
    root,
    repoPath,
    baseRef,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function localBranchExists(repoPath, branchName) {
  try {
    git(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repoPath);
    return true;
  } catch {
    return false;
  }
}

test('buildCodexExecArgs uses supported non-interactive flags without --full-auto', () => {
  const outFile = path.join(os.tmpdir(), 'codex-last-message.txt');
  const args = coder.buildCodexExecArgs(outFile);

  assert.equal(args[0], 'exec');
  assert.ok(!args.includes('--full-auto'), 'must not include unsupported --full-auto flag');
  assert.ok(args.includes('--skip-git-repo-check'), 'must preserve --skip-git-repo-check');

  const sandboxIdx = args.indexOf('--sandbox');
  assert.notEqual(sandboxIdx, -1, 'must include --sandbox');
  assert.equal(args[sandboxIdx + 1], 'workspace-write');

  const configIdx = args.indexOf('-c');
  assert.notEqual(configIdx, -1, 'must include -c');
  assert.equal(args[configIdx + 1], 'approval_policy="never"');

  const outIdx = args.indexOf('-o');
  assert.notEqual(outIdx, -1, 'must include -o');
  assert.equal(args[outIdx + 1], outFile);

  assert.equal(args[args.length - 1], '-');
});

test('buildCodexExecArgs handles omitted output file cleanly', () => {
  const args = coder.buildCodexExecArgs();
  assert.ok(!args.includes('--full-auto'));
  assert.ok(!args.includes('-o'));
  assert.deepEqual(args, [
    'exec',
    '--skip-git-repo-check',
    '--sandbox',
    'workspace-write',
    '-c',
    'approval_policy="never"',
    '-',
  ]);
});

test('buildBaseBranchName formats issue and non-issue jobs consistently', () => {
  assert.equal(
    coder.buildBaseBranchName('codex', { id: 1, issue_number: 8, title: 'Fix Codex CLI flags' }),
    'agent/codex/issue-8-fix-codex-cli-flags'
  );
  assert.equal(
    coder.buildBaseBranchName('gemini', { id: 12, issue_number: null, title: 'Refactor helper' }),
    'agent/gemini/job-12-refactor-helper'
  );
});

test('selectUniqueBranchName picks fresh suffixes on collision', () => {
  const base = 'agent/codex/issue-8-fix-codex-cli-flags';

  assert.equal(coder.selectUniqueBranchName(base, [], { jobId: 2 }), base);
  assert.equal(
    coder.selectUniqueBranchName(base, [base], { jobId: 2 }),
    `${base}-job-2`
  );
  assert.equal(
    coder.selectUniqueBranchName(base, [base, `${base}-job-2`], { jobId: 2 }),
    `${base}-job-2-2`
  );
  assert.equal(
    coder.selectUniqueBranchName(base, [base, `${base}-2`]),
    `${base}-3`
  );
  assert.equal(
    coder.selectUniqueBranchName('agent/codex/job-5-cleanup', ['agent/codex/job-5-cleanup'], { jobId: 5 }),
    'agent/codex/job-5-cleanup-2'
  );
  assert.equal(
    coder.selectUniqueBranchName(base, [base.toUpperCase()], { jobId: 7 }),
    `${base}-job-7`
  );
});

test('pickUniqueBranchName avoids collisions with local, remote-tracking, and live origin branches', () => {
  const env = createTempRepo();
  try {
    const base = 'agent/codex/issue-8-fix-codex-flags';

    // Fresh repo: uses base name directly
    assert.equal(
      coder.pickUniqueBranchName(env.repoPath, base, { jobId: 1, checkRemote: false }),
      base
    );

    // Local branch collision
    git(['branch', base], env.repoPath);
    const second = coder.pickUniqueBranchName(env.repoPath, base, { jobId: 2, checkRemote: false });
    assert.equal(second, `${base}-job-2`);

    // Worktree creation with picked branch succeeds without collision
    const wtPath = path.join(env.root, 'wt-retry');
    git(['worktree', 'add', '-b', second, wtPath, env.baseRef], env.repoPath);
    assert.ok(fs.existsSync(wtPath));
    coder.removeWorktree(env.repoPath, wtPath);

    // Remote-tracking origin collision (even when no local branch of that name exists)
    const originOnlyBase = 'agent/codex/issue-9-origin-branch';
    git(['update-ref', `refs/remotes/origin/${originOnlyBase}`, env.baseRef], env.repoPath);
    assert.equal(
      coder.pickUniqueBranchName(env.repoPath, originOnlyBase, { jobId: 3, checkRemote: false }),
      `${originOnlyBase}-job-3`
    );

    // Live ls-remote origin collision (unfetched remote branch)
    const unfetchedBase = 'agent/codex/issue-10-live-remote';
    const pickedWithLiveRemote = coder.pickUniqueBranchName(env.repoPath, unfetchedBase, {
      jobId: 4,
      runGit(args, cwd) {
        if (args[0] === 'ls-remote') {
          return `${env.baseRef}\trefs/heads/${unfetchedBase}\n${env.baseRef}\trefs/heads/${unfetchedBase}-job-4`;
        }
        return git(args, cwd);
      },
    });
    assert.equal(pickedWithLiveRemote, `${unfetchedBase}-job-4-2`);

    // Tolerates ls-remote failure gracefully while still honoring local branches
    const pickedOffline = coder.pickUniqueBranchName(env.repoPath, base, {
      jobId: 5,
      runGit(args, cwd) {
        if (args[0] === 'ls-remote') {
          throw new Error('fatal: Could not read from remote repository.');
        }
        return git(args, cwd);
      },
    });
    assert.equal(pickedOffline, `${base}-job-5`);
  } finally {
    env.cleanup();
  }
});

test('cleanupWorktreeAndBranch removes a clean worktree and deletes its empty unpushed branch on failure', () => {
  const env = createTempRepo();
  try {
    const branchName = 'agent/codex/issue-8-empty-attempt';
    const worktreePath = path.join(env.root, 'wt-empty');

    git(['worktree', 'add', '-b', branchName, worktreePath, env.baseRef], env.repoPath);

    const result = coder.cleanupWorktreeAndBranch({
      repoPath: env.repoPath,
      worktreePath,
      branchName,
      baseRef: env.baseRef,
      worktreeCreated: true,
      branchCreated: true,
      wasPushed: false,
      jobSucceeded: false,
      checkRemote: false,
    });

    assert.equal(result.deleted, true);
    assert.equal(result.reason, 'deleted_empty_unpushed_branch');
    assert.equal(fs.existsSync(worktreePath), false, 'worktree directory should be removed');
    assert.equal(localBranchExists(env.repoPath, branchName), false, '0-commit unpushed branch should be deleted');
  } finally {
    env.cleanup();
  }
});

test('cleanupWorktreeAndBranch preserves failed branch with commits and retry picks fresh branch', () => {
  const env = createTempRepo();
  try {
    const baseBranchName = 'agent/codex/issue-8-with-commits';
    const worktreePath = path.join(env.root, 'wt-commits');

    git(['worktree', 'add', '-b', baseBranchName, worktreePath, env.baseRef], env.repoPath);
    fs.writeFileSync(path.join(worktreePath, 'fix.js'), 'module.exports = 42;\n', 'utf8');
    git(['add', 'fix.js'], worktreePath);
    git(['commit', '-m', 'Partial fix before push failed'], worktreePath);

    const result = coder.cleanupWorktreeAndBranch({
      repoPath: env.repoPath,
      worktreePath,
      branchName: baseBranchName,
      baseRef: env.baseRef,
      worktreeCreated: true,
      branchCreated: true,
      wasPushed: false,
      jobSucceeded: false,
      checkRemote: false,
    });

    assert.equal(result.deleted, false);
    assert.equal(result.reason, 'branch_has_commits');
    assert.equal(result.aheadCount, 1);
    assert.equal(fs.existsSync(worktreePath), false, 'worktree directory should still be cleaned up');
    assert.equal(localBranchExists(env.repoPath, baseBranchName), true, 'branch with commits must be preserved');
    assert.equal(
      coder.countCommitsAhead(env.repoPath, env.baseRef, `refs/heads/${baseBranchName}`),
      1
    );

    // Retry for the same issue picks a fresh branch name and creates a worktree cleanly without clobbering earlier work
    const retryBranch = coder.pickUniqueBranchName(env.repoPath, baseBranchName, {
      jobId: 9,
      checkRemote: false,
    });
    assert.equal(retryBranch, `${baseBranchName}-job-9`);

    const retryWorktree = path.join(env.root, 'wt-retry-after-preserve');
    git(['worktree', 'add', '-b', retryBranch, retryWorktree, env.baseRef], env.repoPath);
    assert.ok(fs.existsSync(retryWorktree));
    assert.equal(localBranchExists(env.repoPath, baseBranchName), true);

    coder.removeWorktree(env.repoPath, retryWorktree);
  } finally {
    env.cleanup();
  }
});

test('cleanupFailedBranch preserves pushed, origin-existing, pre-existing, succeeded, or unverifiable branches', () => {
  const env = createTempRepo();
  try {
    // 1. Pushed 0-commit branch must be preserved
    const pushedBranch = 'agent/codex/issue-8-pushed';
    git(['branch', pushedBranch, env.baseRef], env.repoPath);
    const pushedRes = coder.cleanupFailedBranch({
      repoPath: env.repoPath,
      branchName: pushedBranch,
      baseRef: env.baseRef,
      wasPushed: true,
      branchCreated: true,
      checkRemote: false,
    });
    assert.equal(pushedRes.deleted, false);
    assert.equal(pushedRes.reason, 'branch_pushed');
    assert.equal(localBranchExists(env.repoPath, pushedBranch), true);

    // 2. Branch present on origin tracking ref must be preserved even if wasPushed is false
    const onOriginBranch = 'agent/codex/issue-8-on-origin';
    git(['branch', onOriginBranch, env.baseRef], env.repoPath);
    git(['update-ref', `refs/remotes/origin/${onOriginBranch}`, env.baseRef], env.repoPath);
    const originRes = coder.cleanupFailedBranch({
      repoPath: env.repoPath,
      branchName: onOriginBranch,
      baseRef: env.baseRef,
      wasPushed: false,
      branchCreated: true,
      checkRemote: false,
    });
    assert.equal(originRes.deleted, false);
    assert.equal(originRes.reason, 'branch_exists_on_origin');
    assert.equal(localBranchExists(env.repoPath, onOriginBranch), true);

    // 3. Pre-existing branch when branchCreated is false must not be deleted
    const preExisting = 'agent/codex/issue-8-preexisting';
    git(['branch', preExisting, env.baseRef], env.repoPath);
    const preRes = coder.cleanupFailedBranch({
      repoPath: env.repoPath,
      branchName: preExisting,
      baseRef: env.baseRef,
      wasPushed: false,
      branchCreated: false,
      checkRemote: false,
    });
    assert.equal(preRes.deleted, false);
    assert.equal(preRes.reason, 'branch_not_created');
    assert.equal(localBranchExists(env.repoPath, preExisting), true);

    // 4. Successful job must preserve branch
    const okBranch = 'agent/codex/issue-8-succeeded';
    git(['branch', okBranch, env.baseRef], env.repoPath);
    const okRes = coder.cleanupWorktreeAndBranch({
      repoPath: env.repoPath,
      worktreePath: '',
      branchName: okBranch,
      baseRef: env.baseRef,
      worktreeCreated: false,
      branchCreated: true,
      wasPushed: false,
      jobSucceeded: true,
      checkRemote: false,
    });
    assert.equal(okRes.deleted, false);
    assert.equal(okRes.reason, 'job_succeeded');
    assert.equal(localBranchExists(env.repoPath, okBranch), true);

    // 5. Invalid baseRef must fail safe and preserve branch
    const badBaseRes = coder.cleanupFailedBranch({
      repoPath: env.repoPath,
      branchName: preExisting,
      baseRef: 'nonexistent-ref-12345',
      wasPushed: false,
      branchCreated: true,
      checkRemote: false,
    });
    assert.equal(badBaseRes.deleted, false);
    assert.equal(badBaseRes.reason, 'ahead_check_failed');
    assert.equal(localBranchExists(env.repoPath, preExisting), true);

    // 6. Branch reported on live origin via ls-remote must be preserved even without tracking ref
    const liveRemoteBranch = 'agent/codex/issue-8-live-origin';
    git(['branch', liveRemoteBranch, env.baseRef], env.repoPath);
    const liveOriginRes = coder.cleanupFailedBranch({
      repoPath: env.repoPath,
      branchName: liveRemoteBranch,
      baseRef: env.baseRef,
      wasPushed: false,
      branchCreated: true,
      checkRemote: true,
      runGit(args, cwd) {
        if (args[0] === 'ls-remote') {
          return `${env.baseRef}\trefs/heads/${liveRemoteBranch}`;
        }
        return git(args, cwd);
      },
    });
    assert.equal(liveOriginRes.deleted, false);
    assert.equal(liveOriginRes.reason, 'branch_exists_on_origin');
    assert.equal(localBranchExists(env.repoPath, liveRemoteBranch), true);
  } finally {
    env.cleanup();
  }
});

test('cleanupFailedBranch deletes 0-commit unpushed branch even if repo HEAD switched elsewhere', () => {
  const env = createTempRepo();
  try {
    // Advance main by one commit so baseRef is not an ancestor of an older branch
    fs.writeFileSync(path.join(env.repoPath, 'main-extra.txt'), 'extra\n', 'utf8');
    git(['add', 'main-extra.txt'], env.repoPath);
    git(['commit', '-m', 'Advance main'], env.repoPath);
    const baseAtMainTip = git(['rev-parse', 'HEAD'], env.repoPath);

    const tempBranch = 'agent/codex/issue-8-moved-head';
    git(['branch', tempBranch, baseAtMainTip], env.repoPath);

    // Switch repo HEAD back to initial commit (where tempBranch is not merged into HEAD)
    git(['checkout', '-b', 'older-branch', env.baseRef], env.repoPath);

    const res = coder.cleanupFailedBranch({
      repoPath: env.repoPath,
      branchName: tempBranch,
      baseRef: baseAtMainTip,
      wasPushed: false,
      branchCreated: true,
      checkRemote: false,
    });

    assert.equal(res.deleted, true);
    assert.equal(res.reason, 'deleted_empty_unpushed_branch');
    assert.equal(localBranchExists(env.repoPath, tempBranch), false);
  } finally {
    env.cleanup();
  }
});

test('parseLsRemoteHeads extracts only refs/heads branch names', () => {
  const sample = [
    'abc123\trefs/heads/main',
    'def456   refs/heads/agent/codex/issue-8-fix',
    '7890ab\trefs/tags/v1.0.0',
    '',
  ].join('\n');

  assert.deepEqual(coder.parseLsRemoteHeads(sample), [
    'main',
    'agent/codex/issue-8-fix',
  ]);
});

function commitFile(cwd, name, content) {
  fs.writeFileSync(path.join(cwd, name), content);
  git(['add', name], cwd);
  git(['commit', '-m', `Update ${name}`], cwd);
  return git(['rev-parse', 'HEAD'], cwd);
}

// Exercise the real queue and Git operations. Keep the CLI, job records, pushes
// and GitHub calls local to the test, including any worktree left for recovery.
function jobFixture(t) {
  const { root, repoPath: origin, cleanup } = createTempRepo();
  t.after(cleanup);
  const repoPath = path.join(root, 'checkout');
  git(['clone', '--no-hardlinks', origin, repoPath], root);
  git(['config', 'user.name', 'AgentHub Test'], repoPath);
  git(['config', 'user.email', 'test@example.com'], repoPath);
  t.mock.method(os, 'tmpdir', () => root);

  let job, runCli;
  const project = { id: 1, name: 'Demo', local_path: repoPath, github_url: 'owner/demo' };
  const agent = { id: 2, handle: 'codex', display_name: 'Codex', cli_command: 'codex' };
  const env = { repoPath, origin, worktrees: [], gitCalls: [], prs: [], logs: [] };
  t.mock.method(db, 'listCodingJobs', () => [job]);
  t.mock.method(db, 'getProjectById', () => project);
  t.mock.method(db, 'getProfileByHandle', () => agent);
  t.mock.method(db, 'updateCodingJob', (id, patch) => Object.assign(job, patch));
  t.mock.method(db, 'addRunnerLog', (...args) => env.logs.push(args.at(-1)));
  t.mock.method(db, 'updateProject', () => project);
  t.mock.method(db, 'listProfiles', () => []);
  t.mock.method(db, 'getAllSettings', () => ({}));

  t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
    if (command === 'git') {
      env.gitCalls.push(args);
      if (args[0] === 'push') return '';
      env.beforeGit?.(args);
      return execFileSync(command, args, options);
    }
    if (args[0] === 'issue') return '{}';
    assert.deepEqual(args.slice(0, 2), ['pr', 'create']);
    env.prs.push(args);
    return 'https://example.com/pull/1';
  });
  t.mock.method(childProcess, 'spawn', (command, args, { cwd }) => {
    env.worktrees.push(cwd);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { env.killed = true; },
    });
    const code = runCli(cwd);
    if (code !== null) {
      queueMicrotask(() => {
        child.stdout.write('CLI output');
        child.emit('close', code ?? 0);
      });
    }
    return child;
  });
  env.run = async (cli, id = 1) => {
    job = { id, project_id: 1, agent_handle: 'codex', issue_number: 10, title: 'Fix', status: 'queued' };
    runCli = cli;
    await coder.processQueue();
    return job;
  };
  return env;
}

test('a behind checkout uses the fetched default branch and pins the commit even when the ref moves', async (t) => {
  const env = jobFixture(t);
  const { repoPath, origin } = env;
  const oldHead = git(['rev-parse', 'HEAD'], repoPath);
  const fetched = commitFile(origin, 'remote.txt', 'new upstream work');
  const fetchHead = path.join(repoPath, '.git', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'unrelated fetch');
  const job = await env.run((cwd) => {
    assert.equal(git(['rev-parse', 'HEAD'], cwd), fetched);
    assert.equal(fs.readFileSync(path.join(cwd, 'remote.txt'), 'utf8'), 'new upstream work');
    const tip = commitFile(cwd, 'fix.js', 'fix');
    git(['update-ref', 'refs/remotes/origin/main', tip], repoPath);
  });

  assert.equal(job.status, 'pr_opened', job.log_summary);
  assert.equal(env.prs[0][env.prs[0].indexOf('--base') + 1], 'main');
  assert.equal(git(['rev-parse', `${job.branch_name}^`], repoPath), fetched);
  assert.equal(git(['rev-parse', 'HEAD'], repoPath), oldHead);
  assert.equal(git(['branch', '--show-current'], repoPath), 'main');
  assert.equal(git(['status', '--porcelain'], repoPath), '');
  assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'unrelated fetch');
  assert.equal(fs.existsSync(env.worktrees[0]), false);
  assert.equal(job.worktree_path, '');
});

test('a divergent dirty checkout and stale origin/HEAD do not affect the job or PR target', async (t) => {
  const env = jobFixture(t);
  const { repoPath, origin } = env;
  const local = commitFile(repoPath, 'private.txt', 'local commit');
  fs.writeFileSync(path.join(repoPath, 'README.md'), 'staged work');
  git(['add', 'README.md'], repoPath);
  fs.writeFileSync(path.join(repoPath, 'README.md'), 'unstaged work');
  fs.writeFileSync(path.join(repoPath, 'draft.txt'), 'untracked work');
  const index = git(['write-tree'], repoPath);
  git(['branch', '-m', 'release/current'], origin);
  const fetched = commitFile(origin, 'release.txt', 'upstream commit');

  const job = await env.run((cwd) => {
    assert.equal(fs.existsSync(path.join(cwd, 'private.txt')), false);
    fs.writeFileSync(path.join(cwd, 'fix.js'), 'agent work');
  });
  assert.equal(job.status, 'pr_opened', job.log_summary);
  assert.equal(env.prs[0][env.prs[0].indexOf('--base') + 1], 'release/current');
  assert.equal(git(['rev-parse', `${job.branch_name}^`], repoPath), fetched);
  assert.equal(git(['rev-parse', 'HEAD'], repoPath), local);
  assert.equal(git(['branch', '--show-current'], repoPath), 'main');
  assert.equal(git(['write-tree'], repoPath), index);
  assert.equal(fs.readFileSync(path.join(repoPath, 'README.md'), 'utf8'), 'unstaged work');
  assert.equal(fs.readFileSync(path.join(repoPath, 'draft.txt'), 'utf8'), 'untracked work');
});

test('fetch failure with a cached origin/main and unresolved remote HEAD both stop before creating a branch', async (t) => {
  const env = jobFixture(t);
  const { repoPath, origin } = env;
  const head = git(['rev-parse', 'HEAD'], repoPath);
  fs.writeFileSync(path.join(repoPath, 'draft.txt'), 'local work');
  env.beforeGit = (args) => {
    // The branch disappears after Git has advertised the remote default.
    if (args[0] === 'fetch') git(['update-ref', '-d', 'refs/heads/main'], origin);
  };
  const failed = await env.run(() => {});
  assert.equal(failed.status, 'failed');
  assert.match(failed.log_summary, /Failed to fetch origin\/main: .+/);
  assert.equal(failed.worktree_path, '');
  assert.equal(git(['rev-parse', 'origin/main'], repoPath), head);

  const missing = await env.run(() => {}, 2);
  assert.equal(missing.status, 'failed');
  assert.match(missing.log_summary, /Failed to resolve the default branch from origin/);
  assert.equal(env.gitCalls.some(([cmd]) => cmd === 'worktree' || cmd === 'push'), false);
  assert.equal(env.worktrees.length, 0);
  assert.equal(env.prs.length, 0);
  assert.equal(git(['branch', '--format=%(refname:short)'], repoPath), 'main');
  assert.equal(git(['rev-parse', 'HEAD'], repoPath), head);
  assert.equal(fs.readFileSync(path.join(repoPath, 'draft.txt'), 'utf8'), 'local work');
});

test('a fetched ref that cannot be resolved never falls back to local HEAD', async (t) => {
  const env = jobFixture(t);
  env.beforeGit = ([cmd]) => {
    if (cmd === 'rev-parse') git(['update-ref', '-d', 'refs/remotes/origin/main'], env.repoPath);
  };
  const job = await env.run(() => {});
  assert.equal(job.status, 'failed');
  assert.match(job.log_summary, /Failed to resolve the fetched commit for origin\/main/);
  assert.equal(env.worktrees.length, 0);
  assert.equal(job.worktree_path, '');
});

test('fetch errors identify the failed operation without logging credentials from the URL', async (t) => {
  const env = jobFixture(t);
  env.beforeGit = ([cmd]) => {
    if (cmd === 'fetch') throw new Error('Cannot access https://user:secret@example.com/demo.git');
  };
  const job = await env.run(() => {});
  assert.equal(job.status, 'failed');
  for (const message of [job.log_summary, env.logs.at(-1)]) {
    assert.match(message, /Failed to fetch origin\/main: Cannot access .*example\.com/);
    assert.doesNotMatch(message, /user:secret/);
  }
});

test('an empty job stays empty when the tracking branch moves and cleanup uses the pinned SHA', async (t) => {
  const env = jobFixture(t);
  const oldHead = git(['rev-parse', 'HEAD'], env.repoPath);
  commitFile(env.origin, 'remote.txt', 'new work');
  const job = await env.run(() => {
    git(['update-ref', 'refs/remotes/origin/main', oldHead], env.repoPath);
  });
  assert.equal(job.status, 'failed');
  assert.match(job.log_summary, /without making any code changes/);
  assert.equal(localBranchExists(env.repoPath, job.branch_name), false);
  assert.equal(fs.existsSync(env.worktrees[0]), false);
  assert.equal(job.worktree_path, '');
  assert.equal(env.gitCalls.some(([cmd]) => cmd === 'push'), false);
});

function assertRecovery(env, job) {
  assert.equal(job.status, 'failed');
  assert.equal(job.worktree_path, env.worktrees.at(-1));
  assert.equal(git(['branch', '--show-current'], job.worktree_path), job.branch_name);
  for (const message of [job.log_summary, env.logs.at(-1)]) {
    assert.match(message, /preserved for recovery/);
    assert.ok(message.includes(job.worktree_path));
    assert.ok(message.includes(job.branch_name));
  }
  assert.equal(env.gitCalls.some(([cmd]) => cmd === 'push'), false);
  assert.equal(env.prs.length, 0);
}

test('a CLI failure with stdout preserves staged and unstaged work, and a retry uses a fresh branch and base', async (t) => {
  const env = jobFixture(t);
  const failed = await env.run((cwd) => {
    fs.writeFileSync(path.join(cwd, 'README.md'), 'staged');
    git(['add', 'README.md'], cwd);
    fs.writeFileSync(path.join(cwd, 'README.md'), 'unstaged');
    return 1;
  });
  assertRecovery(env, failed);
  assert.match(failed.log_summary, /CLI exited with code 1/);
  const nextBase = commitFile(env.origin, 'next.txt', 'latest upstream');
  const retry = await env.run((cwd) => {
    fs.writeFileSync(path.join(cwd, 'fix.js'), 'retry work');
  }, 2);
  assert.equal(retry.status, 'pr_opened', retry.log_summary);
  assert.equal(retry.branch_name, `${failed.branch_name}-job-2`);
  assert.equal(git(['rev-parse', `${retry.branch_name}^`], env.repoPath), nextBase);
  assert.equal(git(['show', ':README.md'], failed.worktree_path), 'staged');
  assert.equal(fs.readFileSync(path.join(failed.worktree_path, 'README.md'), 'utf8'), 'unstaged');
  assert.equal(git(['branch', '--show-current'], failed.worktree_path), failed.branch_name);
});

test('timeout preserves untracked-only work even when status.showUntrackedFiles is disabled', async (t) => {
  const env = jobFixture(t);
  git(['config', 'status.showUntrackedFiles', 'no'], env.repoPath);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = env.run((cwd) => {
    fs.writeFileSync(path.join(cwd, 'uncommitted.txt'), 'recover me');
    return null; // Simulate a CLI that never exits.
  });
  t.mock.timers.tick(600000);
  const job = await pending;
  assert.equal(env.killed, true);
  assertRecovery(env, job);
  assert.match(job.log_summary, /timed out/);
  assert.equal(fs.readFileSync(path.join(job.worktree_path, 'uncommitted.txt'), 'utf8'), 'recover me');
});

test('a commit failure after git add keeps the staged files and the original failure message', async (t) => {
  const env = jobFixture(t);
  env.beforeGit = ([cmd]) => {
    if (cmd === 'commit') throw new Error('Commit rejected by hook');
  };
  const job = await env.run((cwd) => {
    fs.writeFileSync(path.join(cwd, 'partial.txt'), 'staged by AgentHub');
  });
  assertRecovery(env, job);
  assert.match(job.log_summary, /Commit rejected by hook/);
  assert.equal(git(['show', ':partial.txt'], job.worktree_path), 'staged by AgentHub');
});

test('cleanup preserves a worktree if status fails or edits arrive during removal', (t) => {
  const { root, repoPath, baseRef, cleanup } = createTempRepo();
  t.after(cleanup);
  const branchName = 'agent/codex/issue-10-race';
  const worktreePath = path.join(root, 'worktree');
  git(['worktree', 'add', '-b', branchName, worktreePath, baseRef], repoPath);
  const options = { repoPath, worktreePath, branchName, baseRef, worktreeCreated: true, branchCreated: true };
  const unknown = coder.cleanupWorktreeAndBranch({
    ...options,
    runGit() { throw new Error('status unavailable'); },
  });
  assert.equal(unknown.reason, 'worktree_status_failed');
  assert.equal(unknown.worktreePath, worktreePath);

  const file = path.join(worktreePath, 'late.txt');
  const raced = coder.cleanupWorktreeAndBranch({
    ...options,
    runGit(args, cwd) {
      if (args[0] === 'worktree' && args[1] === 'remove') fs.writeFileSync(file, 'late work');
      return git(args, cwd);
    },
  });
  assert.equal(raced.reason, 'worktree_remove_failed');
  assert.equal(raced.worktreePath, worktreePath);
  assert.equal(fs.readFileSync(file, 'utf8'), 'late work');
  assert.equal(localBranchExists(repoPath, branchName), true);
});

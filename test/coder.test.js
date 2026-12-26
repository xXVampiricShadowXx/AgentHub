const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const coder = require('../src/coder');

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

function prBody(cliResult, issueNumber = 8) {
  return coder.buildPullRequestBody({
    job: { id: 3, title: 'Fix retry branch collisions', issue_number: issueNumber },
    agentHandle: 'gemini',
    branchName: 'agent/gemini/retry',
    cliResult,
  });
}

test('PR #11: the issue reference is a paragraph, separate from the rule and attribution', () => {
  const finalMessage = JSON.stringify({
    summary: 'Retry failed jobs safely.\r\n\r\nExisting branches are preserved.',
    changes: ['Pick a new branch on collision.', 'Keep branches with commits.'],
    verification: ['`node --test` passed.', 'Checked retry behavior.'],
  });
  const body = prBody({ finalMessage, stdout: 'AGENTHUB_PR: {"summary":"Ignore stdout"}' });
  assert.equal(body, `## Summary

Retry failed jobs safely.

Existing branches are preserved.

## Changes

- Pick a new branch on collision.
- Keep branches with commits.

## Verification

- \`node --test\` passed.
- Checked retry behavior.

Closes #8

---

_Automated PR opened by **@gemini** via AgentHub (Job #3, branch \`agent/gemini/retry\`). Auto-merge is disabled — awaiting review._`);
  assert.equal(prBody({ finalMessage }, null), body.replace('Closes #8\n\n', ''));
});

test('PR #9: extract a complete report from long output without cutting prose, code or links', () => {
  const report = {
    summary: 'Resolve notifications with `resolveFeedNotificationTarget`.',
    changes: [
      'Updated [server.js](file:///C:/Users/Test/AppData/Local/Temp/agenthub-worktrees/job-2-123/src/server.js).',
      'Preserve [the guide](docs/notifications.md) and [external links](https://example.org/users/help_(new)).',
      'Keep complete sentences. '.repeat(55).trim(),
    ],
    verification: ['`node --test` passed (4 tests).'],
  };
  const stdout = [
    'OpenAI Codex\nexec\n'.repeat(500),
    '\x1b[32mAGENTHUB_PR: ' + JSON.stringify(report) + '\x1b[0m',
    'tokens used\n12800',
  ].join('\r\n');
  const body = prBody({ stdout }, 3);
  assert.ok(body.startsWith('## Summary\n\n' + report.summary + '\n\n'));
  assert.ok(body.includes('- Updated server.js.'));
  assert.ok(body.includes(report.changes[1]));
  assert.ok(body.includes(report.changes[2]));
  assert.ok(body.includes(report.verification[0]));
  assert.doesNotMatch(body, /Codex|exec|tokens used|\x1b|file:|Users|agenthub-worktrees/);
});

test('PR #14: discard broken link fragments and local paths, keeping safe details', () => {
  const finalMessage = JSON.stringify({
    summary: ':/Users/Dev/Temp/agenthub-worktrees/job-4-123/public/group-chat-sync.js) and more',
    changes: [
      'Loaded [index.html](file:///C:/Users/Dev/Temp/agenthub-worktrees/job-4-123/public/index.html).',
      'Updated [app.js](C:\\Users\\Dev User\\work\\public\\app.js) to sync `GET /api/group`.',
      'See [the tests](file:///C:/Users/Dev/unfinished',
      'See [the guide](https://example.org/unfinished_(v2)',
      'Worktree: D:\\src\\private\\project',
      'Saved under /tmp/agenthub-worktrees/job-4-123.',
    ],
    verification: ['Ran `node --test` (11/11 passed).', 'Log at C:/Users/Dev/log.txt'],
  });
  const body = prBody({ finalMessage }, 13);
  assert.match(body, /^## Summary\n\nFix retry branch collisions\n\n/);
  assert.ok(body.includes('Loaded index.html.'));
  assert.ok(body.includes('Updated app.js to sync `GET /api/group`.'));
  assert.ok(body.includes('Ran `node --test` (11/11 passed).\n\nCloses #13\n\n---\n\n'));
  assert.doesNotMatch(body, /\]\(|unfinished|file:|Users|[CD]:|private|\/tmp|agenthub-worktrees/);
});

test('empty, invalid or noisy CLI output falls back without inventing changes or verification', () => {
  for (const stdout of [
    '', '   ', 'exec\ndiff --git a/x b/x\ntokens used\n1245', 'AGENTHUB_PR: {', 'AGENTHUB_PR: null',
    '{"summary":"Unrelated CLI output"}',
    'AGENTHUB_PR: {"summary":"  ","changes":[],"verification":null}',
  ]) {
    const body = prBody({ stdout });
    assert.match(body, /^## Summary\n\nFix retry branch collisions\n\n## Changes\n\n/);
    assert.match(body, /## Verification\n\n- No verification results were reported\.\n\nCloses #8\n\n---/);
    assert.doesNotMatch(body, /exec|diff --git|tokens used|AGENTHUB_PR|Unrelated|passed|null|undefined/);
  }
});

test('discard oversized items and malformed Markdown without clipping neighboring items', () => {
  const finalMessage = 'AGENTHUB_PR: ' + JSON.stringify({
    summary: 'Target` (updating `setReaction` and other methods).',
    changes: [
      'See [the guide](https://example.org/' + 'a'.repeat(40000) + ').',
      'Updated [a broken label',
      'Changed file: `src/coder.js`.',
    ],
    verification: ['OpenAI Codex v1', 'Logs: \\\\server\\share\\logs', '`npm test` failed.'],
  });
  const body = prBody({ finalMessage });
  assert.match(body, /## Changes\n\n- Changed file: `src\/coder\.js`\.\n\n## Verification\n\n- `npm test` failed\./);
  assert.doesNotMatch(body, /Target|broken|example\.org|OpenAI|server/);
});

test('large reports stop at whole bullets and leave room for verification and the issue', () => {
  const item = 'See [the complete guide](https://example.org/' + 'a'.repeat(1500) + ').';
  const finalMessage = JSON.stringify({
    changes: Array(30).fill(item),
    verification: ['Integration tests were not run.'],
  });
  const body = prBody({ finalMessage });
  assert.ok(body.includes(('- ' + item + '\n').repeat(3) + '- Additional details omitted for length.\n\n'));
  assert.ok(body.includes('- Integration tests were not run.\n\nCloses #8\n\n---'));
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

test('cleanupWorktreeAndBranch removes worktree and deletes 0-commit unpushed branch on failure', () => {
  const env = createTempRepo();
  try {
    const branchName = 'agent/codex/issue-8-empty-attempt';
    const worktreePath = path.join(env.root, 'wt-empty');

    git(['worktree', 'add', '-b', branchName, worktreePath, env.baseRef], env.repoPath);
    // Simulate uncommitted scratch edits left behind before CLI crashed
    fs.writeFileSync(path.join(worktreePath, 'uncommitted.txt'), 'temp\n', 'utf8');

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

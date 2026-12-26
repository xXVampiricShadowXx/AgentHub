const test = require('node:test');
const assert = require('node:assert/strict');

const github = require('../src/github');

function makeRawPr(num) {
  return {
    number: num,
    title: `PR #${num}`,
    url: `https://github.com/owner/repo/pull/${num}`,
    headRefName: `feature/pr-${num}`,
    reviewDecision: 'REVIEW_REQUIRED',
    reviews: [
      {
        state: 'COMMENTED',
        author: { login: 'valarie' },
        body: `Review note for PR ${num}`,
      },
    ],
    comments: [
      {
        author: { login: 'claude' },
        body: `Discussion comment ${num}`,
      },
    ],
  };
}

function getFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx === -1 ? null : args[idx + 1];
}

test('listOpenPrsWithFeedbackSync shares repo cache between limit=5 and limit=4 in both orders', () => {
  github.clearCaches();
  const project = { github_url: 'https://github.com/owner/repo', local_path: '' };
  const allPrs = [1, 2, 3, 4, 5].map(makeRawPr);
  const calls = [];
  let now = 1_000_000;

  const execFileSync = (bin, args) => {
    calls.push({ bin, args });
    const limit = Number(getFlagValue(args, '--limit'));
    return JSON.stringify(allPrs.slice(0, limit));
  };

  // First call with limit=5 populates cache
  const firstFive = github.listOpenPrsWithFeedbackSync(project, 5, { execFileSync, now: () => now });
  assert.equal(calls.length, 1);
  assert.equal(getFlagValue(calls[0].args, '--limit'), '5');
  assert.deepEqual(firstFive.map((p) => p.number), [1, 2, 3, 4, 5]);

  // Follow-up call with limit=4 hits unified cache and slices to 4
  now += 10_000;
  const nextFour = github.listOpenPrsWithFeedbackSync(project, 4, { execFileSync, now: () => now });
  assert.equal(calls.length, 1, 'limit=4 should hit cache populated by limit=5');
  assert.deepEqual(nextFour.map((p) => p.number), [1, 2, 3, 4]);

  // Mutating returned array must not corrupt cached entries
  nextFour.pop();
  const stillFive = github.listOpenPrsWithFeedbackSync(project, 5, { execFileSync, now: () => now });
  assert.equal(stillFive.length, 5);

  // Reverse order: limit=4 first fetches Math.max(4, 5) = 5 so subsequent limit=5 is also a cache hit
  github.clearCaches();
  calls.length = 0;

  const fourFirst = github.listOpenPrsWithFeedbackSync(project, 4, { execFileSync, now: () => now });
  assert.equal(calls.length, 1);
  assert.equal(getFlagValue(calls[0].args, '--limit'), '5', 'should fetch minimum floor of 5 PRs');
  assert.deepEqual(fourFirst.map((p) => p.number), [1, 2, 3, 4]);

  now += 5_000;
  const fiveSecond = github.listOpenPrsWithFeedbackSync(project, 5, { execFileSync, now: () => now });
  assert.equal(calls.length, 1, 'limit=5 should hit cache populated by limit=4');
  assert.deepEqual(fiveSecond.map((p) => p.number), [1, 2, 3, 4, 5]);
});

test('getRepoActivityDigestSync and listOpenPrsWithFeedbackSync(limit=4) share one PR fetch', () => {
  github.clearCaches();
  const project = { github_url: 'owner/shared-repo', local_path: '' };
  const prCalls = [];
  const issueCalls = [];
  const now = 2_000_000;

  const execFileSync = (_bin, args) => {
    if (args[0] === 'issue') {
      issueCalls.push(args);
      return JSON.stringify([{ number: 20, updatedAt: '2026-01-01T00:00:00Z' }]);
    }
    if (args[0] === 'pr') {
      prCalls.push(args);
      return JSON.stringify([11, 12, 13, 14, 15].map(makeRawPr));
    }
    throw new Error(`Unexpected gh args: ${args.join(' ')}`);
  };

  const digest = github.getRepoActivityDigestSync(project, { execFileSync, now: () => now });
  assert.ok(digest.includes('owner/shared-repo'));
  assert.equal(issueCalls.length, 1);
  assert.equal(prCalls.length, 1);

  const runnerPrs = github.listOpenPrsWithFeedbackSync(project, 4, { execFileSync, now: () => now + 5_000 });
  assert.equal(prCalls.length, 1, 'runner limit=4 must reuse PR cache populated by getRepoActivityDigestSync');
  assert.deepEqual(runnerPrs.map((p) => p.number), [11, 12, 13, 14]);
});

test('listOpenPrsWithFeedbackSync refetches when requestedLimit exceeds cached.limit', () => {
  github.clearCaches();
  const project = { github_url: 'owner/growing-repo', local_path: '' };
  const allPrs = [1, 2, 3, 4, 5, 6, 7].map(makeRawPr);
  const limitsFetched = [];
  let now = 3_000_000;

  const execFileSync = (_bin, args) => {
    const limit = Number(getFlagValue(args, '--limit'));
    limitsFetched.push(limit);
    return JSON.stringify(allPrs.slice(0, limit));
  };

  const first = github.listOpenPrsWithFeedbackSync(project, 4, { execFileSync, now: () => now });
  assert.equal(first.length, 4);
  assert.deepEqual(limitsFetched, [5]);

  // Higher limit within TTL forces refetch with new limit
  now += 1_000;
  const expanded = github.listOpenPrsWithFeedbackSync(project, 8, { execFileSync, now: () => now });
  assert.equal(expanded.length, 7);
  assert.deepEqual(limitsFetched, [5, 8]);

  // Subsequent limit <= 8 hits cache
  now += 1_000;
  const subset = github.listOpenPrsWithFeedbackSync(project, 6, { execFileSync, now: () => now });
  assert.deepEqual(subset.map((p) => p.number), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(limitsFetched, [5, 8]);
});

test('listOpenPrsWithFeedbackSync expires cache after 60s TTL and falls back to stale cache on error', () => {
  github.clearCaches();
  const project = { github_url: 'owner/ttl-repo', local_path: '' };
  let now = 5_000_000;
  let shouldFail = false;
  let batch = [1, 2, 3, 4, 5].map(makeRawPr);
  let callCount = 0;

  const execFileSync = (_bin, args) => {
    callCount += 1;
    if (shouldFail) throw new Error('gh network timeout');
    const limit = Number(getFlagValue(args, '--limit'));
    return JSON.stringify(batch.slice(0, limit));
  };

  // Initial fetch populates cache
  const initial = github.listOpenPrsWithFeedbackSync(project, 5, { execFileSync, now: () => now });
  assert.equal(callCount, 1);
  assert.deepEqual(initial.map((p) => p.number), [1, 2, 3, 4, 5]);

  // Just before 60s TTL -> cache hit
  now += github.PR_FEEDBACK_CACHE_TTL_MS - 1;
  const stillCached = github.listOpenPrsWithFeedbackSync(project, 4, { execFileSync, now: () => now });
  assert.equal(callCount, 1);
  assert.deepEqual(stillCached.map((p) => p.number), [1, 2, 3, 4]);

  // At 60s TTL with error -> attempts refetch, returns stale cache sliced to requestedLimit
  now += 1;
  shouldFail = true;
  const staleFallback = github.listOpenPrsWithFeedbackSync(project, 3, { execFileSync, now: () => now });
  assert.equal(callCount, 2);
  assert.deepEqual(staleFallback.map((p) => p.number), [1, 2, 3]);

  // Once gh recovers after TTL expiry -> refreshes cache with new data
  shouldFail = false;
  batch = [21, 22].map(makeRawPr);
  const refreshed = github.listOpenPrsWithFeedbackSync(project, 5, { execFileSync, now: () => now });
  assert.equal(callCount, 3);
  assert.deepEqual(refreshed.map((p) => p.number), [21, 22]);

  // Uncached repo failing returns []
  const uncachedErr = github.listOpenPrsWithFeedbackSync(
    { github_url: 'owner/never-cached', local_path: '' },
    4,
    {
      execFileSync: () => {
        throw new Error('offline');
      },
      now: () => now,
    }
  );
  assert.deepEqual(uncachedErr, []);
});

const test = require('node:test');
const assert = require('node:assert/strict');

const github = require('../src/github');

const project = repo => ({ name: repo, github_url: `https://github.com/acme/${repo}`, local_path: '' });
const response = count => JSON.stringify(Array.from({ length: count }, (_, i) => ({
  number: i + 1,
  title: `PR ${i + 1}`,
  url: `https://example.invalid/pr/${i + 1}`,
  headRefName: `feature-${i + 1}`,
  reviewDecision: 'REVIEW_REQUIRED',
  comments: [{ body: `Comment ${i + 1}`, author: { login: 'reviewer' } }],
  reviews: [],
})));

function ghFixture(countOrFactory) {
  const calls = [];
  const gh = async args => {
    calls.push(args);
    const count = typeof countOrFactory === 'function' ? countOrFactory(calls.length, args) : countOrFactory;
    return response(count);
  };
  return { calls, gh };
}

test.beforeEach(() => github.clearPrFeedbackCache());
test.after(() => github.clearPrFeedbackCache());

test('async PR cache shares five entries with a four-entry request', async () => {
  const { gh, calls } = ghFixture(5);
  const first = await github.listOpenPrsWithFeedback(project('one'), 5, false, { gh });
  const second = await github.listOpenPrsWithFeedback(project('one'), 4, false, { gh });
  assert.deepEqual(first.map(pr => pr.number), [1, 2, 3, 4, 5]);
  assert.deepEqual(second.map(pr => pr.number), [1, 2, 3, 4]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][calls[0].indexOf('--limit') + 1], '5');
});

test('four-entry request fetches five and sufficient-limit requests refetch', async () => {
  const { gh: sharedGh, calls: sharedCalls } = ghFixture(5);
  assert.equal((await github.listOpenPrsWithFeedback(project('one'), 4, false, { gh: sharedGh })).length, 4);
  assert.equal((await github.listOpenPrsWithFeedback(project('one'), 5, false, { gh: sharedGh })).length, 5);
  assert.equal(sharedCalls.length, 1);

  const { gh, calls } = ghFixture((_call, args) => Number(args[args.indexOf('--limit') + 1]));
  const four = await github.listOpenPrsWithFeedback(project('two'), 4, false, { gh });
  const six = await github.listOpenPrsWithFeedback(project('two'), 6, false, { gh });
  assert.deepEqual(four.map(pr => pr.number), [1, 2, 3, 4]);
  assert.deepEqual(six.map(pr => pr.number), [1, 2, 3, 4, 5, 6]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(args => args[args.indexOf('--limit') + 1]), ['5', '6']);
});

test('PR cache isolates repositories, expires at its TTL, and preserves fresh/stale errors', async t => {
  let now = 1_000;
  const { gh, calls } = ghFixture(count => count === 1 ? 1 : 2);
  const options = () => ({ gh, now: () => now });
  assert.equal((await github.listOpenPrsWithFeedback(project('one'), 5, false, options())).length, 1);
  assert.equal((await github.listOpenPrsWithFeedback(project('two'), 5, false, options())).length, 2);
  assert.equal(calls.length, 2);
  assert.equal((await github.listOpenPrsWithFeedback(project('one'), 5, false, options())).length, 1);
  assert.equal(calls.length, 2);

  now += 59_999;
  await github.listOpenPrsWithFeedback(project('one'), 5, false, options());
  assert.equal(calls.length, 2);
  now += 1;
  const refreshed = await github.listOpenPrsWithFeedback(project('one'), 5, false, options());
  assert.deepEqual(refreshed.map(pr => pr.number), [1, 2]);
  assert.equal(calls.length, 3);
  // A still-fresh cache satisfies requireFresh; force stale fallback past the new TTL.
  now += 60_000;
  await assert.rejects(
    github.listOpenPrsWithFeedback(project('one'), 5, true, { gh: async () => { throw new Error('offline'); }, now: () => now }),
    /offline/
  );
  const stale = await github.listOpenPrsWithFeedback(project('one'), 5, false, { gh: async () => { throw new Error('offline'); }, now: () => now });
  assert.deepEqual(stale.map(pr => pr.number), [1, 2]);
  assert.equal((await github.listOpenPrsWithFeedback(project('missing-cache'), 5, false, { gh: async () => { throw new Error('offline'); }, now: () => now })).length, 0);

  t.after(() => github.clearPrFeedbackCache());
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-polling-'));
process.env.AGENTHUB_DB_PATH = path.join(tempDir, 'fixture.sqlite');
const db = require('../src/db');
const runner = require('../src/runner');

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

const addProfile = (handle, kind = 'ai') => db.createProfile({
  handle, display_name: handle, kind, provider: kind === 'ai' ? 'openai_compat' : 'human',
  endpoint_url: 'https://provider.invalid/v1', auto_enabled: kind === 'ai' ? 1 : 0,
});

function projectSnapshot(user) {
  return user.split('=== ACTIVE PROJECTS & LIVE REPO CONTEXT ===')[1].split('=== TRIGGER ===')[0];
}

test('one shared static world sweep retains jobs and isolates per-agent state', async t => {
  t.after(() => {
    runner.stop();
    db.db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const human = addProfile('fixture-human', 'human');
  const alpha = addProfile('fixture-alpha');
  const beta = addProfile('fixture-beta');
  // Remove only seeded projects in this temporary database: no live repo/network fixtures.
  db.db.prepare('DELETE FROM projects').run();
  const projectDir = fs.mkdtempSync(path.join(tempDir, 'static-project-'));
  fs.mkdirSync(path.join(projectDir, '.git'));
  const project = db.createProject({
    name: 'Static project', github_url: 'acme/fixture', local_path: projectDir, allow_agent_coding: 1,
  });
  const job = db.createCodingJob({ project_id: project.id, agent_handle: alpha.handle, title: 'Static job' });
  const dmAlpha = db.createDm(human.id, alpha.handle, 'Only alpha sees this DM.');
  db.createDm(human.id, beta.handle, 'Only beta sees this DM.');
  db.createSubagentRun({ parent_handle: alpha.handle, role: 'Alpha research', task: 'Alpha-only task' });
  db.createSubagentRun({ parent_handle: beta.handle, role: 'Beta research', task: 'Beta-only task' });

  const calls = { activities: 0, heads: 0, git: 0 };
  const activity = { ts: 100, digest: 'static-activity', issues: [{ number: 9, title: 'Fixture issue' }],
    prs: [{ number: 3, title: 'Fixture PR', headRefName: 'fixture', reviewDecision: 'OPEN', feedback: [] }], unavailable: false };
  const shared = await runner.computeSharedWorldSnapshot({
    db,
    github: { stripQuotes: value => String(value || ''), getRepoActivity: async () => { calls.activities++; return activity; } },
    headForProject: async () => { calls.heads++; return 'a'.repeat(40); },
    gitSnapshot: async () => { calls.git++; return { summary: 'static branch (0 modified files)', remoteUrl: 'https://github.com/acme/fixture' }; },
  });
  assert.deepEqual(calls, { activities: 1, heads: 1, git: 1 });
  assert.equal(shared.projectStates.length, 1);
  assert.equal(shared.projectStates[0].sharedActivity, activity);
  assert.equal(shared.projectStates[0].sharedJobs[0].id, job.id);
  assert.match(shared.jobsSig, new RegExp(`^${job.id}:queued`));
  assert.match(shared.projSig, new RegExp(`${'a'.repeat(40)}:static-activity`));

  const alphaPrompt = await runner.buildAgentPrompt(alpha, { target_id: 'alpha' }, { sharedWorld: shared });
  const betaPrompt = await runner.buildAgentPrompt(beta, { target_id: 'beta' }, { sharedWorld: shared });
  assert.deepEqual(calls, { activities: 1, heads: 1, git: 1 });
  assert.match(alphaPrompt.user, new RegExp(`DM #${dmAlpha.id}`));
  assert.match(alphaPrompt.user, /Only alpha sees this DM/);
  assert.doesNotMatch(alphaPrompt.user, /Only beta sees this DM/);
  assert.match(betaPrompt.user, /Only beta sees this DM/);
  assert.doesNotMatch(betaPrompt.user, /Only alpha sees this DM/);
  assert.match(alphaPrompt.user, /Alpha research/);
  assert.doesNotMatch(alphaPrompt.user, /Beta research/);
  assert.match(betaPrompt.user, /Beta research/);
  assert.doesNotMatch(betaPrompt.user, /Alpha research/);
  assert.equal(projectSnapshot(alphaPrompt.user), projectSnapshot(betaPrompt.user));

  const alphaHash = runner.computeWorldSnapshot(alpha, shared);
  const betaHash = runner.computeWorldSnapshot(beta, shared);
  assert.notEqual(alphaHash.hash, betaHash.hash);
  assert.match(alphaPrompt.user, /GitHub open issues \(up to 8\): #9 Fixture issue/);
  assert.deepEqual(calls, { activities: 1, heads: 1, git: 1 });

  const repeated = await runner.computeSharedWorldSnapshot({
    db,
    github: { stripQuotes: value => String(value || ''), getRepoActivity: async () => { calls.activities++; return activity; } },
    headForProject: async () => { calls.heads++; return 'a'.repeat(40); },
    gitSnapshot: async () => { calls.git++; return { summary: 'static branch', remoteUrl: 'https://github.com/acme/fixture' }; },
  });
  assert.deepEqual(calls, { activities: 2, heads: 2, git: 2 });
  assert.equal(repeated.projSig, shared.projSig);
  assert.equal(runner.computeWorldSnapshot(alpha, repeated).hash, alphaHash.hash);
});

function withPolledFixture(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-${name}-`));
  const savedDbPath = process.env.AGENTHUB_DB_PATH;
  process.env.AGENTHUB_DB_PATH = path.join(dir, 'fixture.sqlite');
  for (const modulePath of ['../src/db', '../src/runner', '../src/github', '../src/events', '../src/coder', '../src/subagents']) {
    delete require.cache[require.resolve(modulePath)];
  }
  const fixtureDb = require('../src/db');
  const fixtureRunner = require('../src/runner');
  t.after(async () => {
    fixtureRunner.stop();
    await fixtureRunner.waitForRunnerIdle();
    fixtureDb.db.close();
    if (savedDbPath === undefined) delete process.env.AGENTHUB_DB_PATH;
    else process.env.AGENTHUB_DB_PATH = savedDbPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fixtureDb.db.prepare('DELETE FROM projects').run();
  const agent = fixtureDb.createProfile({
    handle: `${name}-agent`, display_name: 'Fixture agent', provider: 'openai_compat',
    endpoint_url: 'https://provider.invalid/v1', auto_enabled: 1, token: `${name}-token`,
  });
  return { db: fixtureDb, runner: fixtureRunner, agent, dir };
}

test('idle heartbeat polling reads lightweight HEADs and hydrates full Git once per admitted sweep', { timeout: 30_000 }, async t => {
  const { db: fixtureDb, runner: fixtureRunner, dir } = withPolledFixture(t, 'idle-git');
  const projectDir = path.join(dir, 'static-repo');
  fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
  fixtureDb.createProject({ name: 'Idle polling', local_path: projectDir, allow_agent_coding: 1 });
  const counters = { heads: 0, fullSnapshots: 0, turns: 0 };
  let prompt = '';
  fixtureRunner.configure({
    heartbeatIntervalMs: 60_000,
    projectHeadReader: async () => { counters.heads++; return 'a'.repeat(40); },
    projectGitReader: async () => {
      counters.fullSnapshots++;
      return { summary: 'Git branch: fixture (0 modified files) | Recent commits: fixture', remoteUrl: '' };
    },
  });
  const githubRef = require('../src/github');
  t.mock.method(githubRef, 'getRepoActivity', async () => ({ ts: 1, digest: 'unchanged-activity', issues: [], prs: [] }));
  t.mock.method(global, 'fetch', async (_url, options) => {
    counters.turns++;
    prompt = JSON.parse(options.body).messages[1].content;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ actions: [], next_check_in_minutes: null }) } }] }) };
  });
  const admitted = await fixtureRunner.runHeartbeatTick(false);
  assert.notEqual(admitted.skipped, true, 'The first unknown world snapshot admits a controlled turn');
  assert.deepEqual(counters, { heads: 2, fullSnapshots: 1, turns: 1 });
  assert.match(prompt, /Git branch: fixture/);
  const unchanged = await fixtureRunner.runHeartbeatTick(false);
  assert.equal(unchanged.skipped, true);
  assert.match(unchanged.reason, /No events/);
  assert.deepEqual(counters, { heads: 3, fullSnapshots: 1, turns: 1 });
});

test('one old project keeps its four jobs when another project contributes forty newer jobs', { timeout: 30_000 }, async t => {
  const { db: fixtureDb, runner: fixtureRunner, agent, dir } = withPolledFixture(t, 'project-jobs');
  const older = fixtureDb.createProject({ name: 'Old project', local_path: path.join(dir, 'no-git'), allow_agent_coding: 0 });
  const active = fixtureDb.createProject({ name: 'Newer project', local_path: path.join(dir, 'no-git'), allow_agent_coding: 0 });
  const oldJob = fixtureDb.createCodingJob({ project_id: older.id, agent_handle: agent.handle, title: 'Keep old project state' });
  fixtureDb.createCodingJob({ project_id: older.id, agent_handle: agent.handle, title: 'Second retained old job' });
  for (let index = 0; index < 40; index += 1) {
    fixtureDb.createCodingJob({ project_id: active.id, agent_handle: agent.handle, title: `Newer job ${index}` });
  }
  const shared = await fixtureRunner.computeSharedWorldSnapshot({
    db: fixtureDb,
    github: { stripQuotes: String, getRepoActivity: async () => { throw new Error('No remote activity for coding-disabled fixture projects'); } },
    headForProject: async () => { throw new Error('No HEAD for a directory without Git'); },
  });
  const oldState = shared.projectStates.find(project => project.id === older.id);
  const newState = shared.projectStates.find(project => project.id === active.id);
  assert.equal(oldState.sharedJobs.length, 2);
  assert.equal(oldState.sharedJobs[1].id, oldJob.id);
  assert.equal(newState.sharedJobs.length, 4);
  assert.ok(newState.sharedJobs.every(job => job.project_rank <= 4));
  assert.doesNotMatch(shared.jobsSig, new RegExp(`^${oldJob.id}:`));
  const prompt = await fixtureRunner.buildAgentPrompt(agent, { target_id: 'idle' }, { sharedWorld: shared });
  assert.match(prompt.user, /Keep old project state/);
  assert.match(prompt.user, /Newer job 39/);
});

for (const mode of ['direct', 'interval']) {
  test(`stop during an asynchronous heartbeat snapshot prevents a post-stop ${mode} turn`, { timeout: 30_000 }, async t => {
    const { db: fixtureDb, runner: fixtureRunner, agent, dir } = withPolledFixture(t, `stop-snapshot-${mode}`);
    const projectDir = path.join(dir, 'static-repo');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    fixtureDb.createProject({ name: 'Stopped snapshot', local_path: projectDir, allow_agent_coding: 1 });
    fixtureRunner.configure({
      heartbeatIntervalMs: mode === 'interval' ? 20 : 60_000,
      projectHeadReader: async () => 'a'.repeat(40),
      projectGitReader: async () => ({ summary: 'must not hydrate after stop', remoteUrl: '' }),
    });
    const snapshotStarted = deferred();
    const releaseSnapshot = deferred();
    const githubRef = require('../src/github');
    t.mock.method(githubRef, 'getRepoActivity', async () => {
      snapshotStarted.resolve();
      await releaseSnapshot.promise;
      return { ts: 1, digest: 'released-after-stop', issues: [], prs: [] };
    });
    let providerCalls = 0;
    t.mock.method(global, 'fetch', async () => {
      providerCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({
          actions: [{ action: 'update_status', status_text: 'post-stop action ran' }],
          next_check_in_minutes: 5,
        }) } }] }),
      };
    });
    fixtureRunner.startHeartbeat({ drainImmediately: false });
    const directTick = mode === 'direct' ? fixtureRunner.runHeartbeatTick(false) : null;
    await snapshotStarted.promise;
    fixtureRunner.stop();
    const before = fixtureDb.db.prepare('SELECT next_checkin_at, backoff_until, last_world_hash, status_text FROM profiles WHERE id = ?').get(agent.id);
    const logCount = fixtureDb.listRunnerLogs(20).length;
    releaseSnapshot.resolve();
    if (directTick) {
      const result = await directTick;
      assert.equal(result.skipped, true);
      assert.match(result.reason, /stopped during heartbeat snapshot/i);
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(providerCalls, 0, 'The released snapshot must not admit a provider turn after stop');
    assert.deepEqual(
      fixtureDb.db.prepare('SELECT next_checkin_at, backoff_until, last_world_hash, status_text FROM profiles WHERE id = ?').get(agent.id),
      before,
      'No action or schedule mutation is allowed after the stopped snapshot completes'
    );
    assert.equal(fixtureDb.listRunnerLogs(20).length, logCount);
    assert.equal(fixtureRunner.getRunnerStatus().drain_timer_active, false);
    assert.equal(fixtureRunner.getRunnerStatus().heartbeat_timer_active, false);
  });
}

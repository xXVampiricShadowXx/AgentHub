const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const modulePaths = ['../src/db', '../src/runner', '../src/github', '../src/events', '../src/coder', '../src/subagents'];
const originalFetch = global.fetch;

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

function jsonActions(actions = []) {
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ actions }) } }] }) };
}

async function withDeadline(promise, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded its bounded test window`)), 5_000); }),
    ]);
  } finally { clearTimeout(timer); }
}

function fixture(t, agentHandles = ['queue-agent']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-wake-queue-'));
  const dbPath = path.join(dir, 'runner.sqlite');
  let resources;
  const open = () => {
    process.env.AGENTHUB_DB_PATH = dbPath;
    for (const modulePath of modulePaths) delete require.cache[require.resolve(modulePath)];
    const db = require('../src/db');
    const runner = require('../src/runner');
    db.db.prepare("INSERT INTO settings(key,value) VALUES ('global_cooldown_sec','0') ON CONFLICT(key) DO UPDATE SET value='0'").run();
    db.db.prepare('DELETE FROM projects').run();
    for (const handle of agentHandles) if (!db.getProfileByHandle(handle, true)) db.createProfile({
      handle, display_name: handle, kind: 'ai', provider: 'openai_compat',
      endpoint_url: 'https://provider.invalid/v1', auto_enabled: 1, cooldown_sec: 0,
    });
    if (agentHandles.length) db.db.prepare('UPDATE profiles SET cooldown_sec=0 WHERE handle IN (' + agentHandles.map(() => '?').join(',') + ')').run(...agentHandles);
    resources = { db, runner };
    runner.configure({ wakeupDelayMs: 0, subagentDelayMs: 0, pausedRecheckMs: 60_000, heartbeatIntervalMs: 60_000 });
    return resources;
  };
  const close = async () => {
    if (!resources) return;
    const { db, runner } = resources;
    resources = null;
    runner.stop();
    await runner.waitForRunnerIdle();
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  t.after(async () => {
    global.fetch = originalFetch;
    await close();
  });
  const { db, runner } = open();
  const reopen = () => {
    resources.runner.stop();
    resources.db.db.close();
    resources = null;
    return open();
  };
  return { db, runner, dir, reopen, close };
}

function setBackoff(db, handle, backoffUntil) {
  return db.updateProfileSchedule(db.getProfileByHandle(handle, true).id, { backoff_until: backoffUntil });
}

test('reopening SQLite preserves identity and context and duplicate ingress performs one turn', async t => {
  let current = fixture(t);
  const calls = [];
  global.fetch = async (_url, init) => { calls.push(JSON.parse(init.body)); return jsonActions(); };
  const context = { type: 'direct_message', target_id: 101, dm_id: 101, sender_id: 88, from: 'human', content: 'Durable context survives restart.' };
  const first = current.runner.enqueueWakeup('queue-agent', 'dm', context, { delayMs: 0 });
  const duplicate = current.runner.enqueueWakeup('queue-agent', 'dm', context, { delayMs: 0 });
  assert.equal(first.inserted, true);
  assert.equal(duplicate.inserted, false);
  assert.equal(duplicate.event.id, first.event.id);
  assert.equal(current.db.listRunnerWakeEvents({ status: 'pending' }).length, 1);

  current = current.reopen();
  const persisted = current.db.getRunnerWakeupById(first.event.id);
  assert.deepEqual(persisted.context, context);
  assert.equal(persisted.status, 'pending');
  current.runner.startHeartbeat({ drainImmediately: false });
  const result = await current.runner.drainPendingWakeups();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].messages[1].content, /Durable context survives restart/);
  const completed = current.db.getRunnerWakeupById(first.event.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.attempts, 0);
  assert.equal(completed.outcome.includes('Checked everything'), true);
  assert.equal(completed.finished_at !== null, true);
  assert.equal(current.runner.enqueueWakeup('queue-agent', 'dm', context, { delayMs: 0 }).inserted, false);
  assert.equal((await current.runner.drainPendingWakeups()).skipped, true);
  assert.equal(calls.length, 1);
  assert.equal(current.runner.getRunnerStatus().wake_event_outcomes[0].id, first.event.id);
});

test('FIFO skips a later-eligible agent and preserves ISO retry eligibility without head-of-line blocking', async t => {
  const { db, runner } = fixture(t, ['queue-agent', 'other-agent']);
  const prompts = [];
  global.fetch = async (_url, init) => { prompts.push(JSON.parse(init.body).messages[0].content); return jsonActions(); };
  const future = new Date(Date.now() + 3_600_000).toISOString();
  setBackoff(db, 'queue-agent', future);
  const skipped = await runner.runAgentTurn('queue-agent', 'dm', { target_id: 1 });
  assert.equal(skipped.reason, `Retry scheduled after ${future}`);
  const delayed = runner.enqueueWakeup('queue-agent', 'dm', { target_id: 'first', content: 'First, but delayed.' }, { delayMs: 0 });
  const eligible = runner.enqueueWakeup('other-agent', 'dm', { target_id: 'second', content: 'Second and eligible.' }, { delayMs: 0 });
  runner.startHeartbeat({ drainImmediately: false });
  await runner.drainPendingWakeups();
  assert.equal(db.getRunnerWakeupById(delayed.event.id).status, 'pending');
  assert.equal(db.getRunnerWakeupById(eligible.event.id).status, 'completed');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /@other-agent/);

  setBackoff(db, 'queue-agent', new Date(Date.now() - 1).toISOString());
  await runner.drainPendingWakeups();
  assert.equal(db.getRunnerWakeupById(delayed.event.id).status, 'completed');
  assert.equal(prompts.length, 2);
});

test('busy work defers receipts and admitted autonomous turns remain globally serial', async t => {
  const { db, runner } = fixture(t, ['queue-agent', 'other-agent']);
  const gate = deferred();
  const entered = deferred();
  let calls = 0;
  let active = 0;
  let maximumActive = 0;
  global.fetch = async () => {
    calls++;
    active++;
    maximumActive = Math.max(maximumActive, active);
    if (calls === 1) {
      entered.resolve();
      await gate.promise;
    }
    active--;
    return jsonActions();
  };
  runner.startHeartbeat({ drainImmediately: false });
  const first = runner.enqueueWakeup('queue-agent', 'dm', { target_id: 1 }, { delayMs: 0 });
  const second = runner.enqueueWakeup('other-agent', 'dm', { target_id: 2 }, { delayMs: 0 });
  const manualTurn = runner.runAgentTurn('queue-agent', 'manual', { target_id: 'manual' });
  await entered.promise;
  assert.equal((await runner.drainPendingWakeups()).reason, 'Queue not runnable');
  gate.resolve();
  await manualTurn;
  await runner.drainPendingWakeups();
  await runner.drainPendingWakeups();
  assert.equal(db.getRunnerWakeupById(first.event.id).status, 'completed');
  assert.equal(db.getRunnerWakeupById(second.event.id).status, 'completed');
  assert.equal(calls, 3);
  assert.equal(maximumActive, 1);
});

test('nested trigger metadata retains the true root and pending events survive loop caps', async t => {
  const { db, runner } = fixture(t, ['queue-agent', 'other-agent', 'poster-agent']);
  const human = db.createProfile({ handle: 'fixture-human', display_name: 'Human', kind: 'human', provider: 'human' });
  const agent = db.getProfileByHandle('queue-agent');
  const poster = db.getProfileByHandle('poster-agent');
  let root = db.createPost(human.id, 'Root', null);
  let parent = root;
  for (let i = 0; i < 55; i++) parent = db.createPost(human.id, `Nested ${i}`, parent.id);
  const aiRootReply = db.createPost(agent.id, 'One AI turn under root', parent.id);
  const nested = db.createPost(poster.id, '@queue-agent nested wake', aiRootReply.id);
  assert.equal(db.getRootPostId(nested.id), root.id);
  db.setSetting('max_turns_per_thread', '1');
  const receipts = runner.scheduleOnPost(nested);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].event.context.root_post_id, root.id);
  const independentDm = runner.scheduleOnDm(db.createDm(human.id, 'other-agent', 'Independent DM remains eligible.'));
  let providerCalls = 0;
  global.fetch = async () => { providerCalls++; return jsonActions(); };
  runner.startHeartbeat({ drainImmediately: false });
  const blocked = await runner.drainPendingWakeups();
  assert.match(blocked.reason, /Post thread turn limit reached/);
  const blockedEvent = db.getRunnerWakeupById(receipts[0].event.id);
  assert.equal(blockedEvent.status, 'blocked');
  assert.match(blockedEvent.error, /turn limit/i);
  await runner.drainPendingWakeups();
  assert.equal(db.getRunnerWakeupById(independentDm.event.id).status, 'completed');
  assert.equal(providerCalls, 1);
  const selfPost = db.createPost(agent.id, '@queue-agent do not wake yourself', parent.id);
  assert.equal(runner.scheduleOnPost(selfPost).length, 0);
  const selfDm = { id: 9999, sender_id: agent.id, sender: agent, recipient: agent, content: 'self' };
  assert.equal(runner.scheduleOnDm(selfDm).inserted, false);
});

test('paused and disabled agents persist without running until explicitly enabled', async t => {
  const { db, runner } = fixture(t, ['queue-agent', 'disabled-agent']);
  let calls = 0;
  global.fetch = async () => { calls++; return jsonActions(); };
  db.db.prepare("UPDATE settings SET value='true' WHERE key='runner_paused'").run();
  db.updateProfile('disabled-agent', { auto_enabled: false });
  const active = runner.enqueueWakeup('queue-agent', 'dm', { target_id: 'paused-context' }, { delayMs: 0 });
  const disabled = runner.enqueueWakeup('disabled-agent', 'dm', { target_id: 'disabled-context' }, { delayMs: 0 });
  runner.startHeartbeat({ drainImmediately: false });
  assert.equal((await runner.drainPendingWakeups()).reason, 'Runner is paused');
  assert.equal(calls, 0);
  db.db.prepare("UPDATE settings SET value='false' WHERE key='runner_paused'").run();
  await runner.drainPendingWakeups();
  await runner.drainPendingWakeups();
  assert.equal(calls, 1);
  assert.equal(db.getRunnerWakeupById(active.event.id).status, 'completed');
  assert.equal(db.getRunnerWakeupById(disabled.event.id).status, 'pending');
  db.updateProfile('disabled-agent', { auto_enabled: true });
  await runner.drainPendingWakeups();
  assert.equal(db.getRunnerWakeupById(disabled.event.id).status, 'completed');
  assert.equal(calls, 2);
});

test('failed turns remain inspectable pending retries across restart and eventually become terminal failures', async t => {
  let current = fixture(t);
  global.fetch = async () => { throw new Error('temporary provider outage'); };
  const event = current.runner.enqueueWakeup('queue-agent', 'dm', { target_id: 'retry-context' }, { delayMs: 0 });
  current.runner.startHeartbeat({ drainImmediately: false });
  const failed = await current.runner.drainPendingWakeups();
  assert.equal(failed.ok, false);
  const retryAt = Date.parse(current.db.getProfileByHandle('queue-agent', true).backoff_until);
  assert.ok(retryAt > Date.now());
  const pending = current.db.getRunnerWakeupById(event.event.id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.attempts, 1);
  assert.match(pending.last_error, /temporary provider outage/);
  assert.equal(pending.ready_at, retryAt);

  current = current.reopen();
  assert.equal(current.db.getRunnerWakeupById(event.event.id).attempts, 1);
  assert.equal(current.db.getProfileByHandle('queue-agent', true).backoff_until, new Date(retryAt).toISOString());
  current.runner.configure({ maxWakeupAttempts: 2 });
  setBackoff(current.db, 'queue-agent', null);
  current.db.db.prepare('UPDATE runner_wake_events SET ready_at=0 WHERE id=?').run(event.event.id);
  current.runner.startHeartbeat({ drainImmediately: false });
  await current.runner.drainPendingWakeups();
  const terminal = current.db.getRunnerWakeupById(event.event.id);
  assert.equal(terminal.status, 'failed');
  assert.equal(terminal.attempts, 2);
  assert.match(terminal.last_error, /temporary provider outage/);
  assert.equal(terminal.finished_at !== null, true);
});

test('stop clears timers and stale completion cannot requeue; restart deliberately recovers', async t => {
  const { db, runner } = fixture(t);
  const firstTurnStarted = deferred();
  const releaseFirst = deferred();
  let calls = 0;
  global.fetch = async () => {
    calls++;
    if (calls === 1) {
      firstTurnStarted.resolve();
      await releaseFirst.promise;
    }
    return jsonActions();
  };
  const first = runner.enqueueWakeup('queue-agent', 'dm', { target_id: 'in-flight' }, { delayMs: 0 });
  const second = runner.enqueueWakeup('queue-agent', 'dm', { target_id: 'after-stop' }, { delayMs: 0 });
  runner.startHeartbeat({ drainImmediately: false });
  const inFlight = runner.drainPendingWakeups();
  await firstTurnStarted.promise;
  runner.stop();
  assert.equal(db.getRunnerWakeupById(first.event.id).status, 'pending');
  assert.equal(runner.getRunnerStatus().heartbeat_timer_active, false);
  assert.equal(runner.getRunnerStatus().drain_timer_active, false);
  releaseFirst.resolve();
  await inFlight;
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(calls, 1);
  assert.equal(db.getRunnerWakeupById(first.event.id).status, 'pending');
  assert.equal(db.getRunnerWakeupById(second.event.id).status, 'pending');
  assert.equal(runner.getRunnerStatus().drain_timer_active, false);

  runner.startHeartbeat({ drainImmediately: false });
  runner.startHeartbeat({ drainImmediately: false });
  await runner.drainPendingWakeups();
  await runner.drainPendingWakeups();
  assert.equal(calls, 3);
  assert.equal(db.getRunnerWakeupById(first.event.id).status, 'completed');
  assert.equal(db.getRunnerWakeupById(second.event.id).status, 'completed');
  assert.equal(runner.getRunnerStatus().heartbeat_timer_active, true);
  runner.stop();
  assert.equal(runner.getRunnerStatus().queue_started, false);
});

test('queued timers cancelled by stop do not execute; one drain handles exactly one trigger', async t => {
  const { db, runner } = fixture(t);
  let calls = 0;
  global.fetch = async () => { calls++; return jsonActions(); };
  const first = runner.enqueueWakeup('queue-agent', 'dm', { target_id: 'timer-one' }, { delayMs: 0 });
  const second = runner.enqueueWakeup('queue-agent', 'dm', { target_id: 'timer-two' }, { delayMs: 0 });
  runner.startHeartbeat();
  runner.stop();
  assert.equal(runner.getRunnerStatus().drain_timer_active, false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 0);
  assert.equal(runner.getPendingWakeups().length, 2);
  runner.startHeartbeat({ drainImmediately: false });
  await runner.drainPendingWakeups();
  assert.equal(calls, 1);
  assert.equal(db.getRunnerWakeupById(first.event.id).status, 'completed');
  assert.equal(db.getRunnerWakeupById(second.event.id).status, 'pending');
});

test('group, DM, and completed-subagent receipts retain FIFO identities through their real ingress routes', async t => {
  const { db, runner } = fixture(t, ['queue-agent', 'other-agent']);
  const subagents = require('../src/subagents');
  const human = db.createProfile({ handle: 'ingress-human', display_name: 'Human', kind: 'human', provider: 'human' });
  const group = db.createGroupMessage(human.id, '@queue-agent durable group trigger');
  const groupReceipt = runner.scheduleOnGroupMessage(group)[0];
  const dm = db.createDm(human.id, 'queue-agent', 'Durable DM trigger');
  const dmReceipt = runner.scheduleOnDm(dm);
  assert.equal(runner.scheduleOnGroupMessage(group)[0].inserted, false);
  assert.equal(runner.scheduleOnDm(dm).inserted, false);

  const contexts = [];
  global.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const input = body.messages.map(message => message.content).join('\n');
    if (input.includes('=== TRIGGER ===')) {
      contexts.push(JSON.parse(input.split('=== TRIGGER ===')[1].split('=== YOUR UNREAD DMs ===')[0]));
    }
    return jsonActions();
  };
  let callbackReceipt;
  const completedHook = new Promise(resolve => {
    subagents.setOnCompleteHook(run => {
      callbackReceipt = runner.scheduleOnSubagentComplete(run);
      resolve();
    });
  });
  t.after(() => subagents.setOnCompleteHook(runner.scheduleOnSubagentComplete));
  const subagent = db.createSubagentRun({ parent_handle: 'queue-agent', role: 'Fixture researcher', task: 'Report durable evidence' });
  await require('../src/subagents').processSubagentQueue();
  await completedHook;
  // The callback is asynchronous beyond processSubagentQueue's own promise.
  const subagentReceipt = runner.scheduleOnSubagentComplete(db.getSubagentRunById(subagent.id));
  assert.equal(callbackReceipt.inserted, true);
  assert.equal(subagentReceipt.inserted, false);
  assert.equal(subagentReceipt.event.id, callbackReceipt.event.id);
  assert.equal(subagentReceipt.event.trigger_type, 'subagent_result');
  assert.equal(subagentReceipt.event.context.subagent_id, subagent.id);
  assert.equal(subagentReceipt.event.context.report_preview, JSON.stringify({ actions: [] }));
  assert.equal(runner.getPendingWakeups().length, 3);

  runner.startHeartbeat({ drainImmediately: false });
  await runner.drainPendingWakeups();
  await runner.drainPendingWakeups();
  await runner.drainPendingWakeups();
  assert.equal(groupReceipt.event.status, 'pending');
  assert.equal(groupReceipt.event.context.from, human.handle);
  assert.equal(dmReceipt.event.context.from, human.handle);
  assert.deepEqual([groupReceipt.event.id, dmReceipt.event.id, subagentReceipt.event.id],
    db.listRunnerWakeEvents().filter(event => event.status === 'completed').map(event => event.id));
  assert.deepEqual(contexts.map(context => context.target_id), [group.id, dm.id, `subagent:${subagent.id}`]);
  assert.equal(db.getRunnerWakeupById(subagentReceipt.event.id).context.task, 'Report durable evidence');
});

function withReviewFixture(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-${name}-`));
  const savedDbPath = process.env.AGENTHUB_DB_PATH;
  process.env.AGENTHUB_DB_PATH = path.join(dir, 'review.sqlite');
  for (const modulePath of modulePaths) delete require.cache[require.resolve(modulePath)];
  const fixtureDb = require('../src/db');
  const fixtureRunner = require('../src/runner');
  // Keep every review fixture off the repository's seeded local project paths.
  fixtureDb.db.prepare('DELETE FROM projects').run();
  fixtureDb.setSetting('global_cooldown_sec', '0');
  const add = (handle, autoEnabled = 1) => {
    const profile = fixtureDb.createProfile({
      handle, display_name: handle, provider: 'openai_compat',
      endpoint_url: 'https://provider.invalid/v1', auto_enabled: autoEnabled,
      token: `${handle}-${name}`, cooldown_sec: 0,
    });
    fixtureDb.db.prepare('UPDATE profiles SET cooldown_sec = 0 WHERE id = ?').run(profile.id);
    return profile;
  };
  const human = fixtureDb.createProfile({
    handle: `${name}-human`, display_name: 'Human', kind: 'human', token: `${name}-human`,
  });
  fixtureRunner.configure({ wakeupDelayMs: 0, subagentDelayMs: 0, pausedRecheckMs: 10, heartbeatIntervalMs: 60_000 });
  t.after(async () => {
    fixtureRunner.stop();
    await fixtureRunner.waitForRunnerIdle();
    fixtureDb.db.close();
    if (savedDbPath === undefined) delete process.env.AGENTHUB_DB_PATH;
    else process.env.AGENTHUB_DB_PATH = savedDbPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db: fixtureDb, runner: fixtureRunner, add, human, dir };
}

async function eventually(assertion, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await assertion();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return assertion();
}

test('an eligible DM advances the timer past a one-hour backoff without heartbeat polling', { timeout: 30_000 }, async t => {
  const { db: fixtureDb, runner: fixtureRunner, add, human } = withReviewFixture(t, 'timer-advance');
  const backedOff = add('timer-blocked');
  fixtureDb.db.prepare('UPDATE profiles SET backoff_until = ? WHERE id = ?').run(new Date(Date.now() + 3_600_000).toISOString(), backedOff.id);
  fixtureRunner.enqueueWakeup(backedOff.handle, 'dm', { type: 'direct_message', dm_id: 1, target_id: 'dm:1', from: human.handle }, { delayMs: 0 });
  fixtureDb.setSetting('heartbeat_enabled', 'false');
  fixtureRunner.startHeartbeat({ drainImmediately: false });
  let turns = 0;
  t.mock.method(global, 'fetch', async () => {
    turns += 1;
    return jsonActions([]);
  });
  const recipient = add('timer-eligible');
  const dm = fixtureDb.createDm(human.id, recipient.handle, 'Eligibility supersedes the older one-hour timer.');
  fixtureRunner.scheduleOnDm({ ...dm, sender: human, recipient });
  assert.equal(await eventually(() => fixtureDb.db.prepare('SELECT status FROM runner_wake_events WHERE event_key = ?').get(`timer-eligible:dm:${dm.id}`)?.status === 'completed'), true);
  assert.equal(turns, 1);
});

test('1000 ineligible older receipts cannot hide later eligible work in scheduling or draining', { timeout: 30_000 }, async t => {
  const { db: fixtureDb, runner: fixtureRunner, add, human } = withReviewFixture(t, 'queue-pages');
  const blocked = add('pages-blocked');
  fixtureDb.db.prepare('UPDATE profiles SET backoff_until = ? WHERE id = ?').run(new Date(Date.now() + 3_600_000).toISOString(), blocked.id);
  const insertReceipt = fixtureDb.db.prepare(`
    INSERT INTO runner_wake_events (event_key, agent_handle, trigger_type, context_json, ready_at, created_at, updated_at)
    VALUES (?, ?, 'dm', ?, ?, ?, ?)
  `);
  const persistedAt = new Date().toISOString();
  fixtureDb.db.exec('BEGIN');
  try {
    for (let index = 0; index < 1_000; index += 1) {
      insertReceipt.run(
        `${blocked.handle}:dm:${index}`,
        blocked.handle,
        JSON.stringify({ type: 'direct_message', dm_id: index, target_id: index, from: human.handle }),
        Date.now(),
        persistedAt,
        persistedAt
      );
    }
    fixtureDb.db.exec('COMMIT');
  } catch (error) {
    fixtureDb.db.exec('ROLLBACK');
    throw error;
  }
  const recipient = add('pages-ready');
  const dm = fixtureDb.createDm(human.id, recipient.handle, 'Later eligible receipt must not be starved.');
  const receipt = fixtureRunner.scheduleOnDm({ ...dm, sender: human, recipient });
  let turns = 0;
  t.mock.method(global, 'fetch', async () => {
    turns += 1;
    return jsonActions([]);
  });
  fixtureRunner.startHeartbeat();
  assert.equal(await eventually(() => dbGetEventStatus(fixtureDb, receipt.event.id) === 'completed'), true, 'Scheduler must paginate until a due receipt is found');
  assert.equal(turns, 1);
  assert.equal(dbGetEventStatus(fixtureDb, receipt.event.id), 'completed');
  assert.equal((await fixtureRunner.drainPendingWakeups()).skipped, true);
  assert.equal(fixtureDb.db.prepare("SELECT COUNT(*) AS count FROM runner_wake_events WHERE status = 'pending'").get().count, 1000);

  const other = fixtureDb.createDm(human.id, recipient.handle, 'Explicit drain uses the same keyset scan.');
  const otherReceipt = fixtureRunner.scheduleOnDm({ ...other, sender: human, recipient });
  const result = await fixtureRunner.drainPendingWakeups();
  assert.equal(result.ok, true);
  assert.equal(turns, 2);
  assert.equal(dbGetEventStatus(fixtureDb, otherReceipt.event.id), 'completed');
});

function dbGetEventStatus(fixtureDb, eventId) {
  return fixtureDb.getRunnerWakeupById(eventId)?.status;
}

test('provider rejection after stop leaves intact retry eligibility for deliberate restart recovery', { timeout: 30_000 }, async t => {
  const { db: fixtureDb, runner: fixtureRunner, add, human } = withReviewFixture(t, 'stop-reject');
  add('stop-rejected');
  const dm = fixtureDb.createDm(human.id, 'stop-rejected', 'Retry at the receipt ready_at, not a post-stop failure backoff.');
  fixtureRunner.enqueueWakeup('stop-rejected', 'dm', { type: 'direct_message', dm_id: dm.id, target_id: `dm:${dm.id}`, from: human.handle }, { delayMs: 0 });
  const futureBackoff = new Date(Date.now() + 3_600_000).toISOString();
  let rejectProvider;
  let providerStarted;
  const providerCall = new Promise(resolve => { providerStarted = resolve; });
  t.mock.method(global, 'fetch', async () => {
    providerStarted();
    await new Promise((_, reject) => { rejectProvider = reject; });
  });
  fixtureRunner.startHeartbeat({ drainImmediately: false });
  const inFlight = fixtureRunner.drainPendingWakeups();
  await providerCall;
  fixtureRunner.stop();
  const logBefore = fixtureDb.listRunnerLogs(20).length;
  rejectProvider(new Error(`429 Retry scheduled after ${futureBackoff}`));
  assert.deepEqual(await inFlight, { skipped: true, reason: 'Runner stopped during turn' });
  const stoppedReceipt = fixtureDb.getRunnerWakeupById(1);
  assert.equal(stoppedReceipt.status, 'pending');
  assert.equal(stoppedReceipt.attempts, 0);
  assert.equal(stoppedReceipt.lease_token, null);
  assert.equal(stoppedReceipt.started_at, null);
  assert.equal(stoppedReceipt.ready_at <= Date.now(), true);
  assert.equal(fixtureDb.getProfileByHandle('stop-rejected', true).backoff_until, null);
  assert.equal(fixtureDb.listRunnerLogs(20).length, logBefore);

  const finishTurn = async () => jsonActions([]);
  global.fetch.mock.restore();
  t.mock.method(global, 'fetch', finishTurn);
  // No artificial time jump: the recovered row should be eligible immediately.
  fixtureRunner.startHeartbeat({ drainImmediately: false });
  assert.equal((await fixtureRunner.drainPendingWakeups()).ok, true);
  assert.equal(fixtureDb.getRunnerWakeupById(1).status, 'completed');
});

test('runner status selects the newest terminal outcomes before its history limit without changing pending FIFO', async t => {
  const { db: fixtureDb, runner: fixtureRunner, add } = withReviewFixture(t, 'outcome-history');
  const agent = add('outcome-history-agent');
  const insertReceipt = fixtureDb.db.prepare(`
    INSERT INTO runner_wake_events (
      event_key, agent_handle, trigger_type, context_json, status, ready_at,
      outcome, created_at, updated_at, finished_at
    ) VALUES (?, ?, 'dm', '{}', ?, 0, ?, ?, ?, ?)
  `);
  const persistedAt = new Date().toISOString();
  fixtureDb.db.exec('BEGIN');
  let failureId;
  try {
    for (let index = 0; index < 120; index += 1) {
      const status = index % 10 === 0 ? 'pending' : 'completed';
      insertReceipt.run(
        `${agent.handle}:dm:${index}`, agent.handle, status,
        status === 'completed' ? 'historical success' : '',
        persistedAt, persistedAt, status === 'pending' ? null : persistedAt
      );
    }
    insertReceipt.run(
      `${agent.handle}:dm:latest-failure`, agent.handle, 'failed', 'latest provider failure',
      persistedAt, persistedAt, persistedAt
    );
    failureId = fixtureDb.db.prepare("SELECT id FROM runner_wake_events WHERE event_key = ?").get(`${agent.handle}:dm:latest-failure`).id;
    fixtureDb.db.exec('COMMIT');
  } catch (error) {
    fixtureDb.db.exec('ROLLBACK');
    throw error;
  }
  const status = fixtureRunner.getRunnerStatus();
  assert.equal(status.wake_event_outcomes.length, 100);
  assert.equal(status.wake_event_outcomes[0].id, failureId);
  assert.equal(status.wake_event_outcomes[0].status, 'failed');
  assert.ok(status.wake_event_outcomes.every(event => ['completed', 'failed', 'blocked'].includes(event.status)));
  assert.ok(status.wake_event_outcomes.every((event, index, events) => index === 0 || events[index - 1].id > event.id));
  const pendingIds = fixtureDb.listRunnerWakeEvents({ status: 'pending', limit: 100 }).map(event => event.id);
  assert.deepEqual(pendingIds, [...pendingIds].sort((left, right) => left - right));
  assert.equal(pendingIds.length, 12);
});

for (const triggerType of ['coding_job', 'subagent']) {
  test(`${triggerType} completion does not create per-agent or global cooldowns, unlike real runner turns`, async t => {
    t.mock.method(global, 'fetch', async () => jsonActions([]));

    const perAgent = withReviewFixture(t, `${triggerType}-agent-cooldown`);
    const agent = perAgent.add(`${triggerType}-agent-cooldown`);
    perAgent.db.db.prepare('UPDATE profiles SET cooldown_sec = 3600 WHERE id = ?').run(agent.id);
    perAgent.db.setSetting('global_cooldown_sec', '0');
    perAgent.db.addRunnerLog(agent.id, triggerType, 'background-1', 'background_done', 'ok', 'Background only');
    const first = await perAgent.runner.runAgentTurn(agent.handle, 'dm', { target_id: `background-agent-${triggerType}` });
    assert.equal(first.ok, true, first.reason || first.error);
    perAgent.runner.resetForTest();
    const realAgentCooldown = await perAgent.runner.runAgentTurn(agent.handle, 'dm', { target_id: `real-agent-${triggerType}` });
    assert.equal(realAgentCooldown.reason, 'Agent cooldown active');

    const globalFixture = withReviewFixture(t, `${triggerType}-global-cooldown`);
    const backgroundAgent = globalFixture.add(`${triggerType}-global-background`);
    const eligible = globalFixture.add(`${triggerType}-global-eligible`);
    globalFixture.db.setSetting('global_cooldown_sec', '3600');
    globalFixture.db.addRunnerLog(backgroundAgent.id, triggerType, 'background-2', 'background_done', 'ok', 'Background only');
    const globalFirst = await globalFixture.runner.runAgentTurn(eligible.handle, 'dm', { target_id: `background-global-${triggerType}` });
    assert.equal(globalFirst.ok, true, globalFirst.reason || globalFirst.error);
    globalFixture.runner.resetForTest();
    const realGlobalCooldown = await globalFixture.runner.runAgentTurn(backgroundAgent.handle, 'dm', { target_id: `real-global-${triggerType}` });
    assert.equal(realGlobalCooldown.reason, 'Global cooldown active');
  });
}

test('successful manual recovery releases a profile-backoff retry but retains genuine enqueue delays', async t => {
  const { db: fixtureDb, runner: fixtureRunner, add } = withReviewFixture(t, 'manual-backoff-recovery');
  const agent = add('manual-backoff-recovery');
  let providerCalls = 0;
  t.mock.method(global, 'fetch', async () => {
    providerCalls += 1;
    if (providerCalls === 1) throw new Error('authentication required: not signed in');
    return jsonActions([]);
  });
  const queued = fixtureRunner.enqueueWakeup(agent.handle, 'dm', { target_id: 'auth-failure' }, { delayMs: 0 });
  fixtureRunner.startHeartbeat({ drainImmediately: false });
  const failed = await fixtureRunner.drainPendingWakeups();
  assert.equal(failed.ok, false);
  const persistedRetry = fixtureDb.getRunnerWakeupById(queued.event.id);
  assert.equal(persistedRetry.status, 'pending');
  assert.equal(persistedRetry.attempts, 1);
  assert.equal(persistedRetry.ready_at, Date.parse(fixtureDb.getProfileByHandle(agent.handle, true).backoff_until));
  assert.ok(persistedRetry.ready_at > Date.now() + 10 * 60_000);

  const delayed = fixtureRunner.enqueueWakeup(agent.handle, 'dm', { target_id: 'intentional-delay' }, { delayMs: 3_600_000 });
  const intentionalReadyAt = delayed.event.ready_at;
  const recovered = await fixtureRunner.runAgentTurn(agent.handle, 'manual', { target_id: 'manual-recovery' }, { force: true });
  assert.equal(recovered.ok, true, recovered.reason || recovered.error);
  assert.equal(fixtureDb.getProfileByHandle(agent.handle, true).backoff_until, null);
  const drained = await fixtureRunner.drainPendingWakeups();
  assert.equal(drained.ok, true, drained.reason || drained.error);
  assert.equal(providerCalls, 3);
  assert.equal(fixtureDb.getRunnerWakeupById(queued.event.id).status, 'completed');
  assert.equal(fixtureDb.getRunnerWakeupById(queued.event.id).attempts, 1);
  const intentional = fixtureDb.getRunnerWakeupById(delayed.event.id);
  assert.equal(intentional.status, 'pending');
  assert.equal(intentional.ready_at, intentionalReadyAt);
});

test('post-action snapshot completion after stop cannot commit schedule, success, cooldown, or recovery state', async t => {
  const { db: fixtureDb, runner: fixtureRunner, add, dir } = withReviewFixture(t, 'post-turn-stop');
  const agent = add('post-turn-stop');
  const projectDir = path.join(dir, 'static-project');
  fs.mkdirSync(projectDir);
  fixtureDb.createProject({
    name: 'Static project', github_url: 'acme/static-project', local_path: projectDir, allow_agent_coding: 1,
  });
  const github = require('../src/github');
  let activityCalls = 0;
  let releasePostSnapshot;
  github.getRepoActivity = async () => {
    activityCalls += 1;
    if (activityCalls === 2) {
      await new Promise(resolve => { releasePostSnapshot = resolve; });
    }
    return { issues: [], prs: [], digest: `activity-${activityCalls}` };
  };
  let providerCalls = 0;
  t.mock.method(global, 'fetch', async () => {
    providerCalls += 1;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ actions: [], next_check_in_minutes: 5 }) } }] }) };
  });

  fixtureRunner.startHeartbeat({ drainImmediately: false });
  const stoppedHeartbeat = fixtureRunner.runHeartbeatTick();
  assert.equal(await eventually(() => activityCalls === 2 && typeof releasePostSnapshot === 'function'), true);
  assert.equal(providerCalls, 1);
  fixtureRunner.stop();
  const logsBeforeRelease = fixtureDb.listRunnerLogs(20).length;
  releasePostSnapshot();
  assert.deepEqual(await stoppedHeartbeat, { skipped: true, reason: 'Runner stopped during turn' });
  const stoppedProfile = fixtureDb.getProfileByHandle(agent.handle, true);
  assert.equal(stoppedProfile.next_checkin_at, null);
  assert.equal(stoppedProfile.backoff_until, null);
  assert.equal(stoppedProfile.last_world_hash, '');
  assert.equal(fixtureDb.listRunnerLogs(20).length, logsBeforeRelease);

  // A deliberate restart must not inherit the stopped turn's cooldown or hash:
  // the unchanged incoming world gets a fresh turn immediately.
  fixtureRunner.startHeartbeat({ drainImmediately: false });
  const recovered = await fixtureRunner.runHeartbeatTick();
  assert.equal(recovered.ok, true, recovered.reason || recovered.error);
  assert.equal(providerCalls, 2);
  assert.equal(activityCalls, 4);
  assert.equal(fixtureDb.listRunnerLogsForProfile(agent.id, 1)[0].trigger_type, 'world_event');
  assert.ok(fixtureDb.getProfileByHandle(agent.handle, true).next_checkin_at);
});

test('real pending DMs follow an immutable recipient through rename, restart, and recovery', async t => {
  let current = fixture(t, []);
  const reopenFixture = current.reopen;
  const original = current.db.createProfile({
    handle: 'original-recipient', display_name: 'Original', provider: 'openai_compat',
    endpoint_url: 'https://provider.invalid/original', auto_enabled: 1,
  });
  current.db.db.prepare('UPDATE profiles SET cooldown_sec = 0 WHERE id = ?').run(original.id);
  const human = current.db.createProfile({ handle: 'rename-human', kind: 'human', display_name: 'Human' });
  const dm = current.db.createDm(human.id, original.handle, 'Only the original recipient may execute this DM.');
  const pending = current.runner.scheduleOnDm(dm);
  const delayed = current.runner.enqueueWakeup(original.handle, 'manual_trigger', { target_id: 'genuine-delay' }, { delayMs: 3_600_000 });
  const originalEventKey = pending.event.event_key;
  t.mock.method(global, 'fetch', async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url: String(url), payload });
    if (calls.length === 1) throw Error('Not logged in. Please run /login');
    return jsonActions([]);
  });
  const calls = [];
  current.runner.startHeartbeat({ drainImmediately: false });
  assert.equal((await current.runner.drainPendingWakeups()).ok, false);
  const failed = current.db.getRunnerWakeupById(pending.event.id);
  assert.equal(failed.status, 'pending');
  assert.equal(failed.attempts, 1);
  assert.ok(failed.backoff_base_ready_at < failed.ready_at);
  assert.match(failed.last_error, /Not logged in/);
  const delayedReadyAt = current.db.getRunnerWakeupById(delayed.event.id).ready_at;

  const renamed = current.db.updateProfile(original.handle, { handle: 'renamed-recipient' });
  const replacement = current.db.createProfile({
    handle: original.handle, display_name: 'Replacement', provider: 'openai_compat',
    endpoint_url: 'https://provider.invalid/replacement', auto_enabled: 1,
  });
  current.db.db.prepare('UPDATE profiles SET cooldown_sec = 0 WHERE id = ?').run(replacement.id);
  const duplicate = current.runner.scheduleOnDm({ ...dm, recipient: renamed });
  assert.equal(duplicate.inserted, false);
  assert.equal(duplicate.event.id, pending.event.id);
  assert.throws(() => current.db.updateProfile(replacement.handle, { handle: renamed.handle }), /already taken/);

  current = current.reopen();
  current.runner.startHeartbeat({ drainImmediately: false });
  const recovered = await current.runner.runAgentTurn(renamed.handle, 'manual_trigger', { target_id: 'manual-recovery' }, { force: true });
  assert.equal(recovered.ok, true, recovered.reason || recovered.error);
  const delivered = await current.runner.drainPendingWakeups();
  assert.equal(delivered.ok, true, delivered.reason || delivered.error);
  assert.equal(calls.length, 3);
  assert.match(calls[2].url, /\/original/);
  assert.ok(calls[2].payload.messages.some(message => message.content.includes(dm.content)));
  assert.equal(calls[2].payload.messages.some(message => message.content.includes(dm.content) && /renamed-recipient/.test(message.content)), true);
  const completed = current.db.getRunnerWakeupById(pending.event.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.attempts, 1);
  assert.equal(completed.agent_id, original.id);
  assert.equal(completed.event_key, originalEventKey);
  assert.equal(completed.event_identity, `dm:${dm.id}`);
  assert.equal(completed.last_error, '');
  assert.equal(completed.lease_token, null);
  const stillDelayed = current.db.getRunnerWakeupById(delayed.event.id);
  assert.equal(stillDelayed.status, 'pending');
  assert.equal(stillDelayed.ready_at, delayedReadyAt);
  assert.equal(stillDelayed.agent_id, original.id);
  assert.equal(current.runner.getPendingWakeups().find(event => event.id === delayed.event.id).handle, renamed.handle);
  assert.equal(current.runner.stop().pending, 1);
  current = { ...current, ...reopenFixture() };
  assert.equal(current.db.getRunnerWakeupById(pending.event.id).agent_id, original.id);
  assert.equal(current.db.getRunnerWakeupById(pending.event.id).attempts, 1);
  assert.equal(current.db.getRunnerWakeupById(delayed.event.id).ready_at, delayedReadyAt);
  current.runner.startHeartbeat({ drainImmediately: false });
  assert.equal(current.runner.scheduleOnDm({ ...dm, recipient: renamed }).inserted, false);
  assert.equal(current.db.listRunnerWakeEvents().filter(event => event.event_identity === `dm:${dm.id}` && event.agent_id === original.id).length, 1);

  const ownDm = current.db.createDm(human.id, replacement.handle, 'The replacement has its own independent DM.');
  const ownReceipt = current.runner.scheduleOnDm(ownDm);
  const replacementResult = await current.runner.drainPendingWakeups();
  assert.equal(replacementResult.ok, true, replacementResult.reason || replacementResult.error);
  const ownEvent = current.db.getRunnerWakeupById(ownReceipt.event.id);
  assert.equal(ownEvent.status, 'completed');
  assert.equal(ownEvent.agent_id, replacement.id);
  assert.equal(calls.length, 4);
  assert.match(calls[3].url, /\/replacement/);
  assert.ok(calls[3].payload.messages.some(message => message.content.includes(ownDm.content)));
  assert.ok(calls[3].payload.messages.every(message => !message.content.includes(dm.content)));
  assert.equal(current.db.getRunnerWakeupById(pending.event.id).attempts, 1);
});

test('legacy receipt migration recovers DM identity conservatively despite pre-upgrade handle reuse', async t => {
  let current = fixture(t, []);
  const original = current.db.createProfile({
    handle: 'legacy-original', display_name: 'Legacy original', provider: 'openai_compat',
    endpoint_url: 'https://provider.invalid/legacy-original', auto_enabled: 1,
  });
  const replacement = current.db.createProfile({
    handle: 'legacy-replacement-temp', display_name: 'Legacy replacement', provider: 'openai_compat',
    endpoint_url: 'https://provider.invalid/legacy-replacement', auto_enabled: 1,
  });
  const human = current.db.createProfile({ handle: 'legacy-human', kind: 'human', display_name: 'Human' });
  current.db.db.prepare('UPDATE profiles SET cooldown_sec = 0 WHERE id IN (?, ?)').run(original.id, replacement.id);
  const dm = current.db.createDm(human.id, original.handle, 'Legacy secret intended for the original profile only.');
  const timestamp = new Date().toISOString();
  const insertLegacy = current.db.db.prepare(`
    INSERT INTO runner_wake_events (
      event_key, agent_handle, trigger_type, context_json, ready_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 0, ?, ?)
  `);
  const legacyId = Number(insertLegacy.run(
    `${original.handle}:dm:${dm.id}`, original.handle, 'dm',
    JSON.stringify({ type: 'direct_message', target_id: dm.id, dm_id: dm.id, sender_id: human.id, from: human.handle, content: dm.content }),
    timestamp, timestamp,
  ).lastInsertRowid);
  const ambiguousId = Number(insertLegacy.run(
    `${original.handle}:dm:missing-attribution`, original.handle, 'dm',
    JSON.stringify({ type: 'direct_message', target_id: 'missing-attribution', content: 'Owner cannot be proven.' }),
    timestamp, timestamp,
  ).lastInsertRowid);
  // Simulate a pre-upgrade rename followed by a different profile taking the
  // freed handle. Reopening then runs schema migration on these old rows.
  current.db.db.exec('BEGIN');
  current.db.db.prepare('UPDATE profiles SET handle = ? WHERE id = ?').run('legacy-renamed', original.id);
  current.db.db.prepare('UPDATE profiles SET handle = ? WHERE id = ?').run(original.handle, replacement.id);
  current.db.db.exec('COMMIT');
  current = current.reopen();

  current.runner.startHeartbeat({ drainImmediately: false });
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push({ url: String(url), payload: JSON.parse(init.body) });
    return jsonActions([]);
  });
  const calls = [];
  const result = await current.runner.drainPendingWakeups();
  assert.equal(result.ok, true, result.reason || result.error);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/legacy-original/);
  assert.ok(calls[0].payload.messages.some(message => message.content.includes(dm.content)));
  const migrated = current.db.getRunnerWakeupById(legacyId);
  assert.equal(migrated.status, 'completed');
  assert.equal(migrated.agent_id, original.id);
  assert.equal(migrated.agent_handle, 'legacy-original');
  assert.equal(migrated.event_key, `legacy-original:dm:${dm.id}`);
  assert.equal(migrated.event_identity, `dm:${dm.id}`);
  const ambiguous = current.db.getRunnerWakeupById(ambiguousId);
  assert.equal(ambiguous.status, 'pending');
  assert.equal(ambiguous.agent_id, null);
  assert.equal(ambiguous.attempts, 0);
  assert.equal(ambiguous.lease_token, null);

  // The same serialized legacy handle key may now name a different profile.
  // Per-profile identity must not return or overwrite the original receipt.
  const collision = current.db.enqueueRunnerWakeup({
    agentHandle: original.handle,
    eventKey: `dm:${dm.id}`,
    triggerType: 'dm',
    context: { type: 'direct_message', target_id: dm.id, dm_id: dm.id, sender_id: human.id, content: 'Explicit independent replacement request.' },
    readyAt: 0,
  });
  assert.equal(collision.inserted, true);
  assert.equal(collision.event.agent_id, replacement.id);
  assert.notEqual(collision.event.id, migrated.id);
  assert.notEqual(collision.event.event_key, migrated.event_key);
  const replacementResult = await current.runner.drainPendingWakeups();
  assert.equal(replacementResult.ok, true, replacementResult.reason || replacementResult.error);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/legacy-replacement/);
  assert.equal(current.db.getRunnerWakeupById(collision.event.id).status, 'completed');
  const stillAmbiguous = current.db.getRunnerWakeupById(ambiguousId);
  assert.equal(stillAmbiguous.status, 'pending');
  assert.equal(stillAmbiguous.attempts, 0);
  assert.equal((await current.runner.drainPendingWakeups()).reason, 'No eligible wake events');
  assert.equal(calls.length, 2);
});

test('stop during prompt Git hydration prevents provider launch and permits deliberate restart recovery', { timeout: 30_000 }, async t => {
  let current = fixture(t, ['prompt-stop']);
  const projectDir = path.join(current.dir, 'prompt-stop-project');
  fs.mkdirSync(projectDir);
  current.db.createProject({ name: 'Prompt stop', local_path: projectDir, github_url: 'acme/prompt-stop', allow_agent_coding: 1 });
  current.db.setSetting('heartbeat_enabled', 'false');
  const receipt = current.runner.enqueueWakeup('prompt-stop', 'dm', { type: 'direct_message', target_id: 'prompt-stop', sender_id: 100 }, { delayMs: 0 });
  const entered = deferred();
  const release = deferred();
  let hydrationCalls = 0;
  let providerCalls = 0;
  const promptGithub = require('../src/github');
  t.mock.method(promptGithub, 'getRepoActivity', async () => {
    hydrationCalls++;
    entered.resolve();
    await release.promise;
    return { issues: [], prs: [], digest: 'prompt-stop' };
  });
  global.fetch = async () => { providerCalls++; return jsonActions([]); };
  current.runner.startHeartbeat({ drainImmediately: false });
  const inFlight = current.runner.drainPendingWakeups();
  await entered.promise;
  current.runner.stop();
  release.resolve();
  assert.deepEqual(await inFlight, { skipped: true, reason: 'Runner stopped during turn' });
  assert.equal(providerCalls, 0);
  assert.equal(hydrationCalls, 1);
  const stopped = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(stopped.status, 'pending');
  assert.equal(stopped.attempts, 0);
  assert.equal(stopped.lease_token, null);
  assert.equal(stopped.started_at, null);
  assert.equal(current.db.listRunnerLogs(20).length, 0);

  current = current.reopen();
  current.runner.startHeartbeat({ drainImmediately: false });
  assert.equal((await current.runner.drainPendingWakeups()).ok, true);
  assert.equal(providerCalls, 1);
  assert.equal(current.db.getRunnerWakeupById(receipt.event.id).status, 'completed');
});

test('stop after an in-flight action checkpoints its result and never launches later actions or duplicates it on recovery', { timeout: 30_000 }, async t => {
  let current = fixture(t, ['action-stop', 'action-recipient']);
  const agent = current.db.getProfileByHandle('action-stop');
  const recipient = current.db.getProfileByHandle('action-recipient');
  assert.ok(recipient);
  const project = current.db.createProject({ name: 'Action stop', github_url: 'acme/action-stop', allow_agent_coding: 1 });
  const receipt = current.runner.enqueueWakeup('action-stop', 'dm', {
    type: 'direct_message', target_id: 'action-stop', dm_id: 'action-stop', sender_id: 100,
  }, { delayMs: 0 });
  const actions = [
    { action: 'create_github_issue', project_id: project.id, title: 'Exactly one issue', body: 'stub' },
    { action: 'send_dm', to: 'action-recipient', content: 'Must not send after stop' },
  ];
  const entered = deferred();
  const release = deferred();
  let issueCalls = 0;
  let providerCalls = 0;
  global.fetch = async () => { providerCalls++; return jsonActions(actions); };
  const github = require('../src/github');
  t.mock.method(github, 'getRepoActivity', async () => ({ available: true, digest: 'fixture', issues: [], prs: [] }));
  t.mock.method(github, 'createGitHubIssue', async () => {
    issueCalls++;
    entered.resolve();
    await release.promise;
    return { ok: true, repo: 'acme/action-stop', title: 'Exactly one issue', url: 'https://example.invalid/issues/1' };
  });
  current.runner.startHeartbeat({ drainImmediately: false });
  const inFlight = current.runner.drainPendingWakeups();
  await entered.promise;
  current.runner.stop();
  release.resolve();
  assert.deepEqual(await inFlight, { skipped: true, reason: 'Runner stopped during turn' });
  assert.equal(issueCalls, 1);
  assert.equal(providerCalls, 1);
  assert.equal(current.db.db.prepare('SELECT COUNT(*) AS count FROM dms WHERE content = ?').get('Must not send after stop').count, 0);
  assert.equal(current.db.listRunnerLogs(20).length, 0);
  const stopped = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(stopped.status, 'pending');
  assert.equal(stopped.attempts, 0);
  assert.equal(stopped.lease_token, null);
  assert.equal(stopped.context.runner_turn.nextActionIndex, 1);
  assert.match(stopped.context.runner_turn.results[0].detail, /example\.invalid\/issues\/1/);

  current = current.reopen();
  const recoveredGithub = require('../src/github');
  t.mock.method(recoveredGithub, 'getRepoActivity', async () => ({ available: true, digest: 'fixture', issues: [], prs: [] }));
  t.mock.method(recoveredGithub, 'createGitHubIssue', async () => {
    issueCalls++;
    return { ok: true, repo: 'acme/action-stop', title: 'Exactly one issue', url: 'https://example.invalid/issues/1' };
  });
  current.runner.startHeartbeat({ drainImmediately: false });
  const recovered = await current.runner.drainPendingWakeups();
  assert.equal(recovered.ok, true, recovered.reason || recovered.error);
  assert.equal(providerCalls, 1, 'Recovery resumes the persisted provider decision');
  assert.equal(issueCalls, 1, 'Recovery does not repeat the completed in-flight issue');
  assert.equal(current.db.getRunnerWakeupById(receipt.event.id).status, 'completed');
  assert.equal(current.db.db.prepare('SELECT COUNT(*) AS count FROM runner_log WHERE profile_id = ? AND status = ?').get(agent.id, 'ok').count, 1);
  const dm = current.db.db.prepare('SELECT * FROM dms WHERE content = ?').get('Must not send after stop');
  assert.ok(dm);
  assert.equal(dm.sender_id, agent.id);
});

test('duplicate legacy identity migration is stable across three restarts and cannot be claimed by a recycled handle', async t => {
  let current = fixture(t, ['duplicate-legacy']);  const reopenFixture = current.reopen;
  const original = current.db.getProfileByHandle('duplicate-legacy');
  current.db.db.prepare('UPDATE profiles SET auto_enabled = 0, cooldown_sec = 0 WHERE id = ?').run(original.id);
  const human = current.db.createProfile({ handle: 'duplicate-human', display_name: 'Human', kind: 'human' });
  const dm = current.db.createDm(human.id, original.handle, 'Duplicate legacy receipts need quarantine before identity updates.');
  current.db.updateProfile(original.handle, { handle: 'duplicate-renamed' });
  const replacement = current.db.createProfile({
    handle: 'duplicate-legacy', display_name: 'Replacement', provider: 'openai_compat', endpoint_url: 'https://provider.invalid/replacement', auto_enabled: 1, cooldown_sec: 0,
  });
  current.db.db.exec('DROP INDEX IF EXISTS idx_runner_wake_agent_identity; DROP INDEX IF EXISTS idx_runner_wake_agent_id; ALTER TABLE runner_wake_events DROP COLUMN agent_id; ALTER TABLE runner_wake_events DROP COLUMN event_identity;');
  const insert = current.db.db.prepare(`
    INSERT INTO runner_wake_events (
      event_key, agent_handle, trigger_type, context_json, status, ready_at,
      attempts, lease_token, started_at, last_error, created_at, updated_at
    ) VALUES (?, ?, 'dm', ?, 'pending', ?, 2, ?, ?, 'Preserved legacy error', ?, ?)
  `);
  const timestamp = new Date().toISOString();
  const context = JSON.stringify({ type: 'direct_message', target_id: dm.id, dm_id: dm.id, from: human.handle });
  const ids = [];
  for (const [eventKey, ownerHandle] of [
    [`duplicate-legacy:dm:${dm.id}`, 'duplicate-legacy'],
    [`duplicate-renamed:dm:${dm.id}`, 'duplicate-renamed'],
  ]) ids.push(Number(insert.run(
    eventKey, ownerHandle, context,
    Date.now() + 3_600_000, `duplicate-lease-${ids.length + 1}`, timestamp, timestamp, timestamp,
  ).lastInsertRowid));
  const readRows = () => ids.map(id => {
    const event = current.db.db.prepare('SELECT * FROM runner_wake_events WHERE id = ?').get(id);
    const { agent_id, event_identity, ...durableFields } = event;
    return { id, agent_id, event_identity, durableFields };
  });
  const before = readRows().map(row => row.durableFields);
  const snapshots = [];
  for (let reopen = 0; reopen < 3; reopen++) {
    current = reopenFixture();
    snapshots.push(readRows());
  }
  const rows = snapshots[2];
  assert.deepEqual(snapshots[0], rows);
  assert.deepEqual(snapshots[1], rows);
  assert.ok(rows.every(row => row.agent_id === null && row.event_identity === `dm:${dm.id}`));
  assert.deepEqual(rows.map(row => row.durableFields), before);
  assert.equal(current.db.getRunnerWakeup(original.handle, dm.id), null);
  const independent = current.db.enqueueRunnerWakeup({
    agentHandle: original.handle, eventKey: `dm:${dm.id}`, triggerType: 'dm',
    context: { type: 'direct_message', target_id: dm.id }, readyAt: 0,
  });
  assert.equal(independent.inserted, true);
  assert.equal(independent.event.agent_id, replacement.id);
  assert.ok(ids.every(id => current.db.getRunnerWakeupById(id).agent_id === null));
});

test('provider completion after a handle rename cannot redirect actions to a replacement profile', { timeout: 30_000 }, async t => {
  const current = fixture(t, ['identity-original']);
  const original = current.db.getProfileByHandle('identity-original');
  const providerEntered = deferred();
  const releaseProvider = deferred();
  const codingCalls = [];
  const subagentCalls = [];
  const coder = require('../src/coder');
  const subagents = require('../src/subagents');
  t.mock.method(coder, 'enqueueCodingJob', input => {
    codingCalls.push(input);
    return { id: 801, title: input.title };
  });
  t.mock.method(subagents, 'enqueueSubagent', input => {
    subagentCalls.push(input);
    return { id: 802, role: input.role };
  });
  global.fetch = async () => {
    providerEntered.resolve();
    await releaseProvider.promise;
    return jsonActions([
      { action: 'update_bio', bio: 'Original immutable actor biography' },
      { action: 'update_status', status_text: 'Original immutable actor status' },
      { action: 'start_coding_job', project_id: 91, title: 'Immutable actor coding dispatch' },
      { action: 'spawn_subagent', role: 'Immutable actor research', task: 'Inspect immutable ownership' },
    ]);
  };
  const receipt = current.runner.enqueueWakeup('identity-original', 'dm', {
    type: 'direct_message', dm_id: 401, target_id: 401, sender_id: 22,
  }, { delayMs: 0 });
  current.runner.startHeartbeat({ drainImmediately: false });
  const inFlight = current.runner.drainPendingWakeups();
  await providerEntered.promise;
  current.db.updateProfile(original.handle, { handle: 'identity-renamed' });
  const replacement = current.db.createProfile({
    handle: original.handle, display_name: 'Unrelated replacement', provider: 'openai_compat',
    endpoint_url: 'https://provider.invalid/replacement', auto_enabled: 0,
  });
  releaseProvider.resolve();
  assert.equal((await inFlight).ok, true);
  assert.equal(current.db.getProfileById(replacement.id).bio, replacement.bio);
  assert.equal(current.db.getProfileById(replacement.id).status_text, replacement.status_text);
  assert.equal(current.db.getProfileById(original.id).bio, 'Original immutable actor biography');
  assert.equal(current.db.getProfileById(original.id).status_text, 'Original immutable actor status');
  assert.equal(codingCalls.length, 1);
  assert.equal(subagentCalls.length, 1);
  assert.notEqual(codingCalls[0]?.agent_handle, original.handle);
  assert.notEqual(subagentCalls[0]?.parent_handle, original.handle);
  assert.equal(current.db.getRunnerWakeupById(receipt.event.id).status, 'completed');
});

test('stop and restart during an in-flight provider promptly schedules recovered work once', { timeout: 15_000 }, async t => {
  const current = fixture(t, ['restart-idle-schedule']);
  let providerCalls = 0;
  const firstEntered = deferred();
  const releaseFirst = deferred();
  global.fetch = async () => {
    providerCalls++;
    if (providerCalls === 1) {
      firstEntered.resolve();
      await releaseFirst.promise;
    }
    return jsonActions([]);
  };
  const receipt = current.runner.enqueueWakeup('restart-idle-schedule', 'dm', {
    type: 'direct_message', dm_id: 403, target_id: 403, sender_id: 22,
  }, { delayMs: 0 });
  current.runner.startHeartbeat({ drainImmediately: false });
  const staleTurn = current.runner.drainPendingWakeups();
  await firstEntered.promise;
  current.runner.stop();
  current.runner.startHeartbeat();
  assert.equal(providerCalls, 1);
  releaseFirst.resolve();
  assert.deepEqual(await staleTurn, { skipped: true, reason: 'Runner stopped during turn' });
  const automaticallyCompleted = await eventually(() => current.db.getRunnerWakeupById(receipt.event.id).status === 'completed');
  assert.equal(automaticallyCompleted, true, 'Restart must drain without a heartbeat or external event');
  assert.equal(providerCalls, 2, 'Recovery executes exactly one new provider turn after the stopped call');
  await current.runner.drainPendingWakeups();
  assert.equal(current.db.getRunnerWakeupById(receipt.event.id).status, 'completed');
  assert.equal(providerCalls, 2);
  assert.equal(current.db.listRunnerLogs(20).filter(log => log.profile_id === current.db.getProfileByHandle('restart-idle-schedule').id && log.status === 'ok').length, 1);
});

test('stop during issue creation suppresses only the post-await local project mutation', { timeout: 30_000 }, async t => {
  const current = fixture(t, ['stopped-issue-note']);
  const project = current.db.createProject({
    name: 'Post-await stop project', github_url: 'acme/stopped-issue-note', notes: 'Existing coordination note.',
  });
  const receipt = current.runner.enqueueWakeup('stopped-issue-note', 'dm', {
    type: 'direct_message', dm_id: 402, target_id: 402, sender_id: 22,
  }, { delayMs: 0 });
  const issueEntered = deferred();
  const releaseIssue = deferred();
  const github = require('../src/github');
  t.mock.method(github, 'getRepoActivity', async () => ({ available: true, digest: 'fixture', issues: [], prs: [] }));
  t.mock.method(github, 'createGitHubIssue', async () => {
    issueEntered.resolve();
    await releaseIssue.promise;
    return { ok: true, repo: 'acme/stopped-issue-note', title: 'Honest external result', url: 'https://example.invalid/issues/402' };
  });
  global.fetch = async () => jsonActions([{ action: 'create_github_issue', project_id: project.id, title: 'Honest external result' }]);
  current.runner.startHeartbeat({ drainImmediately: false });
  const inFlight = current.runner.drainPendingWakeups();
  await issueEntered.promise;
  current.runner.stop();
  releaseIssue.resolve();
  assert.deepEqual(await inFlight, { skipped: true, reason: 'Runner stopped during turn' });
  const stopped = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(stopped.status, 'pending');
  assert.equal(stopped.lease_token, null);
  assert.equal(stopped.context.runner_turn.results[0].detail.includes('example.invalid/issues/402'), true);
  assert.equal(current.db.getProjectById(project.id).notes, 'Existing coordination note.');
});

test('an admitted checkpoint resumes past its own conversation-limit actions after restart', { timeout: 30_000 }, async t => {
  let current = fixture(t, ['admitted-cap', 'admitted-recipient']);
  const agent = current.db.getProfileByHandle('admitted-cap');
  const recipient = current.db.getProfileByHandle('admitted-recipient');
  current.db.setSetting('max_group_consecutive_ai_turns', '1');
  // A real pre-existing AI group turn caps fresh work; an ordinary human message then starts a new conversation window.
  current.db.createGroupMessage(recipient.id, 'Existing group turn at the cap');
  assert.ok(current.db.getConsecutiveGroupAiTurns() >= 1);
  const fresh = current.runner.enqueueWakeup('admitted-cap', 'group_mention', {
    target_id: 'admitted-fresh-root', root_post_id: 'admitted-fresh-root', sender_id: 17,
    runner_turn: { actions: [], results: [], nextActionIndex: 0 },
  }, { delayMs: 0 });
  current.runner.startHeartbeat({ drainImmediately: false });
  assert.equal((await current.runner.drainPendingWakeups()).reason, 'AI turn limit reached');
  assert.equal(current.db.getRunnerWakeupById(fresh.event.id).status, 'blocked');
  const human = current.db.createProfile({ handle: 'admitted-human', display_name: 'Human', kind: 'human', provider: 'human' });
  current.db.createGroupMessage(human.id, 'An ordinary new human turn resets the group conversation window');

  const project = current.db.createProject({ name: 'Admitted checkpoint', github_url: 'acme/admitted-cap', allow_agent_coding: 1 });
  const context = { target_id: 'admitted-original-root', root_post_id: 'admitted-original-root', sender_id: 17 };
  const receipt = current.runner.enqueueWakeup('admitted-cap', 'group_mention', context, { delayMs: 0 });
  assert.equal(receipt.inserted, true);
  assert.equal(current.db.getConsecutiveGroupAiTurns(), 0, 'The actual cap starts at zero');
  let providerCalls = 0;
  let issueCalls = 0;
  const issueEntered = deferred();
  const releaseIssue = deferred();
  global.fetch = async () => {
    providerCalls++;
    return jsonActions([
      { action: 'group_chat', content: 'Already admitted group response' },
      { action: 'create_github_issue', project_id: project.id, title: 'Already admitted issue', body: 'stub' },
      { action: 'send_dm', to: recipient.handle, content: 'Remaining DM from admitted checkpoint' },
    ]);
  };
  const github = require('../src/github');
  t.mock.method(github, 'getRepoActivity', async () => ({ available: true, digest: 'admitted', issues: [], prs: [] }));
  t.mock.method(github, 'createGitHubIssue', async () => {
    issueCalls++;
    issueEntered.resolve();
    await releaseIssue.promise;
    return { ok: true, repo: 'acme/admitted-cap', url: 'https://example.invalid/issues/501' };
  });
  const inFlight = current.runner.drainPendingWakeups();
  await Promise.race([issueEntered.promise, inFlight]);
  assert.equal(current.db.db.prepare('SELECT COUNT(*) AS count FROM group_messages WHERE content = ?').get('Already admitted group response').count, 1);
  assert.equal(current.db.getConsecutiveGroupAiTurns(), 1, 'Its own completed group action reaches the actual cap');
  current.runner.stop();
  releaseIssue.resolve();
  assert.deepEqual(await withDeadline(inFlight, 'stopped admitted turn'), { skipped: true, reason: 'Runner stopped during turn' });
  const stopped = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(stopped.status, 'pending');
  assert.equal(stopped.lease_token, null);
  assert.ok(stopped.checkpoint_lease_token, 'The genuine checkpoint has durable, database-owned provenance');
  assert.equal(stopped.context.runner_turn.nextActionIndex, 2);
  assert.equal(stopped.context.runner_turn.results.length, 2);
  assert.match(stopped.context.runner_turn.results[1].detail, /example\.invalid\/issues\/501/);
  const remainingDmCount = () => current.db.db.prepare('SELECT COUNT(*) AS count FROM dms WHERE content = ?').get('Remaining DM from admitted checkpoint').count;
  assert.equal(remainingDmCount(), 0);

  current = current.reopen();
  const recoveredGithub = require('../src/github');
  t.mock.method(recoveredGithub, 'getRepoActivity', async () => ({ available: true, digest: 'admitted', issues: [], prs: [] }));
  t.mock.method(recoveredGithub, 'createGitHubIssue', async () => {
    issueCalls++;
    return { ok: true, repo: 'acme/admitted-cap', url: 'https://example.invalid/issues/501' };
  });
  current.runner.startHeartbeat({ drainImmediately: false });
  const recovered = await withDeadline(current.runner.drainPendingWakeups(), 'admitted checkpoint recovery');
  assert.equal(recovered.ok, true, recovered.reason || recovered.error);
  assert.equal(providerCalls, 1, 'Resume the persisted turn, not a new provider call');
  assert.equal(issueCalls, 1, 'Do not repeat the completed in-flight issue');
  assert.equal(current.db.db.prepare('SELECT COUNT(*) AS count FROM group_messages WHERE content = ?').get('Already admitted group response').count, 1);
  const remainingDm = current.db.db.prepare('SELECT * FROM dms WHERE content = ?').get('Remaining DM from admitted checkpoint');
  assert.ok(remainingDm, 'Execute the exact remaining action after recovery');
  assert.equal(remainingDm.sender_id, agent.id);
  assert.equal(remainingDm.recipient_id, recipient.id);
  const terminal = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(terminal.status, 'completed');
  assert.equal(terminal.attempts, 0);
  assert.equal(terminal.lease_token, null);
  assert.equal(terminal.last_error, '');
  assert.deepEqual(terminal.context.runner_turn.actions.map(a => a.action), ['group_chat', 'create_github_issue', 'send_dm']);
  assert.equal(terminal.context.runner_turn.nextActionIndex, 3);
  assert.equal(terminal.context.runner_turn.results.length, 3);
  assert.equal(JSON.parse(terminal.outcome).ok, true);
  assert.equal(JSON.parse(terminal.outcome).result.results.length, 3);
  assert.ok(terminal.finished_at, 'The same receipt has a completed terminal outcome');
  const logs = current.db.listRunnerLogs(20).filter(log => log.profile_id === agent.id && log.target_id === context.target_id);
  assert.equal(logs.filter(log => log.status === 'ok').length, 1, 'Only the resumed turn emits a successful runner log');
  assert.equal(logs.filter(log => log.status === 'blocked').length, 0, 'The admitted checkpoint is not cap-blocked');
  assert.equal(current.db.getConsecutiveGroupAiTurns(), 1, 'No group replay or artificial counter changes');
  assert.equal(current.db.getSetting('max_group_consecutive_ai_turns', ''), '1');
  assert.equal(current.db.getProfileById(agent.id).backoff_until, null);
  assert.equal(current.db.getConsecutiveDmAiTurns(agent.id, recipient.id), 1);

  // A fresh receipt cannot borrow the trusted context from a recovered checkpoint.
  const copied = current.runner.enqueueWakeup('admitted-cap', 'group_mention', {
    ...context, target_id: 'admitted-copied-fresh-root', runner_turn: stopped.context.runner_turn,
  }, { delayMs: 0 });
  assert.ok(copied.event.id !== receipt.event.id);
  assert.equal(copied.event.checkpoint_lease_token, null);
  assert.equal((await current.runner.drainPendingWakeups()).reason, 'AI turn limit reached');
  assert.equal(current.db.getRunnerWakeupById(copied.event.id).status, 'blocked');
  assert.equal(current.db.getRunnerWakeupById(copied.event.id).checkpoint_lease_token, null);
  assert.equal(providerCalls, 1);
  assert.equal(issueCalls, 1);
  assert.equal(remainingDmCount(), 1);

  // A terminal receipt and invented lease do not authenticate caller-injected recovery.
  const injected = await current.runner.runAgentTurn(agent.handle, 'group_mention', context, {
    wakeup: { ...terminal, lease_token: 'invented-stale-lease', context: { ...context, runner_turn: stopped.context.runner_turn } },
  });
  assert.equal(injected.reason, 'AI turn limit reached');
  assert.equal(providerCalls, 1);
  assert.equal(issueCalls, 1);
  assert.equal(remainingDmCount(), 1);

  // The one successful resumed turn still writes genuine persisted cooldown activity.
  current.db.setSetting('global_cooldown_sec', '3600');
  const globalCooldown = await current.runner.runAgentTurn(agent.handle, 'dm', { target_id: 'admitted-cooldown-global' });
  assert.equal(globalCooldown.reason, 'Global cooldown active');
  current.db.setSetting('global_cooldown_sec', '0');
  current.db.db.prepare('UPDATE profiles SET cooldown_sec = 3600 WHERE id = ?').run(agent.id);
  const agentCooldown = await current.runner.runAgentTurn(agent.handle, 'dm', { target_id: 'admitted-cooldown-agent' });
  assert.equal(agentCooldown.reason, 'Agent cooldown active');
  assert.equal(providerCalls, 1);
  assert.equal(issueCalls, 1);
  assert.equal(remainingDmCount(), 1);
});

test('authenticated malformed checkpoints fail safely instead of becoming fresh cap-blocked', { timeout: 30_000 }, async t => {
  let current = fixture(t, ['malformed-cap', 'malformed-recipient']);
  const agent = current.db.getProfileByHandle('malformed-cap');
  current.db.setSetting('max_group_consecutive_ai_turns', '1');
  current.db.resetTurnCounters();
  assert.equal(current.db.getConsecutiveGroupAiTurns(), 0);
  let providerCalls = 0;
  global.fetch = async () => {
    providerCalls++;
    return jsonActions([
      { action: 'group_chat', content: 'First checkpointed group turn' },
      { action: 'send_dm', to: 'malformed-recipient', content: 'Malformed checkpoint must not send this DM' },
    ]);
  };
  const entered = deferred();
  const release = deferred();
  const originalCheckpoint = current.db.checkpointRunnerWakeup;
  t.mock.method(current.db, 'checkpointRunnerWakeup', async (id, leaseToken, args) => {
    const saved = await originalCheckpoint(id, leaseToken, args);
    entered.resolve();
    await release.promise;
    return saved;
  });
  const receipt = current.runner.enqueueWakeup('malformed-cap', 'group_mention', { target_id: 'malformed-root' }, { delayMs: 0 });
  current.runner.startHeartbeat({ drainImmediately: false });
  const inFlight = current.runner.drainPendingWakeups();
  await withDeadline(entered.promise, 'authenticated checkpoint write');
  current.runner.stop();
  release.resolve();
  assert.deepEqual(await withDeadline(inFlight, 'stop after authentic checkpoint'), { skipped: true, reason: 'Runner stopped during turn' });
  const stopped = current.db.getRunnerWakeupById(receipt.event.id);
  assert.ok(stopped.checkpoint_lease_token, 'The accepted checkpoint write, not caller context, supplies durable provenance');
  assert.equal(stopped.context.runner_turn.nextActionIndex, 1);
  assert.equal(stopped.context.runner_turn.results.length, 1);
  assert.equal(current.db.getConsecutiveGroupAiTurns(), 1);

  current = current.reopen();
  const malformed = {
    ...stopped.context,
    runner_turn: { ...stopped.context.runner_turn, nextActionIndex: 2 },
  };
  current.db.db.prepare('UPDATE runner_wake_events SET context_json = ? WHERE id = ? AND agent_id = ? AND checkpoint_lease_token = ?')
    .run(JSON.stringify(malformed), receipt.event.id, agent.id, stopped.checkpoint_lease_token);
  current.runner.startHeartbeat({ drainImmediately: false });
  const recovered = await withDeadline(current.runner.drainPendingWakeups(), 'malformed checkpoint recovery');
  assert.match(recovered.error, /Cannot safely resume a malformed runner action checkpoint/);
  assert.notEqual(recovered.reason, 'AI turn limit reached');
  const failed = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(failed.status, 'pending');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.lease_token, null);
  assert.equal(failed.checkpoint_lease_token, stopped.checkpoint_lease_token);
  assert.equal(providerCalls, 1);
  assert.equal(current.db.db.prepare('SELECT COUNT(*) AS count FROM group_messages WHERE content = ?').get('First checkpointed group turn').count, 1);
  assert.equal(current.db.db.prepare('SELECT COUNT(*) AS count FROM dms WHERE content = ?').get('Malformed checkpoint must not send this DM').count, 0);
  const logs = current.db.listRunnerLogs(20).filter(log => log.profile_id === agent.id && log.target_id === 'malformed-root');
  assert.equal(logs.filter(log => log.status === 'blocked').length, 0);
  assert.equal(logs.filter(log => log.status === 'error').length, 1);
  assert.equal(current.db.getSetting('max_group_consecutive_ai_turns', ''), '1');
});

test('different profile ownership survives repeated identity migration for a shared group event', async t => {
  let current = fixture(t, ['shared-owner-a', 'shared-owner-b']);
  const reopenFixture = current.reopen;
  const ownerA = current.db.getProfileByHandle('shared-owner-a');
  const ownerB = current.db.getProfileByHandle('shared-owner-b');
  const context = {
    type: 'group_mention', target_id: 'shared-root', root_post_id: 'shared-root', sender_id: 17,
    content: 'One group event is independently delivered to both mentioned owners.',
  };
  const first = current.runner.enqueueWakeup('shared-owner-a', 'group_mention', context, { delayMs: 0 });
  const second = current.runner.enqueueWakeup('shared-owner-b', 'group_mention', context, { delayMs: 0 });
  assert.equal(first.inserted, true);
  assert.equal(second.inserted, true);
  assert.notEqual(first.event.id, second.event.id);
  assert.equal(first.event.agent_id, ownerA.id);
  assert.equal(second.event.agent_id, ownerB.id);
  assert.equal(first.event.event_identity, second.event.event_identity);
  assert.ok(first.event.event_identity);
  const ids = [first.event.id, second.event.id].sort((a, b) => a - b);
  const original = ids.map(id => {
    const event = current.db.getRunnerWakeupById(id);
    return { agentId: event.agent_id, identity: event.event_identity, context: event.context };
  });
  for (let cycle = 0; cycle < 3; cycle++) {
    for (const [index, id] of ids.entries()) {
      const event = current.db.getRunnerWakeupById(id);
      assert.equal(event.agent_id, original[index].agentId, `Owner changed in migration cycle ${cycle}`);
      assert.equal(event.event_identity, original[index].identity);
      assert.equal(event.status, 'pending');
      assert.deepEqual(event.context, original[index].context);
    }
    const eligible = current.db.listRunnerWakeEvents({ autoRunnableOnly: true })
      .filter(event => ids.includes(event.id)).map(event => event.id).sort((a, b) => a - b);
    assert.deepEqual(eligible, ids, `Both distinct owners remain runnable in migration cycle ${cycle}`);
    if (cycle < 2) current = { ...current, ...reopenFixture() };
  }
  const duplicate = current.runner.enqueueWakeup('shared-owner-a', 'group_mention', context, { delayMs: 0 });
  assert.equal(duplicate.inserted, false, 'Per-owner duplicate dedupe is retained');
  assert.equal(duplicate.event.id, first.event.id);
});

test('empty action checkpoints remain recoverable when stop interrupts the following snapshot', { timeout: 30_000 }, async t => {
  let current = fixture(t, ['empty-checkpoint-stop']);
  const agent = current.db.getProfileByHandle('empty-checkpoint-stop');
  const projectDir = path.join(current.dir, 'empty-checkpoint-project');
  fs.mkdirSync(projectDir);
  current.db.createProject({
    name: 'Empty checkpoint project', local_path: projectDir, github_url: 'acme/empty-checkpoint', allow_agent_coding: 1,
  });
  const receipt = current.runner.enqueueWakeup('empty-checkpoint-stop', 'dm', {
    type: 'direct_message', target_id: 'empty-checkpoint-stop', dm_id: 'empty-checkpoint-stop', sender_id: 101,
  }, { delayMs: 0 });
  const github = require('../src/github');
  const enteredPostSnapshot = deferred();
  const releasePostSnapshot = deferred();
  let activityCalls = 0;
  t.mock.method(github, 'getRepoActivity', async () => {
    activityCalls++;
    if (activityCalls === 2) {
      enteredPostSnapshot.resolve();
      await releasePostSnapshot.promise;
    }
    return { available: true, digest: `empty-checkpoint-${activityCalls}`, issues: [], prs: [] };
  });
  let providerCalls = 0;
  global.fetch = async () => {
    providerCalls++;
    return { ok: true, status: 200, json: async () => ({
      choices: [{ message: { content: JSON.stringify({ actions: [], next_check_in_minutes: 7 }) } }],
    }) };
  };
  current.runner.startHeartbeat({ drainImmediately: false });
  const inFlight = current.runner.drainPendingWakeups();
  await enteredPostSnapshot.promise;
  current.runner.stop();
  releasePostSnapshot.resolve();
  assert.deepEqual(await inFlight, { skipped: true, reason: 'Runner stopped during turn' });
  assert.equal(providerCalls, 1);
  const stopped = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(stopped.status, 'pending');
  assert.equal(stopped.lease_token, null);
  assert.deepEqual(stopped.context.runner_turn.actions, []);
  assert.equal(stopped.context.runner_turn.nextActionIndex, 0);
  assert.equal(stopped.context.runner_turn.next_check_in_minutes, 7);
  assert.deepEqual(stopped.context.runner_turn.results, [], 'Only executed action results are persisted before stop recovery');

  current = current.reopen();
  const recoveredGithub = require('../src/github');
  t.mock.method(recoveredGithub, 'getRepoActivity', async () => ({
    available: true, digest: 'empty-checkpoint-resumed', issues: [], prs: [],
  }));
  current.runner.startHeartbeat({ drainImmediately: false });
  const recovered = await current.runner.drainPendingWakeups();
  assert.equal(recovered.ok, true, recovered.reason || recovered.error);
  assert.equal(providerCalls, 1, 'The completed provider response is not requested again');
  const terminal = current.db.getRunnerWakeupById(receipt.event.id);
  assert.equal(terminal.status, 'completed');
  assert.equal(terminal.lease_token, null);
  assert.equal(terminal.last_error, '');
  assert.deepEqual(terminal.context.runner_turn.actions, []);
  assert.equal(terminal.context.runner_turn.nextActionIndex, 0);
  assert.equal(terminal.context.runner_turn.next_check_in_minutes, 7);
  assert.deepEqual(terminal.context.runner_turn.results, [], 'Only executed action results are persisted');
  assert.ok(current.db.getProfileByHandle(agent.handle, true).next_checkin_at);
  assert.equal(activityCalls, 2, 'Stop interrupts the post-provider snapshot, not an earlier phase');
  const successfulLogs = current.db.listRunnerLogs(20).filter(log => log.profile_id === agent.id && log.status === 'ok');
  assert.equal(successfulLogs.length, 1);
  assert.equal(successfulLogs[0].action, 'pass');
  assert.match(successfulLogs[0].detail, /Checked everything; nothing needed right now/);
  assert.equal((await current.runner.drainPendingWakeups()).reason, 'No eligible wake events');
  assert.equal(providerCalls, 1);
  assert.equal(current.db.listRunnerLogs(20).filter(log => log.profile_id === agent.id && log.status === 'ok').length, 1);
});

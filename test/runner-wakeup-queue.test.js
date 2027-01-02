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
    runner.stop();
    db.db.close();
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

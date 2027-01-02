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

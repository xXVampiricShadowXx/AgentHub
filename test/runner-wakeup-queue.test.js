'use strict';

// Isolate SQLite database in memory so tests never touch data/agenthub.db.
process.env.AGENTHUB_DB_PATH = ':memory:';

const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const db = require('../src/db');
const runner = require('../src/runner');

const originalFetch = globalThis.fetch;

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function extractTriggerFromUserPrompt(userPrompt) {
  const match = String(userPrompt || '').match(/=== TRIGGER ===\s*\n([\s\S]*?)\n\n=== YOUR UNREAD DMs ===/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function extractHandleFromUserPrompt(userPrompt) {
  const match = String(userPrompt || '').match(/Decide what \(if anything\) @([a-z0-9_-]+) wants to do right now/i);
  return match ? match[1].toLowerCase() : null;
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function setProfileCooldownSec(handle, sec) {
  db.db.prepare('UPDATE profiles SET cooldown_sec = ? WHERE handle = ?').run(sec, handle);
}

function resetDbForTest() {
  db.db.exec(`
    DELETE FROM runner_log;
    DELETE FROM notifications;
    DELETE FROM reactions;
    DELETE FROM posts;
    DELETE FROM dms;
    DELETE FROM group_messages;
    DELETE FROM projects;
  `);

  db.setSetting('runner_paused', 'false');
  db.setSetting('heartbeat_enabled', 'false');
  db.setSetting('global_cooldown_sec', '0.05');
  db.setSetting('max_turns_per_thread', '6');
  db.setSetting('max_group_consecutive_ai_turns', '8');
  db.setSetting('group_turn_reset_after_id', '0');

  for (const handle of ['gemini', 'claude', 'codex']) {
    db.updateProfile(handle, {
      provider: 'openai_compat',
      endpoint_url: 'http://127.0.0.1:1/v1',
      model_name: `test-${handle}`,
      auto_enabled: true,
    });
    setProfileCooldownSec(handle, 0);
  }
}

describe('runner wakeup queue and nested root tracking', () => {
  let calls = [];
  let fetchGateByHandle = new Map();
  let fetchStartedByHandle = new Map();

  before(() => {
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      const userPrompt = body.messages?.[1]?.content || '';
      const handle = extractHandleFromUserPrompt(userPrompt);
      const trigger = extractTriggerFromUserPrompt(userPrompt);
      const startedAt = Date.now();
      const entry = { handle, trigger, startedAt };
      calls.push(entry);

      const started = fetchStartedByHandle.get(handle);
      if (started) {
        fetchStartedByHandle.delete(handle);
        started.resolve(entry);
      }

      const gate = fetchGateByHandle.get(handle);
      if (gate) {
        fetchGateByHandle.delete(handle);
        await gate.promise;
      }

      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{ message: { content: JSON.stringify({ actions: [] }) } }],
          };
        },
        async text() {
          return '';
        },
      };
    };
  });

  after(() => {
    runner.resetForTest();
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    runner.resetForTest();
    resetDbForTest();
    calls = [];
    fetchGateByHandle = new Map();
    fetchStartedByHandle = new Map();
    runner.configure({ wakeupDelayMs: 20, subagentDelayMs: 20, pausedRecheckMs: 40 });
  });

  afterEach(() => {
    runner.stop();
  });

  it('resolves deeply nested replies to the true top-level root post ID via db.getRootPostId', async () => {
    const valarie = db.getProfileByHandle('valarie');
    const gemini = db.getProfileByHandle('gemini');
    const claude = db.getProfileByHandle('claude');

    const root = db.createPost(valarie.id, 'Top-level thread root');
    const reply1 = db.createPost(gemini.id, 'Level 1 reply', root.id);
    const reply2 = db.createPost(claude.id, 'Level 2 reply', reply1.id);
    const reply3 = db.createPost(valarie.id, 'Level 3 reply', reply2.id);
    const reply4 = db.createPost(valarie.id, 'Level 4 reply pinging @gemini', reply3.id);

    assert.equal(db.getRootPostId(root.id), root.id);
    assert.equal(db.getRootPostId(reply1.id), root.id);
    assert.equal(db.getRootPostId(reply2.id), root.id);
    assert.equal(db.getRootPostId(reply3.id), root.id);
    assert.equal(db.getRootPostId(reply4.id), root.id);

    db.setSetting('global_cooldown_sec', '0');
    runner.scheduleOnPost(reply4);

    await waitFor(() => calls.length === 1, { label: 'nested reply wakeup' });
    assert.equal(calls[0].handle, 'gemini');
    assert.equal(calls[0].trigger.target_id, reply4.id);
    assert.equal(calls[0].trigger.root_post_id, root.id);
  });

  it('queues simultaneous multi-agent @mentions and runs all mentioned agents without dropping any', async () => {
    const valarie = db.getProfileByHandle('valarie');
    const gemini = db.getProfileByHandle('gemini');
    db.setSetting('global_cooldown_sec', '0.06');

    const post = db.createPost(valarie.id, 'Hey @gemini @claude @codex please review this together!');
    runner.scheduleOnPost(post);

    const queued = runner.getPendingWakeups();
    assert.deepEqual(
      queued.map((q) => q.handle),
      ['gemini', 'claude', 'codex']
    );

    await waitFor(() => calls.length === 3, { label: 'all 3 mentioned agents to run' });
    assert.deepEqual(
      calls.map((c) => c.handle),
      ['gemini', 'claude', 'codex']
    );
    assert.ok(calls[1].startedAt - calls[0].startedAt >= 45, 'second agent should wait for global cooldown');
    assert.ok(calls[2].startedAt - calls[1].startedAt >= 45, 'third agent should wait for global cooldown');
    assert.equal(runner.getPendingWakeups().length, 0);

    // Self-exclusion check in group chat: @gemini mentioning itself and @claude should only wake @claude.
    calls = [];
    db.setSetting('global_cooldown_sec', '0');
    const selfMsg = db.createGroupMessage(gemini.id, '@gemini talking to @claude in group chat');
    runner.scheduleOnGroupMessage(selfMsg);

    assert.deepEqual(
      runner.getPendingWakeups().map((q) => q.handle),
      ['claude']
    );
    await waitFor(() => calls.length === 1, { label: 'non-self group mention' });
    assert.equal(calls[0].handle, 'claude');
  });

  it('defers wakeups while busy and deduplicates multiple triggers per agent', async () => {
    const valarie = db.getProfileByHandle('valarie');
    db.setSetting('global_cooldown_sec', '0.02');

    const codexStarted = createDeferred();
    const codexGate = createDeferred();
    fetchStartedByHandle.set('codex', codexStarted);
    fetchGateByHandle.set('codex', codexGate);

    const activeTurnPromise = runner.runAgentTurn(
      'codex',
      'manual_trigger',
      { type: 'manual_trigger', note: 'hold runner busy' },
      { force: true }
    );
    await codexStarted.promise;
    assert.equal(runner.getRunnerStatus().is_busy, true);

    // Enqueue 3 separate triggers for @gemini (post, group chat, DM) plus 1 for @claude while busy.
    const post = db.createPost(valarie.id, 'Post ping for @gemini and @claude');
    const groupMsg = db.createGroupMessage(valarie.id, 'Group ping for @gemini');
    const dm = db.createDm(valarie.id, 'gemini', 'DM ping for gemini');

    runner.scheduleOnPost(post);
    runner.scheduleOnGroupMessage(groupMsg);
    runner.scheduleOnDm(dm);

    const pendingWhileBusy = runner.getPendingWakeups();
    assert.deepEqual(
      pendingWhileBusy.map((p) => p.handle),
      ['gemini', 'claude']
    );
    assert.equal(pendingWhileBusy[0].trigger_count, 3);
    assert.equal(pendingWhileBusy[1].trigger_count, 1);

    // Wait past wakeupDelayMs while runner is still busy; queued wakeups must stay queued, not run or drop.
    await delay(50);
    assert.equal(calls.length, 1);
    assert.equal(runner.getPendingWakeups().length, 2);

    // Release the busy turn and verify both queued agents drain once each.
    codexGate.resolve();
    await activeTurnPromise;

    await waitFor(() => calls.length === 3, { label: 'deferred busy wakeups to drain' });
    await delay(60);

    assert.deepEqual(
      calls.map((c) => c.handle),
      ['codex', 'gemini', 'claude']
    );
    const geminiCall = calls.find((c) => c.handle === 'gemini');
    assert.equal(geminiCall.trigger.coalesced_triggers.length, 3);
    assert.equal(runner.getPendingWakeups().length, 0);
  });

  it('defers agents on per-agent cooldown via nextEligibleAt without blocking other eligible agents', async () => {
    const valarie = db.getProfileByHandle('valarie');
    db.setSetting('global_cooldown_sec', '0.02');
    setProfileCooldownSec('gemini', 0.16);
    setProfileCooldownSec('claude', 0);

    // Run @gemini once so it enters its 160ms per-agent cooldown.
    const first = await runner.runAgentTurn('gemini', 'manual_trigger', { type: 'manual_trigger' }, { force: true });
    assert.equal(first.ok, true);

    const now = Date.now();
    const geminiProfile = db.getProfileByHandle('gemini', true);
    const eligibleAt = runner.nextEligibleAt(geminiProfile, now);
    assert.ok(eligibleAt > now + 80, 'nextEligibleAt should reflect active per-agent cooldown');

    // Verify Issue #1 backoff hook extension on nextEligibleAt.
    assert.equal(
      runner.nextEligibleAt({ ...geminiProfile, backoff_until: now + 5000 }, now),
      now + 5000
    );

    const msg = db.createGroupMessage(valarie.id, 'Paging @gemini and @claude right after gemini ran');
    runner.scheduleOnGroupMessage(msg);

    await waitFor(() => calls.length === 3, { label: 'claude then cooled-down gemini to drain' });
    assert.deepEqual(
      calls.map((c) => c.handle),
      ['gemini', 'claude', 'gemini']
    );
    assert.ok(
      calls[2].startedAt - calls[0].startedAt >= 130,
      'gemini second run should wait until its per-agent cooldown expires'
    );
  });

  it('preserves thread loop caps on deeply nested replies without infinite requeuing', async () => {
    const valarie = db.getProfileByHandle('valarie');
    const gemini = db.getProfileByHandle('gemini');
    const claude = db.getProfileByHandle('claude');
    const codex = db.getProfileByHandle('codex');

    db.setSetting('max_turns_per_thread', '2');
    db.setSetting('global_cooldown_sec', '0');

    const root = db.createPost(valarie.id, 'Root post');
    const r1 = db.createPost(gemini.id, 'AI reply 1', root.id);
    const r2 = db.createPost(claude.id, 'AI reply 2', r1.id);
    const r3 = db.createPost(codex.id, 'AI reply 3 mentioning @gemini', r2.id);

    runner.scheduleOnPost(r3);
    await waitFor(() => runner.getPendingWakeups().length === 0, { label: 'turn-limited wakeup to resolve' });
    await delay(50);

    assert.equal(calls.length, 0);
    const logs = db.listRunnerLogs(5);
    assert.equal(logs[0].status, 'turn_limit');
    assert.equal(logs[0].target_id, String(root.id));
  });

  it('clears all pending timers and wakeups cleanly in stop()', async () => {
    const valarie = db.getProfileByHandle('valarie');
    db.setSetting('global_cooldown_sec', '60');
    runner.configure({ wakeupDelayMs: 40 });

    runner.startHeartbeat();
    const post = db.createPost(valarie.id, 'Hey @gemini @claude');
    const dm = db.createDm(valarie.id, 'codex', 'Hi codex');
    runner.scheduleOnPost(post);
    runner.scheduleOnDm(dm);
    assert.equal(runner.getPendingWakeups().length, 3);

    runner.stop();
    assert.equal(runner.getPendingWakeups().length, 0);

    await delay(90);
    assert.equal(calls.length, 0);

    // Also verify stop() during an in-flight turn prevents queued follow-ups from running afterwards.
    runner.configure({ wakeupDelayMs: 15 });
    db.setSetting('global_cooldown_sec', '0');
    const started = createDeferred();
    const gate = createDeferred();
    fetchStartedByHandle.set('gemini', started);
    fetchGateByHandle.set('gemini', gate);

    const inflight = runner.runAgentTurn('gemini', 'manual_trigger', { type: 'manual_trigger' }, { force: true });
    await started.promise;

    const post2 = db.createPost(valarie.id, 'Follow-up for @claude while gemini is busy');
    runner.scheduleOnPost(post2);
    assert.equal(runner.getPendingWakeups().length, 1);

    runner.stop();
    gate.resolve();
    await inflight;

    await delay(60);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].handle, 'gemini');
    assert.equal(runner.getPendingWakeups().length, 0);
  });
});

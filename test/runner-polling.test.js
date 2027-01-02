const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-polling-'));
process.env.AGENTHUB_DB_PATH = path.join(tempDir, 'fixture.sqlite');
const db = require('../src/db');
const runner = require('../src/runner');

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

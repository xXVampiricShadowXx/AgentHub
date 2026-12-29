const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildGeminiArgs, buildCodexExecArgs, modelId } = require('../src/agent-cli');
const { formatIssueSummary } = require('../src/github');

test('display labels are not model IDs and explicit model choices survive', () => {
  for (const label of ['Gemini', 'Claude Code', 'Codex', 'gemini', '']) {
    assert.equal(modelId({ model_name: label }), '');
  }
  const model = modelId({ model_name: 'gemini-2.5-pro' });
  assert.equal(model, 'gemini-2.5-pro');
  const gemini = buildGeminiArgs('turn', model);
  assert.equal(gemini[gemini.indexOf('--model') + 1], model);
  assert.equal(gemini[gemini.indexOf('--approval-mode') + 1], 'plan');
  const codex = buildCodexExecArgs('a b.txt', { sandbox: 'read-only', model: 'test-model', effort: 'ultra' });
  assert.equal(codex[codex.indexOf('--model') + 1], 'test-model');
  assert.equal(codex[codex.indexOf('--effort') + 1], 'ultra');
  assert.ok(codex.includes('approval_policy="never"'));
});

test('MXC runs headless without changing the requested permission scope', () => {
  for (const sandbox of ['read-only', 'workspace-write']) {
    const args = buildCodexExecArgs('path with spaces', { sandbox, ephemeral: true, windowsSandbox: 'mxc', minimal: true });
    assert.equal(args[args.indexOf('--sandbox') + 1], sandbox);
    assert.ok(args.includes('windows.sandbox="mxc"'));
    assert.ok(args.includes('mcp_servers.agenthub-codex.enabled=false'));
    assert.equal(args.filter(x => x === '--disable').length, 2);
    assert.ok(!args.some(a => a.includes('danger')));
    assert.equal(args.at(-1), '-');
  }
});

test('unavailable GitHub access is distinguishable from an empty issue list', () => {
  assert.match(formatIssueSummary({ issues: [], prs: [], unavailable: true }), /unavailable/i);
  assert.match(formatIssueSummary({ issues: [], prs: [], unavailable: false }), /none/);
  assert.match(formatIssueSummary({ issues: [{ number: 3, title: 'Crash' }], prs: [], unavailable: true, digest: 'old' }), /last known.*#3 Crash/i);
});

// The database lives next to src. Copy the source so a test never writes to
// the user's profiles, schedule, runner logs, or coding jobs.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'AgentHub local tests '));
  const load = name => require(path.join(root, 'src', name));
  const repo = path.join(root, 'mini repo');
  fs.cpSync(path.join(__dirname, '..', 'src'), path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(repo);
  const db = load('db');
  t.after(() => {
    db.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.org');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-m', 'Initial state');
  const head = git('rev-parse', 'HEAD');
  const project = db.createProject({
    name: 'Fixture', github_url: 'https://github.com/example/fixture', local_path: repo, allow_agent_coding: true,
  });
  const agent = db.updateProfile('codex', { provider: 'cli', cli_command: 'codex', auto_enabled: true });
  const activity = { issues: [{ number: 42, title: 'New issue' }], prs: [{ number: 8, title: 'Review me', headRefName: 'test' }], digest: 'fixture' };
  load('github').getRepoActivity = async () => activity;
  return { db, git, repo, load, project, agent, head };
}

test('a signed-out GitHub account is checked once across projects', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'AgentHub github test '));
  const file = path.join(dir, 'github.js');
  fs.copyFileSync(require.resolve('../src/github'), file);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const calls = [];
  t.mock.method(require('node:child_process'), 'execFile', (_cmd, args, _opts, done) => {
    calls.push(args);
    done(Error('signed out'), '', 'Run gh auth login');
  });
  const github = require(file);
  for (const name of ['repo-one', 'repo-two', 'repo-three']) {
    const activity = await github.getRepoActivity({ github_url: 'https://github.com/example/' + name });
    assert.equal(activity.unavailable, true);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['issue', 'list']);
});

test('the shared database waits for brief concurrent writes before failing', t => {
  const testPath = fs.mkdtempSync(path.join(os.tmpdir(), 'AgentHub db test '));
  const src = path.join(testPath, 'src');
  fs.mkdirSync(src);
  fs.copyFileSync(require.resolve('../src/db'), path.join(src, 'db.js'));
  const { db } = require(path.join(src, 'db'));
  t.after(() => {
    db.close();
    fs.rmSync(testPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const { timeout } = db.prepare('PRAGMA busy_timeout').get();
  assert.ok(timeout >= 1000 && timeout <= 10000);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
});

test('real Git snapshot, issue and PR are visible to a runner turn without self mentions', async t => {
  const { db, load, head, project } = fixture(t);
  let prompt = '';
  load('agent-cli').runAgentCli = async (_agent, input, options) => {
    assert.equal(options.mode, 'turn');
    prompt = input;
    return { stdout: JSON.stringify({ actions: [
      { action: 'group_chat', content: '[@codex]: Hi @claude, @codex is here.' },
      { action: 'send_dm', to: '@codex', content: 'Skip me' },
      { action: 'update_project_note', project_id: project.id, note: '@codex: Checked' },
      { action: 'group_chat', content: '@codex' },
    ] }) };
  };
  const runner = load('runner');
  const count = db.listGroupMessages(100).length;
  const result = await runner.runAgentTurn('codex', 'manual_trigger', {}, { force: true });
  assert.equal(result.ok, true, result.error);
  assert.ok(prompt.includes(head.slice(0, 7)));
  assert.match(prompt, /#42 New issue/);
  assert.match(prompt, /PR #8 .*Review me/);
  const messages = db.listGroupMessages(100);
  assert.equal(messages.length, count + 1);
  assert.match(messages.at(-1).content, /@claude/);
  assert.doesNotMatch(messages.at(-1).content, /@codex/i);
  assert.doesNotMatch(db.getProjectById(project.id).notes, /@codex/i);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM dms WHERE sender_id = recipient_id').get().n, 0);
});

test('the watcher skips idle ticks and wakes once per Git or GitHub change', async t => {
  const { db, git, load, agent } = fixture(t);
  db.setSetting('global_cooldown_sec', '0');
  db.db.prepare('UPDATE profiles SET auto_enabled=(id=?), cooldown_sec=0').run(agent.id);
  const github = load('github');
  let digest = 'initial';
  github.getRepoActivity = async () => ({ issues: [], prs: [], digest });
  let calls = 0;
  load('agent-cli').runAgentCli = async () => {
    calls++;
    return { stdout: '{"actions":[],"next_check_in_minutes":null}' };
  };
  const runner = load('runner');
  const wakeOnce = async count => {
    const wake = await runner.runHeartbeatTick();
    assert.equal(wake.ok, true, wake.reason || wake.error);
    assert.equal(wake.result.action, 'pass');
    assert.equal(db.listRunnerLogs(1)[0].trigger_type, 'world_event');
    assert.equal((await runner.runHeartbeatTick()).skipped, true);
    assert.equal(calls, count);
  };
  await wakeOnce(1);
  git('commit', '--allow-empty', '-m', 'New local commit');
  await wakeOnce(2);
  digest = 'updated review';
  await wakeOnce(3);
  git('pack-refs', '--all', '--prune');
  assert.equal((await runner.runHeartbeatTick()).skipped, true, 'packing refs is not a new commit');
  git('checkout', '--detach', '--quiet');
  assert.equal((await runner.runHeartbeatTick()).skipped, true, 'detaching at the same commit is idle');
  git('commit', '--allow-empty', '-m', 'New detached commit');
  await wakeOnce(4);
});

test('a timed-out automatic turn does not immediately relaunch the same CLI', async t => {
  const { db, load, agent } = fixture(t);
  db.db.prepare('UPDATE profiles SET auto_enabled=(id=?)').run(agent.id);
  let calls = 0;
  load('agent-cli').runAgentCli = async () => {
    calls++;
    if (calls === 1) throw Error('CLI timed out after 300000ms');
    return { stdout: '{"actions":[]}' };
  };
  const runner = load('runner');
  const start = Date.now();
  assert.equal((await runner.runHeartbeatTick()).ok, false);
  assert.ok(Date.parse(db.getProfileByHandle(agent.handle).backoff_until) >= start + 15 * 60000);
  assert.equal((await runner.runHeartbeatTick()).skipped, true);
  assert.equal(calls, 1);
  assert.equal((await runner.runAgentTurn(agent.handle, 'manual_trigger', {}, { force: true })).ok, true);
  assert.equal(db.getProfileByHandle(agent.handle).backoff_until, null);
});

test('an auth error backs off and a forced successful login check clears it', async t => {
  const { db, load } = fixture(t);
  let calls = 0;
  load('agent-cli').runAgentCli = async () => {
    if (++calls === 1) throw Error('Not logged in. Please run /login');
    return { stdout: '{"actions":[]}' };
  };
  const runner = load('runner');
  const force = () => runner.runAgentTurn('codex', 'manual_trigger', {}, { force: true });
  assert.equal((await force()).ok, false);
  assert.ok(Date.parse(db.getProfileByHandle('codex').backoff_until) > Date.now());
  assert.equal((await runner.runAgentTurn('codex', 'world_event', {})).skipped, true);
  assert.equal(calls, 1);
  assert.equal((await force()).ok, true);
  assert.equal(db.getProfileByHandle('codex').backoff_until, null);
});

test('a local coding check commits only in a separate worktree and cannot enter the publishing queue', async t => {
  const { db, git, repo, load, project, agent, head } = fixture(t);
  load('agent-cli').runAgentCli = async (_agent, prompt, { cwd, mode }) => {
    assert.equal(mode, 'code');
    assert.notEqual(cwd, repo);
    assert.match(prompt, /local commit only/);
    assert.equal(db.listCodingJobs()[0].status, 'running');
    fs.writeFileSync(path.join(cwd, 'check.js'), 'module.exports = 42;\n');
    return { stdout: 'Created check.js' };
  };
  const coder = load('coder');
  const input = { project_id: project.id, agent_handle: agent.handle, title: 'Test local verification' };
  let verified = false;
  const job = await coder.runLocalCodingCheck(input, ({ worktreePath }) => {
    assert.equal(fs.readFileSync(path.join(worktreePath, 'check.js'), 'utf8'), 'module.exports = 42;\n');
    verified = true;
  });
  assert.ok(verified);
  assert.equal(job.status, 'local_complete', job.log_summary);
  assert.equal(job.pr_url, '');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-list', '--count', head + '..' + job.branch_name), '1');
  assert.equal(git('show', job.branch_name + ':check.js'), 'module.exports = 42;');
  assert.ok(!fs.existsSync(job.worktree_path));
  await coder.processQueue();
  assert.equal(db.getCodingJobById(job.id).status, 'local_complete');
  db.updateProject(project.id, { allow_agent_coding: false });
  await assert.rejects(coder.runLocalCodingCheck(input), /disabled/);
  assert.equal(db.listCodingJobs().length, 1);
});

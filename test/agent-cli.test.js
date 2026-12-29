const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runSpawn, runAgentCli } = require('../src/agent-cli');

const isWindows = process.platform === 'win32';
const NPM_PACKAGES = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex', gemini: '@google/gemini-cli' };
const PROMPT = 'Reply with JSON.\r\nQuotes: "double" and \'single\'. Percent: %PATH%. Emoji: 🚀 ünï.\n';

// Stand-in for claude, codex and gemini. It records what it was given, then acts out FAKE_CLI_MODE.
// The source is written to a temp folder because node --test would run any .js file kept under test/.
const FAKE_CLI = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const mode = process.env.FAKE_CLI_MODE || 'ok';
if (mode === 'exit-early') process.exit(3);
if (mode === 'hang') {
  // Both processes stop by themselves after 10s, so a launcher that fails to kill them leaves nothing behind.
  const beat = "setInterval(() => require('node:fs').appendFileSync(process.env.FAKE_CLI_BEAT, '.'), 50); setTimeout(() => process.exit(), 10000)";
  spawn(process.execPath, ['-e', beat], { stdio: 'ignore', cwd: require('node:path').parse(process.execPath).root });
  setTimeout(() => process.exit(), 10000);
} else {
  const chunks = [];
  process.stdin.on('data', (d) => chunks.push(d));
  process.stdin.on('end', () => {
    const stdin = Buffer.concat(chunks).toString('utf8');
    const claudeVars = Object.keys(process.env).filter((name) => /^(CLAUDE|ANTHROPIC)/i.test(name)).sort();
    fs.writeFileSync(process.env.FAKE_CLI_RECORD, JSON.stringify({ args, stdin, claudeVars, cwd: process.cwd() }));
    if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'final message from file');
    process.stderr.write(mode === 'fail-after-echo' ? stdin.repeat(50) + 'You have hit your usage limit.' : 'note on stderr');
    if (mode === 'fail-after-echo') return void (process.exitCode = 1);
    process.stdout.write(mode === 'fail' ? 'Not logged in' : '{"actions":[]}');
    process.exitCode = mode === 'fail' ? 1 : 0;
  });
}
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const samePath = (a, b) => assert.equal(fs.realpathSync.native(a).toLowerCase(), fs.realpathSync.native(b).toLowerCase());
const valueOf = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

// Folder names contain a space on purpose, because Windows user names often do.
async function withFakeClis(mode, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub cli test-'));
  const dirs = { bin: path.join(root, 'fake bin'), cwd: path.join(root, 'work tree'), temp: path.join(root, 'temp dir') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir);
  const script = path.join(dirs.bin, 'fake-cli.js');
  const recordFile = path.join(root, 'record.json');
  fs.writeFileSync(script, FAKE_CLI);
  for (const [name, pkg] of Object.entries(NPM_PACKAGES)) {
    if (!isWindows) {
      fs.writeFileSync(path.join(dirs.bin, name), '#!/bin/sh\nexec "$FAKE_CLI_NODE" "$(dirname "$0")/fake-cli.js" "$@"\n', { mode: 0o755 });
      continue;
    }
    // Same layout as npm install -g. The launcher should start the package's script itself, so running the shim is a failure.
    const dir = path.join(dirs.bin, 'node_modules', pkg);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, bin: { [name]: 'fake-cli.js' } }));
    fs.writeFileSync(path.join(dir, 'fake-cli.js'), FAKE_CLI);
    fs.writeFileSync(path.join(dirs.bin, `${name}.cmd`), '@echo The .cmd shim was run>&2\r\n@exit /b 99\r\n');
  }

  // Only the stand-ins and system folders are on PATH, so a test can never start a real agent CLI.
  const systemDirs = isWindows ? [path.join(process.env.SystemRoot, 'System32')] : ['/usr/bin', '/bin'];
  const changes = {
    PATH: [dirs.bin, ...systemDirs].join(path.delimiter),
    FAKE_CLI_NODE: process.execPath,
    FAKE_CLI_MODE: mode,
    FAKE_CLI_RECORD: recordFile,
    FAKE_CLI_BEAT: path.join(root, 'beat.txt'),
    TEMP: dirs.temp,
    TMP: dirs.temp,
    TMPDIR: dirs.temp,
  };
  const before = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changes);
  try {
    return await run({ ...dirs, script, beat: changes.FAKE_CLI_BEAT, record: () => JSON.parse(fs.readFileSync(recordFile, 'utf8')) });
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const agentFor = (name) => ({ handle: name, display_name: name, kind: 'ai', provider: 'cli', cli_command: name, model_name: '' });
const textOf = (result) => (typeof result === 'string' ? result : result.stdout);

test('runSpawn passes arguments, prompt and folder through unchanged', { timeout: 20000 }, () =>
  withFakeClis('ok', async ({ script, cwd, record }) => {
    const args = ['two words', 'say "hi"', 'C:\\Temp Folder\\out.txt', 'Bash(git push *)', '%PATH%', 'a&b|c>d', '^', '', 'ünï 🚀'];
    const stdinText = PROMPT.repeat(4000);
    const result = await runSpawn(process.execPath, [script, ...args], { cwd, stdinText, timeoutMs: 15000 });

    assert.deepEqual(result, { stdout: '{"actions":[]}', stderr: 'note on stderr', code: 0 });
    assert.deepEqual(record().args, args);
    assert.ok(record().stdin === stdinText, 'the prompt must arrive byte for byte');
    samePath(record().cwd, cwd);
  }));

test('runSpawn rejects a non-zero exit and keeps what the CLI printed', { timeout: 20000 }, () =>
  withFakeClis('fail', ({ script, cwd }) =>
    assert.rejects(runSpawn(process.execPath, [script], { cwd, stdinText: PROMPT, timeoutMs: 15000 }), /Not logged in/)));

test('the reason a CLI prints last still fits in the activity log', { timeout: 20000 }, () =>
  withFakeClis('fail-after-echo', ({ script, cwd }) =>
    assert.rejects(runSpawn(process.execPath, [script], { cwd, stdinText: PROMPT, timeoutMs: 15000 }), (err) =>
      err.message.slice(0, 500).includes('hit your usage limit'))));

test('runSpawn survives a CLI that exits before reading a large prompt', { timeout: 20000 }, () =>
  withFakeClis('exit-early', ({ script, cwd }) =>
    assert.rejects(runSpawn(process.execPath, [script], { cwd, stdinText: 'x'.repeat(2_000_000), timeoutMs: 15000 }))));

test('runSpawn rejects when the command does not exist', { timeout: 20000 }, () =>
  withFakeClis('ok', ({ cwd }) =>
    assert.rejects(runSpawn('agenthub-no-such-cli', [], { cwd, stdinText: PROMPT, timeoutMs: 15000 }))));

test('runSpawn stops the whole process tree on timeout', { timeout: 20000 }, () =>
  withFakeClis('hang', async ({ script, cwd, beat }) => {
    const size = () => (fs.existsSync(beat) ? fs.statSync(beat).size : 0);
    await assert.rejects(runSpawn(process.execPath, [script], { cwd, stdinText: '', timeoutMs: 2500 }), /timed out/i);
    assert.ok(size() > 0, 'the grandchild must have started, or this test proves nothing');
    await sleep(300);
    const afterKill = size();
    await sleep(700);
    assert.equal(size(), afterKill, 'a grandchild kept running after the timeout');
  }));

for (const mode of ['turn', 'inspect', 'code']) {
  test(`claude ${mode} mode uses the top settings and sends the prompt on stdin only`, { timeout: 20000 }, () =>
    withFakeClis('ok', async ({ cwd, record }) => {
      assert.equal(textOf(await runAgentCli(agentFor('claude'), PROMPT, { cwd, mode })), '{"actions":[]}');
      const { args, stdin, cwd: usedCwd } = record();
      samePath(usedCwd, cwd);
      assert.equal(stdin, PROMPT);
      assert.ok(args.includes('-p'), 'must run non-interactively');
      assert.ok(!args.some((arg) => arg.includes('Reply with JSON')), 'the prompt must not be on the command line');
      assert.equal(valueOf(args, '--model'), 'opus');
      assert.equal(valueOf(args, '--effort'), 'max');
      assert.ok(args.includes('--strict-mcp-config'), 'a run must not load the AgentHub MCP server and post twice');

      if (mode === 'code') {
        assert.equal(valueOf(args, '--permission-mode'), 'bypassPermissions');
        for (const rule of ['Bash(git push *)', 'Bash(gh pr merge *)', 'PowerShell(git push *)', 'PowerShell(gh pr merge *)']) {
          assert.ok(args.indexOf(rule) > args.indexOf('--disallowedTools'), `${rule} must reach claude as one argument`);
        }
      } else {
        assert.equal(valueOf(args, '--tools'), mode === 'inspect' ? 'Read,Grep,Glob' : '', 'only subagents may explore files');
        assert.ok(!args.includes('bypassPermissions') && !args.includes('--dangerously-skip-permissions'), 'only coding jobs may skip permission checks');
      }
    }));

  test(`gemini ${mode} mode does not split its prompt into stray words`, { timeout: 20000 }, () =>
    withFakeClis('ok', async ({ cwd, record }) => {
      await runAgentCli(agentFor('gemini'), PROMPT, { cwd, mode });
      const { args, stdin } = record();
      const takesValue = ['-p', '--prompt', '-m', '--model', '--approval-mode', '--output-format'];
      const stray = args.filter((arg, i) => !arg.startsWith('-') && !takesValue.includes(args[i - 1]));
      assert.deepEqual(stray, []);
      assert.equal(stdin, PROMPT);
    }));

  test(`codex ${mode} mode returns its final message when the temp folder has a space`, { timeout: 20000 }, () =>
    withFakeClis('ok', async ({ cwd, temp, record }) => {
      assert.equal(textOf(await runAgentCli(agentFor('codex'), PROMPT, { cwd, mode })), 'final message from file');
      const { args, stdin } = record();
      samePath(path.dirname(valueOf(args, '-o')), temp);
      assert.equal(valueOf(args, '--sandbox'), mode === 'code' ? 'workspace-write' : 'read-only');
      assert.equal(stdin, PROMPT);
    }));
}

test('a CLI run ignores the Claude Code session AgentHub was started from, but keeps your own settings', { timeout: 20000 }, () =>
  withFakeClis('ok', async ({ cwd, record }) => {
    const names = Object.keys(process.env).filter((name) => /^(CLAUDE|ANTHROPIC)/i.test(name));
    const before = Object.fromEntries([...names, 'CLAUDECODE', 'ANTHROPIC_BASE_URL'].map((name) => [name, process.env[name]]));
    for (const name of names) delete process.env[name];
    try {
      process.env.ANTHROPIC_BASE_URL = 'http://proxy.example';
      await runAgentCli(agentFor('claude'), PROMPT, { cwd, mode: 'turn' });
      assert.deepEqual(record().claudeVars, ['ANTHROPIC_BASE_URL'], 'a setting made outside a session must be kept');

      process.env.CLAUDECODE = '1';
      await runAgentCli(agentFor('claude'), PROMPT, { cwd, mode: 'turn' });
      assert.deepEqual(record().claudeVars, []);
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }));

test('runAgentCli reports a signed-out CLI as an error in every mode', { timeout: 20000 }, () =>
  withFakeClis('fail', async ({ cwd }) => {
    for (const mode of ['turn', 'inspect', 'code']) {
      await assert.rejects(runAgentCli(agentFor('claude'), PROMPT, { cwd, mode }), /Not logged in/);
    }
  }));

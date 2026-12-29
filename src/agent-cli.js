'use strict';

// Keep CLI invocation identical for the runner, research agents and coding jobs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const npmPackages = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
};

// Node cannot execute a .cmd shim without cmd.exe. Resolve the actual npm
// entry point instead. cmd.exe can split a single -p argument and strip TOML
// quotes even when the *prompt* itself is already streamed over stdin.
function resolveWindowsCli(name, searchPath = process.env.PATH || '') {
  const dirs = searchPath.split(';').map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, name + '.exe');
    if (fs.existsSync(exe)) return { command: exe, prefix: [] };
    if (!npmPackages[name] || !fs.existsSync(path.join(dir, name + '.cmd'))) continue;
    const modules = path.basename(dir) === '.bin' ? path.dirname(dir) : path.join(dir, 'node_modules');
    const pkg = path.join(modules, npmPackages[name]);
    const manifest = path.join(pkg, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const { bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const entry = typeof bin === 'string' ? bin : bin?.[name];
    if (!entry) continue;
    const file = path.resolve(pkg, entry);
    if (!file.startsWith(pkg + path.sep) || !fs.existsSync(file)) continue;
    if (/\.exe$/i.test(file)) return { command: file, prefix: [] };
    if (/\.[cm]?js$/i.test(file)) return { command: process.execPath, prefix: [file] };
  }
  throw new Error('Cannot find an executable or npm installation for ' + name + ' on PATH.');
}

// Claude Code gives the programs it starts variables that belong to that one session. If an agent starts AgentHub
// from such a session, drop them, or every CLI run uses that session's endpoint and sign-in instead of its own.
function cliEnv(env = process.env) {
  if (!env.CLAUDECODE) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/i.test(name)));
}

function runSpawn(command, args, { cwd, stdinText = '', timeoutMs = 300000, env = cliEnv(), shell = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env, shell, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', inputError;
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        try {
          execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            timeout: 5000, windowsHide: true, stdio: 'ignore',
          });
        } catch { child.kill(); }
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch { child.kill('SIGKILL'); }
      }
      reject(new Error('CLI timed out after ' + timeoutMs + 'ms'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-32768); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    // An early CLI argument/auth failure can close stdin before a large write.
    // Wait for the exit status so the original diagnostic survives EPIPE.
    child.stdin.on('error', err => { inputError = err; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      stdout = stdout.trim();
      stderr = stderr.trim();
      if (code !== 0) {
        // Codex repeats the whole prompt before its reason, and the activity log keeps only the first 500 characters.
        const detail = [stderr.slice(-450), stdout.slice(-400)].filter(Boolean).join('\n');
        const error = new Error('CLI exited with ' + (signal || 'code ' + code) + (detail ? ': ' + detail : ''));
        error.code = code;
        return reject(error);
      }
      if (inputError) return reject(inputError);
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function buildCodexExecArgs(outFile, { sandbox = 'workspace-write', model, effort, ephemeral = false,
  windowsSandbox, minimal = false } = {}) {
  const args = ['exec', '--skip-git-repo-check', '--sandbox', sandbox, '-c', 'approval_policy="never"'];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (ephemeral) args.push('--ephemeral', '-c', 'mcp_servers.agenthub-codex.enabled=false');
  // These overrides apply to the child CLI only. Keep the user's desktop
  // configuration and the chosen read-only/workspace-write scope intact.
  if (windowsSandbox === 'mxc') args.push('-c', 'windows.sandbox="mxc"');
  if (minimal) args.push('--disable', 'apps', '--disable', 'plugins', '-c', 'mcp_servers.node_repl.enabled=false');
  if (outFile) args.push('-o', outFile);
  args.push('-');
  return args;
}

function codexEffort(model) {
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const { models } = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    const selected = models.find(m => m.slug === model);
    const supported = selected?.supported_reasoning_levels?.map(l => l.effort) || [];
    const highest = ['ultra', 'max', 'xhigh', 'high'].find(level => supported.includes(level));
    if (highest) return highest;
  } catch { /* No local model catalog yet. */ }
  return 'xhigh';
}

function modelId(agent) {
  const id = String(agent.model_name || '').trim();
  // Seeded profile labels are for people, not API model ids.
  if (!id || /^(gemini|claude|claude code|codex|agy)$/i.test(id) || /\s/.test(id)) return '';
  return id;
}

function buildClaudeArgs(mode, model) {
  const args = ['-p', '--model', model || 'opus', '--effort', 'max', '--strict-mcp-config', '--no-session-persistence'];
  if (mode === 'code') {
    args.push('--permission-mode', 'bypassPermissions', '--disallowedTools',
      'Bash(git push *)', 'Bash(gh pr merge *)', 'PowerShell(git push *)', 'PowerShell(gh pr merge *)');
  } else {
    // The prompt of a turn already holds the repo and GitHub state. With file tools, max effort kept exploring the
    // repos until the time limit. A closer look is a subagent's job, which does not hold up the other agents.
    args.push('--tools', mode === 'inspect' ? 'Read,Grep,Glob' : '');
  }
  return args;
}

function buildGeminiArgs(mode, model) {
  const args = model ? ['--model', model] : [];
  args.push('--skip-trust', '--approval-mode', mode === 'code' ? 'yolo' : 'plan',
    '--output-format', 'text', '-p', mode === 'turn'
      ? 'Follow the instructions on stdin and return only the requested JSON object.'
      : 'Follow the instructions on stdin.');
  return args;
}

async function runAgy(model, prompt, options) {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const exe = path.join(local, 'agy', 'bin', 'agy.exe');
  const command = process.platform === 'win32' && fs.existsSync(exe) ? exe : 'agy';
  const file = prompt.length > 3500 ? path.join(os.tmpdir(), 'agenthub-agy-' + randomUUID() + '.txt') : '';
  if (file) fs.writeFileSync(file, prompt, { mode: 0o600, flag: 'wx' });
  const input = file ? 'Read and follow every instruction in ' + file + ' verbatim.' : prompt;
  try {
    const flags = model ? ['--model', model] : [];
    for (const level of ['max', 'xhigh', 'high', 'medium', null]) {
      try {
        const effort = level ? ['--effort', level] : [];
        return await runSpawn(command, [...flags, ...effort, '-p', input], options);
      } catch (error) {
        if (!level || !/has no ["']?\w+["']? effort|invalid effort|unknown option.*effort/i.test(error.message)) throw error;
      }
    }
  } finally {
    if (file) fs.rmSync(file, { force: true });
  }
}

// Only one turn runs at a time, so turns stay short. Subagents and coding jobs run beside them.
const TIME_LIMIT_MS = { turn: 5 * 60000, inspect: 20 * 60000, code: 45 * 60000 };

async function runAgentCli(agent, promptText, { cwd = process.cwd(), mode = 'turn', timeoutMs = TIME_LIMIT_MS[mode] } = {}) {
  if (!Object.hasOwn(TIME_LIMIT_MS, mode)) throw new Error('Unknown CLI invocation mode.');
  const raw = String(agent.cli_command || '').trim();
  if (!raw) throw new Error('CLI command is not configured on this profile.');
  const name = raw.split(/\s+/)[0].toLowerCase().replace(/\.(cmd|exe|ps1)$/i, '');
  const model = modelId(agent);
  const options = { cwd, timeoutMs };
  if (name === 'agy') return runAgy(model, promptText, options);
  const stdin = { ...options, stdinText: promptText };
  if (!Object.hasOwn(npmPackages, name)) {
    if (mode === 'code') throw new Error('Unsupported coding CLI. Configure agy, gemini, claude, or codex.');
    // Explicit custom shell commands are still supported. Never interpolate the prompt.
    return runSpawn(raw, [], { ...stdin, shell: true });
  }
  const { command, prefix } = process.platform === 'win32'
    ? resolveWindowsCli(name) : { command: name, prefix: [] };
  if (name === 'claude') return runSpawn(command, [...prefix, ...buildClaudeArgs(mode, model)], stdin);
  if (name === 'gemini') return runSpawn(command, [...prefix, ...buildGeminiArgs(mode, model)], stdin);

  const file = path.join(os.tmpdir(), 'agenthub-codex-' + randomUUID() + '.txt');
  try {
    const args = buildCodexExecArgs(file, {
      model, effort: codexEffort(model), ephemeral: true,
      sandbox: mode === 'code' ? 'workspace-write' : 'read-only',
      windowsSandbox: process.platform === 'win32' ? process.env.AGENTHUB_CODEX_WINDOWS_SANDBOX : undefined,
      minimal: process.env.AGENTHUB_CODEX_MINIMAL === '1',
    });
    const result = await runSpawn(command, [...prefix, ...args], stdin);
    const last = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    return { ...result, stdout: last || result.stdout };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

module.exports = {
  runAgentCli, runSpawn, resolveWindowsCli, buildCodexExecArgs, buildClaudeArgs, buildGeminiArgs, modelId,
};

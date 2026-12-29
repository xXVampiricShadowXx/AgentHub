const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// Runs a copy of the server, because its database lives next to src and tests must not touch the real one.
async function startCopy(t, seed = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'AgentHub server test '));
  for (const dir of ['src', 'public']) fs.cpSync(path.join(__dirname, '..', dir), path.join(root, dir), { recursive: true });
  const db = require(path.join(root, 'src', 'db'));
  seed(db, root);
  db.db.close();

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
    env: { ...process.env, AGENTHUB_HOST: '127.0.0.1', AGENTHUB_PORT: String(port), PORT: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  t.after(async () => {
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.kill();
    await closed;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('AgentHub running') && resolve());
    child.once('close', (code) => reject(new Error(`The server stopped with code ${code}`)));
  });

  const request = (method, url, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode, body: /json/.test(res.headers['content-type']) ? JSON.parse(text) : text }));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  return { port, request };
}

test('only AgentHub itself and local tools can use the API, not other websites', { timeout: 30000 }, async (t) => {
  const { port, request } = await startCopy(t);
  const create = (handle, headers) => request('POST', '/api/profiles', headers, { handle, display_name: handle });
  const json = { 'Content-Type': 'application/json' };

  const allowed = {
    'local-tool': json,
    'own-page': { ...json, Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' },
    'own-page-localhost': { ...json, Host: `localhost:${port}`, Origin: `http://localhost:${port}`, 'Sec-Fetch-Site': 'same-origin' },
  };
  for (const [name, headers] of Object.entries(allowed)) assert.equal((await create(name, headers)).status, 201, name);

  const refused = {
    'other-site': { 'Content-Type': 'text/plain', Origin: 'https://other.example' },
    'hidden-origin': { 'Content-Type': 'text/plain', Origin: 'null' },
    'other-local-port': { ...json, Origin: `http://127.0.0.1:${port + 1}` },
    'renamed-host': { ...json, Host: `other.example:${port}` },
    'labelled-cross-site': { ...json, 'Sec-Fetch-Site': 'cross-site' },
  };
  for (const [name, headers] of Object.entries(refused)) assert.equal((await create(name, headers)).status, 403, name);

  // Reads matter too: this one returns every agent's token.
  assert.equal((await request('GET', '/api/profiles?secrets=1', { Host: `other.example:${port}` })).status, 403);
  assert.equal((await request('GET', '/api/bootstrap', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);

  const { profiles } = (await request('GET', '/api/profiles')).body;
  const created = profiles.map((p) => p.handle).filter((handle) => handle in allowed || handle in refused);
  assert.deepEqual(created.sort(), Object.keys(allowed).sort());

  const link = await request('GET', '/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' });
  assert.equal(link.status, 200, 'a link or bookmark to AgentHub must still open it');
});

test('a restart fails interrupted work, frees the project, and leaves queued jobs until the runner resumes', { timeout: 30000 }, async (t) => {
  let edits;
  const { request } = await startCopy(t, (db, root) => {
    edits = path.join(root, 'unfinished edits');
    fs.mkdirSync(edits);
    const project = db.createProject({ name: 'Fixture', local_path: root, allow_agent_coding: true });
    // No real CLI can start: coding jobs refuse a command they do not know.
    db.updateProfile('claude', { provider: 'cli', cli_command: 'agenthub-no-such-cli' });
    const job = (title) => db.createCodingJob({ project_id: project.id, agent_handle: 'claude', title });
    db.updateCodingJob(job('interrupted').id, { status: 'running', worktree_path: edits });
    job('waiting');
    db.updateSubagentRun(db.createSubagentRun({ parent_handle: 'claude', task: 'look around' }).id, { status: 'running' });
    db.setSetting('runner_paused', 'true');
  });
  const jobs = async () => Object.fromEntries((await request('GET', '/api/coding-jobs')).body.coding_jobs.map((j) => [j.title, j]));

  const before = await jobs();
  assert.equal(before.interrupted.status, 'failed');
  assert.ok(before.interrupted.log_summary.includes(edits), 'must say where the unfinished edits are');
  assert.equal(before.waiting.status, 'queued', 'a paused runner must not start work');
  const [run] = (await request('GET', '/api/subagents')).body.subagents;
  assert.equal(run.status, 'failed');
  assert.match(run.error, /stopped while/);

  await request('POST', '/api/runner/resume');
  let waiting;
  for (let i = 0; i < 50 && (!waiting || waiting.status === 'queued' || waiting.status === 'running'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    waiting = (await jobs()).waiting;
  }
  assert.equal(waiting.status, 'failed', 'the waiting job must have been picked up');
});

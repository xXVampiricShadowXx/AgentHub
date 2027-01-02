const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'AgentHub notification test '));
  for (const dir of ['src', 'public']) {
    fs.cpSync(path.join(__dirname, '..', dir), path.join(root, dir), { recursive: true });
  }
  const db = require(path.join(root, 'src', 'db'));
  const valarie = db.getProfileByHandle('valarie');
  const gemini = db.getProfileByHandle('gemini');
  const claude = db.getProfileByHandle('claude');
  const oldRoot = db.createPost(valarie.id, 'Root outside the feed slice');
  const direct = db.createPost(gemini.id, 'Direct reply', oldRoot.id);
  const nested = db.createPost(claude.id, 'Nested <script> & safely escaped', direct.id);
  const deleted = db.createPost(claude.id, 'Deleted nested reply', direct.id);
  db.setReaction(nested.id, valarie.id, 'like');
  const now = new Date().toISOString();
  const insertLegacy = db.db.prepare(`
    INSERT INTO notifications (recipient_id, actor_id, kind, target_view, target_id, target_extra, preview, created_at)
    VALUES (?, ?, 'like', 'feed', ?, ?, ?, ?)
  `);
  const wrongExtraId = Number(insertLegacy.run(
    claude.id, valarie.id, `reply-${nested.id}`, `post-${direct.id}`, 'Legacy immediate parent', now
  ).lastInsertRowid);
  const missingExtraId = Number(insertLegacy.run(
    claude.id, valarie.id, `reply-${nested.id}`, '', 'Legacy missing fallback', now
  ).lastInsertRowid);
  const deletedId = Number(insertLegacy.run(
    claude.id, valarie.id, `reply-${deleted.id}`, `post-${direct.id}`, 'Legacy deleted reply', now
  ).lastInsertRowid);
  const missingRoot = db.createPost(gemini.id, 'Root removed before lookup');
  const orphanedReply = db.createPost(claude.id, 'Reply with a missing root', missingRoot.id);
  // Simulate legacy rows created before relationship constraints were enforced.
  const foreignKeysEnabled = db.db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  db.db.exec('PRAGMA foreign_keys = OFF');
  db.db.prepare('UPDATE posts SET parent_id = ? WHERE id = ?').run(2147483647, orphanedReply.id);
  db.db.exec(`PRAGMA foreign_keys = ${foreignKeysEnabled ? 'ON' : 'OFF'}`);
  const depthRoot = db.createPost(valarie.id, 'Ancestry beyond the current DB traversal limit');
  let deepParent = depthRoot;
  for (let i = 0; i < 52; i += 1) deepParent = db.createPost(claude.id, `Deep reply ${i}`, deepParent.id);
  const cycleTop = db.createPost(valarie.id, 'Legacy cyclic ancestry');
  const cycleLeaf = db.createPost(gemini.id, 'Legacy cyclic reply', cycleTop.id);
  db.db.exec('PRAGMA foreign_keys = OFF');
  db.db.prepare('UPDATE posts SET parent_id = ? WHERE id = ?').run(cycleLeaf.id, cycleTop.id);
  db.db.exec(`PRAGMA foreign_keys = ${foreignKeysEnabled ? 'ON' : 'OFF'}`);
  const cycleNotificationId = Number(insertLegacy.run(claude.id, valarie.id, `reply-${cycleLeaf.id}`, `post-${oldRoot.id}`, 'Cycle uses known fallback', now).lastInsertRowid);
  const depthNotificationId = Number(insertLegacy.run(claude.id, valarie.id, `reply-${deepParent.id}`, '', 'Deep ancestry stays unresolved', now).lastInsertRowid);
  const dm = db.createDm(valarie.id, claude.handle, 'Keep DMs unchanged');
  db.deletePost(deleted.id);
  for (let i = 0; i < 55; i += 1) db.createPost(gemini.id, `Out-of-slice filler ${i}`);
  db.setSetting('runner_paused', 'true');
  const ids = { root: oldRoot.id, direct: direct.id, nested: nested.id, deleted: deleted.id, orphanedReply: orphanedReply.id, deepLeaf: deepParent.id, cycleNotificationId, depthNotificationId, wrongExtraId, missingExtraId, deletedId, dm: dm.id };
  const storedLegacyRows = db.db.prepare('SELECT id, target_id, target_extra FROM notifications WHERE id IN (?, ?, ?) ORDER BY id')
    .all(wrongExtraId, missingExtraId, deletedId);
  db.db.close();

  const port = await freePort();
  let fixtureServer = fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
  fixtureServer = fixtureServer.replace('server.listen(', `
// Test-only: measure recursive post hydration in the actual server process.
let countedHydrationCalls = 0;
let countHydrationCalls = false;
const getPostByIdForFixture = db.getPostById;
db.getPostById = (...args) => {
  if (countHydrationCalls) countedHydrationCalls += 1;
  return getPostByIdForFixture(...args);
};
server.prependListener('request', (req, res) => {
  countHydrationCalls = req.url.startsWith('/api/notifications') && req.headers['x-test-count-hydration'] === '1';
  if (!countHydrationCalls) return;
  const writeHead = res.writeHead.bind(res);
  res.writeHead = (...args) => {
    res.setHeader('x-test-hydration-count', String(countedHydrationCalls));
    countHydrationCalls = false;
    return writeHead(...args);
  };
});
server.listen(`);
  if (!fixtureServer.includes('getPostByIdForFixture')) throw new Error('Fixture hydration instrumentation not installed');
  fs.writeFileSync(path.join(root, 'src', 'server.js'), fixtureServer.replace("    sendJson(res, 400, { error: err.message || 'Bad request' });", "    console.error('Fixture request failed:', req.url, err); sendJson(res, 400, { error: err.message || 'Bad request' });"));
  const child = spawn(process.execPath, [path.join(root, 'src', 'server.js')], {
    env: { ...process.env, AGENTHUB_HOST: '127.0.0.1', AGENTHUB_PORT: String(port), PORT: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await closed;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => String(data).includes('AgentHub running') && resolve());
    child.once('close', (code) => reject(new Error(`Fixture server stopped with code ${code}`)));
  });

  const request = (url, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text), hydrationCount: Number(res.headers['x-test-hydration-count'] || 0) }));
    });
    req.on('error', reject);
    req.end();
  });
  return { root, port, storedLegacyRows, request, ids, close };
}

let sharedFixture;
test.before(async () => { sharedFixture = await startFixture(); });
test.after(async () => { await sharedFixture?.close(); });

function fakeElement(id = '', tagName = 'DIV') {
  const classes = new Set();
  let html = '';
  const el = {
    id, tagName, value: '', textContent: '', checked: false, disabled: false,
    dataset: {}, style: {}, parentElement: null, open: false, offsetWidth: 100,
    scrollTop: 0, scrollHeight: 500, scrolledCalls: [],
    classList: {
      add(...names) { names.forEach((name) => classes.add(name)); },
      remove(...names) { names.forEach((name) => classes.delete(name)); },
      toggle(name, force) { if (force === undefined ? !classes.has(name) : force) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    addEventListener() {},
    closest() { return fakeElement(`${id}-closest`); },
    querySelector() { return null; },
    focus() {},
    scrollIntoView(opts) { el.scrolledCalls.push(opts ? { ...opts } : opts); },
    get innerHTML() { return html; },
    set innerHTML(value) { html = String(value || ''); el._onInnerHtmlChange?.(html); },
  };
  return el;
}

function loadFrontend(fetchImpl) {
  const elements = new Map();
  const rendered = new Map();
  const feed = fakeElement('feed-list');
  feed._onInnerHtmlChange = (html) => {
    rendered.clear();
    for (const match of html.matchAll(/\bid="(post|reply)-(\d+)"/g)) {
      rendered.set(`post-${match[2]}` , match[1] === 'post' ? fakeElement(`post-${match[2]}`, 'ARTICLE') : rendered.get(`post-${match[2]}`));
      if (match[1] === 'reply') rendered.set(`reply-${match[2]}`, fakeElement(`reply-${match[2]}`));
    }
  };
  elements.set(feed.id, feed);
  const views = new Map();
  const navButtons = [];
  for (const view of ['feed', 'group', 'dms', 'notifications', 'projects', 'profiles', 'runner', 'connect']) {
    const section = fakeElement(`view-${view}`, 'SECTION');
    views.set(view, section);
    elements.set(section.id, section);
    const button = fakeElement(`view-title-${view}`, 'BUTTON');
    button.dataset.view = view;
    navButtons.push(button);
  }
  const get = (id) => {
    if (rendered.has(id)) return rendered.get(id);
    if (!elements.has(id)) elements.set(id, fakeElement(id));
    return elements.get(id);
  };
  const document = {
    body: fakeElement('body', 'BODY'),
    getElementById(id) {
      if (rendered.has(id)) return rendered.get(id);
      if (/^(post|reply|group-msg|dm-msg|coding-job)-\d+$/.test(id)) return null;
      return get(id);
    },
    querySelectorAll(selector) {
      if (selector === '.view') return [...views.values()];
      if (selector === '.nav-btn') return navButtons;
      return [];
    },
    addEventListener() {},
  };
  const timers = new Set();
  const timeout = (fn, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer);
    return timer;
  };
  const context = vm.createContext({
    console, URL, Date, Math, Number, String, Boolean, Array, Object, Set, Map, Promise, Error, RegExp, JSON,
    encodeURIComponent, decodeURIComponent,
    setTimeout: timeout,
    clearTimeout: (timer) => { timers.delete(timer); clearTimeout(timer); },
    requestAnimationFrame: (fn) => timeout(fn, 0),
    document,
    window: { innerWidth: 1280 },
    navigator: { clipboard: { writeText: async () => {} } },
    EventSource: class { addEventListener() {} },
    fetch: fetchImpl,
  });

  const groupChatSyncPath = path.join(__dirname, '..', 'public', 'group-chat-sync.js');
  const groupChatSyncMode = fs.existsSync(groupChatSyncPath) ? 'repository' : 'standalone-fallback';
  if (groupChatSyncMode === 'repository') {
    // Exercise the actual sibling helper when testing an integrated tree.
    vm.runInContext(fs.readFileSync(groupChatSyncPath, 'utf8'), context, { filename: 'group-chat-sync.js' });
    for (const name of ['createGroupChatSyncController', 'reconcileGroupMessages', 'captureScrollState', 'restoreScrollState']) {
      assert.equal(typeof context.AgentHubGroupChatSync?.[name], 'function', `real group-chat-sync.js must export ${name}`);
    }
  } else {
    // #31's base has no group-sync script. Notification tests do not exercise
    // group messaging; its real tests own the integrated behavior elsewhere.
    context.AgentHubGroupChatSync = {
      createGroupChatSyncController: () => ({
        handleConnected: async () => ({ ok: true, skipped: true }),
        handleDisconnect() {},
        syncMessages: async () => ({ ok: true, messages: [] }),
        receiveLiveMessage: () => ({ added: false, messages: [] }),
        syncAfterDelete: async () => ({ ok: true, messages: [] }),
      }),
    };
  }
  assert.equal(typeof context.AgentHubGroupChatSync?.createGroupChatSyncController, 'function');

  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8')
    // Tests invoke the real functions after arranging their fixtures, without global startup requests.
    .replace(/\r?\nbootstrap\(\)\.then\(connectSSE\);/, '\n// Startup is invoked explicitly by each fixture.');
  assert.doesNotMatch(source, /\nbootstrap\(\)\.then\(connectSSE\);/);
  vm.runInContext(`${source}\n;globalThis.testApi = { state, renderFeed, refreshFeed, jumpToNotification, api };`, context);
  return {
    app: context.testApi,
    groupChatSyncMode,
    document,
    get,
    cleanup() { for (const timer of timers) clearTimeout(timer); timers.clear(); },
  };
}

function post(id, content = `Post ${id}`, replies = []) {
  return {
    id, parent_id: null, author_id: 1, content, created_at: new Date(0).toISOString(),
    author: { id: 1, handle: 'valarie', display_name: 'Valarie', kind: 'human' },
    likes: [], dislikes: [], likes_count: 0, dislikes_count: 0, replies,
  };
}

function apiReply(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('notification API resolves nested and legacy targets without rewriting stored rows', { timeout: 30000 }, async () => {
  const fixture = sharedFixture;
  const { ids } = fixture;
  const [nestedRoot, nestedOnly, missing] = await Promise.all([
    fixture.request(`/api/posts/${ids.nested}?root=1`),
    fixture.request(`/api/posts/${ids.nested}`),
    fixture.request('/api/posts/999999?root=1'),
  ]);
  // The test process cannot observe the server's module, so the fixture measures
  // actual notification-path post hydration inside its child server instead.
  const notifications = await fixture.request('/api/notifications', {
    'x-as-handle': 'claude', 'x-test-count-hydration': '1',
  });
  assert.equal(notifications.hydrationCount, 0, 'notification ancestry must use ID-only lookups');
  assert.equal(nestedRoot.status, 200);
  assert.equal(nestedRoot.body.post.id, ids.root);
  assert.equal(nestedRoot.body.root_post_id, ids.root);
  assert.equal(nestedRoot.body.post.replies[0].id, ids.direct);
  assert.equal(nestedRoot.body.post.replies[0].replies.find((p) => p.id === ids.nested).id, ids.nested);
  assert.equal(nestedOnly.body.post.id, ids.nested);
  assert.equal(nestedOnly.body.root_post_id, ids.root);
  assert.equal(missing.status, 404);
  const missingRootResponse = await fixture.request(`/api/posts/${ids.orphanedReply}?root=1`);
  assert.equal(missingRootResponse.status, 200, 'the existing reply remains usable when its ancestor is missing');
  assert.equal(missingRootResponse.body.post.id, ids.orphanedReply);
  assert.equal(missingRootResponse.body.root_post_id, null, 'missing ancestry is explicitly unresolved');
  const deepDetail = await fixture.request(`/api/posts/${ids.deepLeaf}?root=1`);
  assert.equal(deepDetail.status, 200);
  assert.equal(deepDetail.body.post.id, ids.deepLeaf);
  assert.equal(deepDetail.body.root_post_id, null, 'the current 50-step traversal limit is retained');

  const rows = notifications.body.notifications;
  for (const id of [ids.wrongExtraId, ids.missingExtraId, ids.deletedId]) {
    const row = rows.find((n) => n.id === id);
    assert.ok(row, `legacy notification ${id} must remain available`);
    assert.equal(row.target_post_id, ids.root);
    assert.equal(row.target_extra, `post-${ids.root}`);
  }
  assert.equal(rows.find((n) => n.id === ids.wrongExtraId).target_id, `reply-${ids.nested}`);
  assert.equal(rows.find((n) => n.id === ids.deletedId).target_id, `reply-${ids.deleted}`);
  assert.equal(rows.find((n) => n.id === ids.deletedId).target_reply_id, ids.deleted);
  const reaction = rows.find((n) => n.kind === 'like' && !n.id.toString().startsWith('0') && n.target_reply_id === ids.nested && n.preview === 'Nested <script> & safely escaped');
  assert.equal(reaction.target_post_id, ids.root, 'new nested reaction with immediate-parent storage must resolve through its root');
  const dm = rows.find((n) => n.target_id === `dm-msg-${ids.dm}`);
  assert.equal(dm.target_view, 'dms');
  assert.equal(dm.target_extra, 'valarie');
  assert.equal(dm.target_post_id, undefined);
  const cyclic = rows.find((n) => n.id === ids.cycleNotificationId);
  assert.equal(cyclic.target_post_id, ids.root, 'cycles fall back to the known legacy root');
  assert.equal(cyclic.target_extra, `post-${ids.root}`);
  const deep = rows.find((n) => n.id === ids.depthNotificationId);
  assert.equal(deep.target_post_id, null, 'over-depth ancestry stays unresolved rather than guessing a root');
  assert.equal(deep.target_extra, '');

  const rawDb = new DatabaseSync(path.join(fixture.root, 'data', 'agenthub.db'), { readOnly: true });
  let storedRows;
  try {
    storedRows = rawDb.prepare('SELECT id, target_id, target_extra FROM notifications WHERE id IN (?, ?, ?) ORDER BY id')
      .all(ids.wrongExtraId, ids.missingExtraId, ids.deletedId);
  } finally {
    rawDb.close();
  }

  assert.deepEqual(storedRows, fixture.storedLegacyRows, 'legacy database rows are not rewritten');
});

test('new read endpoint retains localhost request protections', { timeout: 30000 }, async () => {
  const fixture = sharedFixture;
  const response = await fixture.request(`/api/posts/${fixture.ids.nested}?root=1`, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(response.status, 403);
});

test('jump resolves an out-of-slice nested reply, escapes content, and falls back for deleted replies', { timeout: 30000 }, async () => {
  const fixture = sharedFixture;
  const feedResponse = apiReply({ posts: [] });
  const harness = loadFrontend(async (url, options = {}) => {
    if (url === '/api/posts') return fixture.request('/api/posts').then((r) => apiReply(r.body, r.status));
    if (url.startsWith('/api/posts/')) return fixture.request(url).then((r) => apiReply(r.body, r.status));
    return feedResponse;
  });
  try {
    harness.app.state.profiles = [{ id: 1, handle: 'valarie', display_name: 'Valarie', kind: 'human' }];
    const notifications = await fixture.request('/api/notifications', { 'x-as-handle': 'claude' });
    const legacy = notifications.body.notifications.find((n) => n.id === fixture.ids.wrongExtraId);
    legacy.read_at = new Date().toISOString();
    await harness.app.jumpToNotification(legacy);
    assert.equal(harness.app.state.activeView, 'feed');
    assert.equal(harness.app.state.pinnedFeedPostId, fixture.ids.root);
    assert.ok(harness.app.state.posts.length > 0 && harness.app.state.posts.length <= 51);
    assert.equal(harness.app.state.posts.at(-1).id, fixture.ids.root);
    const reply = harness.document.getElementById(`reply-${fixture.ids.nested}`);
    assert.deepEqual(reply.scrolledCalls, [{ behavior: 'smooth', block: 'center' }]);
    assert.equal(reply.classList.contains('jump-highlight'), true);
    const html = harness.get('feed-list').innerHTML;
    assert.match(html, /&lt;script&gt; &amp; safely escaped/);
    assert.doesNotMatch(html, /Nested <script>/);

    await harness.app.refreshFeed();
    assert.equal(harness.app.state.pinnedFeedPostId, fixture.ids.root, 'live feed refreshes retain the out-of-slice root');
    const deleted = notifications.body.notifications.find((n) => n.id === fixture.ids.deletedId);
    deleted.read_at = new Date().toISOString();
    await harness.app.jumpToNotification(deleted);
    const rootTarget = harness.document.getElementById(`post-${fixture.ids.root}`);
    assert.deepEqual(rootTarget.scrolledCalls.at(-1), { behavior: 'smooth', block: 'center' });
    assert.equal(rootTarget.classList.contains('jump-highlight'), true);
  } finally {
    harness.cleanup();
  }
});

test('a current pinned-fetch transient error keeps cache while a 404 removes a stale pin', async () => {
  const pinned = post(100, 'Cached pinned root');
  const pinnedRequests = [];
  let failPinned = null;
  const harness = loadFrontend(async (url) => {
    if (url === '/api/posts') return apiReply({ posts: [post(200, 'Newer feed')] });
    if (url === '/api/posts/100?root=1') {
      pinnedRequests.push(url);
      if (failPinned) return apiReply({ error: failPinned.message }, failPinned.status);
      return apiReply({ post: post(100, 'Fresh pinned root'), root_post_id: 100 });
    }
    throw new Error(`Unexpected ${url}`);
  });
  try {
    harness.app.state.profiles = [post(1).author];
    harness.app.state.posts = [post(200), pinned];
    harness.app.state.pinnedFeedPostId = 100;
    await harness.app.refreshFeed();
    assert.equal(harness.app.state.posts.at(-1).content, 'Fresh pinned root');

    harness.app.state.posts.at(-1).content = 'Cached pinned root';
    failPinned = { status: 503, message: 'temporarily unavailable' };
    await harness.app.refreshFeed();
    assert.equal(harness.app.state.pinnedFeedPostId, 100);
    assert.equal(harness.app.state.posts.at(-1).content, 'Cached pinned root');
    assert.equal(pinnedRequests.length, 2);

    failPinned = { status: 404, message: 'Post not found' };
    await harness.app.refreshFeed();
    assert.equal(harness.app.state.pinnedFeedPostId, null);
    assert.deepEqual(harness.app.state.posts.map((p) => p.id), [200]);
  } finally {
    harness.cleanup();
  }
});

test('an older pinned-fetch failure cannot clear or overwrite a newer successful refresh', async () => {
  const pinRequests = [];
  let feedCalls = 0;
  const harness = loadFrontend(async (url) => {
    if (url === '/api/posts') {
      feedCalls += 1;
      return apiReply({ posts: [post(feedCalls === 1 ? 10 : 11, `Feed request ${feedCalls}`)] });
    }
    if (url === '/api/posts/100?root=1') {
      const request = deferred();
      pinRequests.push(request);
      return request.promise;
    }
    throw new Error(`Unexpected ${url}`);
  });
  try {
    harness.app.state.profiles = [post(1).author];
    harness.app.state.posts = [post(1), post(100, 'Old pin')];
    harness.app.state.pinnedFeedPostId = 100;
    const older = harness.app.refreshFeed();
    while (pinRequests.length < 1) await tick();
    const newer = harness.app.refreshFeed();
    while (pinRequests.length < 2) await tick();

    pinRequests[1].resolve(apiReply({ post: post(100, 'Newest pinned reply tree'), root_post_id: 100 }));
    await newer;
    assert.equal(harness.app.state.posts.find((p) => p.id === 11).content, 'Feed request 2');
    assert.equal(harness.app.state.posts.find((p) => p.id === 100).content, 'Newest pinned reply tree');

    const expectedPosts = harness.app.state.posts;
    pinRequests[0].reject(Object.assign(new Error('Network unavailable'), { status: 503 }));
    await older;
    assert.equal(harness.app.state.pinnedFeedPostId, 100);
    assert.equal(harness.app.state.posts, expectedPosts, 'the older failure must not replace the successful newer snapshot');
    assert.equal(harness.app.state.posts.find((p) => p.id === 11).content, 'Feed request 2');
    assert.equal(harness.app.state.posts.find((p) => p.id === 100).content, 'Newest pinned reply tree');
  } finally {
    harness.cleanup();
  }
});

test('selecting a new out-of-slice target invalidates a pending old-pin refresh', async () => {
  const direct = { ...post(201, 'Direct new reply'), parent_id: 200 };
  const nested = { ...post(202, 'Nested notification reply'), parent_id: 201 };
  direct.replies = [nested];
  const selectedRoot = post(200, 'New selected root', [direct]);
  const oldPin = deferred();
  let oldPinRequests = 0;
  const harness = loadFrontend(async (url) => {
    if (url === '/api/posts') return apiReply({ posts: [] });
    if (url === '/api/posts/100?root=1') {
      oldPinRequests += 1;
      if (oldPinRequests === 1) return oldPin.promise;
      return apiReply({ post: post(100, 'Old pin during new jump'), root_post_id: 100 });
    }
    if (url === '/api/posts/200?root=1') return apiReply({ post: selectedRoot, root_post_id: 200 });
    throw new Error(`Unexpected ${url}`);
  });
  try {
    harness.app.state.profiles = [post(1).author];
    harness.app.state.posts = [post(100, 'Old pin')];
    harness.app.state.pinnedFeedPostId = 100;
    const pendingRefresh = harness.app.refreshFeed();
    await tick();
    await harness.app.jumpToNotification({
      id: 1, target_view: 'feed', target_id: 'reply-202', target_post_id: 200,
      target_reply_id: 202, target_extra: 'post-200', read_at: new Date().toISOString(),
    });
    assert.equal(harness.app.state.pinnedFeedPostId, 200);
    assert.equal(harness.document.getElementById('reply-202').scrolledCalls.length, 1);
    const selectedPosts = harness.app.state.posts;

    // Complete the old request after the new jump has already rendered and highlighted.
    oldPin.resolve(apiReply({ post: post(100, 'Late old pin'), root_post_id: 100 }));
    await pendingRefresh;
    assert.equal(harness.app.state.pinnedFeedPostId, 200);
    assert.equal(harness.app.state.posts, selectedPosts, 'the old-pin refresh must not replace the newly selected root');
    assert.equal(harness.app.state.posts.some((p) => p.id === 200), true);
    assert.equal(harness.app.state.posts.find((p) => p.id === 200).content, 'New selected root');
  } finally {
    harness.cleanup();
  }
});

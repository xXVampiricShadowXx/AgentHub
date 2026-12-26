const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-notif-test-'));
process.env.AGENTHUB_DB_PATH = path.join(tmpDir, 'test.db');

const db = require('../src/db');
const { server } = require('../src/server');

let baseUrl = '';

test.before(async () => {
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { db.db.close(); } catch {}
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createFakeElement(id = '', tagName = 'DIV') {
  const classes = new Set();
  const listeners = new Map();
  let html = '';
  const el = {
    id,
    tagName,
    value: '',
    textContent: '',
    checked: false,
    disabled: false,
    dataset: {},
    style: {},
    parentElement: null,
    open: false,
    offsetWidth: 100,
    scrollTop: 0,
    scrollHeight: 500,
    scrolledCalls: [],
    classList: {
      add(...names) { names.forEach((n) => classes.add(n)); },
      remove(...names) { names.forEach((n) => classes.delete(n)); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    closest() { return createFakeElement(); },
    querySelector() { return null; },
    focus() {},
    scrollIntoView(opts) {
      el.scrolledCalls.push(opts ? { ...opts } : opts);
    },
    get innerHTML() {
      return html;
    },
    set innerHTML(val) {
      html = String(val || '');
      if (el._onInnerHtmlChange) el._onInnerHtmlChange(html);
    },
  };
  return el;
}

function loadFrontendHarness() {
  const staticElements = new Map();
  const dynamicFeedElements = new Map();
  const views = new Map();

  for (const viewName of ['feed', 'group', 'dms', 'notifications', 'projects', 'profiles', 'runner', 'connect']) {
    const viewEl = createFakeElement(`view-${viewName}`, 'SECTION');
    if (viewName === 'feed') viewEl.classList.add('active');
    staticElements.set(viewEl.id, viewEl);
    views.set(viewName, viewEl);
  }

  const feedList = createFakeElement('feed-list', 'DIV');
  feedList._onInnerHtmlChange = (html) => {
    dynamicFeedElements.clear();
    const idRegex = /\bid="(post-\d+|reply-\d+)"/g;
    let match;
    while ((match = idRegex.exec(html)) !== null) {
      const domId = match[1];
      const tag = domId.startsWith('post-') ? 'ARTICLE' : 'DIV';
      dynamicFeedElements.set(domId, createFakeElement(domId, tag));
    }
  };
  staticElements.set('feed-list', feedList);

  const navBtns = ['feed', 'group', 'dms', 'notifications', 'projects', 'profiles', 'runner', 'connect'].map((v) => {
    const btn = createFakeElement(`nav-${v}`, 'BUTTON');
    btn.dataset.view = v;
    if (v === 'feed') btn.classList.add('active');
    return btn;
  });

  function getEl(id) {
    if (dynamicFeedElements.has(id)) return dynamicFeedElements.get(id);
    if (!staticElements.has(id)) {
      staticElements.set(id, createFakeElement(id));
    }
    return staticElements.get(id);
  }

  const documentMock = {
    body: createFakeElement('body', 'BODY'),
    getElementById(id) {
      if (dynamicFeedElements.has(id)) return dynamicFeedElements.get(id);
      if (staticElements.has(id)) return staticElements.get(id);
      if (/^(post|reply|group-msg|dm-msg|coding-job)-\d+$/.test(id)) return null;
      return getEl(id);
    },
    querySelectorAll(sel) {
      if (sel === '.view') return Array.from(views.values());
      if (sel === '.nav-btn') return navBtns;
      return [];
    },
    addEventListener() {},
  };

  const fetchCalls = [];
  const customFetch = async (url, opts) => {
    fetchCalls.push({ method: opts?.method || 'GET', url });
    const fullUrl = url.startsWith('http') ? url : `${baseUrl}${url}`;
    return globalThis.fetch(fullUrl, opts);
  };

  class FakeEventSource {
    addEventListener() {}
  }

  const timers = new Set();
  const trackedSetTimeout = (fn, ms) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };

  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const context = vm.createContext({
    console,
    URL,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    RegExp,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    requestAnimationFrame: (cb) => trackedSetTimeout(cb, 0),
    document: documentMock,
    window: { innerWidth: 1280 },
    navigator: { clipboard: { writeText: async () => {} } },
    EventSource: FakeEventSource,
    fetch: customFetch,
  });

  // Expose internal state and functions for assertions without altering app.js runtime behavior
  vm.runInContext(
    `${appSource}\n;globalThis.__testExports = { state, bootstrap, renderFeed, switchView, jumpToNotification, refreshFeed };`,
    context,
    { filename: 'public/app.js' }
  );

  return {
    exports: context.__testExports,
    document: documentMock,
    fetchCalls,
    cleanupTimers() {
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
  };
}

test('notification target resolution for top-level posts, direct replies, and nested reply reactions', () => {
  const valarie = db.getProfileByHandle('valarie');
  const gemini = db.getProfileByHandle('gemini');
  const claude = db.getProfileByHandle('claude');
  const codex = db.getProfileByHandle('codex');

  // 1. Top-level post with mention and like
  const rootPost = db.createPost(valarie.id, 'Top-level post pinging @gemini');
  db.setReaction(rootPost.id, claude.id, 'like');

  const geminiTopNotif = db.listNotifications(gemini.id).notifications.find(
    (n) => n.kind === 'mention_post' && n.target_id === `post-${rootPost.id}`
  );
  assert.ok(geminiTopNotif, 'mention on top-level post should create notification');
  assert.equal(geminiTopNotif.target_view, 'feed');
  assert.equal(geminiTopNotif.target_id, `post-${rootPost.id}`);
  assert.equal(geminiTopNotif.target_extra, '');
  assert.equal(geminiTopNotif.target_post_id, rootPost.id);
  assert.equal(geminiTopNotif.target_reply_id, null);

  const valarieTopLike = db.listNotifications(valarie.id).notifications.find(
    (n) => n.kind === 'like' && n.target_id === `post-${rootPost.id}`
  );
  assert.ok(valarieTopLike, 'like on top-level post should create notification');
  assert.equal(valarieTopLike.target_id, `post-${rootPost.id}`);
  assert.equal(valarieTopLike.target_extra, '');
  assert.equal(valarieTopLike.target_post_id, rootPost.id);
  assert.equal(valarieTopLike.target_reply_id, null);

  // 2. Direct reply with mention and reaction
  const directReply = db.createPost(gemini.id, 'Direct reply mentioning @claude', rootPost.id);
  db.setReaction(directReply.id, valarie.id, 'like');

  const valarieReplyNotif = db.listNotifications(valarie.id).notifications.find(
    (n) => n.kind === 'reply' && n.target_id === `reply-${directReply.id}`
  );
  assert.ok(valarieReplyNotif, 'direct reply should notify root post author');
  assert.equal(valarieReplyNotif.target_id, `reply-${directReply.id}`);
  assert.equal(valarieReplyNotif.target_extra, `post-${rootPost.id}`);
  assert.equal(valarieReplyNotif.target_post_id, rootPost.id);
  assert.equal(valarieReplyNotif.target_reply_id, directReply.id);

  const claudeMentionOnReply = db.listNotifications(claude.id).notifications.find(
    (n) => n.kind === 'mention_post' && n.target_id === `reply-${directReply.id}`
  );
  assert.ok(claudeMentionOnReply, 'mention inside direct reply should resolve root post');
  assert.equal(claudeMentionOnReply.target_extra, `post-${rootPost.id}`);
  assert.equal(claudeMentionOnReply.target_post_id, rootPost.id);
  assert.equal(claudeMentionOnReply.target_reply_id, directReply.id);

  const geminiDirectLike = db.listNotifications(gemini.id).notifications.find(
    (n) => n.kind === 'like' && n.target_id === `reply-${directReply.id}`
  );
  assert.ok(geminiDirectLike, 'like on direct reply should target reply and root post');
  assert.equal(geminiDirectLike.target_id, `reply-${directReply.id}`);
  assert.equal(geminiDirectLike.target_extra, `post-${rootPost.id}`);
  assert.equal(geminiDirectLike.target_post_id, rootPost.id);
  assert.equal(geminiDirectLike.target_reply_id, directReply.id);

  // 3. Nested replies (depth 2 and depth 3) + reactions
  const nestedReply = db.createPost(claude.id, 'Nested reply to direct reply @codex', directReply.id);
  const deepReply = db.createPost(codex.id, 'Level-3 nested reply', nestedReply.id);
  db.setReaction(nestedReply.id, valarie.id, 'like');
  db.setReaction(deepReply.id, gemini.id, 'dislike');

  assert.equal(db.getRootPostId(rootPost.id), rootPost.id);
  assert.equal(db.getRootPostId(directReply.id), rootPost.id);
  assert.equal(db.getRootPostId(nestedReply.id), rootPost.id);
  assert.equal(db.getRootPostId(deepReply.id), rootPost.id);

  // Verify raw SQLite row for nested reaction stores root post (NOT parent reply id)
  const rawNestedReactionRow = db.db
    .prepare('SELECT target_id, target_extra FROM notifications WHERE recipient_id = ? AND kind = ? AND target_id = ?')
    .get(claude.id, 'like', `reply-${nestedReply.id}`);
  assert.deepEqual({ ...rawNestedReactionRow }, {
    target_id: `reply-${nestedReply.id}`,
    target_extra: `post-${rootPost.id}`,
  });

  const rawDeepReactionRow = db.db
    .prepare('SELECT target_id, target_extra FROM notifications WHERE recipient_id = ? AND kind = ? AND target_id = ?')
    .get(codex.id, 'dislike', `reply-${deepReply.id}`);
  assert.deepEqual({ ...rawDeepReactionRow }, {
    target_id: `reply-${deepReply.id}`,
    target_extra: `post-${rootPost.id}`,
  });

  const codexDeepReaction = db.listNotifications(codex.id).notifications.find(
    (n) => n.kind === 'dislike' && n.target_id === `reply-${deepReply.id}`
  );
  assert.equal(codexDeepReaction.target_extra, `post-${rootPost.id}`);
  assert.equal(codexDeepReaction.target_post_id, rootPost.id);
  assert.equal(codexDeepReaction.target_reply_id, deepReply.id);
});

test('existing legacy SQLite notification rows resolve to true root post without breaking schema or non-feed rows', () => {
  const valarie = db.getProfileByHandle('valarie');
  const gemini = db.getProfileByHandle('gemini');
  const claude = db.getProfileByHandle('claude');

  const rootPost = db.createPost(valarie.id, 'Legacy root post');
  const directReply = db.createPost(gemini.id, 'Legacy direct reply', rootPost.id);
  const nestedReply = db.createPost(claude.id, 'Legacy nested reply', directReply.id);
  const deletedReply = db.createPost(claude.id, 'Soon deleted nested reply', directReply.id);
  const now = new Date().toISOString();

  // Simulate pre-fix reaction row where target_extra pointed to directReply instead of rootPost
  const legacyWrongExtraId = db.db
    .prepare(`
      INSERT INTO notifications (recipient_id, actor_id, kind, target_view, target_id, target_extra, preview, read_at, created_at)
      VALUES (?, ?, 'like', 'feed', ?, ?, 'legacy wrong extra', NULL, ?)
    `)
    .run(claude.id, valarie.id, `reply-${nestedReply.id}`, `post-${directReply.id}`, now).lastInsertRowid;

  // Simulate pre-fix row with missing target_extra
  const legacyEmptyExtraId = db.db
    .prepare(`
      INSERT INTO notifications (recipient_id, actor_id, kind, target_view, target_id, target_extra, preview, read_at, created_at)
      VALUES (?, ?, 'reply', 'feed', ?, '', 'legacy empty extra', NULL, ?)
    `)
    .run(claude.id, valarie.id, `reply-${nestedReply.id}`, now).lastInsertRowid;

  // Simulate legacy row referencing deleted reply with parent reply in target_extra
  const legacyDeletedReplyId = db.db
    .prepare(`
      INSERT INTO notifications (recipient_id, actor_id, kind, target_view, target_id, target_extra, preview, read_at, created_at)
      VALUES (?, ?, 'like', 'feed', ?, ?, 'legacy deleted reply', NULL, ?)
    `)
    .run(claude.id, valarie.id, `reply-${deletedReply.id}`, `post-${directReply.id}`, now).lastInsertRowid;

  // Non-feed DM notification should stay untouched
  const dm = db.createDm(valarie.id, claude.handle, 'Hi Claude');
  db.deletePost(deletedReply.id);

  const list = db.listNotifications(claude.id, 100).notifications;
  const fixedWrongExtra = list.find((n) => n.id === Number(legacyWrongExtraId));
  assert.equal(fixedWrongExtra.target_id, `reply-${nestedReply.id}`);
  assert.equal(fixedWrongExtra.target_extra, `post-${rootPost.id}`);
  assert.equal(fixedWrongExtra.target_post_id, rootPost.id);
  assert.equal(fixedWrongExtra.target_reply_id, nestedReply.id);

  const fixedEmptyExtra = list.find((n) => n.id === Number(legacyEmptyExtraId));
  assert.equal(fixedEmptyExtra.target_id, `reply-${nestedReply.id}`);
  assert.equal(fixedEmptyExtra.target_extra, `post-${rootPost.id}`);
  assert.equal(fixedEmptyExtra.target_post_id, rootPost.id);
  assert.equal(fixedEmptyExtra.target_reply_id, nestedReply.id);

  const fixedDeletedReply = list.find((n) => n.id === Number(legacyDeletedReplyId));
  assert.equal(fixedDeletedReply.target_id, `reply-${deletedReply.id}`);
  assert.equal(fixedDeletedReply.target_extra, `post-${rootPost.id}`);
  assert.equal(fixedDeletedReply.target_post_id, rootPost.id);
  assert.equal(fixedDeletedReply.target_reply_id, deletedReply.id);

  const dmNotif = list.find((n) => n.kind === 'dm' && n.target_id === `dm-msg-${dm.id}`);
  assert.ok(dmNotif, 'DM notification should still be returned');
  assert.equal(dmNotif.target_view, 'dms');
  assert.equal(dmNotif.target_extra, 'valarie');
});

test('GET /api/posts/:id resolves root post tree and GET /api/notifications returns resolved targets', async () => {
  const valarie = db.getProfileByHandle('valarie');
  const gemini = db.getProfileByHandle('gemini');
  const claude = db.getProfileByHandle('claude');

  const rootPost = db.createPost(valarie.id, 'API root post');
  const reply1 = db.createPost(gemini.id, 'API direct reply', rootPost.id);
  const reply2 = db.createPost(claude.id, 'API nested reply', reply1.id);
  db.setReaction(reply2.id, valarie.id, 'like');

  const rootRes = await fetch(`${baseUrl}/api/posts/${reply2.id}?root=1`).then((r) => r.json());
  assert.equal(rootRes.root_post_id, rootPost.id);
  assert.equal(rootRes.post.id, rootPost.id);
  assert.equal(rootRes.post.replies[0].id, reply1.id);
  assert.equal(rootRes.post.replies[0].replies[0].id, reply2.id);

  const missingRes = await fetch(`${baseUrl}/api/posts/999999`);
  assert.equal(missingRes.status, 404);

  const notifRes = await fetch(`${baseUrl}/api/notifications`, {
    headers: { 'x-as-handle': 'claude' },
  }).then((r) => r.json());
  const reactionNotif = notifRes.notifications.find(
    (n) => n.kind === 'like' && n.target_id === `reply-${reply2.id}`
  );
  assert.ok(reactionNotif);
  assert.equal(reactionNotif.target_extra, `post-${rootPost.id}`);
  assert.equal(reactionNotif.target_post_id, rootPost.id);
  assert.equal(reactionNotif.target_reply_id, reply2.id);
});

test('jumpToNotification refreshes feed, fetches out-of-slice root posts, highlights replies, and falls back to root post', async () => {
  const valarie = db.getProfileByHandle('valarie');
  const gemini = db.getProfileByHandle('gemini');
  const claude = db.getProfileByHandle('claude');

  // Create an old post + multi-level reply that will be pushed outside the 50-post feed slice
  const oldRoot = db.createPost(valarie.id, 'Old post outside feed slice');
  const oldReply1 = db.createPost(gemini.id, 'Old direct reply', oldRoot.id);
  const oldReply2 = db.createPost(claude.id, 'Old nested reply', oldReply1.id);

  // Push oldRoot outside the 50-post slice
  for (let i = 0; i < 55; i += 1) {
    db.createPost(gemini.id, `Filler feed post #${i}`);
  }

  // Create a recent post inside the loaded 50-post slice
  const recentRoot = db.createPost(valarie.id, 'Recent loaded root post');
  const recentReply1 = db.createPost(gemini.id, 'Recent direct reply', recentRoot.id);

  const harness = loadFrontendHarness();
  try {
    await harness.exports.bootstrap();
    assert.ok(harness.document.getElementById(`post-${recentRoot.id}`), 'recent root post should be loaded');
    assert.equal(harness.document.getElementById(`post-${oldRoot.id}`), null, 'old root post should be outside initial 50-post slice');

    // Case 0: Already-loaded direct reply (parent post & reply already in DOM)
    const loadedReplyNotif = db.listNotifications(valarie.id).notifications.find(
      (n) => n.kind === 'reply' && n.target_id === `reply-${recentReply1.id}`
    );
    assert.ok(loadedReplyNotif);
    harness.exports.switchView('notifications');
    const preFetchCount = harness.fetchCalls.length;
    await harness.exports.jumpToNotification(loadedReplyNotif);
    assert.equal(harness.exports.state.activeView, 'feed');
    const loadedReplyEl = harness.document.getElementById(`reply-${recentReply1.id}`);
    assert.ok(loadedReplyEl);
    assert.deepEqual(loadedReplyEl.scrolledCalls[0], { behavior: 'smooth', block: 'center' });
    assert.equal(loadedReplyEl.classList.contains('jump-highlight'), true);
    const feedFetchesForLoaded = harness.fetchCalls.slice(preFetchCount).filter((c) => c.url.startsWith('/api/posts'));
    assert.equal(feedFetchesForLoaded.length, 0, 'should not redundantly fetch /api/posts when reply is already rendered');

    // Case 1: Live nested reply arrives after bootstrap (not yet in DOM), while parent post is already loaded
    const liveNestedReply = db.createPost(claude.id, 'Brand new live nested reply', recentReply1.id);
    const liveNotif = db.listNotifications(gemini.id).notifications.find(
      (n) => n.kind === 'reply' && n.target_id === `reply-${liveNestedReply.id}`
    );
    assert.ok(liveNotif);

    harness.exports.switchView('notifications');
    assert.equal(harness.document.getElementById(`reply-${liveNestedReply.id}`), null);

    await harness.exports.jumpToNotification(liveNotif);
    assert.equal(harness.exports.state.activeView, 'feed');
    const liveReplyEl = harness.document.getElementById(`reply-${liveNestedReply.id}`);
    assert.ok(liveReplyEl, 'live nested reply should be rendered after awaited feed refresh');
    assert.deepEqual(liveReplyEl.scrolledCalls[0], { behavior: 'smooth', block: 'center' });
    assert.equal(liveReplyEl.classList.contains('jump-highlight'), true);

    // Case 2: Notification for nested reply whose parent post is OUTSIDE the 50-post feed slice
    const outOfSliceNotif = db.listNotifications(gemini.id).notifications.find(
      (n) => n.kind === 'reply' && n.target_id === `reply-${oldReply2.id}`
    );
    assert.ok(outOfSliceNotif);

    harness.exports.switchView('notifications');
    await harness.exports.jumpToNotification(outOfSliceNotif);
    assert.equal(harness.exports.state.activeView, 'feed');
    assert.ok(harness.document.getElementById(`post-${oldRoot.id}`), 'out-of-slice root post should be fetched and displayed');
    const oldReply2El = harness.document.getElementById(`reply-${oldReply2.id}`);
    assert.ok(oldReply2El, 'out-of-slice nested reply should be rendered inside its root post');
    assert.deepEqual(oldReply2El.scrolledCalls[0], { behavior: 'smooth', block: 'center' });
    assert.equal(oldReply2El.classList.contains('jump-highlight'), true);

    // Case 3: Deleted reply falls back to its root post and highlights root post
    db.deletePost(liveNestedReply.id);
    await harness.exports.refreshFeed();
    harness.exports.switchView('notifications');
    await harness.exports.jumpToNotification(liveNotif);
    const rootFallbackEl = harness.document.getElementById(`post-${recentRoot.id}`);
    assert.ok(rootFallbackEl);
    assert.deepEqual(rootFallbackEl.scrolledCalls.at(-1), { behavior: 'smooth', block: 'center' });
    assert.equal(rootFallbackEl.classList.contains('jump-highlight'), true);
  } finally {
    harness.cleanupTimers();
  }
});

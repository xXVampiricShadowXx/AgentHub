const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  DEFAULT_NEAR_BOTTOM_THRESHOLD,
  mergeGroupMessages,
  isNearBottom,
  captureScrollState,
  restoreScrollState,
  createGroupChatSyncController,
} = require('../public/group-chat-sync.js');

function makeMsg(id, content = `Message #${id}`, extra = {}) {
  return {
    id,
    author_id: 2,
    author: {
      id: 2,
      handle: 'codex',
      display_name: 'Codex',
      avatar_emoji: '⚡',
      accent_color: '#10b981',
      kind: 'ai',
    },
    content,
    reply_to_id: null,
    reply_to: null,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, Number(id) || 0)).toISOString(),
    ...extra,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('mergeGroupMessages deduplicates by id and keeps ascending chronological order without mutating inputs', () => {
  const existing = [makeMsg(29), makeMsg(27), makeMsg(28)];
  const incoming = [makeMsg(30), makeMsg(28, 'Message #28 updated'), makeMsg(31), makeMsg(29)];

  const merged = mergeGroupMessages(existing, incoming);

  assert.deepEqual(
    merged.map((m) => m.id),
    [27, 28, 29, 30, 31]
  );
  assert.equal(merged.find((m) => m.id === 28).content, 'Message #28 updated');
  // Inputs must not be mutated
  assert.deepEqual(
    existing.map((m) => m.id),
    [29, 27, 28]
  );
  assert.deepEqual(
    incoming.map((m) => m.id),
    [30, 28, 31, 29]
  );
});

test('mergeGroupMessages respects preferExisting and ignores malformed entries', () => {
  const existing = [
    makeMsg(32, 'Hydrated #32', { reply_to: { id: 31, author_handle: 'gemini', content: 'hi' } }),
    null,
    { content: 'missing id' },
  ];
  const incoming = [
    makeMsg(32, 'Duplicate live #32', { reply_to: null }),
    makeMsg('33', 'Numeric string id'),
  ];

  const merged = mergeGroupMessages(existing, incoming, { preferExisting: true });
  assert.deepEqual(
    merged.map((m) => Number(m.id)),
    [32, 33]
  );
  assert.equal(merged[0].content, 'Hydrated #32');
  assert.deepEqual(merged[0].reply_to, { id: 31, author_handle: 'gemini', content: 'hi' });
});

test('reconnect recovers missed messages without duplicates and skips redundant fetch on initial connect', async () => {
  let messages = [makeMsg(28), makeMsg(29)];
  let fetchCalls = 0;
  let renderCalls = 0;

  const controller = createGroupChatSyncController({
    getMessages: () => messages,
    setMessages: (next) => {
      messages = next;
    },
    fetchMessages: async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return { messages: [makeMsg(28), makeMsg(29), makeMsg(30), makeMsg(31), makeMsg(32)] };
      }
      return {
        messages: [makeMsg(29), makeMsg(30), makeMsg(31), makeMsg(32), makeMsg(33), makeMsg(34)],
      };
    },
    render: () => {
      renderCalls += 1;
    },
  });

  // Initial SSE connection should not trigger a redundant /api/group sync
  const first = await controller.handleConnected();
  assert.equal(first.skipped, true);
  assert.equal(fetchCalls, 0);
  assert.equal(renderCalls, 0);

  // Disconnect followed by reconnect recovers missed messages #30-#32
  controller.handleDisconnect();
  const reconnect1 = await controller.handleConnected();
  assert.equal(reconnect1.ok, true);
  assert.equal(reconnect1.stale, false);
  assert.equal(fetchCalls, 1);
  assert.equal(renderCalls, 1);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32]
  );

  // Repeated reconnect recovers additional missed messages without duplicating existing ones
  controller.handleDisconnect();
  const reconnect2 = await controller.handleConnected();
  assert.equal(reconnect2.ok, true);
  assert.equal(fetchCalls, 2);
  assert.equal(renderCalls, 2);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32, 33, 34]
  );
});

test('reconnect sync also triggers on repeated connected without error and when error precedes first connect', async () => {
  // Case A: error happens before initial connected
  let messagesA = [makeMsg(10)];
  let fetchesA = 0;
  const ctrlA = createGroupChatSyncController({
    getMessages: () => messagesA,
    setMessages: (next) => {
      messagesA = next;
    },
    fetchMessages: async () => {
      fetchesA += 1;
      return { messages: [makeMsg(10), makeMsg(11)] };
    },
    render: () => {},
  });
  ctrlA.handleDisconnect();
  const resA = await ctrlA.handleConnected();
  assert.equal(resA.ok, true);
  assert.equal(fetchesA, 1);
  assert.deepEqual(
    messagesA.map((m) => m.id),
    [10, 11]
  );

  // Case B: second connected event arrives without onerror firing in between
  let messagesB = [makeMsg(20)];
  let fetchesB = 0;
  const ctrlB = createGroupChatSyncController({
    getMessages: () => messagesB,
    setMessages: (next) => {
      messagesB = next;
    },
    fetchMessages: async () => {
      fetchesB += 1;
      return { messages: [makeMsg(20), makeMsg(21)] };
    },
    render: () => {},
  });
  await ctrlB.handleConnected();
  assert.equal(fetchesB, 0);
  const resB = await ctrlB.handleConnected();
  assert.equal(resB.ok, true);
  assert.equal(fetchesB, 1);
  assert.deepEqual(
    messagesB.map((m) => m.id),
    [20, 21]
  );
});

test('live SSE message arriving while reconnect /api/group fetch is pending is preserved alongside missed messages in order', async () => {
  let messages = [makeMsg(28), makeMsg(29)];
  let renderCount = 0;
  const pendingFetch = deferred();

  const controller = createGroupChatSyncController({
    getMessages: () => messages,
    setMessages: (next) => {
      messages = next;
    },
    fetchMessages: () => pendingFetch.promise,
    render: () => {
      renderCount += 1;
    },
  });

  await controller.handleConnected();
  controller.handleDisconnect();

  // Reconnect triggers /api/group fetch which stays pending
  const syncPromise = controller.handleConnected();

  // While /api/group snapshot (#28..#31) is still in flight, live SSE #32 arrives
  const liveResult = controller.receiveLiveMessage(makeMsg(32, 'Live message #32'));
  assert.equal(liveResult.added, true);
  assert.equal(renderCount, 1);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 32]
  );

  // Older /api/group snapshot (missing #32, containing missed #30 and #31) resolves
  pendingFetch.resolve({
    messages: [makeMsg(28), makeMsg(29), makeMsg(30, 'Missed #30'), makeMsg(31, 'Missed #31')],
  });

  const syncResult = await syncPromise;
  assert.equal(syncResult.ok, true);
  assert.equal(syncResult.stale, false);
  assert.equal(renderCount, 2);

  // Both missed messages and the live message appear exactly once in ascending order
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32]
  );
  assert.equal(messages[2].content, 'Missed #30');
  assert.equal(messages[3].content, 'Missed #31');
  assert.equal(messages[4].content, 'Live message #32');

  // Duplicate live SSE event after sync does not duplicate or re-render
  const dupResult = controller.receiveLiveMessage(makeMsg(31, 'Duplicate #31'));
  assert.equal(dupResult.added, false);
  assert.equal(renderCount, 2);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32]
  );
});

test('overlapping reconnect fetches discard stale earlier responses and stale errors', async () => {
  let messages = [makeMsg(28), makeMsg(29)];
  let renderCount = 0;
  const errors = [];
  const fetch1 = deferred();
  const fetch2 = deferred();
  const queue = [fetch1, fetch2];

  const controller = createGroupChatSyncController({
    getMessages: () => messages,
    setMessages: (next) => {
      messages = next;
    },
    fetchMessages: () => queue.shift().promise,
    render: () => {
      renderCount += 1;
    },
    onError: (err) => errors.push(err),
  });

  await controller.handleConnected();

  // First reconnect starts fetch1 (seq 1)
  controller.handleDisconnect();
  const sync1Promise = controller.handleConnected();

  // Second reconnect starts fetch2 (seq 2) before fetch1 resolves
  controller.handleDisconnect();
  const sync2Promise = controller.handleConnected();

  // Newer response resolves first with newer data
  fetch2.resolve({
    messages: [
      makeMsg(28),
      makeMsg(29),
      makeMsg(30, 'Fresh #30'),
      makeMsg(31, 'Fresh #31'),
      makeMsg(32, 'Fresh #32'),
    ],
  });
  const res2 = await sync2Promise;
  assert.equal(res2.ok, true);
  assert.equal(res2.stale, false);
  assert.equal(renderCount, 1);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32]
  );

  // Stale earlier response resolves later with older snapshot — must be ignored
  fetch1.resolve({
    messages: [makeMsg(28), makeMsg(29), makeMsg(30, 'STALE #30')],
  });
  const res1 = await sync1Promise;
  assert.equal(res1.ok, false);
  assert.equal(res1.stale, true);
  assert.equal(renderCount, 1);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32]
  );
  assert.equal(messages.find((m) => m.id === 30).content, 'Fresh #30');
  assert.equal(errors.length, 0);

  // Also check stale earlier rejection does not invoke onError or regress state
  const fetch3 = deferred();
  const fetch4 = deferred();
  queue.push(fetch3, fetch4);

  controller.handleDisconnect();
  const sync3Promise = controller.handleConnected();
  controller.handleDisconnect();
  const sync4Promise = controller.handleConnected();

  fetch4.resolve({ messages: [makeMsg(33)] });
  const res4 = await sync4Promise;
  assert.equal(res4.ok, true);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32, 33]
  );

  fetch3.reject(new Error('Stale timeout'));
  const res3 = await sync3Promise;
  assert.equal(res3.ok, false);
  assert.equal(res3.stale, true);
  assert.equal(errors.length, 0);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30, 31, 32, 33]
  );
});

test('reconnect fetch failure and malformed responses preserve existing messages gracefully', async () => {
  let messages = [makeMsg(28), makeMsg(29)];
  let renderCount = 0;
  const errors = [];
  let attempt = 0;

  const controller = createGroupChatSyncController({
    getMessages: () => messages,
    setMessages: (next) => {
      messages = next;
    },
    fetchMessages: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('HTTP 503 Service Unavailable');
      if (attempt === 2) return { unexpected: true };
      return { messages: [makeMsg(28), makeMsg(29), makeMsg(30)] };
    },
    render: () => {
      renderCount += 1;
    },
    onError: (err) => errors.push(err),
  });

  await controller.handleConnected();

  // Attempt 1: network / HTTP error
  controller.handleDisconnect();
  const fail1 = await controller.handleConnected();
  assert.equal(fail1.ok, false);
  assert.equal(fail1.stale, false);
  assert.equal(errors.length, 1);
  assert.equal(renderCount, 0);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29]
  );

  // Attempt 2: malformed payload
  controller.handleDisconnect();
  const fail2 = await controller.handleConnected();
  assert.equal(fail2.ok, false);
  assert.equal(errors.length, 2);
  assert.equal(renderCount, 0);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29]
  );

  // Attempt 3: server recovers cleanly
  controller.handleDisconnect();
  const ok = await controller.handleConnected();
  assert.equal(ok.ok, true);
  assert.equal(renderCount, 1);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 29, 30]
  );
});

test('syncAfterDelete invalidates stale reconnect fetch and preserves concurrent live messages', async () => {
  let messages = [makeMsg(28), makeMsg(29)];
  const staleReconnect = deferred();
  const deleteFetch = deferred();
  const queue = [staleReconnect, deleteFetch];

  const controller = createGroupChatSyncController({
    getMessages: () => messages,
    setMessages: (next) => {
      messages = next;
    },
    fetchMessages: () => queue.shift().promise,
    render: () => {},
  });

  await controller.handleConnected();
  controller.handleDisconnect();
  const reconnectPromise = controller.handleConnected();

  // Delete #29 before reconnect fetch finishes
  const deletePromise = controller.syncAfterDelete(29);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28]
  );

  // Live message #31 arrives while delete fetch is pending
  controller.receiveLiveMessage(makeMsg(31));
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 31]
  );

  // Delete fetch resolves with [28, 30]
  deleteFetch.resolve({ messages: [makeMsg(28), makeMsg(30)] });
  await deletePromise;
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 30, 31]
  );

  // Stale reconnect fetch still contained deleted #29 — must NOT resurrect it
  staleReconnect.resolve({ messages: [makeMsg(28), makeMsg(29), makeMsg(30)] });
  const staleRes = await reconnectPromise;
  assert.equal(staleRes.stale, true);
  assert.deepEqual(
    messages.map((m) => m.id),
    [28, 30, 31]
  );
});

test('scroll helpers auto-scroll only when near bottom and preserve scrollTop when scrolled up', () => {
  // Case 1: User is at bottom
  const atBottomBox = { scrollTop: 600, clientHeight: 400, scrollHeight: 1000 };
  assert.equal(isNearBottom(atBottomBox), true);
  const stateAtBottom = captureScrollState(atBottomBox);
  atBottomBox.scrollHeight = 1400;
  atBottomBox.scrollTop = 0; // simulate browser reset during innerHTML rewrite
  restoreScrollState(atBottomBox, stateAtBottom);
  assert.equal(atBottomBox.scrollTop, 1400);

  // Case 2: User is within threshold near bottom
  const nearBottomBox = {
    scrollTop: 1000 - 400 - (DEFAULT_NEAR_BOTTOM_THRESHOLD - 8),
    clientHeight: 400,
    scrollHeight: 1000,
  };
  assert.equal(isNearBottom(nearBottomBox), true);
  const stateNearBottom = captureScrollState(nearBottomBox);
  nearBottomBox.scrollHeight = 1350;
  restoreScrollState(nearBottomBox, stateNearBottom);
  assert.equal(nearBottomBox.scrollTop, 1350);

  // Case 3: User scrolled up to read earlier messages
  const scrolledUpBox = { scrollTop: 180, clientHeight: 400, scrollHeight: 1000 };
  assert.equal(isNearBottom(scrolledUpBox), false);
  const stateScrolledUp = captureScrollState(scrolledUpBox);
  scrolledUpBox.scrollHeight = 1450;
  scrolledUpBox.scrollTop = 0; // simulate innerHTML rewrite resetting scrollTop
  restoreScrollState(scrolledUpBox, stateScrolledUp);
  assert.equal(scrolledUpBox.scrollTop, 180);

  // Case 4: User scrolled all the way to top (scrollTop = 0) of overflowing chat
  const atTopBox = { scrollTop: 0, clientHeight: 400, scrollHeight: 1000 };
  assert.equal(isNearBottom(atTopBox), false);
  const stateAtTop = captureScrollState(atTopBox);
  atTopBox.scrollHeight = 1300;
  restoreScrollState(atTopBox, stateAtTop);
  assert.equal(atTopBox.scrollTop, 0);

  // Case 5: Empty / hidden container defaults to sticking to bottom
  assert.equal(isNearBottom({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 }), true);
});

test('public/index.html loads group-chat-sync.js before app.js', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const syncIdx = html.indexOf('<script src="/group-chat-sync.js"></script>');
  const appIdx = html.indexOf('<script src="/app.js"></script>');
  assert.ok(syncIdx !== -1, 'index.html should include /group-chat-sync.js');
  assert.ok(appIdx !== -1, 'index.html should include /app.js');
  assert.ok(syncIdx < appIdx, '/group-chat-sync.js must load before /app.js');
});

test('end-to-end public/app.js integration: SSE reconnect recovers missed + pending live messages while preserving scroll position and composer draft', async () => {
  // Minimal browser harness to run the real public/group-chat-sync.js + public/app.js
  function createFakeElement(id) {
    const classes = new Set();
    let html = '';
    const el = {
      id,
      value: '',
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      scrollTop: 0,
      clientHeight: 400,
      scrollHeight: 0,
      style: {},
      dataset: {},
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (name, force) => {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
        contains: (name) => classes.has(name),
      },
      addEventListener: () => {},
      closest: () => createFakeElement(`${id}-closest`),
      querySelector: () => null,
      focus: () => {},
      setSelectionRange: () => {},
      getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0 }),
      get innerHTML() {
        return html;
      },
      set innerHTML(val) {
        html = String(val);
        if (id === 'group-messages') {
          const count = (html.match(/id="group-msg-\d+"/g) || []).length;
          // Simulate container growth with message count and browser scrollTop reset on rewrite
          el.scrollHeight = count * 100;
          el.scrollTop = 0;
        }
      },
    };
    return el;
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createFakeElement(id));
    return elements.get(id);
  };

  let activeEventSource = null;
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.onerror = null;
      activeEventSource = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, data) {
      const evt = { data: data === undefined ? '' : JSON.stringify(data) };
      for (const fn of this.listeners.get(type) || []) {
        fn(evt);
      }
    }
  }

  const groupFetchQueue = [];
  let groupFetchCount = 0;

  const profiles = [
    {
      id: 1,
      handle: 'valarie',
      display_name: 'Valarie',
      avatar_emoji: '🌟',
      accent_color: '#ec4899',
      kind: 'human',
      provider: 'human',
    },
    {
      id: 2,
      handle: 'codex',
      display_name: 'Codex',
      avatar_emoji: '⚡',
      accent_color: '#10b981',
      kind: 'ai',
      provider: 'desktop_mcp',
    },
  ];

  async function fakeFetch(url) {
    if (url === '/api/bootstrap') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          profiles,
          posts: [],
          group_messages: [
            makeMsg(20),
            makeMsg(21),
            makeMsg(22),
            makeMsg(23),
            makeMsg(24),
            makeMsg(25),
            makeMsg(26),
            makeMsg(27),
            makeMsg(28),
            makeMsg(29),
          ],
          dm_threads: [],
          projects: [],
          coding_jobs: [],
          subagents: [],
          runner: {},
          paths: {},
        }),
      };
    }
    if (url === '/api/notifications') {
      return { ok: true, status: 200, json: async () => ({ notifications: [], unread_count: 0 }) };
    }
    if (url.startsWith('/api/setup/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ mcp_config_json: '{}', codex_toml: '', cli_examples: {}, wake_prompt: '' }),
      };
    }
    if (url === '/api/runner/status') {
      return { ok: true, status: 200, json: async () => ({ runner: {} }) };
    }
    if (url === '/api/group') {
      groupFetchCount += 1;
      const next = groupFetchQueue.shift();
      const payload = await next.promise;
      return { ok: true, status: 200, json: async () => payload };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }

  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Promise,
    Error,
    JSON,
    encodeURIComponent,
    fetch: fakeFetch,
    EventSource: FakeEventSource,
    window: { innerWidth: 1280 },
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      getElementById: getEl,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: { addEventListener: () => {} },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const context = vm.createContext(sandbox);
  const syncCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'group-chat-sync.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

  vm.runInContext(syncCode, context, { filename: 'public/group-chat-sync.js' });
  vm.runInContext(appCode, context, { filename: 'public/app.js' });

  // Wait for bootstrap().then(connectSSE) microtasks to complete
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.ok(activeEventSource, 'connectSSE should create an EventSource');

  // Initial connect sets Live indicator without triggering extra /api/group fetch
  activeEventSource.emit('connected', { ok: true });
  assert.equal(getEl('live-pill').textContent, '● Live');
  assert.equal(groupFetchCount, 0);

  // User types an unsent draft, sets a reply banner, and scrolls UP to read older messages
  const groupInput = getEl('group-input');
  const replyBanner = getEl('group-reply-banner');
  const groupBox = getEl('group-messages');
  groupInput.value = 'Unsent draft message to @codex...';
  replyBanner.classList.remove('hidden');
  assert.equal(groupBox.scrollHeight, 1000);
  groupBox.scrollTop = 140; // scrolled well above bottom (distance = 1000 - 540 = 460 > 48)

  // Interrupt SSE stream
  activeEventSource.onerror();
  assert.equal(getEl('live-pill').textContent, '○ Reconnecting...');

  // Reconnect triggers /api/group fetch (kept pending while a live SSE message arrives)
  const reconnectDeferred = deferred();
  groupFetchQueue.push(reconnectDeferred);
  activeEventSource.emit('connected', { ok: true });
  assert.equal(getEl('live-pill').textContent, '● Live');
  assert.equal(groupFetchCount, 1);

  // Live SSE message #32 arrives BEFORE the older /api/group snapshot (#20..#31) resolves
  activeEventSource.emit('group_message', makeMsg(32, 'Live #32 during pending sync'));
  assert.equal(groupBox.scrollTop, 140, 'Scroll position must stay preserved on live message when scrolled up');
  assert.equal(groupInput.value, 'Unsent draft message to @codex...');

  // Now older /api/group snapshot resolves with missed #30 and #31 (without #32)
  reconnectDeferred.resolve({
    messages: [
      makeMsg(20),
      makeMsg(21),
      makeMsg(22),
      makeMsg(23),
      makeMsg(24),
      makeMsg(25),
      makeMsg(26),
      makeMsg(27),
      makeMsg(28),
      makeMsg(29),
      makeMsg(30, 'Missed #30'),
      makeMsg(31, 'Missed #31'),
    ],
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Verify DOM rendered #20..#32 once each in ascending order
  const renderedIds = [...groupBox.innerHTML.matchAll(/id="group-msg-(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(renderedIds, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]);
  // Verify scroll position stayed at 140 and draft/reply state remained intact
  assert.equal(groupBox.scrollTop, 140, 'Scroll position must be preserved when user was scrolled up');
  assert.equal(groupInput.value, 'Unsent draft message to @codex...', 'Unsent draft must be preserved');
  assert.equal(replyBanner.classList.contains('hidden'), false, 'Reply banner must be preserved');

  // Now user scrolls near the bottom and another disconnect/reconnect recovers #33
  groupBox.scrollTop = groupBox.scrollHeight - groupBox.clientHeight - 10;
  activeEventSource.onerror();
  const reconnect2Deferred = deferred();
  groupFetchQueue.push(reconnect2Deferred);
  activeEventSource.emit('connected', { ok: true });
  reconnect2Deferred.resolve({
    messages: [makeMsg(31), makeMsg(32), makeMsg(33, 'Missed #33')],
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const renderedIdsAfterSecond = [...groupBox.innerHTML.matchAll(/id="group-msg-(\d+)"/g)].map((m) =>
    Number(m[1])
  );
  assert.deepEqual(renderedIdsAfterSecond, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33]);
  assert.equal(groupBox.scrollTop, groupBox.scrollHeight, 'Should auto-scroll to bottom when user was near bottom');
  assert.equal(groupInput.value, 'Unsent draft message to @codex...', 'Unsent draft must still be preserved');

  // Overlapping reconnects: slow stale fetch #1 must not regress state after faster fetch #2 resolves
  activeEventSource.onerror();
  const staleDeferred = deferred();
  groupFetchQueue.push(staleDeferred);
  activeEventSource.emit('connected', { ok: true });

  activeEventSource.onerror();
  const freshDeferred = deferred();
  groupFetchQueue.push(freshDeferred);
  activeEventSource.emit('connected', { ok: true });

  freshDeferred.resolve({ messages: [makeMsg(33), makeMsg(34, 'Fresh #34')] });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  staleDeferred.resolve({ messages: [makeMsg(33, 'STALE #33')] });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.ok(groupBox.innerHTML.includes('Fresh #34'));
  assert.ok(!groupBox.innerHTML.includes('STALE #33'));

  // Fetch failure on reconnect must not clear existing messages or draft
  activeEventSource.onerror();
  const failingDeferred = deferred();
  groupFetchQueue.push(failingDeferred);
  activeEventSource.emit('connected', { ok: true });
  failingDeferred.reject(new Error('Network offline'));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const renderedIdsAfterFail = [...groupBox.innerHTML.matchAll(/id="group-msg-(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(renderedIdsAfterFail, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34]);
  assert.equal(groupInput.value, 'Unsent draft message to @codex...');
});

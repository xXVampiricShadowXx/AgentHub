const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  DEFAULT_NEAR_BOTTOM_THRESHOLD,
  mergeGroupMessages,
  reconcileGroupMessages,
  captureScrollState,
  restoreScrollState,
  createGroupChatSyncController,
} = require('../public/group-chat-sync.js');

function makeMsg(id, content = `Message #${id}`) {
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

function harness(initial, fetchMessages) {
  let messages = initial;
  let renderCount = 0;
  const errors = [];
  const controller = createGroupChatSyncController({
    getMessages: () => messages,
    setMessages: (next) => {
      messages = next;
    },
    fetchMessages,
    render: () => {
      renderCount += 1;
    },
    onError: (error) => errors.push(error),
  });
  return {
    controller,
    errors,
    messages: () => messages,
    ids: () => messages.map((m) => m.id),
    renders: () => renderCount,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('message merge and tail reconciliation preserve order without mutating inputs', () => {
  const existing = [makeMsg(20), makeMsg(29), makeMsg(28), makeMsg(30), makeMsg(32), makeMsg(33)];
  const fetched = [makeMsg(31), makeMsg(28), makeMsg(29, 'Updated #29')];
  const original = existing.map((m) => m.id);

  const merged = mergeGroupMessages(existing, fetched);
  assert.deepEqual(merged.map((m) => m.id), [20, 28, 29, 30, 31, 32, 33]);
  assert.equal(merged.find((m) => m.id === 29).content, 'Updated #29');
  assert.deepEqual(existing.map((m) => m.id), original);

  const reconciled = reconcileGroupMessages(existing, fetched, { preserveIds: [33] });
  assert.deepEqual(reconciled.map((m) => m.id), [20, 28, 29, 31, 33]);
  assert.equal(reconciled.find((m) => m.id === 33).content, 'Message #33');
  assert.deepEqual(existing.map((m) => m.id), original);

  // An empty server history is authoritative too, except for pending live SSE messages.
  assert.deepEqual(reconcileGroupMessages(reconciled, [], { preserveIds: [33] }).map((m) => m.id), [33]);
});

test('reconnect fills missed messages on repeated connections without redundant initial fetch', async () => {
  const snapshots = [
    [makeMsg(28), makeMsg(29), makeMsg(30), makeMsg(31)],
    [makeMsg(30), makeMsg(31), makeMsg(32)],
  ];
  let fetchCount = 0;
  const h = harness([makeMsg(28), makeMsg(29)], async () => ({ messages: snapshots[fetchCount++] }));

  assert.equal((await h.controller.handleConnected()).skipped, true);
  assert.equal(fetchCount, 0);
  h.controller.handleDisconnect();
  assert.equal((await h.controller.handleConnected()).ok, true);
  assert.deepEqual(h.ids(), [28, 29, 30, 31]);

  // EventSource can emit connected again without an intervening error.
  assert.equal((await h.controller.handleConnected()).ok, true);
  assert.deepEqual(h.ids(), [28, 29, 30, 31, 32]);
  assert.equal(fetchCount, 2);
});

test('reconnect removes messages deleted during disconnection and keeps pending live updates', async () => {
  const response = deferred();
  const h = harness(
    [makeMsg(20), makeMsg(28), makeMsg(29), makeMsg(30), makeMsg(32)],
    () => response.promise,
  );
  await h.controller.handleConnected();
  h.controller.handleDisconnect();
  const syncing = h.controller.handleConnected();

  // #30 and cached-latest #32 were deleted while disconnected. #31 was missed.
  // #33 arrives after the HTTP request started and is absent from its snapshot.
  assert.equal(h.controller.receiveLiveMessage(makeMsg(33, 'Live #33')).added, true);
  response.resolve({ messages: [makeMsg(28), makeMsg(29, 'Server #29'), makeMsg(31)] });
  assert.equal((await syncing).ok, true);

  // #20 is older than the fetched window. Deleted #30/#32 stay deleted, and #33 survives.
  assert.deepEqual(h.ids(), [20, 28, 29, 31, 33]);
  assert.equal(h.messages().find((m) => m.id === 33).content, 'Live #33');
  assert.equal(h.messages().find((m) => m.id === 29).content, 'Server #29');
  assert.equal(h.controller.receiveLiveMessage(makeMsg(31)).added, false);
});

test('overlapping reconnects ignore stale responses and stale errors', async () => {
  const first = deferred();
  const second = deferred();
  const third = deferred();
  const fourth = deferred();
  const requests = [first, second, third, fourth];
  const h = harness([makeMsg(28)], () => requests.shift().promise);
  await h.controller.handleConnected();

  h.controller.handleDisconnect();
  const stale = h.controller.handleConnected();
  h.controller.handleDisconnect();
  const fresh = h.controller.handleConnected();
  second.resolve({ messages: [makeMsg(28), makeMsg(29, 'Fresh #29')] });
  assert.equal((await fresh).ok, true);
  first.resolve({ messages: [makeMsg(28, 'STALE #28')] });
  assert.equal((await stale).stale, true);
  assert.deepEqual(h.ids(), [28, 29]);
  assert.equal(h.messages()[0].content, 'Message #28');
  assert.equal(h.renders(), 1);

  h.controller.handleDisconnect();
  const staleFailure = h.controller.handleConnected();
  h.controller.handleDisconnect();
  const latest = h.controller.handleConnected();
  fourth.resolve({ messages: [makeMsg(29), makeMsg(30)] });
  await latest;
  third.reject(new Error('stale timeout'));
  assert.equal((await staleFailure).stale, true);
  assert.deepEqual(h.ids(), [28, 29, 30]);
  assert.equal(h.errors.length, 0);
});

test('failed and malformed reconnect responses retain current messages', async () => {
  let attempt = 0;
  const h = harness([makeMsg(28), makeMsg(29)], async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('offline');
    if (attempt === 2) return { unexpected: true };
    return { messages: [makeMsg(28), makeMsg(29), makeMsg(30)] };
  });
  await h.controller.handleConnected();

  h.controller.handleDisconnect();
  assert.equal((await h.controller.handleConnected()).ok, false);
  h.controller.handleDisconnect();
  assert.equal((await h.controller.handleConnected()).ok, false);
  assert.deepEqual(h.ids(), [28, 29]);
  assert.equal(h.renders(), 0);
  assert.equal(h.errors.length, 2);

  h.controller.handleDisconnect();
  assert.equal((await h.controller.handleConnected()).ok, true);
  assert.deepEqual(h.ids(), [28, 29, 30]);
});

test('delete sync invalidates older fetches and preserves concurrent live messages', async () => {
  const staleFetch = deferred();
  const deleteFetch = deferred();
  const requests = [staleFetch, deleteFetch];
  const h = harness([makeMsg(28), makeMsg(29)], () => requests.shift().promise);
  await h.controller.handleConnected();
  h.controller.handleDisconnect();
  const staleReconnect = h.controller.handleConnected();

  const deleting = h.controller.syncAfterDelete(29);
  assert.deepEqual(h.ids(), [28]);
  h.controller.receiveLiveMessage(makeMsg(31));
  deleteFetch.resolve({ messages: [makeMsg(28), makeMsg(30)] });
  await deleting;
  assert.deepEqual(h.ids(), [28, 30, 31]);

  staleFetch.resolve({ messages: [makeMsg(28), makeMsg(29), makeMsg(30)] });
  assert.equal((await staleReconnect).stale, true);
  assert.deepEqual(h.ids(), [28, 30, 31]);
});

test('scroll restoration follows the reading position and supports forced bottom scrolling', () => {
  const box = { scrollTop: 600, clientHeight: 400, scrollHeight: 1000 };
  const atBottom = captureScrollState(box);
  box.scrollHeight = 1400;
  box.scrollTop = 0;
  restoreScrollState(box, atBottom);
  assert.equal(box.scrollTop, 1400);

  const reading = { scrollTop: 180, clientHeight: 400, scrollHeight: 1000 };
  const readingState = captureScrollState(reading);
  reading.scrollHeight = 1450;
  reading.scrollTop = 0;
  restoreScrollState(reading, readingState);
  assert.equal(reading.scrollTop, 180);
  restoreScrollState(reading, readingState, { forceScrollToBottom: true });
  assert.equal(reading.scrollTop, 1450);

  const near = { scrollTop: 1000 - 400 - DEFAULT_NEAR_BOTTOM_THRESHOLD, clientHeight: 400, scrollHeight: 1000 };
  assert.equal(captureScrollState(near).shouldStickToBottom, true);
});

test('index loads the synchronization helper before app.js', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('/group-chat-sync.js') >= 0);
  assert.ok(html.indexOf('/group-chat-sync.js') < html.indexOf('/app.js'));
});

test('app SSE integration preserves scroll, draft, and reply state through deletion and reconnect', async () => {
  const elements = new Map();
  function element(id) {
    if (elements.has(id)) return elements.get(id);
    let html = '';
    const classes = new Set(id === 'group-reply-banner' ? ['hidden'] : []);
    const el = {
      id,
      value: '',
      textContent: '',
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: id === 'group-messages' ? 400 : 0,
      dataset: {},
      style: {},
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, force) => {
          if (force === undefined ? classes.has(name) : !force) classes.delete(name);
          else classes.add(name);
        },
      },
      addEventListener: () => {},
      closest: () => element(`${id}-closest`),
      querySelector: () => null,
      focus: () => {},
      setSelectionRange: () => {},
      get innerHTML() {
        return html;
      },
      set innerHTML(value) {
        html = String(value);
        if (id === 'group-messages') {
          el.scrollHeight = (html.match(/id="group-msg-\d+"/g) || []).length * 100;
          el.scrollTop = 0;
        }
      },
    };
    elements.set(id, el);
    return el;
  }

  let eventSource;
  class FakeEventSource {
    constructor() {
      this.listeners = new Map();
      this.onerror = null;
      eventSource = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, data) {
      for (const fn of this.listeners.get(type) || []) fn({ data: JSON.stringify(data ?? {}) });
    }
  }

  const initial = Array.from({ length: 10 }, (_, index) => makeMsg(index + 20));
  const fetches = [];
  let groupFetchCount = 0;
  const profiles = [
    { id: 1, handle: 'valarie', display_name: 'Valarie', kind: 'human', provider: 'human' },
    { id: 2, handle: 'codex', display_name: 'Codex', kind: 'ai', provider: 'desktop_mcp' },
  ];
  async function fakeFetch(url) {
    const jsonResponse = (payload) => ({ ok: true, status: 200, json: async () => payload });
    if (url === '/api/bootstrap') {
      return jsonResponse({
        profiles,
        posts: [],
        group_messages: initial,
        dm_threads: [],
        projects: [],
        coding_jobs: [],
        subagents: [],
        runner: {},
        paths: {},
      });
    }
    if (url === '/api/notifications') return jsonResponse({ notifications: [], unread_count: 0 });
    if (url.startsWith('/api/setup/')) {
      return jsonResponse({ mcp_config_json: '{}', codex_toml: '', cli_examples: {}, wake_prompt: '' });
    }
    if (url === '/api/runner/status') return jsonResponse({ runner: {} });
    if (url === '/api/group') {
      groupFetchCount += 1;
      const payload = await fetches.shift().promise;
      return jsonResponse(payload);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }

  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    fetch: fakeFetch,
    EventSource: FakeEventSource,
    window: { innerWidth: 1280 },
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      getElementById: element,
      querySelectorAll: () => [],
      addEventListener: () => {},
      body: { addEventListener: () => {} },
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const context = vm.createContext(sandbox);
  for (const file of ['group-chat-sync.js', 'app.js']) {
    const code = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
    vm.runInContext(code, context, { filename: `public/${file}` });
  }
  await flush();
  await flush();
  assert.ok(eventSource);
  eventSource.emit('connected');
  assert.equal(groupFetchCount, 0);

  const input = element('group-input');
  const banner = element('group-reply-banner');
  const box = element('group-messages');
  input.value = 'Unsent draft for @codex';
  banner.classList.remove('hidden');
  box.scrollTop = 140;
  eventSource.onerror();

  const reconnect = deferred();
  fetches.push(reconnect);
  eventSource.emit('connected');
  assert.equal(groupFetchCount, 1);
  eventSource.emit('group_message', makeMsg(32, 'Live #32'));
  assert.equal(box.scrollTop, 140);
  reconnect.resolve({
    messages: [...initial.filter((m) => m.id !== 25), makeMsg(30), makeMsg(31)],
  });
  await flush();
  await flush();

  const ids = () => [...box.innerHTML.matchAll(/id="group-msg-(\d+)"/g)].map((match) => Number(match[1]));
  assert.deepEqual(ids(), [20, 21, 22, 23, 24, 26, 27, 28, 29, 30, 31, 32]);
  assert.ok(!box.innerHTML.includes('id="group-msg-25"'), 'missed deletion must not be resurrected');
  assert.ok(box.innerHTML.includes('Live #32'));
  assert.equal(box.scrollTop, 140);
  assert.equal(input.value, 'Unsent draft for @codex');
  assert.equal(banner.classList.contains('hidden'), false);

  box.scrollTop = box.scrollHeight - box.clientHeight - 10;
  eventSource.onerror();
  const second = deferred();
  fetches.push(second);
  eventSource.emit('connected');
  second.resolve({ messages: [makeMsg(31), makeMsg(32), makeMsg(33)] });
  await flush();
  await flush();
  assert.deepEqual(ids(), [20, 21, 22, 23, 24, 26, 27, 28, 29, 30, 31, 32, 33]);
  assert.equal(box.scrollTop, box.scrollHeight);
  assert.equal(input.value, 'Unsent draft for @codex');
  assert.equal(banner.classList.contains('hidden'), false);
});

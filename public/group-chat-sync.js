(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AgentHubGroupChatSync = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_NEAR_BOTTOM_THRESHOLD = 48;

  function parseNumericId(id) {
    if (typeof id === 'number') return Number.isFinite(id) ? id : null;
    if (typeof id === 'string' && /^-?\d+$/.test(id.trim())) {
      const parsed = Number(id.trim());
      return Number.isSafeInteger(parsed) ? parsed : null;
    }
    return null;
  }

  function normalizeMessageId(id) {
    if (id === null || id === undefined) return null;
    const numeric = parseNumericId(id);
    if (numeric !== null) return numeric;
    const value = String(id).trim();
    return value || null;
  }

  function normalizedIdSet(ids) {
    const result = new Set();
    for (const id of ids || []) {
      const normalized = normalizeMessageId(id);
      if (normalized !== null) result.add(normalized);
    }
    return result;
  }

  function compareMessages(a, b) {
    const aNum = parseNumericId(a.id);
    const bNum = parseNumericId(b.id);
    if (aNum !== null && bNum !== null && aNum !== bNum) return aNum - bNum;
    const aTime = a.created_at ? Date.parse(a.created_at) : NaN;
    const bTime = b.created_at ? Date.parse(b.created_at) : NaN;
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime;
    return String(a.id).localeCompare(String(b.id));
  }

  function mergeGroupMessages(existingMessages, incomingMessages, options = {}) {
    const byId = new Map();
    const excluded = normalizedIdSet(options.excludeIds);
    for (const msg of [...(existingMessages || []), ...(incomingMessages || [])]) {
      if (!msg) continue;
      const key = normalizeMessageId(msg.id);
      if (key === null || excluded.has(key)) continue;
      if (options.preferExisting && byId.has(key)) continue;
      byId.set(key, msg);
    }
    return Array.from(byId.values()).sort(compareMessages);
  }

  // /api/group returns the latest history window in ascending order. Its first
  // message starts an authoritative tail: absent cached messages in that tail
  // were deleted. Older entries are outside the window and cannot be judged.
  function reconcileGroupMessages(existingMessages, fetchedMessages, options = {}) {
    const fetched = mergeGroupMessages([], fetchedMessages, options);
    const preserve = normalizedIdSet(options.preserveIds);
    const excluded = normalizedIdSet(options.excludeIds);
    const older = [];
    const live = [];
    const windowStart = fetched[0];

    for (const msg of existingMessages || []) {
      if (!msg) continue;
      const key = normalizeMessageId(msg.id);
      if (key === null || excluded.has(key)) continue;
      if (preserve.has(key)) {
        live.push(msg);
      } else if (!options.replace && windowStart && compareMessages(msg, windowStart) < 0) {
        older.push(msg);
      }
    }

    // Live SSE data can be newer than the in-flight HTTP snapshot, so it wins
    // if both contain the same message ID.
    return mergeGroupMessages(mergeGroupMessages(older, fetched, options), live, options);
  }

  function isNearBottom(container, threshold = DEFAULT_NEAR_BOTTOM_THRESHOLD) {
    if (!container) return true;
    const scrollHeight = Number(container.scrollHeight) || 0;
    const clientHeight = Number(container.clientHeight) || 0;
    const scrollTop = Number(container.scrollTop) || 0;
    if (scrollHeight <= 0 || clientHeight <= 0) return true;
    return scrollHeight - (scrollTop + clientHeight) <= threshold;
  }

  function captureScrollState(container, threshold = DEFAULT_NEAR_BOTTOM_THRESHOLD) {
    if (!container) return { scrollTop: 0, shouldStickToBottom: true };
    return {
      scrollTop: Number(container.scrollTop) || 0,
      shouldStickToBottom: isNearBottom(container, threshold),
    };
  }

  function restoreScrollState(container, scrollState, options = {}) {
    if (!container) return;
    if (options.forceScrollToBottom || !scrollState || scrollState.shouldStickToBottom) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTop = scrollState.scrollTop;
    }
  }

  function createGroupChatSyncController({ getMessages, setMessages, fetchMessages, render, onError }) {
    let hasConnectedOnce = false;
    let needsReconnectSync = false;
    let syncSeq = 0;
    const pending = new Map();

    async function syncMessages(options = {}) {
      const seq = ++syncSeq;
      const request = { liveIds: new Set() };
      pending.set(seq, request);
      const deletedId = options.deletedId ?? null;
      const excludeIds = deletedId !== null ? [deletedId] : null;

      try {
        const response = await fetchMessages();
        if (seq !== syncSeq) return { ok: false, stale: true, seq };
        const fetched = Array.isArray(response)
          ? response
          : Array.isArray(response?.messages)
            ? response.messages
            : null;
        if (!fetched) throw new Error('Invalid /api/group response payload');

        const merged = reconcileGroupMessages(getMessages() || [], fetched, {
          excludeIds,
          preserveIds: Array.from(request.liveIds),
          replace: Boolean(options.replace),
        });
        setMessages(merged);
        if (typeof render === 'function') render({ reason: options.reason || 'reconnect_sync', seq });
        return { ok: true, stale: false, seq, messages: merged };
      } catch (error) {
        if (seq !== syncSeq) return { ok: false, stale: true, seq, error };
        if (typeof onError === 'function') onError(error);
        return { ok: false, stale: false, seq, error };
      } finally {
        pending.delete(seq);
      }
    }

    function handleConnected() {
      const shouldSync = hasConnectedOnce || needsReconnectSync;
      hasConnectedOnce = true;
      needsReconnectSync = false;
      if (!shouldSync) return Promise.resolve({ ok: true, skipped: true, stale: false, seq: syncSeq });
      return syncMessages({ reason: 'reconnect_sync' });
    }

    function handleDisconnect() {
      needsReconnectSync = true;
    }

    function receiveLiveMessage(msg) {
      const targetKey = normalizeMessageId(msg?.id);
      if (targetKey === null) return { added: false, messages: getMessages() || [] };
      for (const request of pending.values()) request.liveIds.add(targetKey);

      const current = getMessages() || [];
      if (current.some((m) => m && normalizeMessageId(m.id) === targetKey)) {
        return { added: false, messages: current };
      }
      const merged = mergeGroupMessages(current, [msg], { preferExisting: true });
      setMessages(merged);
      if (typeof render === 'function') render({ reason: 'live_message', message: msg });
      return { added: true, messages: merged };
    }

    function syncAfterDelete(deletedId = null) {
      const hasDeletedId = deletedId !== null && deletedId !== undefined;
      if (hasDeletedId) {
        const targetKey = normalizeMessageId(deletedId);
        const current = getMessages() || [];
        const filtered = current.filter((m) => !m || normalizeMessageId(m.id) !== targetKey);
        if (filtered.length !== current.length) {
          setMessages(filtered);
          if (typeof render === 'function') render({ reason: 'group_deleted_optimistic', deletedId });
        }
      }
      return syncMessages({
        deletedId: hasDeletedId ? deletedId : null,
        replace: !hasDeletedId,
        reason: 'group_deleted',
      });
    }

    return {
      handleConnected,
      handleDisconnect,
      syncMessages,
      receiveLiveMessage,
      syncAfterDelete,
      getState: () => ({ hasConnectedOnce, needsReconnectSync, syncSeq }),
    };
  }

  return {
    DEFAULT_NEAR_BOTTOM_THRESHOLD,
    normalizeMessageId,
    compareMessages,
    mergeGroupMessages,
    reconcileGroupMessages,
    isNearBottom,
    captureScrollState,
    restoreScrollState,
    createGroupChatSyncController,
  };
});

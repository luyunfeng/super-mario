// 唯一的数据来源：服务端快照 + 待处理列表，由实时推送驱动刷新。
// 页面只订阅、只读取；不自己轮询，也不提供“刷新”按钮。

export function createStore(api) {
  const listeners = new Set();
  const queueChanges = new Set();
  const view = { snapshot: null, snapshotOwner: null, attention: [], mainMessagesHasMore: false, mainMessagesNextBefore: null, loadingOlderMessages: false, savedPromptsChange: null, webConversationChange: null, workspaceBoardRevision: null, workspaceBoardFlowChange: null, savedSearchesRevision: null, messageFavoritesRevision: null, projectInstructionsChange: null, todoThreadChange: null, todoDecisionsChange: null, deletedFeishuThread: null, revokedAttachment: null, feishuBotChange: null, connection: 'connecting', unauthorized: false, loadError: '' };
  let epoch = 0;
  let inFlight = null;
  let queued = false;
  let msgInFlight = null;
  let msgQueued = false;
  let olderInFlight = null;
  let msgTimer;
  let socket;
  let reconnectTimer;
  let refreshTimer;
  let generation = 0;

  const emit = () => { for (const fn of listeners) fn(view); };
  const set = (patch) => { Object.assign(view, patch); emit(); };

  function mergeLatestWindow(existing, latest, nextHasMore, nextBefore) {
    const prev = Array.isArray(existing) ? existing : [];
    const incoming = Array.isArray(latest) ? latest : [];
    if (!prev.length || !incoming.length) {
      return { messages: incoming, hasMore: Boolean(nextHasMore), nextBefore: nextBefore ?? null };
    }
    const overlap = prev.findIndex(item => item.id === incoming[0].id);
    if (overlap > 0) {
      const incomingIds = new Set(incoming.map(item => item.id));
      const keptOlder = prev.slice(0, overlap).filter(item => !incomingIds.has(item.id));
      return {
        messages: [...keptOlder, ...incoming],
        hasMore: view.mainMessagesHasMore,
        nextBefore: view.mainMessagesNextBefore,
      };
    }
    return { messages: incoming, hasMore: Boolean(nextHasMore), nextBefore: nextBefore ?? null };
  }

  function upsertMainMessage(message) {
    if (!view.snapshot || !message || typeof message.id !== 'string') return false;
    const prev = view.snapshot.messages ?? [];
    const idx = prev.findIndex(item => item.id === message.id);
    const next = idx >= 0
      ? [...prev.slice(0, idx), message, ...prev.slice(idx + 1)]
      : [...prev, message];
    const messageQueueChanges = [...queueChanges];
    queueChanges.clear();
    set({ snapshot: { ...view.snapshot, messages: next }, messageQueueChanges });
    return true;
  }

  function removeMainMessage(messageId) {
    if (!view.snapshot || typeof messageId !== 'string') return false;
    const prev = view.snapshot.messages ?? [];
    const next = prev.filter(item => item.id !== messageId);
    const messageQueueChanges = [...queueChanges];
    queueChanges.clear();
    set({ snapshot: { ...view.snapshot, messages: next }, messageQueueChanges });
    return true;
  }

  function refreshMainMessages() {
    if (!view.snapshot) return refresh();
    if (msgInFlight) { msgQueued = true; return msgInFlight; }
    const stamp = epoch;
    const owner = api.draftOwner?.();
    const run = (async () => {
      try {
        const data = await api.get('/messages/main?limit=30');
        if (stamp !== epoch || owner !== api.draftOwner?.() || !view.snapshot) return;
        const merged = mergeLatestWindow(view.snapshot.messages, data.messages ?? [], data.hasMore, data.nextBefore);
        const messageQueueChanges = [...queueChanges];
        queueChanges.clear();
        set({
          snapshot: { ...view.snapshot, messages: merged.messages },
          mainMessagesHasMore: merged.hasMore,
          mainMessagesNextBefore: merged.nextBefore,
          messageQueueChanges,
        });
      } catch {
        // Fall back to full refresh on error.
        scheduleRefresh();
      } finally {
        if (msgInFlight === run) {
          msgInFlight = null;
          if (msgQueued && stamp === epoch) {
            msgQueued = false;
            scheduleMainMessages();
          }
        }
      }
    })();
    msgInFlight = run;
    return run;
  }

  async function loadOlderMessages() {
    if (!view.snapshot || !view.mainMessagesHasMore || !view.mainMessagesNextBefore || olderInFlight) return false;
    const stamp = epoch;
    const owner = api.draftOwner?.();
    const cursor = view.mainMessagesNextBefore;
    set({ loadingOlderMessages: true });
    const run = (async () => {
      try {
        const data = await api.get('/messages/main?limit=30&before=' + encodeURIComponent(cursor));
        if (stamp !== epoch || owner !== api.draftOwner?.() || !view.snapshot) return false;
        const incoming = Array.isArray(data.messages) ? data.messages : [];
        const existing = view.snapshot.messages ?? [];
        const existingIds = new Set(existing.map(item => item.id));
        const older = incoming.filter(item => !existingIds.has(item.id));
        const next = older.length ? [...older, ...existing] : existing;
        set({
          snapshot: { ...view.snapshot, messages: next },
          mainMessagesHasMore: Boolean(data.hasMore) && Boolean(data.nextBefore) && data.nextBefore !== cursor,
          mainMessagesNextBefore: data.nextBefore ?? null,
          loadingOlderMessages: false,
        });
        return older.length > 0;
      } catch {
        if (stamp === epoch) set({ loadingOlderMessages: false });
        return false;
      } finally {
        if (olderInFlight === run) olderInFlight = null;
      }
    })();
    olderInFlight = run;
    return run;
  }

  async function loadMessagesAround(messageId) {
    if (!view.snapshot || !messageId) return false;
    if ((view.snapshot.messages ?? []).some(item => item.id === messageId)) return true;
    const stamp = epoch;
    const owner = api.draftOwner?.();
    try {
      const data = await api.get('/messages/main?limit=30&around=' + encodeURIComponent(messageId));
      if (stamp !== epoch || owner !== api.draftOwner?.() || !view.snapshot) return false;
      const incoming = Array.isArray(data.messages) ? data.messages : [];
      if (!incoming.some(item => item.id === messageId)) return false;
      const byId = new Map(incoming.map(item => [item.id, item]));
      for (const item of view.snapshot.messages ?? []) {
        if (!byId.has(item.id)) byId.set(item.id, item);
      }
      set({
        snapshot: { ...view.snapshot, messages: [...byId.values()] },
        mainMessagesHasMore: Boolean(data.hasMore),
        mainMessagesNextBefore: data.nextBefore ?? null,
      });
      return true;
    } catch {
      return false;
    }
  }

  function scheduleMainMessages() {
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => { void refreshMainMessages(); }, 40);
  }

  function refresh() {
    if (inFlight) {
      queued = true;
      return inFlight;
    }
    const stamp = epoch;
    const owner = api.draftOwner?.();
    const run = (async () => {
      try {
        const [snapshot, attention] = await Promise.all([api.get('/state'), api.get('/attention')]);
        if (stamp !== epoch || owner !== api.draftOwner?.()) return;
        const merged = view.snapshot && view.snapshotOwner === owner
          ? mergeLatestWindow(view.snapshot.messages, snapshot.messages ?? [], snapshot.messagesHasMore, snapshot.messagesNextBefore)
          : { messages: snapshot.messages ?? [], hasMore: Boolean(snapshot.messagesHasMore), nextBefore: snapshot.messagesNextBefore ?? null };
        const messageQueueChanges = [...queueChanges];
        queueChanges.clear();
        set({
          snapshot: { ...snapshot, messages: merged.messages },
          snapshotOwner: owner,
          attention,
          mainMessagesHasMore: merged.hasMore,
          mainMessagesNextBefore: merged.nextBefore,
          messageQueueChanges,
          unauthorized: false,
          loadError: '',
        });
      } catch (error) {
        if (stamp !== epoch || owner !== api.draftOwner?.()) return;
        if (error.status === 401) set({ unauthorized: true, loadError: error.message });
        else set({ loadError: error.message });
      } finally {
        if (inFlight === run) {
          inFlight = null;
          if (queued && stamp === epoch) {
            queued = false;
            scheduleRefresh();
          }
        }
      }
    })();
    inFlight = run;
    return run;
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { void refresh(); }, 160);
  }

  function connect() {
    generation += 1;
    const current = generation;
    clearTimeout(reconnectTimer);
    if (socket) { socket.onclose = null; socket.close(); }
    set({ connection: 'connecting' });
    const url = new URL('/api/v1/events', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (api.token()) url.searchParams.set('token', api.token());
    const owner = api.draftOwner?.();
    const ws = new WebSocket(url);
    socket = ws;
    ws.onopen = () => {
      if (current !== generation) return;
      set({ connection: 'online' });
      if (!inFlight) void refresh();
    };
    ws.onmessage = ({ data }) => {
      if (current !== generation || owner !== api.draftOwner?.()) return;
      // Plugin views refresh their private data independently of the workspace snapshot.
      let event;
      try { event = JSON.parse(data); } catch { /* Refresh state after an unrecognized frame. */ }
      if (event?.type === 'connected' || event?.type === 'agent.trace.changed' || event?.type === 'takeover.changed') {
        return;
      }
      if (event?.type === 'web-conversations.changed' && typeof event.data?.id === 'string') {
        set({webConversationChange:{id:event.data.id,projectId:event.data.projectId,deleted:event.data.deleted===true}});
        return;
      }
      if (event?.type === 'messages.changed' && typeof event.data?.conversationId === 'string') {
        queueChanges.add(event.data.conversationId);
        if (event.data.conversationId === 'main' && view.snapshot) {
          if (event.data.message && typeof event.data.message === 'object') {
            upsertMainMessage(event.data.message);
          } else if (event.data.deleted === true && typeof event.data.messageId === 'string') {
            removeMainMessage(event.data.messageId);
          } else {
            scheduleMainMessages();
          }
        } else {
          scheduleRefresh();
        }
        return;
      }
      if (event?.type === 'message-attachment.revoked' && typeof event.data?.messageId === 'string') {
        set({ revokedAttachment: { messageId:event.data.messageId } });
        return;
      }
      if (event?.type === 'feishu.edit-history.changed') {
        set({feishuEditHistoryChange:{accountChanged:event.data?.accountChanged===true}});
        scheduleRefresh();
        return;
      }
      if (event?.type === 'browser.notice' && typeof event.data?.id === 'string' && Number.isSafeInteger(event.id)) {
        set({ browserNotice: event.data, browserNoticeChange: (view.browserNoticeChange ?? 0) + 1 });
        return;
      }
      if(event?.type==='usage.sources.changed')set({usageSourcesChange:(view.usageSourcesChange ?? 0)+1});
      if (event?.type === 'source-subscriptions.changed') {
        set({ sourceSubscriptionsChange: {} });
        scheduleRefresh();
        return;
      }
      if (['run-review.changed', 'interactions.changed', 'notifications.created'].includes(event?.type)) {
        set({workspaceBoardFlowChange: {}});
        scheduleRefresh();
        return;
      }
      if (event?.type === 'workspace-board.changed' && Number.isSafeInteger(event.data?.revision)) {
        set({ workspaceBoardRevision: event.data.revision });
        return;
      }
      if (event?.type === 'saved-searches.changed' && Number.isSafeInteger(event.data?.revision)) {
        set({ savedSearchesRevision: event.data.revision });
        return;
      }
      if (event?.type === 'saved-prompts.changed' && Number.isSafeInteger(event.data?.revision)) {
        set({ savedPromptsChange: {revision:event.data.revision, assistantId:event.data.assistantId} });
        return;
      }
      if (event?.type === 'message-favorites.changed' && Number.isSafeInteger(event.data?.revision)) {
        set({ messageFavoritesRevision: event.data.revision });
        return;
      }
      if (event?.type === 'project-instructions.changed' && typeof event.data?.projectId === 'string' && Number.isSafeInteger(event.data.revision)) {
        set({ projectInstructionsChange: event.data });
        return;
      }
      if (event?.type === 'todo-decisions.changed' && typeof event.data?.todoId === 'string') {
        set({ todoDecisionsChange: { todoId: event.data.todoId } });
        return;
      }
      if (event?.type === 'todo-thread.changed' && typeof event.data?.todoId === 'string') {
        set({ todoThreadChange: { todoId: event.data.todoId } });
        return;
      }
      if (event?.type === 'feishu.changed' && typeof event.data?.botId === 'string') {
        const botId = event.data.botId;
        const threadId = event.data.deletedThreadId;
        if (event.data.groupReadsChanged === true || typeof event.data.paired === 'boolean' || Object.keys(event.data).length === 1)
          set({ feishuBotChange: { botId, bindingChanged: event.data.groupReadsChanged !== true } });
        if (event.data.threadsChanged === true && typeof threadId === 'string' && /^[0-9a-f]{64}$/.test(threadId))
          set({ deletedFeishuThread: { botId, threadId } });
      }
      scheduleRefresh();
    };
    ws.onerror = () => { if (current === generation) set({ connection: 'offline' }); };
    ws.onclose = () => {
      if (current !== generation) return;
      set({ connection: 'offline' });
      reconnectTimer = setTimeout(connect, 1500);
    };
    refresh();
  }

  window.addEventListener('online', connect);
  window.addEventListener('offline', () => { set({ connection: 'offline' }); socket?.close(); });

  return {
    view,
    refresh,
    refreshMainMessages,
    loadOlderMessages,
    loadMessagesAround,
    connect,
    reconnect: connect,
    reset() {
      epoch += 1;
      inFlight = null;
      queued = false;
      msgInFlight = null;
      msgQueued = false;
      olderInFlight = null;
      clearTimeout(refreshTimer);
      clearTimeout(msgTimer);
      queueChanges.clear();
      set({ messageQueueChanges:[], snapshot: null, snapshotOwner: null, attention: [], mainMessagesHasMore: false, mainMessagesNextBefore: null, loadingOlderMessages: false, savedPromptsChange: null, webConversationChange: null, workspaceBoardRevision: null, workspaceBoardFlowChange: null, savedSearchesRevision: null, messageFavoritesRevision: null, projectInstructionsChange: null, todoThreadChange: null, todoDecisionsChange: null, deletedFeishuThread: null, revokedAttachment: null, feishuBotChange: null, unauthorized: false, loadError: '' });
      connect();
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';

type Listener = (...args: unknown[]) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: Listener | null = null;
  onmessage: Listener | null = null;
  onerror: Listener | null = null;
  onclose: Listener | null = null;
  closed = false;
  url: string;
  constructor(url: URL | string) {
    this.url = String(url);
    FakeWebSocket.instances.push(this);
  }
  close() { this.closed = true; }
  emitOpen() { this.onopen?.(); }
  emitMessage(payload: unknown) { this.onmessage?.({ data: JSON.stringify(payload) }); }
}

test('web store coalesces concurrent refreshes without starvation and ignores non-snapshot high-frequency events', async (t) => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevLocation = (globalThis as Record<string, unknown>).location;
  const prevWebSocket = (globalThis as Record<string, unknown>).WebSocket;
  FakeWebSocket.instances = [];
  (globalThis as Record<string, unknown>).window = { addEventListener() {} };
  (globalThis as Record<string, unknown>).location = { href: 'http://127.0.0.1:48080/', protocol: 'http:' };
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  t.after(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).location = prevLocation;
    (globalThis as Record<string, unknown>).WebSocket = prevWebSocket;
  });

  // @ts-expect-error plain ESM browser module without .d.ts
  const { createStore } = await import('../apps/web/js/lib/store.js');

  let stateCalls = 0;
  let owner = 'token-a';
  const resolvers: Array<(value: unknown) => void> = [];
  const api = {
    token: () => owner,
    draftOwner: () => owner,
    get(path: string) {
      if (path === '/state') {
        stateCalls += 1;
        return new Promise((resolve) => { resolvers.push(resolve); });
      }
      return Promise.resolve([]);
    },
  };

  const store = createStore(api);
  store.connect();
  assert.equal(stateCalls, 1, 'connect triggers initial refresh');

  const ws = FakeWebSocket.instances[0];
  assert.ok(ws);
  ws.emitOpen();
  assert.equal(stateCalls, 1, 'ws.onopen does not duplicate in-flight initial refresh');

  // High-frequency trace / connected / takeover events should not queue extra refreshes.
  ws.emitMessage({ type: 'connected' });
  for (let i = 0; i < 10; i++) ws.emitMessage({ type: 'agent.trace.changed', data: { turnId: 't1' } });
  ws.emitMessage({ type: 'takeover.changed', data: { key: 'k1' } });

  // Resolve the first in-flight /state request; snapshot must be applied immediately (no starvation).
  resolvers.shift()!({ version: '1', todos: [] });
  await new Promise((r) => setTimeout(r, 220));
  assert.equal((store.view.snapshot as { version: string } | null)?.version, '1');
  assert.equal(stateCalls, 1, 'ignored high-frequency events did not trigger follow-up refresh');

  // Now trigger multiple snapshot-relevant events while a refresh is in flight.
  ws.emitMessage({ type: 'todos.changed' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(stateCalls, 2);
  // While #2 is in flight, fire another burst of events.
  ws.emitMessage({ type: 'todos.changed' });
  ws.emitMessage({ type: 'runs.changed' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(stateCalls, 2, 'concurrent events coalesce while refresh is in flight');

  // Resolve #2 -> snapshot updates to v2, and exactly one follow-up refresh (#3) is scheduled.
  resolvers.shift()!({ version: '2', todos: [] });
  await new Promise((r) => setTimeout(r, 220));
  assert.equal((store.view.snapshot as { version: string } | null)?.version, '2');
  assert.equal(stateCalls, 3, 'exactly one coalesced follow-up refresh runs after in-flight finishes');

  // Resetting owner discards in-flight #3 response.
  owner = 'token-b';
  store.reset();
  assert.equal(store.view.snapshot, null);
  assert.equal(stateCalls, 4);
  resolvers.shift()!({ version: '3-stale', todos: [] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.view.snapshot, null, 'stale response from previous epoch is discarded');
  resolvers.shift()!({ version: '4-fresh', todos: [] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((store.view.snapshot as { version: string } | null)?.version, '4-fresh');
});

test('web store streams main messages.changed in-place with zero HTTP refetch and preserves older pages across refresh', async (t) => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevLocation = (globalThis as Record<string, unknown>).location;
  const prevWebSocket = (globalThis as Record<string, unknown>).WebSocket;
  FakeWebSocket.instances = [];
  (globalThis as Record<string, unknown>).window = { addEventListener() {} };
  (globalThis as Record<string, unknown>).location = { href: 'http://127.0.0.1:48080/', protocol: 'http:' };
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  t.after(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).location = prevLocation;
    (globalThis as Record<string, unknown>).WebSocket = prevWebSocket;
  });

  // @ts-expect-error plain ESM browser module without .d.ts
  const { createStore } = await import('../apps/web/js/lib/store.js');

  const requests: string[] = [];
  const api = {
    token: () => 'tok',
    draftOwner: () => 'tok',
    async get(path: string) {
      requests.push(path);
      if (path === '/state') {
        return {
          version: '1',
          messages: [
            { id: 'm3', conversationId: 'main', role: 'user', text: 'hi' },
            { id: 'm4', conversationId: 'main', role: 'assistant', text: 'hello' },
          ],
          messagesHasMore: true,
          messagesNextBefore: 'm3',
        };
      }
      if (path === '/attention') return [];
      if (path === '/messages/main?limit=30&before=m3') {
        return {
          messages: [
            { id: 'm1', conversationId: 'main', role: 'user', text: 'old-1' },
            { id: 'm2', conversationId: 'main', role: 'assistant', text: 'old-2' },
          ],
          hasMore: false,
          nextBefore: null,
        };
      }
      throw new Error('Unexpected path: ' + path);
    },
  };

  const store = createStore(api);
  store.connect();
  await new Promise((r) => setTimeout(r, 30));
  const ws = FakeWebSocket.instances[0]!;
  const afterInitRequests = requests.length;

  // Streaming assistant chunk arrives over WS -> in-place append + update with 0 HTTP requests.
  ws.emitMessage({
    type: 'messages.changed',
    data: { conversationId: 'main', messageId: 'm5', message: { id: 'm5', conversationId: 'main', role: 'assistant', text: 'part 1', status: 'pending' } },
  });
  ws.emitMessage({
    type: 'messages.changed',
    data: { conversationId: 'main', messageId: 'm5', message: { id: 'm5', conversationId: 'main', role: 'assistant', text: 'part 1 + part 2', status: 'done' } },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(requests.length, afterInitRequests, 'WS message push triggers zero HTTP requests');
  const msgsAfterStream = (store.view.snapshot as { messages: Array<{ id: string; text: string }> }).messages;
  assert.deepEqual(msgsAfterStream.map(m => [m.id, m.text]), [['m3', 'hi'], ['m4', 'hello'], ['m5', 'part 1 + part 2']]);

  // Load older page.
  assert.equal(store.view.mainMessagesHasMore, true);
  const loaded = await store.loadOlderMessages();
  assert.equal(loaded, true);
  assert.equal(store.view.mainMessagesHasMore, false);
  const msgsAfterOlder = (store.view.snapshot as { messages: Array<{ id: string }> }).messages;
  assert.deepEqual(msgsAfterOlder.map(m => m.id), ['m1', 'm2', 'm3', 'm4', 'm5']);

  // Background refresh returns only the latest window [m3, m4]; older pages [m1, m2] must stay intact.
  await store.refresh();
  const msgsAfterRefresh = (store.view.snapshot as { messages: Array<{ id: string }> }).messages;
  assert.deepEqual(msgsAfterRefresh.map(m => m.id), ['m1', 'm2', 'm3', 'm4']);
});

test('SQLite store paginates conversation messages and indexes active user turns', async (t) => {
  const { createStore } = await import('../packages/core/src/store.ts');
  const store = createStore(':memory:');
  t.after(() => store.close());

  for (let i = 1; i <= 10; i++) {
    store.put('messages', `main-${i}`, { id: `main-${i}`, conversationId: 'main', role: i % 2 ? 'user' : 'assistant', text: `msg ${i}`, status: 'done' });
  }
  store.put('messages', 'bot-old-pending', { id: 'bot-old-pending', conversationId: 'bot:1', role: 'user', text: 'pending', status: 'pending' });
  for (let i = 1; i <= 60; i++) {
    store.put('messages', `bot-done-${i}`, { id: `bot-done-${i}`, conversationId: 'bot:1', role: 'user', text: `done ${i}`, status: 'done' });
  }

  const latest = store.messagesPageByConversation!<{ id: string }>('main', { limit: 4 });
  assert.deepEqual(latest.messages.map(m => m.id), ['main-7', 'main-8', 'main-9', 'main-10']);
  assert.equal(latest.hasMore, true);
  assert.equal(latest.nextBefore, 'main-7');

  const older = store.messagesPageByConversation!<{ id: string }>('main', { limit: 4, beforeId: latest.nextBefore! });
  assert.deepEqual(older.messages.map(m => m.id), ['main-3', 'main-4', 'main-5', 'main-6']);
  assert.equal(older.hasMore, true);
  assert.equal(older.nextBefore, 'main-3');

  const oldest = store.messagesPageByConversation!<{ id: string }>('main', { limit: 4, beforeId: older.nextBefore! });
  assert.deepEqual(oldest.messages.map(m => m.id), ['main-1', 'main-2']);
  assert.equal(oldest.hasMore, false);
  assert.equal(oldest.nextBefore, null);

  const around = store.messagesPageByConversation!<{ id: string }>('main', { limit: 4, aroundId: 'main-2' });
  assert.ok(around.messages.some(m => m.id === 'main-2'));
  assert.equal(around.messages.at(-1)?.id, 'main-10');
  assert.equal(around.hasMore, false);

  const active = store.activeUserMessages!<{ id: string }>(10);
  assert.ok(active.some(m => m.id === 'bot-old-pending'), 'always includes pending user turns');
  assert.ok(active.some(m => m.id === 'bot-done-60'), 'includes most recent user turns');
  assert.ok(active.length <= 11, `bounded active user turns, got ${active.length}`);
});

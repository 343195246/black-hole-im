const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { Realtime, loadFrames } = require('../src/realtime.cjs');

test('a node disablement closes realtime once and a transient disconnect stays retryable', () => {
  let socket;
  class TestSocket extends EventTarget {
    constructor() { super(); socket = this; }
    close() {}
    serverClose(code, reason) {
      this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
    }
  }
  const updates = [];
  const realtime = new Realtime({
    realtimeCredentials: () => ({ url: 'ws://127.0.0.1/v1/ws' }),
    syncSnapshot: () => new Promise(() => {}),
  }, update => updates.push(update), { WebSocketType: TestSocket, frames: loadFrames() });
  try {
    realtime.start();
    socket.serverClose(1008, 'Session unavailable');
    assert.ok(realtime.run.reconnect);
    const oldSocket = socket;
    realtime.stop();
    realtime.start();
    oldSocket.serverClose(4403, 'ACCOUNT_DISABLED');
    assert.ok(realtime.run);
    socket.serverClose(4403, 'ACCOUNT_DISABLED');
    socket.serverClose(4403, 'ACCOUNT_DISABLED');
    assert.equal(realtime.run, undefined);
    assert.deepEqual(updates.filter(update => update.error), [{ error: 'ACCOUNT_DISABLED' }]);
  } finally { realtime.stop(); }
});

test('binary realtime authenticates, resumes through REST, deduplicates and resets stale cursors', async t => {
  const frames = loadFrames();
  const sockets = [];
  class TestSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.commands = [];
      sockets.push(this);
    }
    send(bytes) {
      this.commands.push(frames.client.decode(bytes));
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }
    emit(payload) {
      const bytes = frames.server.encode({ version: 1, ...payload }).finish();
      this.dispatchEvent(new MessageEvent('message', { data: Uint8Array.from(bytes).buffer }));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  }
  let snapshotNumber = 0;
  let expired = false;
  let nextEvents = [];
  const requests = [];
  const updates = [];
  let checkpoint;
  let failHistorySave = false;
  const realtime = new Realtime({
    realtimeCredentials: () => ({ url: 'ws://127.0.0.1:8080/v1/ws', token: 'local-token', device: 'dev_1' }),
    async loadSyncCheckpoint() { return checkpoint; },
    async saveSyncCheckpoint(value) {
      if (failHistorySave && value.deliveries.includes('history-one')) {
        failHistorySave = false;
        throw new Error('Simulated disk failure');
      }
      checkpoint = structuredClone(value);
    },
    async syncSnapshot(token) {
      requests.push(['snapshot', token]);
      if (!token) snapshotNumber++;
      return {
        items: [{ type: token ? 'CONTACT' : 'CONVERSATION' }],
        sync_cursor: 'baseline-' + snapshotNumber,
        next_page_token: token ? null : 'next-page',
      };
    },
    async syncPage(cursor) {
      requests.push(['sync', cursor]);
      if (expired) {
        expired = false;
        throw Object.assign(new Error(), { status: 410 });
      }
      return { items: nextEvents.splice(0), next_cursor: cursor, has_more: false };
    },
  }, update => updates.push(update), { WebSocketType: TestSocket, frames });
  t.after(() => realtime.stop());
  async function until(predicate) {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (predicate()) return;
      await delay(8);
    }
    assert.fail('Sync did not complete');
  }
  const event = id => ({
    event_id: id, event: 'message.receive', data: { message_id: id, is_own: false, content_state: 'AVAILABLE' },
  });

  nextEvents.push({ ...event('backlog'), data: { ...event('backlog').data, receipt_pending: false } });
  realtime.start();
  assert.equal(sockets[0].url, 'ws://127.0.0.1:8080/v1/ws');
  sockets[0].open();
  assert.equal(sockets[0].commands[0].connectionAuth.accessToken, 'local-token');
  sockets[0].emit({ connectionAuthenticated: { deviceId: 'dev_1', heartbeatIntervalMs: 25000 } });
  await until(() => updates.some(update => update.ready));
  assert.deepEqual(updates[0].snapshot, [{ type: 'CONVERSATION' }, { type: 'CONTACT' }]);
  assert.deepEqual(requests.slice(0, 3), [
    ['snapshot', undefined], ['snapshot', 'next-page'], ['sync', 'baseline-1'],
  ]);
  assert.deepEqual(updates.find(update => update.events?.some(item => item.event_id === 'backlog')).liveEventIds, []);

  nextEvents.push(event('message-one'), event('message-one'));
  sockets[0].emit({ eventId: 'message-one' });
  const live = () => updates.find(update => update.events?.some(item => item.event_id === 'message-one'));
  await until(live);
  assert.deepEqual(live().liveEventIds, ['message-one']);
  assert.deepEqual(live().events, [event('message-one')]);
  const delivery = sockets[0].commands.find(command => command.messageDelivered);
  assert.equal(delivery.messageDelivered.messageId, 'message-one');
  assert.deepEqual(checkpoint.deliveries, ['message-one']);
  sockets[0].emit({ requestId: delivery.requestId, commandOk: {} });
  nextEvents.push({ ...event('page-first'), data: { ...event('page-first').data, receipt_pending: false } });
  sockets[0].emit({ syncRequired: { reason: 'DURABLE_EVENTS_AVAILABLE' } });
  await until(() => updates.some(update => update.liveEventIds?.includes('page-first')));
  sockets[0].emit({ eventId: 'page-first' });
  await until(() => !realtime.run.draining);
  assert.equal(updates.filter(update => update.liveEventIds?.includes('page-first')).length, 1);
  assert.equal(realtime.run.liveHints.has('page-first'), false);
  failHistorySave = true;
  const historyRow = { message_id: 'history-one', receipt_pending: true, is_own: false, content_state: 'AVAILABLE' };
  realtime.recordHistory([historyRow, historyRow, { ...historyRow, message_id: 'own', is_own: true }]);
  await until(() => !failHistorySave && !realtime.run.draining);
  assert.ok(!sockets[0].commands.some(command => command.messageDelivered?.messageId === 'history-one'));
  realtime.recordHistory([historyRow]);
  await until(() => sockets[0].commands.some(command => command.messageDelivered?.messageId === 'history-one'));
  assert.deepEqual(checkpoint.deliveries, ['history-one']);

  expired = true;
  sockets[0].close();
  await until(() => updates.some(update => update.reset));
  await until(() => sockets.length === 2);
  assert.ok(requests.some(([kind, cursor]) => kind === 'sync' && cursor === 'baseline-2'));
  assert.ok(updates.some(update => update.ready === false));
  realtime.stop();
  assert.equal(sockets[1].readyState, 3);
  requests.length = 0;
  realtime.start();
  await until(() => requests.length > 0);
  assert.deepEqual(requests[0], ['sync', 'baseline-2']);
  sockets[2].open();
  sockets[2].emit({ connectionAuthenticated: { deviceId: 'dev_1' } });
  await until(() => sockets[2].commands.some(command => command.messageDelivered?.messageId === 'history-one'));
});

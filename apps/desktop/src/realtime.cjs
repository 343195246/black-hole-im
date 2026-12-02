const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const protobuf = require('protobufjs');
const { WebSocket } = require('undici');

function loadFrames() {
  const shipped = process.resourcesPath && join(process.resourcesPath, 'protobuf/blackhole/im/v1/ws.proto');
  const file = shipped && require('node:fs').existsSync(shipped) ? shipped : join(__dirname, '../../../contracts/protobuf/blackhole/im/v1/ws.proto');
  const root = protobuf.loadSync(file);
  return {
    client: root.lookupType('blackhole.im.v1.ClientFrame'),
    server: root.lookupType('blackhole.im.v1.ServerFrame'),
  };
}

function hasLiveMessageAlert({ events, liveEventIds }, conversations) {
  if (!events?.length || !liveEventIds?.length) return false;
  const live = new Set(liveEventIds);
  const removed = new Set(events.filter(item => item.event === 'message.recall' || item.event === 'message.view_deleted')
    .map(item => item.data.message_id));
  return events.some(({ event_id, event, data }) => {
    if (event !== 'message.receive' || !live.has(event_id) || data.is_own !== false ||
        data.content_state === 'RECALLED' || removed.has(data.message_id)) return false;
    const conversation = conversations.get(data.conversation_id);
    if (conversation?.muted !== false || conversation.banned || conversation.visible === false) return false;
    return conversation.type === 'GROUP' || conversation.type === 'CHANNEL' ||
      Boolean(conversation.peer_user_id && conversation.peer_user_id === data.sender_user_id);
  });
}

class Realtime {
  constructor(api, publish, { WebSocketType = WebSocket, frames } = {}) {
    this.api = api;
    this.publish = publish;
    this.WebSocketType = WebSocketType;
    this.frames = frames;
  }

  start() {
    if (this.run) return;
    const run = {
      seen: new Set(), liveHints: new Set(), conversations: new Map(),
      deliveries: new Set(), deliveryRequests: new Map(), historyDeliveries: new Set(),
      lastEvents: [], retryDelay: 1000,
    };
    this.run = run;
    this.connect(run);
    this.wake(run);
    run.fallback = setInterval(() => this.wake(run), 15000);
  }

  stop() {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    clearTimeout(run.reconnect);
    clearInterval(run.fallback);
    clearInterval(run.heartbeat);
    clearTimeout(run.deadline);
    run.socket?.close();
  }

  connect(run) {
    if (this.run !== run || run.socket) return;
    let socket;
    let credentials;
    try {
      this.frames ??= loadFrames();
      credentials = this.api.realtimeCredentials();
      socket = new this.WebSocketType(credentials.url, { headers: credentials.headers });
    } catch {
      this.retry(run);
      return;
    }
    run.socket = socket;
    socket.binaryType = 'arraybuffer';
    const current = () => this.run === run && run.socket === socket;
    const send = data => {
      if (!current() || socket.readyState !== 1) return;
      const requestId = randomUUID();
      socket.send(this.frames.client.encode({ version: 1, requestId, ...data }).finish());
      return requestId;
    };
    run.send = send;
    run.deadline = setTimeout(() => { if (current()) socket.close(); }, 8000);
    socket.addEventListener('open', () => {
      send({ connectionAuth: { accessToken: credentials.token } });
    });
    socket.addEventListener('message', ({ data }) => {
      if (!current()) return;
      try {
        const frame = this.frames.server.decode(new Uint8Array(data));
        if (frame.version !== 1) return socket.close();
        if (frame.error?.code === 'ACCOUNT_DISABLED') {
          this.stop();
          this.publish({ error: 'ACCOUNT_DISABLED' });
          return;
        }
        run.lastFrame = Date.now();
        if (frame.connectionAuthenticated) {
          if (frame.connectionAuthenticated.deviceId !== credentials.device) return socket.close();
          clearTimeout(run.deadline);
          run.authenticated = true;
          const interval = Math.max(1000, Math.min(60000, frame.connectionAuthenticated.heartbeatIntervalMs || 25000));
          run.retryDelay = 1000;
          clearInterval(run.heartbeat);
          run.heartbeat = setInterval(() => {
            if (Date.now() - run.lastFrame > interval * 2) socket.close();
            else send({ connectionHeartbeat: {} });
          }, interval);
          this.wake(run);
          this.sendDeliveries(run);
        } else if ((frame.commandOk || frame.error) && run.deliveryRequests.has(frame.requestId)) {
          const id = run.deliveryRequests.get(frame.requestId);
          run.deliveryRequests.delete(frame.requestId);
          if (frame.commandOk || ['FORBIDDEN', 'RESOURCE_NOT_FOUND'].includes(frame.error.code)) {
            run.deliveries.delete(id);
            this.sendDeliveries(run);
          }
        } else if (frame.syncRequired || frame.eventId) {
          if (frame.eventId && run.caughtUp && !run.seen.has(frame.eventId)) {
            run.liveHints.add(frame.eventId);
            if (run.liveHints.size > 2048) run.liveHints.delete(run.liveHints.values().next().value);
          }
          this.wake(run);
        }
      } catch {
        socket.close();
      }
    });
    socket.addEventListener('error', () => socket.close());
    socket.addEventListener('close', ({ code, reason }) => {
      if (!current()) return;
      if (code === 4403 && reason === 'ACCOUNT_DISABLED') {
        this.stop();
        this.publish({ error: 'ACCOUNT_DISABLED' });
        return;
      }
      clearInterval(run.heartbeat);
      clearTimeout(run.deadline);
      run.socket = undefined;
      run.authenticated = false;
      run.deliveryRequests.clear();
      run.caughtUp = false;
      run.liveHints.clear();
      this.reportAvailability(run);
      this.wake(run);
      this.retry(run);
    });
  }

  reportAvailability(run) {
    const ready = Boolean(run.authenticated && run.caughtUp);
    if (run.ready === ready) return;
    run.ready = ready;
    this.publish({ ready });
  }

  retry(run) {
    if (this.run !== run || run.reconnect) return;
    run.reconnect = setTimeout(() => {
      run.reconnect = undefined;
      this.connect(run);
    }, run.retryDelay);
    run.retryDelay = Math.min(run.retryDelay * 2, 30000);
  }

  wake(run) {
    if (this.run !== run) return;
    run.dirty = true;
    if (run.draining) return;
    run.draining = true;
    void this.drain(run).finally(() => {
      run.draining = false;
      if (run.dirty) this.wake(run);
    });
  }

  recordHistory(items, run = this.run) {
    if (!run || run !== this.run) return;
    for (const row of items) {
      if (row.receipt_pending === true && row.is_own === false &&
          row.content_state === 'AVAILABLE' && !run.deliveries.has(row.message_id)) {
        run.historyDeliveries.add(row.message_id);
      }
    }
    if (run.historyDeliveries.size) this.wake(run);
  }

  async drain(run) {
    while (run.dirty && this.run === run) {
      run.dirty = false;
      try {
        if (!run.loadedCheckpoint) {
          const checkpoint = await Promise.resolve(this.api.loadSyncCheckpoint?.()).catch(() => null);
          if (this.run !== run) return;
          run.loadedCheckpoint = true;
          if (typeof checkpoint?.cursor === 'string' && Array.isArray(checkpoint.conversations) &&
              Array.isArray(checkpoint.events)) {
            run.cursor = checkpoint.cursor;
            run.lastEvents = checkpoint.events;
            run.conversations = new Map(checkpoint.conversations.map(item => [item.conversation_id, item]));
            if (Array.isArray(checkpoint.deliveries)) run.deliveries = new Set(checkpoint.deliveries);
            run.restored = true;
          }
        }
        if (!run.cursor) {
          const items = [];
          let pageToken;
          let cursor;
          do {
            const page = await this.api.syncSnapshot(pageToken);
            if (this.run !== run) return;
            if (!page.sync_cursor || (cursor && cursor !== page.sync_cursor) ||
                (pageToken && pageToken === page.next_page_token)) throw new Error('Invalid snapshot page');
            cursor = page.sync_cursor;
            pageToken = page.next_page_token;
            items.push(...page.items);
          } while (pageToken);
          run.conversations = new Map(items.filter(item => item.type === 'CONVERSATION')
            .map(item => [item.data?.conversation_id, item.data])
            .filter(([id]) => id));
          await this.saveCheckpoint(run, cursor, [], [], true);
          if (this.run !== run) return;
          this.publish({ snapshot: items, reset: run.hadSnapshot === true });
          run.cursor = cursor;
          run.lastEvents = [];
          run.hadSnapshot = true;
        }
        if (run.historyDeliveries.size) {
          const ids = [...run.historyDeliveries];
          await this.saveCheckpoint(run, run.cursor, run.lastEvents, ids);
          if (this.run !== run) return;
          for (const id of ids) {
            run.deliveries.add(id);
            run.historyDeliveries.delete(id);
          }
          this.sendDeliveries(run);
        }
        let more;
        do {
          // A socket hint and the matching REST page can arrive in either order.
          // Baseline/reconnect catch-up stays silent; later cursor advances are live.
          const livePage = run.caughtUp;
          const page = await this.api.syncPage(run.cursor);
          if (this.run !== run) return;
          if (!page.next_cursor || (page.has_more && run.cursor === page.next_cursor)) throw new Error('Invalid sync page');
          if (run.restored) {
            this.publish({ snapshot: Array.from(run.conversations.values(), data => ({ type: 'CONVERSATION', data })) });
            run.restored = false;
            run.hadSnapshot = true;
          }
          const pageIds = new Set();
          const events = page.items.filter(item => {
            if (run.seen.has(item.event_id) || pageIds.has(item.event_id)) return false;
            pageIds.add(item.event_id);
            return true;
          });
          const historyDeliveries = [...run.historyDeliveries];
          const deliveries = [...historyDeliveries];
          for (const { event, data } of events) {
            if (event === 'message.receive' && data.is_own === false &&
                data.content_state === 'AVAILABLE' && data.receipt_pending !== false) {
              deliveries.push(data.message_id);
            }
            if (event !== 'conversation.updated') continue;
            const id = data.conversation_id;
            if (data.visible === false) run.conversations.delete(id);
            else run.conversations.set(id, { ...run.conversations.get(id), ...(data.conversation ?? data) });
          }
          await this.saveCheckpoint(run, page.next_cursor, events, deliveries);
          if (this.run !== run) return;
          for (const id of deliveries) run.deliveries.add(id);
          for (const id of historyDeliveries) run.historyDeliveries.delete(id);
          for (const item of events) {
            run.seen.add(item.event_id);
            if (run.seen.size > 2048) run.seen.delete(run.seen.values().next().value);
          }
          if (events.length) this.publish({
            events,
            liveEventIds: events.filter(item => run.liveHints.delete(item.event_id) || (livePage && run.caughtUp)).map(item => item.event_id),
          });
          run.cursor = page.next_cursor;
          run.lastEvents = events;
          this.sendDeliveries(run);
          more = page.has_more;
        } while (more);
        run.caughtUp = true;
        this.reportAvailability(run);
      } catch (error) {
        if (this.run !== run) return;
        run.caughtUp = false;
        this.reportAvailability(run);
        if (error.status === 410 && run.cursor) {
          if (this.api.invalidateCachedHistory) {
            this.api.invalidateCachedHistory();
            this.publish({ snapshot: [], reset: true });
          }
          run.cursor = undefined;
          run.restored = false;
          run.seen.clear();
          run.liveHints.clear();
          run.caughtUp = false;
          run.dirty = true;
        } else if (['ACCOUNT_DISABLED', 'AUTH_REQUIRED', 'DEVICE_REVOKED', 'DEVICE_NOT_VERIFIED', 'TOKEN_EXPIRED'].includes(error.code)) {
          this.stop();
          this.publish({ error: error.code });
        }
      }
    }
  }

  saveCheckpoint(run, cursor, events, deliveries = [], reset = false) {
    return this.api.saveSyncCheckpoint?.({
      cursor, conversations: [...run.conversations.values()], events,
      deliveries: [...new Set([...run.deliveries, ...deliveries])],
    }, reset);
  }

  sendDeliveries(run) {
    if (!run.authenticated || run.restored || !run.cursor) return;
    const inFlight = new Set(run.deliveryRequests.values());
    for (const messageId of run.deliveries) {
      if (run.deliveryRequests.size >= 10) break;
      if (inFlight.has(messageId)) continue;
      const requestId = run.send({ messageDelivered: { messageId } });
      if (!requestId) break;
      run.deliveryRequests.set(requestId, messageId);
    }
  }
}

module.exports = { Realtime, loadFrames, hasLiveMessageAlert };

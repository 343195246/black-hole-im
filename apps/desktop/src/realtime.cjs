const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const protobuf = require('protobufjs');

function loadFrames() {
  const root = protobuf.loadSync(join(__dirname, '../../../contracts/protobuf/blackhole/im/v1/ws.proto'));
  return {
    client: root.lookupType('blackhole.im.v1.ClientFrame'),
    server: root.lookupType('blackhole.im.v1.ServerFrame'),
  };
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
    const run = { seen: new Set(), liveHints: new Set(), retryDelay: 1000 };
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
      socket = new this.WebSocketType(credentials.url);
    } catch {
      this.retry(run);
      return;
    }
    run.socket = socket;
    socket.binaryType = 'arraybuffer';
    const current = () => this.run === run && run.socket === socket;
    const send = data => {
      if (!current() || socket.readyState !== 1) return;
      socket.send(this.frames.client.encode({ version: 1, requestId: randomUUID(), ...data }).finish());
    };
    run.deadline = setTimeout(() => { if (current()) socket.close(); }, 8000);
    socket.addEventListener('open', () => {
      send({ connectionAuth: { accessToken: credentials.token } });
    });
    socket.addEventListener('message', ({ data }) => {
      if (!current()) return;
      try {
        const frame = this.frames.server.decode(new Uint8Array(data));
        if (frame.version !== 1) return socket.close();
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
        } else if (frame.syncRequired || frame.eventId) {
          if (frame.eventId && run.caughtUp) {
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
    socket.addEventListener('close', () => {
      if (!current()) return;
      clearInterval(run.heartbeat);
      clearTimeout(run.deadline);
      run.socket = undefined;
      run.authenticated = false;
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

  async drain(run) {
    while (run.dirty && this.run === run) {
      run.dirty = false;
      try {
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
          this.publish({ snapshot: items, reset: run.hadSnapshot === true });
          run.cursor = cursor;
          run.hadSnapshot = true;
        }
        let more;
        do {
          const page = await this.api.syncPage(run.cursor);
          if (this.run !== run) return;
          if (!page.next_cursor || (page.has_more && run.cursor === page.next_cursor)) throw new Error('Invalid sync page');
          const events = [];
          for (const item of page.items) {
            if (run.seen.has(item.event_id)) continue;
            events.push(item);
            run.seen.add(item.event_id);
            if (run.seen.size > 2048) run.seen.delete(run.seen.values().next().value);
          }
          if (events.length) this.publish({
            events,
            liveEventIds: events.filter(item => run.liveHints.delete(item.event_id)).map(item => item.event_id),
          });
          run.cursor = page.next_cursor;
          more = page.has_more;
        } while (more);
        run.caughtUp = true;
        this.reportAvailability(run);
      } catch (error) {
        if (this.run !== run) return;
        run.caughtUp = false;
        this.reportAvailability(run);
        if (error.status === 410 && run.cursor) {
          run.cursor = undefined;
          run.seen.clear();
          run.liveHints.clear();
          run.caughtUp = false;
          run.dirty = true;
        } else if (['AUTH_REQUIRED', 'DEVICE_REVOKED', 'DEVICE_NOT_VERIFIED', 'TOKEN_EXPIRED'].includes(error.code)) {
          this.stop();
          this.publish({ error: error.code });
        }
      }
    }
  }
}

module.exports = { Realtime, loadFrames };

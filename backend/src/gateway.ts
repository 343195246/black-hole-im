import { Module, OnModuleDestroy, type INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';
import { OnGatewayConnection, WebSocketGateway } from '@nestjs/websockets';
import { WebSocket, type RawData, type ServerOptions } from 'ws';
import { ApiError, Database, FixtureConfig, identifier, invalid, payloadLimit, type Principal } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { Messages, MessagesModule } from './messages.js';
import { Outbox, OutboxModule } from './outbox.js';
import { Sync, SyncModule } from './sync.js';
import { ackFrame, decodeCommand, directFromWire, errorFrame, eventFrame, frame } from './wire.js';

function verifyClient(db: Database, config: FixtureConfig): NonNullable<ServerOptions['verifyClient']> {
  return (info, done) => {
    if (!config.acceptsAccessKey(info.req.headers['x-im-access-key'])) {
      return done(false, 401, 'INSTANCE_KEY_REQUIRED', { 'X-IM-Instance': db.instanceId, 'Cache-Control': 'no-store' });
    }
    const pins = new URLSearchParams((info.req.url ?? '').split('?')[1]).getAll('instance_id');
    const header = info.req.headers['x-im-instance'];
    if ((header !== undefined && header !== db.instanceId) || pins.some(pin => pin !== db.instanceId)) {
      return done(false, 409, 'INSTANCE_CHANGED');
    }
    if (!info.origin) return done(true);
    try {
      if (new URL(info.origin).host.toLowerCase() === info.req.headers.host?.toLowerCase()) return done(true);
    } catch {
      // Invalid origins fail the same check as cross-origin upgrades.
    }
    done(false, 403, 'Forbidden');
  };
}

// The gateway consumes ordered binary commands directly from each connection.
export class BinaryWsAdapter extends WsAdapter {
  constructor(app: INestApplication, private readonly db: Database, private readonly config: FixtureConfig) { super(app); }
  override create(port: number, options?: Parameters<WsAdapter['create']>[1]) {
    return super.create(port, { ...options, verifyClient: verifyClient(this.db, this.config) });
  }
  override bindMessageHandlers() {}
}

@WebSocketGateway({ path: '/v1/ws', maxPayload: payloadLimit, perMessageDeflate: false, handleProtocols: () => false })
export class MessageGateway implements OnGatewayConnection, OnModuleDestroy {
  private readonly sockets = new Set<WebSocket>();

  constructor(private readonly db: Database, private readonly identity: Identity,
    private readonly messages: Messages, private readonly sync: Sync, private readonly outbox: Outbox) {}

  onModuleDestroy() {
    for (const socket of this.sockets) socket.terminate();
  }

  handleConnection(socket: WebSocket) {
    this.sockets.add(socket);
    let token = '';
    let principal: Principal | undefined;
    let position = 0n;
    let queue = Promise.resolve();
    let queuedBytes = 0;
    let queuedCommands = 0;
    let polling = false;
    let wakePending = false;
    let unsubscribe: (() => void) | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => socket.terminate(), 5000);
    const live = () => socket.readyState === WebSocket.OPEN;
    const closeDisabled = (error: unknown) => {
      if (!(error instanceof ApiError) || error.code !== 'ACCOUNT_DISABLED') return false;
      if (live()) socket.close(4403, 'ACCOUNT_DISABLED');
      return true;
    };

    const send = (value: Uint8Array) => {
      if (!live()) return;
      if (socket.bufferedAmount + value.length > payloadLimit * 2) {
        socket.terminate();
        return;
      }
      socket.send(value, { binary: true }, error => {
        if (error) socket.terminate();
      });
    };

    const deliverEvents = async () => {
      if (!principal || !live()) return;
      if (polling) {
        wakePending = true;
        return;
      }
      polling = true;
      try {
        await this.identity.authenticate(token, true);
        try {
          const batch = await this.sync.items(principal, position, 50);
          for (const item of batch.items) send(eventFrame(item));
          position = batch.position;
          wakePending ||= batch.has_more;
        } catch (error) {
          if (!(error instanceof ApiError) || error.code !== 'CURSOR_EXPIRED') throw error;
          position = await this.sync.position(this.db.pool, principal);
          send(frame({ syncRequired: { reason: 'CURSOR_EXPIRED' } }));
        }
      } catch (error) {
        if (!closeDisabled(error) && live()) socket.close(1008, 'Session unavailable');
      } finally {
        polling = false;
        if (wakePending && live()) {
          wakePending = false;
          setImmediate(() => void deliverEvents());
        }
      }
    };

    socket.on('close', () => {
      this.sockets.delete(socket);
      unsubscribe?.();
      clearTimeout(deadline);
      clearTimeout(idle);
      clearInterval(poll);
    });
    socket.on('error', () => socket.terminate());

    socket.on('message', (data: RawData, binary: boolean) => {
      if (!live()) return;
      if (!binary) {
        socket.close(1003, 'Binary Protobuf required');
        return;
      }
      const raw = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      queuedBytes += raw.length;
      if (++queuedCommands > 32 || queuedBytes > payloadLimit * 2) {
        socket.close(1008, 'Too many pending commands');
        return;
      }
      queue = queue.then(async () => {
        if (!live()) return;
        let command: ReturnType<typeof decodeCommand>;
        try {
          command = decodeCommand(raw);
        } catch {
          socket.close(principal ? 1003 : 1008, principal ? 'Invalid Protobuf command' : 'Authentication required');
          return;
        }
        const request = command.requestId;
        if (!principal) {
          if (command.payload !== 'connectionAuth') {
            socket.close(1008, 'Authentication required');
            return;
          }
          token = command.connectionAuth?.accessToken ?? '';
          try {
            const p = await this.identity.authenticate(token, true);
            position = await this.sync.position(this.db.pool, p);
            if (!live()) return;
            principal = p;
            clearTimeout(deadline);
            send(frame({ connectionAuthenticated: { deviceId: p.device_id, heartbeatIntervalMs: 25000 } }, request));
            send(frame({ syncRequired: { reason: 'RECONNECT' } }));
            unsubscribe = this.outbox.subscribe(p.user_id, () => void deliverEvents());
            poll = setInterval(() => void deliverEvents(), 1000);
          } catch (error) {
            send(errorFrame(error, request));
            if (!closeDisabled(error) && live()) socket.close(1008, 'Authentication failed');
          }
          return;
        }
        try {
          await this.identity.authenticate(token, true);
        } catch (error) {
          if (!closeDisabled(error) && live()) socket.close(1008, 'Session unavailable');
          return;
        }
        if (!live()) return;
        try {
          send(await this.command(principal, command));
        } catch (error) {
          send(errorFrame(error, request));
          closeDisabled(error);
        }
      }).catch(() => socket.terminate()).finally(() => {
        queuedCommands--;
        queuedBytes -= raw.length;
        if (principal && live()) {
          clearTimeout(idle);
          idle = setTimeout(() => socket.terminate(), 75000);
        }
      });
    });
  }

  private async command(p: Principal, command: ReturnType<typeof decodeCommand>) {
    const request = command.requestId;
    switch (command.payload) {
      case 'connectionHeartbeat':
        return frame({ connectionPong: {} }, request);
      case 'messageSend': {
        const { value } = await this.messages.send(p, directFromWire(command));
        return ackFrame(value, request);
      }
      case 'messageDelivered': {
        const id = command.messageDelivered?.messageId ?? '';
        if (!identifier.test(id)) throw invalid();
        await this.messages.deliver(p, id);
        return frame({ commandOk: {} }, request);
      }
      case 'messageRead': {
        const id = command.messageRead?.conversationId ?? '';
        if (!identifier.test(id)) throw invalid();
        await this.messages.markRead(p, id, command.messageRead?.readThroughSeq ?? '0');
        return frame({ commandOk: {} }, request);
      }
      default:
        throw invalid();
    }
  }
}

@Module({ imports: [IdentityModule, MessagesModule, SyncModule, OutboxModule], providers: [MessageGateway] })
export class GatewayModule {}

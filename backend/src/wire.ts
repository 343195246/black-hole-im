import protobuf from 'protobufjs';
import { ApiError, contractFile, fail, identifier, invalid, unavailable } from './core.js';
import type { SendMessage } from './messages.js';
import type { Ack, MessageView } from './projections.js';
import type { StreamEvent } from './sync.js';

const schema = protobuf.loadSync(contractFile('protobuf/blackhole/im/v1/ws.proto'));
const clientFrame = schema.lookupType('blackhole.im.v1.ClientFrame');
const serverFrame = schema.lookupType('blackhole.im.v1.ServerFrame');
const objectOptions = { enums: String, longs: String, oneofs: true };
const utf8 = new TextDecoder('utf-8', { fatal: true });

type ClientFrame = {
  version: number;
  requestId: string;
  payload: 'connectionAuth' | 'connectionHeartbeat' | 'messageSend' | 'messageDelivered' | 'messageRead';
  connectionAuth?: { accessToken?: string };
  messageSend?: {
    clientMessageId?: string; conversationId?: string; encryptionMode?: string; protocolVersion?: number;
    attachmentIds?: string[];
    direct?: { deviceSetVersion?: string; envelopes?: { recipientDeviceId?: string; ciphertext?: Uint8Array }[] };
    cloudContent?: string;
    replyMessageId?: string;
    topicId?: string;
  };
  messageDelivered?: { messageId?: string };
  messageRead?: { conversationId?: string; readThroughSeq?: string };
  sendWire?: Uint8Array;
};

export function decodeCommand(data: Uint8Array) {
  try {
    // The normal decoder picks the last oneof member. The published protocol requires exactly one.
    const reader = protobuf.Reader.create(data);
    let commands = 0;
    let sendWire: Uint8Array | undefined;
    while (reader.pos < reader.len) {
      const tag = reader.uint32();
      const field = tag >>> 3;
      const wire = tag & 7;
      if (!field) throw invalid();
      if (field >= 10 && field <= 14) {
        if (++commands !== 1 || wire !== 2) throw invalid();
        const payload = reader.bytes();
        if (field === 12) sendWire = payload;
        if (field === 10) {
          const auth = protobuf.Reader.create(payload);
          while (auth.pos < auth.len) {
            const type = auth.uint32();
            if (type === 10) utf8.decode(auth.bytes());
            else auth.skipType(type & 7, 0, type >>> 3);
          }
        }
      } else {
        reader.skipType(wire, 0, field);
      }
    }
    const frame = clientFrame.toObject(clientFrame.decode(data), objectOptions) as ClientFrame;
    if (commands !== 1 || frame.version !== 1 || !frame.requestId || !identifier.test(frame.requestId) || !frame.payload) throw invalid();
    return { ...frame, sendWire };
  } catch {
    throw invalid();
  }
}

function checkDelivery(data: Uint8Array) {
  const reader = protobuf.Reader.create(data);
  let seen = false;
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag >>> 3 === 7) throw fail(400, 'PROTOCOL_UNSUPPORTED', 'Group messaging is unavailable in this fixture.');
    if (tag >>> 3 === 6 || tag >>> 3 === 8) {
      if (seen || (tag & 7) !== 2) throw invalid();
      seen = true;
      if (tag >>> 3 === 8) {
        utf8.decode(reader.bytes());
        continue;
      }
    }
    reader.skipType(tag & 7, 0, tag >>> 3);
  }
}

export function directFromWire(command: ClientFrame): SendMessage {
  const message = command.messageSend;
  if (command.sendWire) checkDelivery(command.sendWire);
  if (!message || (!message.direct && message.cloudContent === undefined)) throw invalid();
  return {
    client_message_id: message.clientMessageId ?? '', conversation_id: message.conversationId ?? '',
    encryption_mode: message.encryptionMode ?? '', protocol_version: message.protocolVersion ?? 0,
    attachment_ids: message.attachmentIds ?? [], device_set_version: message.direct ? message.direct.deviceSetVersion ?? '0' : '',
    ...(message.cloudContent !== undefined && { cloud_content: message.cloudContent }),
    ...(message.replyMessageId && { reply_message_id: message.replyMessageId }),
    ...(message.topicId && { topic_id: message.topicId }),
    envelopes: (message.direct?.envelopes ?? []).map(e => ({
      recipient_device_id: e.recipientDeviceId ?? '', ciphertext: Buffer.from(e.ciphertext ?? []),
    })),
  };
}

function timestamp(value: Date | string) {
  const iso = typeof value === 'string' ? value : value.toJSON();
  const nanos = Number((/\.(\d+)/.exec(iso)?.[1] ?? '').padEnd(9, '0'));
  return { seconds: Math.floor(new Date(iso).getTime() / 1000), nanos };
}

function ackFields(ack: Ack) {
  return {
    clientMessageId: ack.client_message_id, messageId: ack.message_id, conversationId: ack.conversation_id,
    seq: ack.seq, committedAt: timestamp(ack.committed_at),
  };
}

export function frame(payload: object, requestId?: string, event?: StreamEvent) {
  const value = serverFrame.fromObject({
    version: 1, requestId, ...payload,
    ...(event && { eventId: event.event_id, occurredAt: timestamp(event.occurred_at) }),
  });
  return serverFrame.encode(value).finish();
}

export const ackFrame = (ack: Ack, request: string) => frame({ messageAck: ackFields(ack) }, request);

export function errorFrame(error: unknown, request: string) {
  const api = error instanceof ApiError ? error : unavailable();
  return frame({ error: { code: api.code, message: api.message, ...(api.status === 429 && { retryAfterMs: 60000 }) } }, request);
}

export function eventFrame(event: StreamEvent) {
  switch (event.event) {
    case 'call.updated': {
      const data = event.data as { call_id: string; conversation_id: string; version: string };
      return frame({ callUpdated: { callId: data.call_id, conversationId: data.conversation_id, version: data.version } }, undefined, event);
    }
    case 'message.receive': {
      const m = event.data as MessageView;
      return frame({ messageReceive: {
        identity: ackFields(m), senderUserId: m.sender_user_id, senderDeviceId: m.sender_device_id,
        encryptionMode: m.encryption_mode, protocolVersion: m.protocol_version, contentState: m.content_state,
        isOwn: m.is_own,
        ...(m.delivered_at && { deliveredAt: timestamp(m.delivered_at) }),
        ...(m.read_by_peer !== undefined && { readByPeer: m.read_by_peer }),
        ...(m.attachment_ids && { attachmentIds: m.attachment_ids }),
        ...(m.media_allow_download !== undefined && { mediaAllowDownload: m.media_allow_download, mediaShareTargets: m.media_share_targets }),
        ...(m.envelope && { envelope: { recipientDeviceId: m.envelope.recipient_device_id, ciphertext: m.envelope.ciphertext } }),
        ...(m.recalled_at && { recalledAt: timestamp(m.recalled_at) }),
        ...(m.cloud_content !== undefined && { cloudContent: m.cloud_content }),
        ...(m.sender_username && { senderUsername: m.sender_username }),
        ...(m.edited_at && { editedAt: timestamp(m.edited_at) }),
        ...(m.reply_message_id && { replyMessageId: m.reply_message_id }),
        ...(m.topic_id && { topicId: m.topic_id }),
        ...(m.mls_position && { mlsPosition: m.mls_position }),
      } }, undefined, event);
    }
    case 'message.read': {
      const data = event.data as { conversation_id: string; read_through_seq: string; reader_user_id: string };
      return frame({ messageRead: {
        conversationId: data.conversation_id, readThroughSeq: data.read_through_seq, readerUserId: data.reader_user_id,
      } }, undefined, event);
    }
    case 'message.delivered': {
      const data = event.data as { message_id: string; user_id: string; delivered_at: string };
      return frame({ messageDelivered: {
        messageId: data.message_id, userId: data.user_id, deliveredAt: timestamp(data.delivered_at),
      } }, undefined, event);
    }
    case 'contact.updated': {
      const data = event.data as {
        user_id: string; active: boolean; version: string;
        profile?: { user_id: string; username: string; display_name: string; avatar_url?: string };
      };
      const profile = data.profile;
      return frame({ contactUpdated: {
        userId: data.user_id, active: data.active, version: data.version,
        ...(profile && { profile: {
          userId: profile.user_id, username: profile.username, displayName: profile.display_name,
          ...(profile.avatar_url && { avatarUrl: profile.avatar_url }),
        } }),
      } }, undefined, event);
    }
    case 'block.updated': {
      const data = event.data as { user_id: string; blocked: boolean; version: string };
      return frame({ blockUpdated: {
        userId: data.user_id, blocked: data.blocked, version: data.version,
      } }, undefined, event);
    }
    default:
      return frame({ syncRequired: { reason: 'DURABLE_EVENTS_AVAILABLE' } });
  }
}

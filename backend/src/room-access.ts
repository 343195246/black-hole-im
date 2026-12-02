import { fail, required, type Principal, type Queryable } from './core.js';

export type ConversationAccess = {
  id: string; kind: 'DIRECT' | 'GROUP' | 'CHANNEL'; group_id: string | null;
  user_low_id: string; user_high_id: string; last_seq: string; device_set_version: string;
  encryption_mode: 'CLOUD' | 'E2EE'; role: 'OWNER' | 'ADMIN' | 'MEMBER' | null;
  crypto_protocol: string | null;
  banned: boolean | null; members_can_send: boolean | null; publishing_paused: boolean | null; slow_seconds: number | null;
};

export const counterpart = (room: ConversationAccess, user: string) =>
  room.user_low_id === user ? room.user_high_id : room.user_low_id;

export function assertRoomOpen(room: { banned: boolean | null }) {
  if (room.banned) throw fail(403, 'ROOM_BANNED', 'This room has been banned by the node administrator.');
}

export async function conversationAccess(q: Queryable, app: string, p: Principal, id: string) {
  const room = await required<ConversationAccess>(q, `SELECT c.id,c.kind,c.group_id,c.user_low_id,c.user_high_id,c.last_seq,
    c.device_set_version,c.encryption_mode,c.crypto_protocol,m.role,g.banned,g.members_can_send,g.publishing_paused,g.slow_seconds FROM im.conversations c
    LEFT JOIN im.groups g ON g.app_id=c.app_id AND g.id=c.group_id
    LEFT JOIN im.group_members m ON m.app_id=c.app_id AND m.group_id=c.group_id AND m.user_id=$3 AND m.state='ACTIVE'
    WHERE c.app_id=$1 AND c.id=$2 AND ((c.kind='DIRECT' AND $3 IN (c.user_low_id,c.user_high_id)) OR
      (c.kind IN ('GROUP','CHANNEL') AND (c.encryption_mode='CLOUD' OR c.crypto_protocol='MLS_1' OR g.banned) AND m.role IS NOT NULL AND EXISTS (
        SELECT 1 FROM im.conversation_members cm WHERE cm.app_id=c.app_id AND cm.conversation_id=c.id
          AND cm.user_id=$3 AND cm.to_seq IS NULL)))`, [app, id, p.user_id]);
  assertRoomOpen(room);
  return room;
}

export function assertRoomPublisher(room: Pick<ConversationAccess, 'kind' | 'role' | 'members_can_send' | 'publishing_paused'>) {
  if ((room.kind !== 'DIRECT' && room.publishing_paused) ||
    (room.role === 'MEMBER' && (room.kind === 'CHANNEL' || !room.members_can_send))) {
    throw fail(403, 'FORBIDDEN', 'Publishing is restricted in this conversation.');
  }
}

export async function roomRecipients(q: Queryable, app: string, room: ConversationAccess) {
  if (room.kind === 'DIRECT') return [room.user_low_id, room.user_high_id];
  const { rows } = await q.query<{ user_id: string }>(`SELECT user_id FROM im.group_members
    WHERE app_id=$1 AND group_id=$2 AND state='ACTIVE'`, [app, room.group_id]);
  return rows.map(row => row.user_id);
}

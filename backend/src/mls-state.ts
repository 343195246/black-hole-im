import { createHash } from 'node:crypto';
import { fail, first, required, type Principal, type Queryable } from './core.js';
import { assertRoomOpen, type ConversationAccess } from './room-access.js';
import type { Social } from './social.js';

export type MlsMember = {
  device_id: string; user_id: string; public_identity: string; fingerprint: string; role: string;
};

export async function loadMlsState(q: Queryable, app: string, p: Principal, id: string, social: Social) {
  const room = await required<{
    kind: ConversationAccess['kind']; group_id: string | null; user_low_id: string; user_high_id: string; mls_creator: string | null;
    last_position: string; target_version: string; minimum_position: string; banned: boolean | null; members_can_send: boolean; publishing_paused: boolean;
    role: NonNullable<ConversationAccess['role']>; membership_state: string;
  }>(q, `SELECT c.kind,c.group_id,c.user_low_id,c.user_high_id,c.mls_creator,c.mls_position AS last_position,
    coalesce(g.target_membership_version,c.device_set_version) AS target_version,
    coalesce(m.mls_from_position,0) AS minimum_position,coalesce(g.members_can_send,true) AS members_can_send,
    g.banned,coalesce(g.publishing_paused,false) AS publishing_paused,coalesce(m.role,'MEMBER') AS role,
    coalesce(m.state,'ACTIVE') AS membership_state FROM im.conversations c
    LEFT JOIN im.groups g ON g.app_id=c.app_id AND g.id=c.group_id
    LEFT JOIN im.group_members m ON m.app_id=c.app_id AND m.group_id=c.group_id AND m.user_id=$3
    WHERE c.app_id=$1 AND c.id=$2 AND c.crypto_protocol='MLS_1' AND
    ((c.kind='DIRECT' AND $3 IN (c.user_low_id,c.user_high_id)) OR m.state='ACTIVE'
      OR (m.state='JOIN_PENDING' AND m.reservation_expires_at>now()))`, [app, id, p.user_id]);
  assertRoomOpen(room);
  if (room.kind === 'DIRECT') await social.assertFriends(q, p.user_id, room.user_low_id === p.user_id ? room.user_high_id : room.user_low_id);
  const { rows: roster } = await q.query<MlsMember>(`SELECT d.id AS device_id,d.user_id,
    encode(k.public_identity,'base64') AS public_identity,k.fingerprint,coalesce(m.role,'MEMBER') AS role
    FROM im.user_devices d JOIN im.device_public_keys k ON k.app_id=d.app_id AND k.device_id=d.id AND k.protocol_version=1
    LEFT JOIN im.group_members m ON m.app_id=d.app_id AND m.group_id=$2 AND m.user_id=d.user_id
    WHERE d.app_id=$1 AND d.status='ACTIVE' AND
    (($2::text IS NULL AND d.user_id IN ($3,$4)) OR m.state='ACTIVE' OR (m.state='JOIN_PENDING' AND m.reservation_expires_at>now()))
    ORDER BY d.id COLLATE "C"`, [app, room.group_id, room.user_low_id, room.user_high_id]);
  if (!roster.some(m => m.device_id === p.device_id)) throw fail(403, 'FORBIDDEN', 'A verified MLS device is required.');
  const last = await first<{ epoch: number; roster_version: string; device_ids: string[]; roster: MlsMember[] }>(q,
    'SELECT epoch,roster_version,device_ids,roster FROM im.mls_epochs WHERE app_id=$1 AND conversation_id=$2 ORDER BY epoch DESC LIMIT 1', [app, id]);
  const roster_version = createHash('sha256').update(JSON.stringify([id, room.target_version, room.members_can_send, roster])).digest('hex');
  const eligible = roster.filter(m => room.kind === 'DIRECT' || m.role !== 'MEMBER');
  const creator = room.mls_creator === null
    ? eligible.find(m => m.role === 'OWNER')
    : eligible.find(m => m.device_id === room.mls_creator) ?? eligible[0];
  const canCommit = last ? eligible.some(m => m.device_id === p.device_id) &&
    last.roster.some(m => m.device_id === p.device_id && (room.kind === 'DIRECT' || m.role !== 'MEMBER')) :
    room.membership_state === 'ACTIVE' && creator?.device_id === p.device_id;
  return {
    roster, roster_version, can_commit: canCommit, committed_devices: last?.device_ids ?? [], committed_version: last?.roster_version ?? null,
    epoch: last?.epoch ?? -1, bootstrap_device_id: creator?.device_id ?? null, ...room
  };
}

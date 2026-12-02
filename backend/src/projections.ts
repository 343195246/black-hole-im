import { first, unavailable, type Principal, type Queryable } from './core.js';
import { assertRoomOpen } from './room-access.js';
import { openText } from './sealed-text.js';

export type Ack = {
  client_message_id: string; message_id: string; conversation_id: string; seq: string; committed_at: Date;
};

export type MessageView = Ack & {
  sender_username?: string;
  edited_at?: Date;
  reply_message_id?: string;
  topic_id?: string;
  sender_user_id: string;
  sender_device_id: string;
  encryption_mode: 'E2EE' | 'CLOUD';
  protocol_version: number;
  content_state: 'AVAILABLE' | 'LOCAL_ONLY' | 'RECALLED' | 'KEY_UNAVAILABLE';
  is_own: boolean;
  delivered_at?: Date;
  receipt_pending?: boolean;
  read_by_peer?: boolean;
  recalled_at?: Date;
  envelope?: { recipient_device_id: string; ciphertext: string };
  cloud_content?: string;
  mls_position?: string;
  attachment_ids?: string[];
  media_allow_download?: boolean;
  media_share_targets?: string[];
};

type MessageRow = Ack & {
  banned: boolean | null;
  media_allow_download: boolean; media_share_targets: string[];
  sender_user_id: string; sender_device_id: string; protocol_version: number;
  encryption_mode: MessageView['encryption_mode']; cloud_content: Buffer | null;
  recalled_at: Date | null; ciphertext: Buffer | null; attachment_ids: string[]; delivered_at: Date | null;
  read_by_peer: boolean | null;
  receipt_pending: boolean; mls_position: string | null;
  sender_username: string; edited_at: Date | null; reply_message_id: string | null; topic_id: string | null; channel_id: string | null;
};

const messageSelect = `SELECT g.banned,m.id AS message_id,m.conversation_id,m.seq,m.client_message_id::text,m.committed_at,
  coalesce(g.media_allow_download,true) AND coalesce(inherited.download,true) AS media_allow_download,
  array_remove(ARRAY[
    CASE WHEN coalesce('DIRECT'=ANY(g.media_share_targets),true) AND coalesce(inherited.direct,true) THEN 'DIRECT' END,
    CASE WHEN coalesce('GROUP'=ANY(g.media_share_targets),true) AND coalesce(inherited.grp,true) THEN 'GROUP' END,
    CASE WHEN coalesce('CHANNEL'=ANY(g.media_share_targets),true) AND coalesce(inherited.channel,true) THEN 'CHANNEL' END
  ],NULL) AS media_share_targets,
  m.sender_user_id,m.sender_device_id,m.protocol_version,m.encryption_mode,m.cloud_content,m.recalled_at,en.ciphertext,ev.position AS mls_position,
  m.edited_at,m.reply_message_id,m.topic_id,CASE WHEN c.kind='CHANNEL' THEN g.name ELSE sender.username END AS sender_username,
  CASE WHEN c.kind='CHANNEL' THEN c.group_id END AS channel_id,
  CASE WHEN m.sender_user_id=$2 THEN
    (SELECT min(r.delivered_at) FROM im.message_receipts r JOIN im.user_devices d
      ON d.app_id=r.app_id AND d.id=r.device_id
      WHERE r.app_id=m.app_id AND r.message_id=m.id AND d.user_id<>$2)
  END AS delivered_at,
  CASE WHEN m.sender_user_id=$2 THEN
    (SELECT s.read_through_seq>=m.seq FROM im.conversation_user_state s
      WHERE s.app_id=m.app_id AND s.conversation_id=m.conversation_id
        AND s.user_id=CASE WHEN c.user_low_id=$2 THEN c.user_high_id ELSE c.user_low_id END)
  END AS read_by_peer,
  m.sender_user_id<>$2 AND NOT EXISTS (
    SELECT 1 FROM im.message_receipts r WHERE r.app_id=m.app_id AND r.message_id=m.id AND r.device_id=$3
  ) AS receipt_pending,
  coalesce(ev.attachment_ids, ARRAY(SELECT a.id FROM im.bound_media a WHERE a.app_id=m.app_id AND a.message_id=m.id ORDER BY a.position,a.id)) AS attachment_ids
  FROM im.messages m
  JOIN im.conversations c ON c.app_id=m.app_id AND c.id=m.conversation_id
  JOIN im.users sender ON sender.app_id=m.app_id AND sender.id=m.sender_user_id
  LEFT JOIN im.groups g ON g.app_id=c.app_id AND g.id=c.group_id
  LEFT JOIN LATERAL (SELECT bool_and(s.media_allow_download AND NOT s.banned) AS download,
    bool_and('DIRECT'=ANY(s.media_share_targets) AND NOT s.banned) AS direct,
    bool_and('GROUP'=ANY(s.media_share_targets) AND NOT s.banned) AS grp,
    bool_and('CHANNEL'=ANY(s.media_share_targets) AND NOT s.banned) AS channel
    FROM im.groups s WHERE s.app_id=m.app_id AND s.id=ANY(m.media_source_groups)) inherited ON cardinality(m.media_source_groups)>0
  LEFT JOIN im.mls_events ev ON ev.app_id=m.app_id AND ev.message_id=m.id
  LEFT JOIN im.message_envelopes en ON en.app_id=m.app_id AND en.message_id=m.id AND en.recipient_device_id=$3
  WHERE m.app_id=$1 AND (ev.position IS NULL OR EXISTS (SELECT 1 FROM im.mls_epochs k WHERE k.app_id=m.app_id
    AND k.conversation_id=m.conversation_id AND k.epoch=ev.epoch AND $3=ANY(k.device_ids)))
  AND ((c.kind='DIRECT' AND $2 IN (c.user_low_id,c.user_high_id)) OR (c.kind<>'DIRECT' AND (c.encryption_mode='CLOUD' OR c.crypto_protocol='MLS_1')
    AND EXISTS (SELECT 1 FROM im.conversation_members cm WHERE cm.app_id=c.app_id AND cm.conversation_id=c.id
      AND cm.user_id=$2 AND cm.to_seq IS NULL AND cm.from_seq<=m.seq)
    AND EXISTS (SELECT 1 FROM im.group_members gm WHERE gm.app_id=c.app_id AND gm.group_id=c.group_id
      AND gm.user_id=$2 AND gm.state='ACTIVE')))
  AND NOT EXISTS (SELECT 1 FROM im.message_view_deletions v WHERE v.app_id=m.app_id AND v.message_id=m.id AND v.user_id=$2)`;

function messageView(row: MessageRow, p: Principal, includeCloudContent: boolean, cloudKey?: Buffer): MessageView {
  const { banned, ciphertext, cloud_content, recalled_at, attachment_ids, media_allow_download, media_share_targets,
    delivered_at, read_by_peer, receipt_pending, edited_at, reply_message_id, topic_id, channel_id, mls_position, ...fields } = row;
  const message = { ...fields, is_own: row.sender_user_id === p.user_id,
    ...(mls_position && { mls_position }), ...(includeCloudContent && channel_id && !mls_position && { sender_user_id: channel_id, sender_device_id: channel_id }),
    ...(edited_at && { edited_at }), ...(reply_message_id && { reply_message_id }), ...(topic_id && { topic_id }) };
  if (recalled_at) return { ...message, recalled_at, content_state: 'RECALLED' };
  const receipts = {
    ...(attachment_ids.length > 0 && { media_allow_download, media_share_targets }),
    ...(delivered_at && { delivered_at }),
    ...(typeof read_by_peer === 'boolean' && { read_by_peer }),
  };
  if (mls_position) return {
    ...message, ...receipts, content_state: 'AVAILABLE', attachment_ids,
    ...(!message.is_own && { receipt_pending: !channel_id && receipt_pending }),
  };
  if (message.encryption_mode === 'CLOUD') {
    if (includeCloudContent && (!cloudKey || !cloud_content)) throw unavailable();
    return {
      ...message, ...receipts, content_state: 'AVAILABLE', attachment_ids,
      ...(!channel_id && !message.is_own && { receipt_pending }),
      ...(includeCloudContent && cloudKey && cloud_content && { cloud_content: openText(cloudKey, cloud_content, row.message_id) }),
    };
  }
  if (ciphertext?.length) return {
    ...message, ...receipts, content_state: 'AVAILABLE', attachment_ids,
    ...(!message.is_own && { receipt_pending }),
    envelope: { recipient_device_id: p.device_id, ciphertext: ciphertext.toString('base64') },
  };
  if (row.sender_device_id === p.device_id) {
    return { ...message, ...receipts, content_state: 'LOCAL_ONLY', ...(attachment_ids.length ? { attachment_ids } : {}) };
  }
  return { ...message, ...receipts, content_state: 'KEY_UNAVAILABLE' };
}

export async function loadMessage(q: Queryable, app: string, p: Principal, id: string, own = false, cloud?: { key?: Buffer; omitBanned?: boolean }) {
  const row = await first<MessageRow>(q, messageSelect + ' AND m.id=$4' + (own ? ' AND m.sender_user_id=$2' : ''),
    [app, p.user_id, p.device_id, id]);
  if (!row || (row.banned && cloud?.omitBanned)) return undefined;
  assertRoomOpen(row);
  return messageView(row, p, cloud !== undefined, cloud?.key);
}

export async function messageHistory(q: Queryable, app: string, p: Principal, id: string, before: bigint | null, limit: number, cloudKey?: Buffer,
  topic: string | null = null, reply: string | null = null) {
  const { rows } = await q.query<MessageRow>(messageSelect +
    ` AND NOT coalesce(g.banned,false) AND m.conversation_id=$4 AND ($5::bigint IS NULL OR m.seq<$5) AND ($7::text IS NULL OR m.topic_id=$7)
      AND ($8::text IS NULL OR m.reply_message_id=$8) ORDER BY m.seq DESC LIMIT $6`,
  [app, p.user_id, p.device_id, id, before, limit, topic, reply]);
  return rows.map(row => messageView(row, p, true, cloudKey));
}

export async function conversationList(q: Queryable, app: string, user: string, after: string, limit: number, target: string | null = null) {
  const { rows } = await q.query(`
    SELECT c.id AS conversation_id,c.kind AS type,c.encryption_mode,c.crypto_protocol,c.group_id,g.name AS group_name,gm.role,g.discussion_group_id,g.publishing_paused,g.banned,
    g.media_allow_download,g.media_share_targets,
    CASE WHEN NOT g.banned AND EXISTS (SELECT 1 FROM im.messages pin WHERE pin.app_id=c.app_id AND pin.id=g.pinned_message_id AND pin.seq>=membership.from_seq)
      THEN g.pinned_message_id END AS pinned_message_id,
    (c.kind='DIRECT' OR (c.encryption_mode='CLOUD' OR coalesce(c.crypto_protocol='MLS_1',false))
      AND NOT g.banned AND NOT g.publishing_paused
      AND (gm.role IN ('OWNER','ADMIN') OR c.kind='GROUP' AND g.members_can_send)) AS can_send,
    CASE WHEN c.user_low_id=$2 THEN c.user_high_id ELSE c.user_low_id END AS peer_user_id,
    CASE WHEN c.kind='DIRECT' OR c.last_seq>=membership.from_seq THEN c.last_seq ELSE 0 END AS last_visible_seq,
    u.read_through_seq,u.pinned,u.muted,
    (SELECT count(*) FROM im.messages m WHERE m.app_id=c.app_id AND m.conversation_id=c.id AND
      m.seq>=membership.from_seq AND m.seq>u.read_through_seq AND m.sender_user_id<>$2 AND m.recalled_at IS NULL AND NOT EXISTS
      (SELECT 1 FROM im.message_view_deletions v WHERE v.app_id=m.app_id AND v.message_id=m.id AND v.user_id=$2)) AS unread_count
    FROM im.conversations c JOIN im.conversation_user_state u ON u.app_id=c.app_id AND u.conversation_id=c.id AND u.user_id=$2
    LEFT JOIN im.groups g ON g.app_id=c.app_id AND g.id=c.group_id
    LEFT JOIN im.group_members gm ON gm.app_id=c.app_id AND gm.group_id=c.group_id AND gm.user_id=$2 AND gm.state='ACTIVE'
    JOIN im.conversation_members membership ON membership.app_id=c.app_id AND membership.conversation_id=c.id
      AND membership.user_id=$2 AND membership.to_seq IS NULL
    WHERE c.app_id=$1 AND c.id>$3 AND ($5::text IS NULL OR c.id=$5) AND (c.kind='DIRECT' OR EXISTS (SELECT 1 FROM im.group_members member
      WHERE member.app_id=c.app_id AND member.group_id=c.group_id AND member.user_id=$2 AND member.state='ACTIVE'))
    ORDER BY c.id LIMIT $4`, [app, user, after, limit, target]);
  return rows.map(({ peer_user_id, group_id, group_name, crypto_protocol, banned, publishing_paused, media_allow_download, media_share_targets, ...row }) => ({
    ...row, ...(crypto_protocol && { crypto_protocol }), ...(row.type === 'DIRECT' ? { peer_user_id } : { group_id, group_name }),
    ...(row.type !== 'DIRECT' && { banned, publishing_paused, media_allow_download, media_share_targets }),
    unread_count: Number(row.unread_count),
  }));
}

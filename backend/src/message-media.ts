import { fail, invalid, missing, newId, type Principal, type Queryable } from './core.js';
import { loadMessage } from './projections.js';
import type { ConversationAccess } from './room-access.js';

const albumMarker = 'BLACKHOLE-ALBUM-1:';
const notReady = () => fail(409, 'ATTACHMENT_NOT_READY', 'Attachment unavailable.');
const conflict = () => fail(409, 'IDEMPOTENCY_CONFLICT', 'Message identifier already used.');

export function validateAlbum(content: string, ids: string[]) {
  if (!content.startsWith(albumMarker)) return;
  let album;
  try { album = JSON.parse(content.slice(albumMarker.length)); } catch { throw invalid(); }
  if (!album || typeof album.caption !== 'string' || !Array.isArray(album.items) || !album.items.length ||
    album.items.length > 9 || album.items.length !== ids.length) throw invalid();
  const remaining = new Set(ids);
  for (const item of album.items) {
    if (!item || typeof item.type !== 'string' || !/^(image|video)\/[a-z0-9.+-]+$/i.test(item.type) || !remaining.delete(item.id)) throw invalid();
  }
}

async function forwardable(q: Queryable, app: string, p: Principal, messageId: string, kind: ConversationAccess['kind']) {
  const source = await loadMessage(q, app, p, messageId);
  if (!source || !['AVAILABLE', 'LOCAL_ONLY'].includes(source.content_state) || !source.attachment_ids?.length) throw missing();
  if (source.attachment_ids.length > 9) throw invalid();
  if (!source.media_share_targets?.includes(kind)) throw fail(403, 'MEDIA_SHARE_FORBIDDEN', 'Media sharing to this type of conversation is disabled.');
  return source.attachment_ids;
}

type ForwardItem = { source_attachment_id: string; attachment_id: string; source_message_id: string; conversation_id: string;
  message_id: string | null; expired: boolean };
function prepared(q: Queryable, app: string, p: Principal, request: string) {
  return q.query<ForwardItem>(`SELECT source_message_id,conversation_id,source_attachment_id,id AS attachment_id,message_id,
    expires_at<=now() AS expired FROM im.media_forwards WHERE app_id=$1 AND uploader_device_id=$2 AND client_message_id=$3 ORDER BY position`,
  [app, p.device_id, request]);
}

export async function prepareForward(q: Queryable, app: string, p: Principal, source: string, target: ConversationAccess, request: string) {
  const ids = await forwardable(q, app, p, source, target.kind);
  const { rows: existing } = await prepared(q, app, p, request);
  const committed = await q.query<{ id: string }>('SELECT id FROM im.messages WHERE app_id=$1 AND sender_device_id=$2 AND client_message_id=$3',
    [app, p.device_id, request]);
  if (existing.length) {
    if (existing[0].source_message_id !== source || existing[0].conversation_id !== target.id ||
      (committed.rowCount && committed.rows[0].id !== existing[0].message_id)) throw conflict();
    if (!existing[0].message_id && existing[0].expired) {
      await q.query(`UPDATE im.media_forwards SET expires_at=now()+interval '24 hours'
        WHERE app_id=$1 AND uploader_device_id=$2 AND client_message_id=$3`, [app, p.device_id, request]);
    }
    return { attachments: existing.map(({ source_attachment_id, attachment_id }) => ({ source_attachment_id, attachment_id })) };
  }
  if (committed.rowCount) throw conflict();
  const aliases = ids.map(() => newId('att'));
  const inserted = await q.query(`INSERT INTO im.media_forwards(app_id,id,stored_attachment_id,source_message_id,source_attachment_id,
      conversation_id,uploader_device_id,client_message_id,position)
    SELECT $1,alias,media.stored_attachment_id,$2,media.id,$3,$4,$5,ord
    FROM unnest($6::text[],$7::text[]) WITH ORDINALITY AS items(id,alias,ord)
    JOIN im.bound_media media ON media.app_id=$1 AND media.message_id=$2 AND media.id=items.id`,
  [app, source, target.id, p.device_id, request, ids, aliases]);
  if (inserted.rowCount !== ids.length) throw notReady();
  return { attachments: ids.map((source_attachment_id, i) => ({ source_attachment_id, attachment_id: aliases[i] })) };
}

export async function bindMessageMedia(q: Queryable, app: string, p: Principal, conversation: string, kind: ConversationAccess['kind'],
  request: string, message: string, ids: string[]) {
  if (!ids.length) return;
  if (ids.length > 9 || new Set(ids).size !== ids.length) throw invalid();
  const { rows: forwards } = await prepared(q, app, p, request);
  if (forwards.length) {
    if (forwards.length !== ids.length || forwards.some(item => !ids.includes(item.attachment_id) || item.conversation_id !== conversation ||
      item.expired || item.message_id !== null)) throw notReady();
    const source = forwards[0].source_message_id;
    await forwardable(q, app, p, source, kind);
    await q.query(`UPDATE im.media_forwards SET message_id=$4 WHERE app_id=$1 AND uploader_device_id=$2 AND client_message_id=$3`,
      [app, p.device_id, request, message]);
    // Keep every upstream room's current policy attached to the copy, including through a private chat.
    await q.query(`UPDATE im.messages m SET media_source_groups=ARRAY(SELECT DISTINCT g FROM
      unnest(array_append(s.media_source_groups,c.group_id)) g WHERE g IS NOT NULL)
      FROM im.messages s JOIN im.conversations c ON c.app_id=s.app_id AND c.id=s.conversation_id
      WHERE m.app_id=$1 AND m.id=$2 AND s.app_id=m.app_id AND s.id=$3`, [app, message, source]);
    return;
  }
  const bound = await q.query(`UPDATE im.message_attachments a SET message_id=$5,position=items.ord FROM
    unnest($4::text[]) WITH ORDINALITY AS items(id,ord) WHERE a.app_id=$1 AND a.conversation_id=$2 AND a.uploader_device_id=$3
    AND a.id=items.id AND a.state='READY' AND a.object_version_id IS NOT NULL AND (a.storage_revision IS NOT NULL OR a.object_version_id=a.id)
    AND a.message_id IS NULL AND a.expires_at>now()`, [app, conversation, p.device_id, ids, message]);
  if (bound.rowCount !== ids.length) throw notReady();
}

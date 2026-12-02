import { Injectable, Module } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import {
  ApiError, Database, FixtureConfig, counter, fail, first, identifier, invalid, missing, newId, pageLimit, required, sortedPair, uuid,
  type Principal, type Queryable,
} from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { array, bytes, fields, integer, optional, string } from './input.js';
import { conversationList, loadMessage, messageHistory, type Ack } from './projections.js';
import { cloudMessageKey, sealText } from './sealed-text.js';
import { Social, SocialModule } from './social.js';
import { bindMessageMedia, prepareForward, validateAlbum } from './message-media.js';
import { claimPackages, packageKind, publishPackages, type packageInput } from './key-packages.js';
import { loadMlsState } from './mls-state.js';
import { Sync, SyncModule } from './sync.js';
import { assertRoomOpen, assertRoomPublisher, conversationAccess, counterpart, roomRecipients } from './room-access.js';

type Direct = { id: string; user_low_id: string; user_high_id: string; last_seq: string; device_set_version: string; encryption_mode: 'CLOUD' | 'E2EE' };
type PublicKey = { device_id: string; public_identity: Buffer; fingerprint: string; protocol_version: number; identity_generation: string };
const peer = (d: Direct, user: string) => d.user_low_id === user ? d.user_high_id : d.user_low_id;
const keyColumns = 'd.id AS device_id,k.public_identity,k.fingerprint,k.protocol_version,u.identity_generation';
const keyTables = ` FROM im.user_devices d JOIN im.device_public_keys k ON k.app_id=d.app_id AND k.device_id=d.id
  JOIN im.users u ON u.app_id=d.app_id AND u.id=d.user_id`;
const publicKey = (key: PublicKey) => ({ ...key, public_identity: key.public_identity.toString('base64') });

export const sendInput = fields({
  client_message_id: string, conversation_id: string, encryption_mode: string, protocol_version: integer,
  device_set_version: string, attachment_ids: array(string),
  envelopes: array(fields({ recipient_device_id: string, ciphertext: bytes })),
  cloud_content: optional(string),
  reply_message_id: optional(string),
  topic_id: optional(string),
});
export type SendMessage = Partial<Pick<ReturnType<typeof sendInput>, 'cloud_content' | 'reply_message_id' | 'topic_id'>> &
  Omit<ReturnType<typeof sendInput>, 'cloud_content' | 'reply_message_id' | 'topic_id'>;

export function canonicalDirect(req: SendMessage) {
  const clientId = uuid(req.client_message_id);
  const attachments = req.attachment_ids;
  if (!identifier.test(req.conversation_id) || req.encryption_mode !== 'E2EE' || req.cloud_content !== undefined || req.reply_message_id !== undefined || req.topic_id !== undefined || attachments.length > 10
    || new Set(attachments).size !== attachments.length || attachments.some(id => !identifier.test(id))) throw invalid();
  if (req.protocol_version !== 1) throw fail(400, 'PROTOCOL_UNSUPPORTED', 'Unsupported protocol version.');
  const version = counter(req.device_set_version);
  if (!req.envelopes.length || req.envelopes.length > 65) throw invalid();
  const recipients = new Set<string>();
  const envelopes = req.envelopes.map(({ recipient_device_id, ciphertext }) => {
    if (!identifier.test(recipient_device_id) || !ciphertext.length || recipients.has(recipient_device_id)) throw invalid();
    recipients.add(recipient_device_id);
    return [recipient_device_id, ciphertext.toString('base64')];
  }).sort(([a], [b]) => a < b ? -1 : 1);
  const canonical = JSON.stringify([clientId, req.conversation_id, 'E2EE', 1, attachments, ['DIRECT', version.toString(), envelopes]]);
  return { clientId, version, fingerprint: createHash('sha256').update(canonical).digest(), recipients };
}

function canonicalCloud(req: SendMessage, key?: Buffer) {
  const clientId = uuid(req.client_message_id);
  const content = req.cloud_content;
  const attachments = req.attachment_ids;
  if (!identifier.test(req.conversation_id) || !content?.trim() || Buffer.byteLength(content) > 64 * 1024 ||
      req.device_set_version || req.envelopes.length || attachments.length > 10 ||
      (req.reply_message_id !== undefined && !identifier.test(req.reply_message_id)) ||
      (req.topic_id !== undefined && !identifier.test(req.topic_id)) ||
      new Set(attachments).size !== attachments.length || attachments.some(id => !identifier.test(id))) throw invalid();
  if (req.protocol_version !== 1) throw fail(400, 'PROTOCOL_UNSUPPORTED', 'Unsupported protocol version.');
  if (!key) throw fail(503, 'CLOUD_KEY_UNAVAILABLE', 'Cloud message storage is unavailable.');
  const fingerprint = createHmac('sha256', key).update('cloud-request-v1\0')
    .update(JSON.stringify([clientId, req.conversation_id, 'CLOUD', 1, attachments, content,
      ...(req.reply_message_id || req.topic_id ? [req.reply_message_id ?? null, req.topic_id ?? null] : [])])).digest();
  return { clientId, fingerprint, cloudContent: content, key };
}

@Injectable()
export class Messages {
  private readonly cloudKey: Buffer | undefined;
  constructor(
    private readonly db: Database, private readonly config: FixtureConfig, private readonly identity: Identity,
    private readonly social: Social, private readonly sync: Sync,
  ) { this.cloudKey = cloudMessageKey(config); }

  private direct(q: Queryable, user: string, conversation: string) {
    return required<Direct>(q, `SELECT id,user_low_id,user_high_id,last_seq,device_set_version,encryption_mode FROM im.conversations
      WHERE app_id=$1 AND id=$2 AND kind='DIRECT' AND (user_low_id=$3 OR user_high_id=$3)`, [this.config.app, conversation, user]);
  }

  async open(p: Principal, type: string, target: string, requestedMode?: string, protocol?: string) {
    const mode = requestedMode ?? (this.config.production ? 'E2EE' : 'CLOUD');
    if (this.config.production && requestedMode === undefined && protocol === undefined) protocol = 'MLS_1';
    if (protocol !== undefined && (protocol !== 'MLS_1' || mode !== 'E2EE')) throw invalid();
    if (!protocol && mode === 'E2EE' && this.config.production) throw fail(409, 'PROTOCOL_UNSUPPORTED', 'Fixture envelopes are disabled in production.');
    if (type !== 'DIRECT' || target === p.user_id || !identifier.test(target) || (mode !== 'CLOUD' && mode !== 'E2EE')) throw invalid();
    if (mode === 'CLOUD' && !this.cloudKey) throw fail(503, 'CLOUD_KEY_UNAVAILABLE', 'Cloud message storage is unavailable.');
    const app = this.config.app;
    const pair = sortedPair(p.user_id, target);
    const { id, created } = await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      await this.social.assertFriends(tx, p.user_id, target);
      const existing = await first<{ id: string; crypto_protocol: string | null }>(tx,
        'SELECT id,crypto_protocol FROM im.conversations WHERE app_id=$1 AND user_low_id=$2 AND user_high_id=$3 AND encryption_mode=$4', [app, ...pair, mode]);
      if (existing && existing.crypto_protocol !== (protocol ?? null)) throw fail(409, 'PROTOCOL_UNSUPPORTED', 'Existing conversation uses a different protocol.');
      if (existing) return { id: existing.id, created: false };
      const id = newId('conv');
      await tx.query(`INSERT INTO im.conversations(app_id,id,kind,user_low_id,user_high_id,encryption_mode,device_set_version,crypto_protocol,mls_creator)
        VALUES($1,$2,'DIRECT',$3,$4,$5,$6,$7,$8)`, [app, id, ...pair, mode, mode === 'E2EE' ? 1 : 0, protocol, protocol ? p.device_id : null]);
      await tx.query('INSERT INTO im.conversation_members(app_id,conversation_id,user_id,from_seq) VALUES($1,$2,$3,1),($1,$2,$4,1)',
        [app, id, ...pair]);
      await tx.query('INSERT INTO im.conversation_user_state(app_id,conversation_id,user_id) VALUES($1,$2,$3),($1,$2,$4)',
        [app, id, ...pair]);
      await this.sync.emit(tx, 'conversation.updated', id, { conversation_id: id, visible: true, version: '1' }, ...pair);
      return { id, created: true };
    });
    return { created, value: { conversation_id: id, type, encryption_mode: mode, ...(protocol && { crypto_protocol: protocol }) } };
  }

  conversations(p: Principal, after: string, limit: number) {
    return conversationList(this.db.pool, this.config.app, p.user_id, after, limit);
  }

  async settings(p: Principal, id: string, pinned: boolean | null, muted: boolean | null) {
    if (pinned === null && muted === null) throw invalid();
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const settings = await required<{ pinned: boolean; muted: boolean }>(tx,
        `UPDATE im.conversation_user_state SET pinned=COALESCE($4,pinned),muted=COALESCE($5,muted)
        WHERE app_id=$1 AND conversation_id=$2 AND user_id=$3 AND EXISTS (
          SELECT 1 FROM im.conversation_members WHERE app_id=$1 AND conversation_id=$2 AND user_id=$3 AND to_seq IS NULL
        ) RETURNING pinned,muted`, [this.config.app, id, p.user_id, pinned, muted]);
      const [conversation] = await conversationList(tx, this.config.app, p.user_id, '', 1, id);
      assertRoomOpen({ banned: conversation?.banned ?? false });
      await this.sync.emit(tx, 'conversation.updated', id, { conversation_id: id, visible: true, conversation }, p.user_id);
      return settings;
    });
  }

  private async keys(q: Queryable, d: Direct, p: Principal) {
    const { rows } = await q.query<PublicKey & { user_id: string }>('SELECT ' + keyColumns + ',d.user_id' + keyTables + `
      WHERE d.app_id=$1 AND d.status='ACTIVE' AND k.protocol_version=1 AND d.id<>$2 AND d.user_id IN ($3,$4) ORDER BY d.id`,
    [this.config.app, p.device_id, d.user_low_id, d.user_high_id]);
    if (!rows.some(row => row.user_id !== p.user_id)) {
      throw fail(409, 'KEY_PACKAGE_UNAVAILABLE', 'The recipient has no authorized device.');
    }
    return rows;
  }

  publishKeys(p: Principal, input: ReturnType<typeof packageInput>) {
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      return publishPackages(tx, this.config.app, p, input);
    });
  }

  packageCount(p: Principal) {
    return required(this.db.pool, `SELECT count(*)::int AS remaining FROM im.key_packages
      WHERE app_id=$1 AND device_id=$2 AND kind=$3 AND claim_id IS NULL AND expires_at>clock_timestamp()`,
    [this.config.app,p.device_id,packageKind]);
  }

  async claimKeys(p: Principal, conversation: string, claimId: string, kind?: string, targetDevices?: string[]) {
    if ((kind !== undefined && kind !== packageKind) || (kind === packageKind && !targetDevices)) throw invalid();
    if (targetDevices && (!kind || !targetDevices.length || targetDevices.length > 200 ||
        targetDevices.some(d => !identifier.test(d) || d === p.device_id) || new Set(targetDevices).size !== targetDevices.length)) throw invalid();
    const claim = uuid(claimId);
    const app = this.config.app;
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      if (kind && targetDevices) {
        const state = await loadMlsState(tx, app, p, conversation, this.social);
        if (!state.can_commit || state.epoch < 0) {
          throw fail(403, 'FORBIDDEN', 'Only an authorized MLS committer may claim key packages.');
        }
        const targets = [...targetDevices].sort();
        const roster = new Map(state.roster.map(peer => [peer.device_id, peer]));
        const committed = new Set(state.committed_devices);
        const peers = targets.map(id => {
          const peer = roster.get(id);
          if (!peer || committed.has(id)) throw invalid();
          return peer;
        });
        const fresh = await tx.query(`INSERT INTO im.key_bundle_claims
          (app_id,requester_device_id,claim_id,conversation_id,device_set_version,expires_at,package_kind,target_devices)
          VALUES($1,$2,$3,$4,0,now()+interval '15 minutes',$5,$6) ON CONFLICT DO NOTHING`,
        [app, p.device_id, claim, conversation, kind, targets]);
        if (!fresh.rowCount && !await first(tx, `SELECT 1 FROM im.key_bundle_claims
          WHERE app_id=$1 AND requester_device_id=$2 AND claim_id=$3 AND conversation_id=$4
          AND package_kind=$5 AND target_devices=$6 AND expires_at>clock_timestamp()`, [app, p.device_id, claim, conversation, kind, targets])) {
          throw fail(409, 'DEVICE_SET_STALE', 'Claim a new device set.');
        }
        const packages = await claimPackages(tx, app, p.device_id, claim, targets, !!fresh.rowCount);
        return { device_set_version: '0', bundles: peers.map(row => ({
          device_id: row.device_id, user_id: row.user_id, public_identity: row.public_identity,
          fingerprint: row.fingerprint, protocol_version: 1, packages: [packages.get(row.device_id)!],
        })) };
      }
      const d = await this.direct(tx, p.user_id, conversation);
      await this.social.assertFriends(tx, p.user_id, peer(d, p.user_id));
      if (d.encryption_mode !== 'E2EE') throw invalid();
      const result = await tx.query(`INSERT INTO im.key_bundle_claims(app_id,requester_device_id,claim_id,conversation_id,device_set_version,expires_at,package_kind)
        VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes',$6) ON CONFLICT DO NOTHING`, [app, p.device_id, claim, d.id, d.device_set_version, kind]);
      if (result.rowCount === 0) {
        const row = await required<{ conversation_id: string; device_set_version: string; valid: boolean; package_kind: string | null }>(tx,
          `SELECT conversation_id,device_set_version,package_kind,expires_at>now() AS valid FROM im.key_bundle_claims
          WHERE app_id=$1 AND requester_device_id=$2 AND claim_id=$3`, [app, p.device_id, claim]);
        if (row.conversation_id !== d.id || row.device_set_version !== d.device_set_version || row.package_kind !== (kind ?? null) || !row.valid) {
          throw fail(409, 'DEVICE_SET_STALE', 'Claim a new device set.');
        }
      }
      const keys = await this.keys(tx, d, p);
      if (keys.length > 64) throw fail(409, 'STATE_CONFLICT', 'Too many recipient devices.');
      const bundles = keys.map(({ user_id: _user, ...key }) => ({ ...publicKey(key), packages: [] }));
      return { device_set_version: d.device_set_version, bundles };
    });
  }

  async getKey(p: Principal, device: string) {
    const key = await required<PublicKey>(this.db.pool, 'SELECT ' + keyColumns + keyTables + `
      WHERE d.app_id=$1 AND d.id=$2 AND d.status='ACTIVE' AND k.protocol_version=1
      AND (d.user_id=$3 OR EXISTS (SELECT 1 FROM im.friendships f WHERE f.app_id=$1
      AND f.user_low_id=LEAST(d.user_id,$3) AND f.user_high_id=GREATEST(d.user_id,$3)))
      AND NOT EXISTS (SELECT 1 FROM im.user_blocks b WHERE b.app_id=$1 AND
      ((b.actor_user_id=$3 AND b.target_user_id=d.user_id) OR (b.actor_user_id=d.user_id AND b.target_user_id=$3)))`,
    [this.config.app, device, p.user_id]);
    return publicKey(key);
  }

  async send(p: Principal, req: SendMessage): Promise<{ created: boolean; value: Ack }> {
    if (req.encryption_mode === 'E2EE' && this.config.production) throw fail(400, 'PROTOCOL_UNSUPPORTED', 'Fixture envelopes are disabled in production.');
    const direct = req.encryption_mode === 'E2EE' ? canonicalDirect(req) : undefined;
    const cloud = req.encryption_mode === 'CLOUD' ? canonicalCloud(req, this.cloudKey) : undefined;
    const canonical = direct ?? cloud;
    if (!canonical) throw invalid();
    const { clientId, fingerprint } = canonical;
    const app = this.config.app;
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const d = await conversationAccess(tx, app, p, req.conversation_id);
      const original = await first<Omit<Ack, 'client_message_id'> & { request_fingerprint: Buffer }>(tx, `
        SELECT id AS message_id,conversation_id,seq,committed_at,request_fingerprint FROM im.messages
        WHERE app_id=$1 AND sender_device_id=$2 AND client_message_id=$3`, [app, p.device_id, clientId]);
      if (original) {
        const { request_fingerprint, ...ack } = original;
        if (!request_fingerprint.equals(fingerprint)) throw fail(409, 'IDEMPOTENCY_CONFLICT', 'Message identifier already used.');
        return { created: false, value: { ...ack, client_message_id: clientId } };
      }
      if (d.crypto_protocol) throw fail(409, 'PROTOCOL_UNSUPPORTED', 'Use the MLS message endpoint.');
      if (req.attachment_ids.length > 9) throw invalid();
      if (cloud) validateAlbum(cloud.cloudContent, req.attachment_ids);
      if (d.kind === 'DIRECT') await this.social.assertFriends(tx, p.user_id, counterpart(d, p.user_id));
      else assertRoomPublisher(d);
      if (d.encryption_mode !== req.encryption_mode) throw fail(409, 'STATE_CONFLICT', 'Message mode differs from the conversation mode.');
      if (req.topic_id) await required(tx, 'SELECT id FROM im.room_topics WHERE app_id=$1 AND group_id=$2 AND id=$3', [app, d.group_id, req.topic_id]);
      if (req.reply_message_id) {
        const target = await loadMessage(tx, app, p, req.reply_message_id);
        if (!target || target.recalled_at || d.kind !== 'GROUP') throw missing();
        if (target.conversation_id !== d.id) {
          const discussion = await this.discussionRoom(tx, p, target.conversation_id);
          if (discussion.id !== d.id || req.topic_id) throw missing();
        } else if ((target.topic_id ?? undefined) !== req.topic_id) throw missing();
      }
      if (d.kind === 'GROUP' && d.role === 'MEMBER' && d.slow_seconds) {
        const latest = await first<{ remaining: number }>(tx, `SELECT ceil(extract(epoch FROM committed_at+$4*interval '1 second'-now()))::int AS remaining
          FROM im.messages WHERE app_id=$1 AND conversation_id=$2 AND sender_user_id=$3
            AND committed_at>now()-$4*interval '1 second' ORDER BY seq DESC LIMIT 1`, [app, d.id, p.user_id, d.slow_seconds]);
        if (latest) throw new ApiError(429, 'RATE_LIMITED', 'Slow mode is active.', latest.remaining);
      }
      if (direct) {
        if (direct.version !== BigInt(d.device_set_version)) throw fail(409, 'DEVICE_SET_STALE', 'Refresh the device set.');
        const expected = await this.keys(tx, d, p);
        const ownEnvelope = direct.recipients.has(p.device_id);
        if (expected.length > 64 || expected.length !== direct.recipients.size - Number(ownEnvelope)
          || expected.some(k => !direct.recipients.has(k.device_id))) {
          throw fail(409, 'DEVICE_SET_STALE', 'Envelope recipients differ from the device set.');
        }
      }
      const id = newId('msg');
      const contents = cloud ? sealText(cloud.key, cloud.cloudContent, id) : null;
      const { last_seq: seq } = await required<{ last_seq: string }>(tx,
        'UPDATE im.conversations SET last_seq=last_seq+1 WHERE app_id=$1 AND id=$2 RETURNING last_seq', [app, d.id]);
      const { committed_at } = await required<{ committed_at: Date }>(tx, `
        INSERT INTO im.messages(app_id,id,conversation_id,seq,sender_user_id,sender_device_id,
        client_message_id,request_fingerprint,protocol_version,device_set_version,encryption_mode,cloud_content,reply_message_id,topic_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING committed_at`,
      [app, id, d.id, seq, p.user_id, p.device_id, clientId, fingerprint, req.protocol_version, direct?.version ?? null, d.encryption_mode, contents, req.reply_message_id ?? null, req.topic_id ?? null]);
      for (const envelope of req.envelopes) {
        await tx.query('INSERT INTO im.message_envelopes(app_id,message_id,recipient_device_id,ciphertext) VALUES($1,$2,$3,$4)',
          [app, id, envelope.recipient_device_id, envelope.ciphertext]);
      }
      await bindMessageMedia(tx, app, p, d.id, d.kind, clientId, id, req.attachment_ids);
      await this.sync.emit(tx, 'message.receive', id, {}, ...await roomRecipients(tx, app, d));
      return { created: true, value: { client_message_id: clientId, message_id: id, conversation_id: d.id, seq, committed_at } };
    });
  }

  async history(p: Principal, id: string, query: URLSearchParams) {
    const q = this.db.pool;
    const app = this.config.app;
    const room = await conversationAccess(q, app, p, id);
    const limit = pageLimit(query);
    const before = query.get('before_seq');
    const topic = query.get('topic_id');
    const reply = query.get('reply_to');
    if (topic) await required(q, 'SELECT id FROM im.room_topics WHERE app_id=$1 AND group_id=$2 AND id=$3', [app, room.group_id, topic]);
    if (reply && (await this.discussion(p, reply)).id !== id) throw missing();
    const items = await messageHistory(q, app, p, id, before ? counter(before) : null, limit + 1, this.cloudKey, topic, reply);
    return { items: items.slice(0, limit), next_before_seq: items.length > limit ? items[limit - 1].seq : null };
  }

  async forwardMedia(p: Principal, source: string, destination: string, clientId: string) {
    const request = uuid(clientId);
    if (!identifier.test(source) || !identifier.test(destination)) throw invalid();
    return this.db.mutate(async q => {
      await this.identity.sessionPrincipal(q, p.session_id);
      const target = await conversationAccess(q, this.config.app, p, destination);
      if (target.kind === 'DIRECT') await this.social.assertFriends(q, p.user_id, counterpart(target, p.user_id));
      else assertRoomPublisher(target);
      return prepareForward(q, this.config.app, p, source, target, request);
    });
  }

  private async discussionRoom(q: Queryable, p: Principal, channel: string) {
    const app = this.config.app;
    const room = await required<{ conversation_id: string; name: string }>(q, `SELECT discussion.id AS conversation_id,g.name
      FROM im.conversations c JOIN im.groups ch ON ch.app_id=c.app_id AND ch.id=c.group_id
      JOIN im.conversations discussion ON discussion.app_id=ch.app_id AND discussion.group_id=ch.discussion_group_id
      JOIN im.groups g ON g.app_id=discussion.app_id AND g.id=discussion.group_id
      WHERE c.app_id=$1 AND c.id=$2 AND c.kind='CHANNEL'`, [app, channel]);
    const access = await conversationAccess(q, app, p, room.conversation_id);
    return { ...access, name: room.name, can_send: !access.publishing_paused && (access.role !== 'MEMBER' || access.members_can_send === true) };
  }

  async discussion(p: Principal, id: string) {
    const q = this.db.pool;
    const message = await loadMessage(q, this.config.app, p, id);
    if (!message || message.recalled_at) throw missing();
    const room = await this.discussionRoom(q, p, message.conversation_id);
    const { id: conversation_id, group_id, name, role, can_send } = room;
    return { id: conversation_id, conversation_id, group_id, name, role, can_send, type: 'GROUP', encryption_mode: 'CLOUD' };
  }

  async get(p: Principal, id: string) {
    const message = await loadMessage(this.db.pool, this.config.app, p, id, false, { key: this.cloudKey });
    if (!message) throw missing();
    return message;
  }

  async recall(p: Principal, id: string) {
    const app = this.config.app;
    const recalled_at = await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const m = await loadMessage(tx, app, p, id);
      if (!m) throw missing();
      const d = await conversationAccess(tx, app, p, m.conversation_id);
      const manager = d.role === 'OWNER' || d.role === 'ADMIN';
      if (!m.is_own && !manager) throw missing();
      if (m.recalled_at) return m.recalled_at;
      if (!manager && Date.now() - m.committed_at.getTime() > 120000) throw fail(409, 'RECALL_WINDOW_EXPIRED', 'Recall window expired.');
      const { recalled_at } = await required<{ recalled_at: Date }>(tx,
        'UPDATE im.messages SET recalled_at=now(),cloud_content=NULL,group_ciphertext=NULL WHERE app_id=$1 AND id=$2 RETURNING recalled_at', [app, id]);
      await tx.query('DELETE FROM im.message_envelopes WHERE app_id=$1 AND message_id=$2', [app, id]);
      if (d.group_id) await tx.query('UPDATE im.groups SET pinned_message_id=NULL WHERE app_id=$1 AND id=$2 AND pinned_message_id=$3', [app, d.group_id, id]);
      await this.sync.emit(tx, 'message.recall', id, { message_id: id, conversation_id: m.conversation_id, seq: m.seq, recalled_at },
        ...await roomRecipients(tx, app, d));
      return recalled_at;
    });
    return { message_id: id, recalled_at };
  }

  editPost(p: Principal, id: string, content: string) {
    if (!content.trim() || Buffer.byteLength(content) > 64 * 1024) throw invalid();
    const app = this.config.app;
    const key = this.cloudKey;
    if (!key) throw fail(503, 'CLOUD_KEY_UNAVAILABLE', 'Cloud message storage is unavailable.');
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const m = await loadMessage(tx, app, p, id);
      if (!m || m.recalled_at || m.attachment_ids?.length) throw missing();
      const d = await conversationAccess(tx, app, p, m.conversation_id);
      if (d.kind !== 'CHANNEL' || d.crypto_protocol) throw missing();
      assertRoomPublisher(d);
      await tx.query('UPDATE im.messages SET cloud_content=$3,edited_at=now() WHERE app_id=$1 AND id=$2', [app, id, sealText(key, content, id)]);
      await this.sync.emit(tx, 'message.edited', id, { editor_user_id: p.user_id }, ...await roomRecipients(tx, app, d));
      return { message_id: id };
    });
  }

  async remove(p: Principal, id: string) {
    const app = this.config.app;
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const deletion = await first(tx, 'SELECT 1 FROM im.message_view_deletions WHERE app_id=$1 AND message_id=$2 AND user_id=$3',
        [app, id, p.user_id]);
      if (deletion) return;
      const m = await loadMessage(tx, app, p, id);
      if (!m) throw missing();
      await tx.query('INSERT INTO im.message_view_deletions(app_id,message_id,user_id) VALUES($1,$2,$3)', [app, id, p.user_id]);
      await this.sync.emit(tx, 'message.view_deleted', id, { message_id: id, conversation_id: m.conversation_id, seq: m.seq }, p.user_id);
    });
  }

  async markRead(p: Principal, id: string, sequence: string) {
    const read = counter(sequence);
    const app = this.config.app;
    const read_through_seq = await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const d = await conversationAccess(tx, app, p, id);
      if (read > BigInt(d.last_seq)) throw invalid();
      const existing = await required<{ read_through_seq: string }>(tx, `
        SELECT read_through_seq FROM im.conversation_user_state WHERE app_id=$1 AND conversation_id=$2 AND user_id=$3`, [app, id, p.user_id]);
      if (read <= BigInt(existing.read_through_seq)) return existing.read_through_seq;
      const { read_through_seq } = await required<{ read_through_seq: string }>(tx, `
        UPDATE im.conversation_user_state SET read_through_seq=$4 WHERE app_id=$1 AND conversation_id=$2 AND user_id=$3 RETURNING read_through_seq`,
      [app, id, p.user_id, read]);
      await this.sync.emit(tx, 'message.read', id, { conversation_id: id, read_through_seq, reader_user_id: p.user_id },
        ...(d.kind === 'DIRECT' ? [d.user_low_id, d.user_high_id] : [p.user_id]));
      return read_through_seq;
    });
    return { conversation_id: id, read_through_seq };
  }

  async deliver(p: Principal, id: string) {
    const app = this.config.app;
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const m = await loadMessage(tx, app, p, id);
      if (!m) throw missing();
      const room = await conversationAccess(tx, app, p, m.conversation_id);
      if (room.kind === 'CHANNEL' || m.content_state !== 'AVAILABLE' || m.is_own) throw fail(403, 'FORBIDDEN', 'Delivery unavailable.');
      const { pending } = await required<{ pending: boolean }>(tx,
        `SELECT NOT EXISTS(SELECT 1 FROM im.message_receipts mr
        JOIN im.user_devices d ON d.app_id=mr.app_id AND d.id=mr.device_id
        WHERE mr.app_id=$1 AND mr.message_id=$2 AND d.user_id=$3) AS pending`, [app, id, p.user_id]);
      const receipt = await first<{ delivered_at: Date }>(tx, `INSERT INTO im.message_receipts(app_id,message_id,device_id) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING delivered_at`, [app, id, p.device_id]);
      if (pending && receipt) {
        await this.sync.emit(tx, 'message.delivered', id, { message_id: id, user_id: p.user_id, delivered_at: receipt.delivered_at }, m.sender_user_id);
      }
    });
  }
}

@Module({ imports: [IdentityModule, SocialModule, SyncModule], providers: [Messages], exports: [Messages] })
export class MessagesModule {}

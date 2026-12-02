import { Injectable, Module } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { verifyDeviceSignature } from './device-proof.js';
import {
  Database, FixtureConfig, counter, fail, first, identifier, invalid, newId, pageLimit, required, uuid,
  type Principal, type Queryable
} from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { array, bytes, fields, optional, string } from './input.js';
import { loadMlsState } from './mls-state.js';
import { conversationList } from './projections.js';
import { Social, SocialModule } from './social.js';
import { Sync, SyncModule } from './sync.js';

function epoch(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < -1 || value >= 2147483647) throw invalid();
  return value;
}
export const commitInput = fields({
  request_id: string, previous_epoch: epoch, roster_version: string,
  device_ids: array(string), commit: bytes, welcome: optional(bytes), welcome_device_ids: array(string), signature: bytes
});
export const mlsMessageInput = fields({ request_id: string, epoch, ciphertext: bytes, attachment_ids: array(string) });
type State = Awaited<ReturnType<typeof loadMlsState>>;
type Response = { position: string; epoch: number; message_id?: string; seq?: string };
const stale = () => fail(409, 'MLS_STATE_CHANGED', 'Refresh MLS membership and epoch.');
const forbidden = () => fail(403, 'FORBIDDEN', 'This device cannot perform the MLS operation.');
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest();
const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === a.length && b.every(id => a.includes(id));

// RFC 9420 carries the group ID and epoch in both PublicMessage and
// PrivateMessage. The application never needs a decryption key to route them.
function checkFrame(frame: Buffer, group: string, epoch: number, application: boolean) {
  if (frame.length < 15 || frame.readUInt16BE(0) !== 1) throw invalid();
  const format = frame.readUInt16BE(2);
  if (format !== 2 && (application || format !== 1)) throw invalid();
  const prefix = frame[4] >>> 6;
  if (prefix > 2) throw invalid();
  const width = 1 << prefix;
  const size = frame.readUIntBE(4, width) - prefix * (2 ** (width * 8 - 2));
  const start = 4 + width;
  const epochOffset = start + size;
  if (size !== Buffer.byteLength(group) || (width === 2 && size < 64) || (width === 4 && size < 16384) ||
    frame.length <= epochOffset + 9 || !frame.subarray(start, epochOffset).equals(Buffer.from(group)) ||
    frame.readBigUInt64BE(epochOffset) !== BigInt(epoch) ||
    (format === 2 && frame[epochOffset + 8] !== (application ? 1 : 3))) throw invalid();
}

@Injectable()
export class MlsRelay {
  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly identity: Identity,
    private readonly social: Social, private readonly sync: Sync) { }

  private get app() { return this.config.app; }

  private run<T>(p: Principal, id: string, action: (q: Queryable, state: State) => Promise<T>) {
    return this.db.mutate(async q => {
      await this.identity.sessionPrincipal(q, p.session_id);
      return action(q, await loadMlsState(q, this.app, p, id, this.social));
    });
  }

  state(p: Principal, id: string) {
    return this.run(p, id, async (_q, s) => ({
      roster: s.roster, roster_version: s.roster_version, can_commit: s.can_commit, committed_devices: s.committed_devices,
      committed_version: s.committed_version, epoch: s.epoch, bootstrap_device_id: s.bootstrap_device_id,
      kind: s.kind, members_can_send: s.members_can_send, role: s.role, last_position: s.last_position,
    }));
  }

  private async prior(q: Queryable, id: string, p: Principal, request: string, fingerprint: Buffer) {
    const event = await first<Response & { request_digest: Buffer }>(q, `SELECT e.position,e.epoch,e.request_digest,m.id AS message_id,m.seq
      FROM im.mls_events e LEFT JOIN im.messages m ON m.app_id=e.app_id AND m.id=e.message_id
      WHERE e.app_id=$1 AND e.conversation_id=$2 AND e.sender_device_id=$3 AND e.request_id=$4`,
      [this.app, id, p.device_id, uuid(request)]);
    if (!event) return;
    if (!event.request_digest.equals(fingerprint)) throw fail(409, 'IDEMPOTENCY_CONFLICT', 'MLS request ID already used.');
    return { position: event.position, epoch: event.epoch, ...(event.message_id && { message_id: event.message_id, seq: event.seq }) };
  }

  commit(p: Principal, id: string, req: ReturnType<typeof commitInput>) {
    return this.run(p, id, async (q, s) => {
      const hash = digest(JSON.stringify(['COMMIT', req]));
      const previous = await this.prior(q, id, p, req.request_id, hash);
      if (previous) return previous;
      if (req.previous_epoch !== s.epoch || req.roster_version !== s.roster_version) throw stale();
      if (!s.can_commit) throw forbidden();
      const initial = s.epoch === -1;
      const roster = initial ? s.roster.filter(m => m.device_id === p.device_id) : s.roster;
      const devices = roster.map(m => m.device_id);
      const added = devices.filter(d => d !== p.device_id && !s.committed_devices.includes(d));
      if (!sameSet(req.device_ids, devices) || !sameSet(req.welcome_device_ids, added) ||
        Boolean(req.welcome?.length) !== Boolean(added.length) || Boolean(req.commit.length) === initial) throw stale();
      if (!initial) checkFrame(req.commit, this.db.instanceId + '/' + id, s.epoch, false);
      const actor = s.roster.find(m => m.device_id === p.device_id)!;
      const context = JSON.stringify(['blackhole-mls-commit-v1', this.db.instanceId, id, req.request_id, s.epoch, s.roster_version,
        roster.map(m => [m.user_id, m.device_id, m.fingerprint, m.role]), s.members_can_send, s.kind, digest(req.commit).toString('hex')]);
      const signer = Buffer.from(actor.public_identity, 'base64');
      if (!verifyDeviceSignature(signer, Buffer.from(context), req.signature)) throw forbidden();
      const nextEpoch = s.epoch + 1;
      const { mls_position: position } = await required<{ mls_position: string }>(q,
        'UPDATE im.conversations SET mls_position=mls_position+1 WHERE app_id=$1 AND id=$2 RETURNING mls_position', [this.app, id]);
      await q.query(`INSERT INTO im.mls_epochs(app_id,conversation_id,epoch,roster_version,roster,device_ids,members_can_send)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [this.app, id, nextEpoch, s.roster_version, JSON.stringify(roster), devices, s.members_can_send]);
      await q.query(`INSERT INTO im.mls_events(app_id,conversation_id,position,epoch,request_id,request_digest,sender_user_id,
        sender_device_id,kind,commit_bytes,welcome,welcome_device_ids,signature) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'COMMIT',$9,$10,$11,$12)`,
        [this.app, id, position, nextEpoch, req.request_id, hash, p.user_id, p.device_id, req.commit, req.welcome, added, req.signature]);
      if (s.group_id && devices.length === s.roster.length) {
        const users = [...new Set(roster.map(m => m.user_id))];
        const joined = await q.query<{ user_id: string }>(`UPDATE im.group_members SET state='ACTIVE',reservation_expires_at=NULL,mls_from_position=$4
          WHERE app_id=$1 AND group_id=$2 AND state='JOIN_PENDING' AND user_id=ANY($3::text[]) RETURNING user_id`, [this.app, s.group_id, users, position]);
        for (const member of joined.rows) {
          await q.query(`INSERT INTO im.conversation_members(app_id,conversation_id,user_id,from_seq)
            SELECT app_id,id,$3,last_seq+1 FROM im.conversations WHERE app_id=$1 AND id=$2`, [this.app, id, member.user_id]);
          await q.query(`INSERT INTO im.conversation_user_state(app_id,conversation_id,user_id)
            VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [this.app, id, member.user_id]);
        }
        await q.query(`UPDATE im.groups SET membership_version=target_membership_version,group_epoch=$3,crypto_state='READY'
          WHERE app_id=$1 AND id=$2`, [this.app, s.group_id, nextEpoch + 1]);
      }
      for (const user of [...new Set(roster.map(m => m.user_id))]) {
        const [conversation] = await conversationList(q, this.app, user, '', 1, id);
        if (conversation) await this.sync.emit(q, 'conversation.updated', id, { conversation_id: id, visible: true, conversation }, user);
      }
      return { position, epoch: nextEpoch };
    });
  }

  message(p: Principal, id: string, req: ReturnType<typeof mlsMessageInput>) {
    return this.run(p, id, async (q, s) => {
      const hash = digest(JSON.stringify(['MESSAGE', req]));
      const previous = await this.prior(q, id, p, req.request_id, hash);
      if (previous) return previous;
      if (s.epoch < 0 || req.epoch !== s.epoch || s.roster_version !== s.committed_version ||
        !sameSet(s.committed_devices, s.roster.map(m => m.device_id))) throw stale();
      if (s.kind === 'DIRECT' && !s.roster.some(m => m.user_id !== p.user_id)) throw stale();
      if (s.kind !== 'DIRECT' && s.role === 'MEMBER' && (s.kind === 'CHANNEL' || !s.members_can_send)) throw forbidden();
      checkFrame(req.ciphertext, this.db.instanceId + '/' + id, s.epoch, true);
      if (req.attachment_ids.length > 10 || req.attachment_ids.some(a => !identifier.test(a))) throw invalid();
      const msg = newId('msg');
      const { last_seq: seq, mls_position: position } = await required<{ last_seq: string; mls_position: string }>(q,
        'UPDATE im.conversations SET mls_position=mls_position+1,last_seq=last_seq+1 WHERE app_id=$1 AND id=$2 RETURNING mls_position,last_seq', [this.app, id]);
      await q.query(`INSERT INTO im.messages(app_id,id,conversation_id,seq,sender_user_id,sender_device_id,client_message_id,request_fingerprint,
        protocol_version,encryption_mode,group_epoch,membership_version,group_ciphertext) VALUES($1,$2,$3,$4,$5,$6,$7,$8,2,'E2EE',$9,0,$10)`,
        [this.app, msg, id, seq, p.user_id, p.device_id, req.request_id, hash, s.epoch + 1, req.ciphertext]);
      await q.query(`INSERT INTO im.mls_events(app_id,conversation_id,position,epoch,request_id,request_digest,sender_user_id,sender_device_id,kind,message_id,attachment_ids)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'MESSAGE',$9,$10)`, [this.app, id, position, s.epoch, req.request_id, hash, p.user_id, p.device_id, msg, req.attachment_ids]);
      if (req.attachment_ids.length) {
        const bound = await q.query(`UPDATE im.message_attachments SET message_id=$5 WHERE app_id=$1 AND conversation_id=$2 AND uploader_device_id=$3
          AND id=ANY($4::text[]) AND state='READY' AND object_version_id IS NOT NULL AND (storage_revision IS NOT NULL OR object_version_id=id)
          AND message_id IS NULL AND expires_at>now()`, [this.app, id, p.device_id, req.attachment_ids, msg]);
        if (bound.rowCount !== req.attachment_ids.length) throw fail(409, 'ATTACHMENT_NOT_READY', 'Attachment unavailable.');
      }
      await this.sync.emit(q, 'message.receive', msg, {}, ...new Set(s.roster.map(m => m.user_id)));
      return { position, epoch: s.epoch, message_id: msg, seq };
    });
  }

  updates(p: Principal, id: string, query: URLSearchParams) {
    const after = counter(query.get('after') ?? '0');
    const limit = pageLimit(query);
    return this.run(p, id, async (q, s) => {
      if (s.membership_state !== 'ACTIVE') return { items: [], has_more: false };
      const { rows } = await q.query(`SELECT e.position,e.epoch,e.kind,e.request_id,e.sender_device_id,e.sender_user_id,
        e.commit_bytes,e.signature,CASE WHEN $3=ANY(e.welcome_device_ids) THEN e.welcome END AS welcome,
        CASE WHEN e.kind='COMMIT' THEN k.roster END AS roster,CASE WHEN e.kind='COMMIT' THEN k.device_ids END AS device_ids,
        k.roster_version,k.members_can_send,m.id AS message_id,m.seq,m.committed_at,m.group_ciphertext AS ciphertext,
        e.attachment_ids
        FROM im.mls_events e JOIN im.mls_epochs k USING(app_id,conversation_id,epoch)
        LEFT JOIN im.messages m ON m.app_id=e.app_id AND m.id=e.message_id
        WHERE e.app_id=$1 AND e.conversation_id=$2 AND $3=ANY(k.device_ids) AND e.position>$4 AND e.position>=$5
        AND m.recalled_at IS NULL AND NOT EXISTS(SELECT 1 FROM im.message_view_deletions v WHERE v.app_id=e.app_id AND v.message_id=m.id AND v.user_id=$7)
        ORDER BY e.position LIMIT $6`, [this.app, id, p.device_id, after, s.minimum_position, limit + 1, p.user_id]);
      const items = rows.slice(0, limit).map(({ commit_bytes, signature, welcome, ciphertext, ...event }) => ({
        ...event, room_kind: s.kind, commit: commit_bytes?.toString('base64'), signature: signature?.toString('base64'),
        welcome: welcome?.toString('base64'), ciphertext: ciphertext?.toString('base64'),
      }));
      return { items, has_more: rows.length > limit };
    });
  }
}

@Module({ imports: [IdentityModule, SocialModule, SyncModule], providers: [MlsRelay], exports: [MlsRelay] })
export class MlsRelayModule { }

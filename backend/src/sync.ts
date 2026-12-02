import { Injectable, Module } from '@nestjs/common';
import { Database, FixtureConfig, Tokens, fail, first, newId, required, type Principal, type Queryable } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { outboxChannel } from './outbox.js';
import { conversationList, loadMessage } from './projections.js';
import { cloudMessageKey } from './sealed-text.js';

type SyncClaim = { App: string; Device: string; Position: bigint };
type SnapshotClaim = { App: string; Device: string; ID: string; After: bigint };
export type StreamEvent = { event_id: string; event: string; occurred_at: Date; data: unknown };

@Injectable()
export class Sync {
  private readonly cloudKey: Buffer | undefined;
  constructor(
    private readonly db: Database, private readonly config: FixtureConfig, private readonly tokens: Tokens,
    private readonly identity: Identity,
  ) { this.cloudKey = cloudMessageKey(config); }

  async emit(tx: Queryable, kind: string, target: string, payload: object, ...users: string[]) {
    const app = this.config.app;
    const id = newId('evt');
    await tx.query('INSERT INTO im.message_events(app_id,event_id,event_type,target_id,metadata) VALUES($1,$2,$3,$4,$5)',
      [app, id, kind, target, payload]);
    for (const user of [...new Set(users)].sort()) {
      const { last_position } = await required<{ last_position: string }>(tx,
        'UPDATE im.sync_streams SET last_position=last_position+1 WHERE app_id=$1 AND user_id=$2 RETURNING last_position', [app, user]);
      await tx.query('INSERT INTO im.sync_stream_items(app_id,user_id,position,event_id) VALUES($1,$2,$3,$4)', [app, user, last_position, id]);
    }
    await tx.query('INSERT INTO im.outbox_events(app_id,event_id) VALUES($1,$2)', [app, id]);
    if (kind === 'message.receive' && this.config.production) {
      await tx.query(`INSERT INTO im.notification_deliveries(app_id,event_id,device_id,registration_version,expires_at)
        SELECT r.app_id,$2,r.device_id,r.version,now()+interval '10 minutes'
        FROM im.device_push_registrations r JOIN im.user_devices d ON d.app_id=r.app_id AND d.id=r.device_id
        JOIN im.messages m ON m.app_id=r.app_id AND m.id=$3
        JOIN im.conversation_user_state u ON u.app_id=m.app_id AND u.conversation_id=m.conversation_id AND u.user_id=d.user_id
        WHERE r.app_id=$1 AND r.disabled_at IS NULL AND d.status='ACTIVE' AND d.user_id=ANY($4::text[])
          AND d.user_id<>m.sender_user_id AND NOT u.muted AND r.provider IN ('APNS','FCM')
        ON CONFLICT DO NOTHING`, [app, id, target, users]);
    }
    await tx.query("SELECT pg_notify($1,'ready')", [outboxChannel(app)]);
  }

  async items(p: Principal, after: bigint, limit: number) {
    const app = this.config.app;
    const q = this.db.pool;
    const { rows } = await q.query<StreamEvent & { position: string; target_id: string }>(`
      SELECT i.position,e.event_id,e.event_type AS event,e.occurred_at,e.target_id,e.metadata AS data FROM im.sync_stream_items i
      JOIN im.message_events e ON e.app_id=i.app_id AND e.event_id=i.event_id WHERE i.app_id=$1 AND i.user_id=$2
      AND i.position>$3 ORDER BY i.position LIMIT $4`, [app, p.user_id, after, limit + 1]);
    // Read the floor after scanning so a concurrent prune cannot silently skip events.
    const { min_resume_position } = await required<{ min_resume_position: string }>(q,
      'SELECT min_resume_position FROM im.sync_streams WHERE app_id=$1 AND user_id=$2', [app, p.user_id]);
    if (after < BigInt(min_resume_position)) throw fail(410, 'CURSOR_EXPIRED', 'Fetch a new snapshot.');
    const items: StreamEvent[] = [];
    for (const { position, target_id, ...event } of rows.slice(0, limit)) {
      after = BigInt(position);
      if (event.event === 'call.updated' && !await first(q, `SELECT 1 FROM im.calls call JOIN im.conversations c
        ON c.app_id=call.app_id AND c.id=call.conversation_id WHERE call.app_id=$1 AND call.id=$2
        AND (c.kind='DIRECT' OR EXISTS (SELECT 1 FROM im.group_members m JOIN im.groups g ON g.app_id=m.app_id AND g.id=m.group_id AND NOT g.banned
          WHERE m.app_id=c.app_id AND m.group_id=c.group_id AND m.user_id=$3 AND m.state='ACTIVE'))`, [app, target_id, p.user_id])) {
        // The missed event still advances the cursor. A room removal also revokes media admission.
        continue;
      }
      if (event.event === 'message.receive' || event.event === 'message.edited') {
        const message = await loadMessage(q, app, p, target_id, false, { key: this.cloudKey, omitBanned: true });
        if (!message) continue;
        event.data = message;
      }
      if (event.event === 'group.updated') {
        const data = event.data as { visible: boolean };
        const flags = data.visible && await first(q, `SELECT g.banned,g.publishing_paused,g.media_allow_download,g.media_share_targets FROM im.group_members m
          JOIN im.groups g ON g.app_id=m.app_id AND g.id=m.group_id
          WHERE m.app_id=$1 AND m.group_id=$2 AND m.user_id=$3 AND m.state='ACTIVE'`, [app, target_id, p.user_id]);
        if (data.visible && !flags) continue;
        event.data = { ...data, ...flags, version: position };
      }
      if (event.event === 'conversation.updated') {
        const data = event.data as { visible: boolean; conversation?: { group_id?: string } };
        if (data.visible && data.conversation?.group_id) {
          const [current] = await conversationList(q, app, p.user_id, '', 1, target_id);
          if (!current) continue;
          data.conversation = current;
        }
        event.data = { ...data, version: position };
      }
      items.push(event);
    }
    return { items, position: after, has_more: rows.length > limit };
  }

  async position(q: Queryable, p: Principal) {
    const { last_position } = await required<{ last_position: string }>(q,
      'SELECT last_position FROM im.sync_streams WHERE app_id=$1 AND user_id=$2', [this.config.app, p.user_id]);
    return BigInt(last_position);
  }

  private cursor(p: Principal, position: bigint) {
    return this.tokens.seal('sync', { App: this.config.app, Device: p.device_id, Position: position });
  }

  async events(p: Principal, token: string, limit: number) {
    const app = this.config.app;
    const expired = () => fail(410, 'CURSOR_EXPIRED', 'Fetch a new snapshot.');
    const pass = this.tokens.unseal<SyncClaim>('sync', token);
    if (!pass || pass.App !== app || pass.Device !== p.device_id || typeof pass.Position !== 'bigint' || pass.Position < 0n) throw expired();
    const { items, position, has_more } = await this.items(p, pass.Position, limit);
    return { items, next_cursor: this.cursor(p, position), has_more };
  }

  async snapshot(p: Principal, token: string, limit: number) {
    const app = this.config.app;
    const expired = () => fail(410, 'SNAPSHOT_EXPIRED', 'Fetch a new snapshot.');
    const pass = token ? this.tokens.unseal<SnapshotClaim>('snapshot', token)
      : { App: app, Device: p.device_id, ID: newId('snapshot'), After: 0n };
    if (!pass || pass.App !== app || pass.Device !== p.device_id || typeof pass.After !== 'bigint' || pass.After < 0n) throw expired();
    const { watermark, rows } = await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      let watermark: bigint;
      if (!token) {
        watermark = await this.position(tx, p);
        await this.createSnapshot(tx, p, pass.ID, watermark);
      } else {
        const row = await first<{ watermark: string }>(tx,
          'SELECT watermark FROM im.sync_snapshots WHERE app_id=$1 AND id=$2 AND device_id=$3 AND expires_at>now()',
          [app, pass.ID, p.device_id]);
        if (!row) throw expired();
        watermark = BigInt(row.watermark);
      }
      const { rows } = await tx.query<{ item: unknown; ordinal: string }>(
        `SELECT item,ordinal FROM im.sync_snapshot_items WHERE app_id=$1 AND snapshot_id=$2 AND ordinal>$3
        AND (item->>'type'<>'CONVERSATION' OR item->'data'->>'group_id' IS NULL OR EXISTS (
          SELECT 1 FROM im.group_members m WHERE m.app_id=$1 AND m.group_id=(item->'data'->>'group_id')
          AND m.user_id=$5 AND m.state='ACTIVE'
        )) ORDER BY ordinal LIMIT $4`, [app, pass.ID, pass.After, limit + 1, p.user_id]);
      return { watermark, rows };
    });
    return {
      items: rows.slice(0, limit).map(row => row.item), sync_cursor: this.cursor(p, watermark),
      next_page_token: rows.length > limit ? this.tokens.seal('snapshot', { ...pass, After: BigInt(rows[limit - 1].ordinal) }) : null,
    };
  }

  private async createSnapshot(tx: Queryable, p: Principal, id: string, watermark: bigint) {
    const app = this.config.app;
    await tx.query('DELETE FROM im.sync_snapshots WHERE app_id=$1 AND device_id=$2 AND expires_at<=now()', [app, p.device_id]);
    await tx.query(`INSERT INTO im.sync_snapshots(app_id,id,device_id,user_id,watermark,expires_at)
      VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')`, [app, id, p.device_id, p.user_id, watermark]);
    const batchSize = 200;
    let after = '';
    let offset = 0;
    while (true) {
      const conversations = await conversationList(tx, app, p.user_id, after, batchSize);
      if (!conversations.length) break;
      const items = conversations.map(data => ({ type: 'CONVERSATION', data }));
      await tx.query(`INSERT INTO im.sync_snapshot_items(app_id,snapshot_id,ordinal,item)
        SELECT $1,$2,$3+ordinal,value FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY AS page(value, ordinal)`,
      [app, id, offset, JSON.stringify(items)]);
      offset += conversations.length;
      if (conversations.length < batchSize) break;
      after = conversations[conversations.length - 1].conversation_id;
    }
    await tx.query(`INSERT INTO im.sync_snapshot_items(app_id,snapshot_id,ordinal,item)
      SELECT $1,$2,$4+row_number() OVER (ORDER BY t, resource_id),jsonb_build_object('type',t,'data',resource)
      FROM (
        SELECT 'CONTACT' AS t,u.id AS resource_id,jsonb_build_object('user_id',u.id,'username',u.username,'display_name',u.display_name,'avatar_url',u.avatar_url) AS resource
        FROM im.friendships f JOIN im.users u ON u.app_id=f.app_id AND u.id=CASE WHEN f.user_low_id=$3 THEN f.user_high_id ELSE f.user_low_id END
        WHERE f.app_id=$1 AND $3 IN (f.user_low_id,f.user_high_id)
        UNION ALL SELECT 'BLOCK',target_user_id,jsonb_build_object('user_id',target_user_id) FROM im.user_blocks WHERE app_id=$1 AND actor_user_id=$3
        UNION ALL SELECT 'FRIEND_REQUEST',id,jsonb_build_object('request_id',id,'sender_id',sender_id,'target_user_id',target_user_id,
          'state',CASE WHEN state='PENDING' AND expires_at<=now() THEN 'EXPIRED' ELSE state END,'expires_at',expires_at)
          FROM im.friend_requests WHERE app_id=$1 AND $3 IN (sender_id,target_user_id)
        UNION ALL SELECT 'GROUP_INVITE',i.id,jsonb_build_object('invite_id',i.id,'group_id',i.group_id,'group_name',g.name,
          'state',CASE WHEN i.state='PENDING' AND i.expires_at<=now() THEN 'EXPIRED' ELSE i.state END,'expires_at',i.expires_at)
          FROM im.group_invites i JOIN im.groups g ON g.app_id=i.app_id AND g.id=i.group_id WHERE i.app_id=$1 AND i.invitee_id=$3
        UNION ALL SELECT 'DEVICE',d.id,jsonb_build_object('device_id',d.id,'device_name',d.name,'status',d.status,
          'fingerprint',k.fingerprint,'last_seen_at',d.last_seen_at)
          FROM im.user_devices d LEFT JOIN im.device_public_keys k ON k.app_id=d.app_id AND k.device_id=d.id AND k.protocol_version=1
          WHERE d.app_id=$1 AND d.user_id=$3
      ) AS snapshot_data`, [app, id, p.user_id, offset]);
  }
}

@Module({ imports: [IdentityModule], providers: [Sync], exports: [Sync] })
export class SyncModule {}

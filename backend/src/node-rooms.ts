import { Injectable } from '@nestjs/common';
import { Database, FixtureConfig, identifier, invalid, required, type Queryable } from './core.js';
import { Calls } from './calls.js';
import { Groups } from './groups.js';

type RoomKind = 'CHANNEL' | 'GROUP';
type RoomModeration = { publishing_paused: boolean; banned: boolean };
type NodeRoom = RoomModeration & {
  group_id: string; conversation_id: string; name: string; description: string; public_name: string | null;
  encryption_mode: 'CLOUD' | 'E2EE'; crypto_protocol: string | null;
  owner_id: string; owner_username: string; member_count: number;
};

const roomSelect = `SELECT g.id AS group_id,c.id AS conversation_id,g.name,g.description,
  g.public_name,g.publishing_paused,g.banned,c.crypto_protocol,
  c.encryption_mode,u.id AS owner_id,u.username AS owner_username,
  (SELECT count(*)::int FROM im.group_members m WHERE m.app_id=g.app_id AND m.group_id=g.id AND m.state='ACTIVE') AS member_count
  FROM im.groups g JOIN im.conversations c ON c.app_id=g.app_id AND c.group_id=g.id
  JOIN im.group_members o ON o.app_id=g.app_id AND o.group_id=g.id AND o.role='OWNER' AND o.state='ACTIVE'
  JOIN im.users u ON u.app_id=o.app_id AND u.id=o.user_id WHERE g.app_id=$1 AND c.kind=$2`;

@Injectable()
export class NodeRooms {
  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly groups: Groups,
    private readonly calls: Calls) {}

  async list(kind: RoomKind, search: string, after: string, limit: number) {
    if (search.length > 128 || search.includes('\0') || (after && !identifier.test(after))
        || !Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid();
    const query = search.trim();
    const { rows } = await this.db.pool.query<NodeRoom>(roomSelect + `
      AND g.id>$3 AND ($4='' OR g.id=$4 OR strpos(lower(g.name),lower($4))>0 OR strpos(g.public_name,lower($5))>0)
      ORDER BY g.id LIMIT $6`, [this.config.app, kind, after, query, query.replace(/^@/, ''), limit + 1]);
    const items = rows.slice(0, limit);
    return { items, next_cursor: rows.length > limit ? items[limit - 1].group_id : null };
  }

  private room(q: Queryable, kind: RoomKind, id: string) {
    return required<NodeRoom>(q, roomSelect + ' AND g.id=$3', [this.config.app, kind, id]);
  }

  private audit(q: Queryable, actor: string, action: string, id: string) {
    return q.query(`INSERT INTO im.audit_logs(app_id,actor_subject,action,target_id,result)
      VALUES($1,$2,$3,$4,'SUCCESS')`, [this.config.app, 'service-admin:' + actor, action, id]);
  }

  patch(kind: RoomKind, id: string, changes: Partial<RoomModeration>, actor: string) {
    if (!identifier.test(id) || Object.values(changes).every(value => value === undefined)) throw invalid();
    return this.db.mutate(async q => {
      const current = await this.room(q, kind, id);
      const publishing_paused = changes.publishing_paused ?? current.publishing_paused;
      const banned = changes.banned ?? current.banned;
      if (publishing_paused === current.publishing_paused && banned === current.banned) return current;

      await q.query('UPDATE im.groups SET publishing_paused=$3,banned=$4 WHERE app_id=$1 AND id=$2',
        [this.config.app, id, publishing_paused, banned]);
      if (banned && !current.banned) await this.calls.endConversationCalls(q, current.conversation_id);
      // A resumed snapshot must not reintroduce a pre-moderation room summary.
      await q.query(`DELETE FROM im.sync_snapshots s WHERE s.app_id=$1 AND s.expires_at>now() AND EXISTS (
        SELECT 1 FROM im.sync_snapshot_items i WHERE i.app_id=s.app_id AND i.snapshot_id=s.id
          AND i.item->>'type'='CONVERSATION' AND i.item->'data'->>'group_id'=$2)`, [this.config.app, id]);
      await this.groups.notifyRoomChange(q, id, current.conversation_id);
      await this.audit(q, actor, kind + '_UPDATED', id);
      return { ...current, publishing_paused, banned };
    });
  }
}

import { Injectable } from '@nestjs/common';
import { Database, FixtureConfig, fail, identifier, invalid, required, type Queryable } from './core.js';
import { Groups, roomDescription, roomName } from './groups.js';

type RoomKind = 'CHANNEL' | 'GROUP';
const policyColumn = { CHANNEL: 'publishing_paused', GROUP: 'members_can_send' } as const;
type RoomSettings = {
  name: string; description: string; public_name: string | null; join_approval: boolean;
  members_can_send?: boolean; publishing_paused?: boolean;
};
type NodeRoom = RoomSettings & {
  group_id: string; conversation_id: string; encryption_mode: 'CLOUD' | 'E2EE';
  crypto_protocol?: 'MLS_1' | null;
  owner_id: string; owner_username: string; member_count: number;
};
type RoomPatch = Partial<Omit<RoomSettings, 'public_name'> & { public_name: string }>;

const roomSelect = (kind: RoomKind) => `SELECT g.id AS group_id,c.id AS conversation_id,g.name,g.description,
  g.public_name,g.join_approval,${kind === 'GROUP' ? 'g.members_can_send,c.crypto_protocol' : 'g.publishing_paused'},
  c.encryption_mode,u.id AS owner_id,u.username AS owner_username,
  (SELECT count(*)::int FROM im.group_members m WHERE m.app_id=g.app_id AND m.group_id=g.id AND m.state='ACTIVE') AS member_count
  FROM im.groups g JOIN im.conversations c ON c.app_id=g.app_id AND c.group_id=g.id
  JOIN im.group_members o ON o.app_id=g.app_id AND o.group_id=g.id AND o.role='OWNER' AND o.state='ACTIVE'
  JOIN im.users u ON u.app_id=o.app_id AND u.id=o.user_id WHERE g.app_id=$1 AND c.kind=$2`;

@Injectable()
export class NodeRooms {
  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly groups: Groups) {}

  async list(kind: RoomKind, search: string, after: string, limit: number) {
    if (search.length > 128 || search.includes('\0') || (after && !identifier.test(after))
        || !Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid();
    const query = search.trim();
    const { rows } = await this.db.pool.query<NodeRoom>(roomSelect(kind) + `
      AND g.id>$3 AND ($4='' OR g.id=$4 OR strpos(lower(g.name),lower($4))>0 OR strpos(g.public_name,lower($5))>0)
      ORDER BY g.id LIMIT $6`, [this.config.app, kind, after, query, query.replace(/^@/, ''), limit + 1]);
    const items = rows.slice(0, limit);
    return { items, next_cursor: rows.length > limit ? items[limit - 1].group_id : null };
  }

  private room(q: Queryable, kind: RoomKind, id: string) {
    return required<NodeRoom>(q, roomSelect(kind) + ' AND g.id=$3', [this.config.app, kind, id]);
  }

  private audit(q: Queryable, actor: string, action: string, id: string) {
    return q.query(`INSERT INTO im.audit_logs(app_id,actor_subject,action,target_id,result)
      VALUES($1,$2,$3,$4,'SUCCESS')`, [this.config.app, 'service-admin:' + actor, action, id]);
  }

  create(kind: RoomKind, input: { owner_id: string; name: string; description?: string }, actor: string) {
    if (!identifier.test(input.owner_id)) throw invalid();
    return this.db.mutate(async q => {
      const { group_id } = await this.groups.createRoom(q, input.owner_id, null, {
        name: input.name, description: input.description ?? '', kind, requestedMode: 'E2EE', protocol: 'MLS_1',
      });
      await this.audit(q, actor, kind + '_CREATED', group_id);
      return this.room(q, kind, group_id);
    });
  }

  patch(kind: RoomKind, id: string, changes: RoomPatch, actor: string) {
    if (!identifier.test(id) || Object.values(changes).every(value => value === undefined)) throw invalid();
    return this.db.mutate(async q => {
      const current = await this.room(q, kind, id);
      const policy = policyColumn[kind];
      if (kind === 'GROUP' && current.encryption_mode === 'E2EE' && current.crypto_protocol === null &&
          [changes.public_name, changes.join_approval, changes.members_can_send].some(value => value !== undefined)) {
        throw fail(409, 'PROTOCOL_UNSUPPORTED', 'Legacy groups support name and description changes only.');
      }
      const name = changes.name === undefined ? current.name : roomName(changes.name);
      const description = changes.description === undefined ? current.description : roomDescription(changes.description);
      const requestedPublicName = await this.groups.checkedPublicName(q, id, changes.public_name);
      const publicName = requestedPublicName === undefined ? current.public_name : requestedPublicName || null;
      const approval = changes.join_approval ?? current.join_approval;
      const policyValue = changes[policy] ?? current[policy];
      if (name === current.name && description === current.description && publicName === current.public_name &&
          approval === current.join_approval && policyValue === current[policy]) return current;

      await q.query(`UPDATE im.groups SET name=$3,description=$4,public_name=$5,join_approval=$6,${policy}=$7
        WHERE app_id=$1 AND id=$2`, [this.config.app, id, name, description, publicName, approval, policyValue]);
      await this.groups.notifyRoomChange(q, id, current.conversation_id);
      await this.audit(q, actor, kind + '_UPDATED', id);
      return { ...current, name, description, public_name: publicName, join_approval: approval, [policy]: policyValue };
    });
  }
}

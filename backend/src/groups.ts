import { Injectable, Module } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { Database, FixtureConfig, fail, first, identifier, invalid, newId, required, type Principal, type Queryable } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { Social, SocialModule } from './social.js';
import { Sync, SyncModule } from './sync.js';
import { conversationList, loadMessage } from './projections.js';
import { assertRoomOpen } from './room-access.js';
import { validateAvatarPng } from './input.js';

type Member = { user_id: string; role: 'OWNER' | 'ADMIN' | 'MEMBER' };
type Invite = { invite_id: string; group_id: string; state: string; expires_at: Date };
const inviteColumns = 'id AS invite_id,group_id,state,expires_at';
const effectiveState = "CASE WHEN state='PENDING' AND expires_at<=now() THEN 'EXPIRED' ELSE state END";
const inviteStates = ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELED', 'EXPIRED'];
const groupCapacity = 200;
const conflict = (message: string) => fail(409, 'STATE_CONFLICT', message);
const forbidden = () => fail(403, 'FORBIDDEN', 'The group operation is unavailable.');
const linkHash = (token: string) => createHash('sha256').update(token).digest();
const publicName = /^[a-z][a-z0-9_]{2,31}$/;
const roomPreview = `SELECT g.id AS group_id,g.name,g.description,g.full_history,c.kind AS type,g.public_name,g.join_approval,g.banned
  FROM im.groups g JOIN im.conversations c ON c.app_id=g.app_id AND c.group_id=g.id
  WHERE g.app_id=$1 AND (c.encryption_mode='CLOUD' OR c.crypto_protocol='MLS_1')`;

function roomName(value: string) {
  const name = value.trim();
  if (!name || name.includes('\0') || [...name].length > 80) throw invalid();
  return name;
}

function roomDescription(value: string) {
  if (value.includes('\0') || [...value].length > 500) throw invalid();
  return value;
}

@Injectable()
export class Groups {
  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly identity: Identity,
    private readonly social: Social, private readonly sync: Sync) {}

  private get app() { return this.config.app; }

  private change<T>(p: Principal, work: (q: Queryable, user: string) => Promise<T>) {
    return this.db.mutate(async q => {
      await this.identity.sessionPrincipal(q, p.session_id);
      return work(q, p.user_id);
    });
  }

  private async member(q: Queryable, group: string, user: string) {
    const member = await required<Member & { banned: boolean }>(q, `SELECT m.user_id,m.role,g.banned FROM im.group_members m
      JOIN im.groups g ON g.app_id=m.app_id AND g.id=m.group_id
      WHERE m.app_id=$1 AND m.group_id=$2 AND m.user_id=$3 AND m.state='ACTIVE'`, [this.app, group, user]);
    assertRoomOpen(member);
    return member;
  }

  private async event(q: Queryable, group: string) {
    const state = await required<{ membership_version: string; crypto_state: string; banned: boolean; publishing_paused: boolean;
      media_allow_download: boolean; media_share_targets: string[] }>(q,
      'SELECT membership_version,crypto_state,banned,publishing_paused,media_allow_download,media_share_targets FROM im.groups WHERE app_id=$1 AND id=$2', [this.app, group]);
    const { rows } = await q.query<{ user_id: string }>(`SELECT user_id FROM im.group_members
      WHERE app_id=$1 AND group_id=$2 AND state='ACTIVE'`, [this.app, group]);
    await this.sync.emit(q, 'group.updated', group, {
      group_id: group, ...state, visible: true,
    }, ...rows.map(row => row.user_id));
    return rows;
  }

  async notifyRoomChange(q: Queryable, group: string, conversation: string) {
    const members = await this.event(q, group);
    for (const { user_id } of members) {
      const [summary] = await conversationList(q, this.app, user_id, '', 1, conversation);
      await this.sync.emit(q, 'conversation.updated', conversation, { conversation_id: conversation, visible: true, conversation: summary }, user_id);
    }
  }

  private async reserve(q: Queryable, group: string, user: string) {
    await q.query(`UPDATE im.group_members SET state='LEFT',reservation_expires_at=NULL
      WHERE app_id=$1 AND group_id=$2 AND state='JOIN_PENDING' AND reservation_expires_at<=now()`, [this.app, group]);
    const { total } = await required<{ total: number }>(q, `SELECT count(*)::integer AS total FROM im.group_members
      WHERE app_id=$1 AND group_id=$2 AND state IN ('ACTIVE','JOIN_PENDING')`, [this.app, group]);
    if (total >= groupCapacity) throw conflict('The group has reached capacity.');
    const reserved = await q.query(`INSERT INTO im.group_members(app_id,group_id,user_id,role,state,reservation_expires_at)
      VALUES($1,$2,$3,'MEMBER','JOIN_PENDING',now()+interval '30 minutes')
      ON CONFLICT (app_id,group_id,user_id) DO UPDATE SET role='MEMBER',state='JOIN_PENDING',
        reservation_expires_at=excluded.reservation_expires_at WHERE group_members.state='LEFT'`, [this.app, group, user]);
    if (!reserved.rowCount) throw conflict('The user already occupies a group place.');
    await this.rekey(q, group);
  }

  private async rekey(q: Queryable, group: string) {
    await q.query(`UPDATE im.groups SET crypto_state='REKEY_PENDING',target_membership_version=target_membership_version+1
      WHERE app_id=$1 AND id=$2`, [this.app, group]);
    await this.event(q, group);
  }

  create(p: Principal, name: string, description: string, requestedMode?: string, kind = 'GROUP', protocol?: string) {
    return this.change(p, (q, user) =>
      this.createRoom(q, user, p.device_id, { name, description, requestedMode, kind, protocol }));
  }

  private async createRoom(q: Queryable, user: string, creatorDevice: string, options: {
    name: string; description: string; requestedMode: string | undefined; kind: string; protocol?: string;
  }) {
    const { requestedMode, kind } = options;
    let { protocol } = options;
    const mode = requestedMode ?? 'E2EE';
    if (this.config.production && requestedMode === undefined && protocol === undefined) protocol = 'MLS_1';
    const mls = protocol === 'MLS_1';
    if (protocol !== undefined && (!mls || mode !== 'E2EE')) throw invalid();
    if (mode === 'E2EE' && !mls && this.config.production) throw fail(409, 'PROTOCOL_UNSUPPORTED', 'Select a supported encryption protocol.');
    const name = roomName(options.name);
    const description = roomDescription(options.description);
    if (!(kind === 'GROUP' && ['CLOUD', 'E2EE'].includes(mode) || kind === 'CHANNEL' && (mode === 'CLOUD' || mls))) throw invalid();
    const policy = await required<{ account_enabled: boolean; can_create_groups: boolean; can_create_channels: boolean }>(q,
      'SELECT account_enabled,can_create_groups,can_create_channels FROM im.users WHERE app_id=$1 AND id=$2', [this.app, user]);
    if (!policy.account_enabled || !(kind === 'CHANNEL' ? policy.can_create_channels : policy.can_create_groups)) throw forbidden();
    const group = newId('grp');
    const conversation = newId('conv');
    const crypto = await required<{ membership_version: string; crypto_state: string }>(q,
      `INSERT INTO im.groups(app_id,id,name,description,crypto_state,target_membership_version,full_history)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING membership_version,crypto_state`,
      [this.app, group, name, description, mode === 'CLOUD' ? 'CLOUD' : 'REKEY_PENDING', mode === 'CLOUD' ? 0 : 1, kind === 'CHANNEL' && !mls]);
    await q.query(`INSERT INTO im.group_members(app_id,group_id,user_id,role,state)
      VALUES($1,$2,$3,'OWNER','ACTIVE')`, [this.app, group, user]);
    await q.query(`INSERT INTO im.conversations(app_id,id,kind,group_id,encryption_mode,crypto_protocol,mls_creator) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [this.app, conversation, kind, group, mode, protocol, mls ? creatorDevice : null]);
    await q.query('INSERT INTO im.conversation_members(app_id,conversation_id,user_id,from_seq) VALUES($1,$2,$3,1)',
      [this.app, conversation, user]);
    await q.query('INSERT INTO im.conversation_user_state(app_id,conversation_id,user_id) VALUES($1,$2,$3)',
      [this.app, conversation, user]);
    await this.notifyRoomChange(q, group, conversation);
    return { group_id: group, conversation_id: conversation, type: kind, encryption_mode: mode, ...(mls && { crypto_protocol: protocol }), ...crypto };
  }

  async detail(p: Principal, group: string) {
    const room = await required(this.db.pool, `
      SELECT g.id AS group_id,c.id AS conversation_id,c.kind AS type,c.encryption_mode,c.crypto_protocol,g.name,g.description,m.role,m.user_id AS self_user_id,
        g.membership_version,g.crypto_state,g.full_history,g.public_name,g.members_can_send,g.slow_seconds,g.discussion_group_id,g.join_approval,g.avatar_png,
        g.banned,g.publishing_paused,g.media_allow_download,g.media_share_targets,
        (SELECT pin.id FROM im.messages pin JOIN im.conversation_members cm ON cm.app_id=pin.app_id AND cm.conversation_id=pin.conversation_id
          WHERE pin.app_id=g.app_id AND pin.id=g.pinned_message_id AND cm.user_id=$3 AND cm.to_seq IS NULL AND cm.from_seq<=pin.seq) AS pinned_message_id,
        (SELECT count(*)::integer FROM im.group_members WHERE app_id=g.app_id AND group_id=g.id AND state='ACTIVE') AS member_count
      FROM im.groups g
      JOIN im.conversations c ON c.app_id=g.app_id AND c.group_id=g.id
      JOIN im.group_members m ON m.app_id=g.app_id AND m.group_id=g.id AND m.user_id=$3 AND m.state='ACTIVE'
      WHERE g.app_id=$1 AND g.id=$2`, [this.app, group, p.user_id]);
    assertRoomOpen({ banned: room.banned });
    return room;
  }

  async members(p: Principal, group: string, after: string, limit: number) {
    const viewer = await this.member(this.db.pool, group, p.user_id);
    if (viewer.role === 'MEMBER' && await first(this.db.pool,
      "SELECT 1 FROM im.conversations WHERE app_id=$1 AND group_id=$2 AND kind='CHANNEL'", [this.app, group])) return [];
    return (await this.db.pool.query<Member>(`
      SELECT m.user_id,m.role,u.username FROM im.group_members m JOIN im.users u ON u.app_id=m.app_id AND u.id=m.user_id
      WHERE m.app_id=$1 AND m.group_id=$2 AND m.state='ACTIVE' AND m.user_id>$4
      AND EXISTS (SELECT 1 FROM im.group_members viewer JOIN im.conversations c ON c.app_id=viewer.app_id AND c.group_id=viewer.group_id
        JOIN im.groups g ON g.app_id=c.app_id AND g.id=c.group_id AND NOT g.banned
        WHERE viewer.app_id=m.app_id AND viewer.group_id=m.group_id AND viewer.user_id=$3 AND viewer.state='ACTIVE'
        AND (c.kind<>'CHANNEL' OR viewer.role IN ('OWNER','ADMIN')))
      ORDER BY m.user_id LIMIT $5`, [this.app, group, p.user_id, after, limit])).rows;
  }

  private async managedRoom(q: Queryable, group: string, includeMls = false) {
    const room = await required<{ banned: boolean; id: string; last_seq: string; full_history: boolean; kind: string; join_approval: boolean; crypto_protocol: string | null }>(q,
      `SELECT c.id,c.last_seq,c.kind,c.crypto_protocol,g.banned,g.full_history,g.join_approval FROM im.conversations c JOIN im.groups g ON g.app_id=c.app_id AND g.id=c.group_id
      WHERE c.app_id=$1 AND c.group_id=$2 AND (c.encryption_mode='CLOUD' OR ($3 AND c.crypto_protocol='MLS_1'))`, [this.app, group, includeMls]);
    assertRoomOpen(room);
    return room;
  }

  private async joinRoom(q: Queryable, group: string, user: string, approved = true) {
    // Lock the same conversation row that allocates message sequence numbers.
    await required(q, 'SELECT id FROM im.conversations WHERE app_id=$1 AND group_id=$2 FOR UPDATE', [this.app, group]);
    const room = await this.managedRoom(q, group, true);
    if (await first(q, "SELECT 1 FROM im.group_members WHERE app_id=$1 AND group_id=$2 AND user_id=$3 AND state='ACTIVE'", [this.app, group, user])) {
      return { group_id: group, conversation_id: room.id };
    }
    if (room.join_approval && !approved) {
      await q.query('INSERT INTO im.room_join_requests(app_id,group_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [this.app, group, user]);
      return { group_id: group, pending: true };
    }
    await q.query('DELETE FROM im.room_join_requests WHERE app_id=$1 AND group_id=$2 AND user_id=$3', [this.app, group, user]);
    if (room.crypto_protocol === 'MLS_1') {
      const pending = await first(q, "SELECT 1 FROM im.group_members WHERE app_id=$1 AND group_id=$2 AND user_id=$3 AND state='JOIN_PENDING' AND reservation_expires_at>now()", [this.app,group,user]);
      if (!pending) await this.reserve(q, group, user);
      return { group_id: group, pending: true };
    }
    const { total } = await required<{ total: number }>(q,
      "SELECT count(*)::int AS total FROM im.group_members WHERE app_id=$1 AND group_id=$2 AND state='ACTIVE'", [this.app, group]);
    if (total >= groupCapacity) throw conflict('The group has reached capacity.');
    await q.query(`INSERT INTO im.group_members(app_id,group_id,user_id,role,state) VALUES($1,$2,$3,'MEMBER','ACTIVE')
      ON CONFLICT (app_id,group_id,user_id) DO UPDATE SET role='MEMBER',state='ACTIVE',reservation_expires_at=NULL`, [this.app, group, user]);
    const from = room.full_history ? '1' : (BigInt(room.last_seq) + 1n).toString();
    await q.query('INSERT INTO im.conversation_members(app_id,conversation_id,user_id,from_seq) VALUES($1,$2,$3,$4)', [this.app, room.id, user, from]);
    await q.query(`INSERT INTO im.conversation_user_state(app_id,conversation_id,user_id,read_through_seq) VALUES($1,$2,$3,$4)
      ON CONFLICT (app_id,conversation_id,user_id) DO UPDATE SET read_through_seq=EXCLUDED.read_through_seq`, [this.app, room.id, user, room.last_seq]);
    await this.cloudMembershipChanged(q, group);
    const [conversation] = await conversationList(q, this.app, user, '', 1, room.id);
    await this.sync.emit(q, 'conversation.updated', room.id, { conversation_id: room.id, visible: true, conversation }, user);
    return { group_id: group, conversation_id: room.id };
  }

  private async cloudMembershipChanged(q: Queryable, group: string) {
    await q.query(`UPDATE im.groups SET membership_version=membership_version+1,target_membership_version=target_membership_version+1
      WHERE app_id=$1 AND id=$2`, [this.app, group]);
    await this.event(q, group);
  }

  async link(p: Principal, group: string, hours: number) {
    if (!hours || hours > 168 || hours < 0) throw invalid();
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role === 'MEMBER') throw forbidden();
      await this.managedRoom(q, group, true);
      const token = randomBytes(24).toString('base64url');
      const value = await required<{ expires_at: Date }>(q, `INSERT INTO im.room_links(app_id,group_id,token_hash,expires_at)
        VALUES($1,$2,$3,now()+$4*interval '1 hour') RETURNING expires_at`, [this.app, group, linkHash(token), hours]);
      return { token, ...value };
    });
  }

  revokeLinks(p: Principal, group: string) {
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role === 'MEMBER') throw forbidden();
      await q.query('DELETE FROM im.room_links WHERE app_id=$1 AND group_id=$2', [this.app, group]);
    });
  }

  private linkGroup(q: Queryable, token: string) {
    if (!/^[\w-]{32}$/.test(token)) throw invalid();
    return required<{ group_id: string }>(q,
      'SELECT group_id FROM im.room_links WHERE app_id=$1 AND token_hash=$2 AND expires_at>now()', [this.app, linkHash(token)]);
  }

  async previewLink(token: string) {
    if (!/^[\w-]{32}$/.test(token)) throw invalid();
    const { banned, ...preview } = await required(this.db.pool, roomPreview + ` AND EXISTS (SELECT 1 FROM im.room_links link
      WHERE link.app_id=g.app_id AND link.group_id=g.id AND link.token_hash=$2 AND link.expires_at>now())`, [this.app, linkHash(token)]);
    assertRoomOpen({ banned });
    return preview;
  }

  joinLink(p: Principal, token: string) {
    return this.change(p, async (q, user) => this.joinRoom(q, (await this.linkGroup(q, token)).group_id, user, false));
  }

  private async checkedPublicName(q: Queryable, group: string, value: string | undefined) {
    const name = value?.trim().toLowerCase();
    if (name && !publicName.test(name)) throw invalid();
    if (name && await first(q, 'SELECT 1 FROM im.groups WHERE app_id=$1 AND public_name=$2 AND id<>$3', [this.app, name, group])) {
      throw conflict('That public name is already used.');
    }
    return name;
  }

  configure(p: Principal, group: string, patch: {
    full_history?: boolean | null; public_name?: string; members_can_send?: boolean | null; slow_seconds?: number;
    join_approval?: boolean | null; discussion_group_id?: string; avatar_png?: string;
    media_allow_download?: boolean | null; media_share_targets?: string[];
  }) {
    validateAvatarPng(patch.avatar_png);
    const targets = patch.media_share_targets;
    if (targets && (targets.some(kind => !['DIRECT', 'GROUP', 'CHANNEL'].includes(kind)) || new Set(targets).size !== targets.length)) throw invalid();
    if (patch.slow_seconds !== undefined && (patch.slow_seconds < 0 || patch.slow_seconds > 3600)) throw invalid();
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role !== 'OWNER') throw forbidden();
      const room = await this.managedRoom(q, group, true);
      if (room.crypto_protocol && (patch.full_history === true || patch.slow_seconds || patch.discussion_group_id)) throw invalid();
      if (room.kind === 'CHANNEL' && ((!room.crypto_protocol && patch.full_history === false) || patch.members_can_send != null || patch.slow_seconds !== undefined)) throw invalid();
      if (patch.discussion_group_id !== undefined && room.kind !== 'CHANNEL') throw invalid();
      if (patch.discussion_group_id) {
        const discussion = await this.managedRoom(q, patch.discussion_group_id);
        if (discussion.kind !== 'GROUP' || (await this.member(q, patch.discussion_group_id, user)).role !== 'OWNER') throw forbidden();
      }
      const name = await this.checkedPublicName(q, group, patch.public_name);
      await q.query(`UPDATE im.groups SET full_history=COALESCE($3,full_history), public_name=CASE WHEN $4::text IS NULL THEN public_name ELSE NULLIF($4,'') END,
        members_can_send=COALESCE($5,members_can_send),slow_seconds=COALESCE($6,slow_seconds),join_approval=COALESCE($7,join_approval),
        discussion_group_id=CASE WHEN $8::text IS NULL THEN discussion_group_id ELSE NULLIF($8,'') END,
        avatar_png=CASE WHEN $9::text IS NULL THEN avatar_png ELSE NULLIF($9,'') END,
        media_allow_download=coalesce($10,media_allow_download),media_share_targets=coalesce($11::text[],media_share_targets) WHERE app_id=$1 AND id=$2`,
      [this.app, group, patch.full_history ?? null, name ?? null, patch.members_can_send ?? null, patch.slow_seconds ?? null,
        patch.join_approval ?? null, patch.discussion_group_id ?? null, patch.avatar_png ?? null, patch.media_allow_download ?? null, targets ?? null]);
      if (targets !== undefined || patch.media_allow_download != null) await this.notifyRoomChange(q, group, room.id);
      else await this.event(q, group);
    });
  }

  async discover(query: string) {
    const name = query.trim().toLowerCase().replace(/^@/, '');
    if (!publicName.test(name)) throw invalid();
    const { rows } = await this.db.pool.query(roomPreview + ' AND NOT g.banned AND g.public_name=$2', [this.app, name]);
    return { items: rows.map(({ banned, ...preview }) => preview) };
  }

  joinPublic(p: Principal, group: string) {
    return this.change(p, async (q, user) => {
      await required(q, 'SELECT id FROM im.groups WHERE app_id=$1 AND id=$2 AND public_name IS NOT NULL', [this.app, group]);
      return this.joinRoom(q, group, user, false);
    });
  }

  async requests(p: Principal, group: string) {
    const q = this.db.pool;
    if ((await this.member(q, group, p.user_id)).role === 'MEMBER') throw forbidden();
    const { rows } = await q.query(`SELECT r.user_id,u.username FROM im.room_join_requests r JOIN im.groups g ON g.app_id=r.app_id AND g.id=r.group_id AND NOT g.banned
      JOIN im.users u ON u.app_id=r.app_id AND u.id=r.user_id
      JOIN im.group_members manager ON manager.app_id=r.app_id AND manager.group_id=r.group_id AND manager.user_id=$3
        AND manager.state='ACTIVE' AND manager.role IN ('OWNER','ADMIN')
      WHERE r.app_id=$1 AND r.group_id=$2 ORDER BY r.requested_at LIMIT 100`, [this.app, group, p.user_id]);
    return { items: rows };
  }

  decideRequest(p: Principal, group: string, applicant: string, decision: string) {
    if (decision !== 'ACCEPT' && decision !== 'REJECT') throw invalid();
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role === 'MEMBER') throw forbidden();
      await required(q, 'SELECT 1 FROM im.room_join_requests WHERE app_id=$1 AND group_id=$2 AND user_id=$3', [this.app, group, applicant]);
      if (decision === 'ACCEPT') await this.joinRoom(q, group, applicant);
      else await q.query('DELETE FROM im.room_join_requests WHERE app_id=$1 AND group_id=$2 AND user_id=$3', [this.app, group, applicant]);
    });
  }

  async topics(p: Principal, group: string) {
    await this.member(this.db.pool, group, p.user_id);
    const { rows } = await this.db.pool.query(`SELECT t.id AS topic_id,t.name FROM im.room_topics t
      JOIN im.groups g ON g.app_id=t.app_id AND g.id=t.group_id AND NOT g.banned
      JOIN im.group_members gm ON gm.app_id=t.app_id AND gm.group_id=t.group_id AND gm.user_id=$3 AND gm.state='ACTIVE'
      WHERE t.app_id=$1 AND t.group_id=$2 ORDER BY t.name`, [this.app, group, p.user_id]);
    return { items: rows };
  }

  createTopic(p: Principal, group: string, name: string) {
    name = name.trim();
    if (!name || [...name].length > 80 || name.includes('\0')) throw invalid();
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role === 'MEMBER' || (await this.managedRoom(q, group)).kind !== 'GROUP') throw forbidden();
      if (await first(q, 'SELECT 1 FROM im.room_topics WHERE app_id=$1 AND group_id=$2 AND name=$3', [this.app, group, name])) throw conflict('Topic already exists.');
      return required(q, `INSERT INTO im.room_topics(app_id,id,group_id,name) VALUES($1,$2,$3,$4) RETURNING id AS topic_id,name`,
        [this.app, newId('topic'), group, name]);
    });
  }

  pinMessage(p: Principal, group: string, message: string) {
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role === 'MEMBER') throw forbidden();
      const room = await this.managedRoom(q, group, true);
      if (message) {
        const row = await loadMessage(q, this.app, p, message);
        if (!row || row.recalled_at || row.conversation_id !== room.id) throw invalid();
      }
      await q.query('UPDATE im.groups SET pinned_message_id=$3 WHERE app_id=$1 AND id=$2', [this.app, group, message || null]);
      await this.event(q, group);
    });
  }

  async invite(p: Principal, group: string, target: string) {
    if (target === p.user_id || !identifier.test(target)) throw invalid();
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role === 'MEMBER') throw forbidden();
      await this.social.assertFriends(q, user, target);
      const occupier = await first(q, `SELECT 1 FROM im.group_members WHERE app_id=$1 AND group_id=$2 AND user_id=$3
        AND (state='ACTIVE' OR (state='JOIN_PENDING' AND reservation_expires_at>now()))`, [this.app, group, target]);
      if (occupier) throw conflict('The user is already a member or has a reserved place.');
      await q.query(`UPDATE im.group_invites SET state='EXPIRED' WHERE app_id=$1 AND group_id=$2 AND invitee_id=$3
        AND state='PENDING' AND expires_at<=now()`, [this.app, group, target]);
      const existing = await first<Invite>(q, `SELECT ${inviteColumns} FROM im.group_invites
        WHERE app_id=$1 AND group_id=$2 AND invitee_id=$3 AND state='PENDING'`, [this.app, group, target]);
      const { name: group_name } = await required<{ name: string }>(q,
        'SELECT name FROM im.groups WHERE app_id=$1 AND id=$2', [this.app, group]);
      if (existing) return { created: false, value: { ...existing, group_name } };
      const value = await required<Invite>(q, `INSERT INTO im.group_invites(app_id,id,group_id,inviter_id,invitee_id,state,expires_at)
        VALUES($1,$2,$3,$4,$5,'PENDING',now()+interval '7 days') RETURNING ${inviteColumns}`,
        [this.app, newId('ginv'), group, user, target]);
      const display = { ...value, group_name };
      await this.sync.emit(q, 'group_invite.updated', value.invite_id, { invite: display, version: '1' }, target);
      return { created: true, value: display };
    });
  }

  async invites(p: Principal, state: string, after: string, limit: number) {
    if (state && !inviteStates.includes(state)) throw invalid();
    return (await this.db.pool.query<Invite>(`SELECT i.id AS invite_id,i.group_id,${effectiveState} AS state,i.expires_at,g.name AS group_name
      FROM im.group_invites i JOIN im.groups g ON g.app_id=i.app_id AND g.id=i.group_id
      WHERE i.app_id=$1 AND i.invitee_id=$2 AND i.id>$3 AND ($4='' OR (${effectiveState})=$4)
      ORDER BY i.id LIMIT $5`, [this.app, p.user_id, after, state, limit])).rows;
  }

  async decide(p: Principal, id: string, decision: string) {
    if (decision !== 'ACCEPT' && decision !== 'REJECT') throw invalid();
    const state = decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED';
    return this.change(p, async (q, user) => {
      const invitation = await required<Invite & { inviter_id: string; expired: boolean; group_name: string }>(q,
        `SELECT i.id AS invite_id,i.group_id,i.state,i.expires_at,i.inviter_id,i.expires_at<=now() AS expired,g.name AS group_name
        FROM im.group_invites i JOIN im.groups g ON g.app_id=i.app_id AND g.id=i.group_id
        WHERE i.app_id=$1 AND i.id=$2 AND i.invitee_id=$3`, [this.app, id, user]);
      const { inviter_id: inviter, expired, ...value } = invitation;
      if (value.state === state) return value;
      if (value.state !== 'PENDING' || expired) throw conflict('The invitation is no longer pending.');
      const group = value.group_id;
      if (decision === 'ACCEPT') {
        if ((await this.member(q, group, inviter)).role === 'MEMBER') throw forbidden();
        await this.social.assertFriends(q, inviter, user);
        if (await first(q, "SELECT 1 FROM im.conversations WHERE app_id=$1 AND group_id=$2 AND encryption_mode='CLOUD'", [this.app, group])) {
          await this.joinRoom(q, group, user);
        } else {
          await this.reserve(q, group, user);
        }
      }
      await q.query('UPDATE im.group_invites SET state=$3 WHERE app_id=$1 AND id=$2', [this.app, id, state]);
      value.state = state;
      await this.sync.emit(q, 'group_invite.updated', id, { invite: value, version: '2' }, user);
      return value;
    });
  }

  remove(p: Principal, group: string, target: string) {
    return this.change(p, async (q, user) => {
      const actor = await this.member(q, group, user);
      const member = user === target ? actor : await this.member(q, group, target);
      if (member.role === 'OWNER') {
        if (user === target) throw conflict('Transfer ownership before leaving.');
        throw forbidden();
      }
      if (user !== target && actor.role !== 'OWNER' && !(actor.role === 'ADMIN' && member.role === 'MEMBER')) throw forbidden();
      await q.query(`UPDATE im.group_members SET state='LEFT',role='MEMBER'
        WHERE app_id=$1 AND group_id=$2 AND user_id=$3`, [this.app, group, target]);
      const conversation = await required<{ id: string; last_seq: string }>(q,
        'SELECT id,last_seq FROM im.conversations WHERE app_id=$1 AND group_id=$2', [this.app, group]);
      // Empty membership intervals never granted access to a message.
      await q.query(`DELETE FROM im.conversation_members
        WHERE app_id=$1 AND conversation_id=$2 AND user_id=$3 AND to_seq IS NULL AND from_seq>$4`,
        [this.app, conversation.id, target, conversation.last_seq]);
      await q.query(`UPDATE im.conversation_members SET to_seq=$4
        WHERE app_id=$1 AND conversation_id=$2 AND user_id=$3 AND to_seq IS NULL`,
        [this.app, conversation.id, target, conversation.last_seq]);
      if (await first(q, "SELECT 1 FROM im.conversations WHERE app_id=$1 AND group_id=$2 AND encryption_mode='CLOUD'", [this.app, group])) {
        await this.cloudMembershipChanged(q, group);
      } else await this.rekey(q, group);
      const { membership_version } = await required<{ membership_version: string }>(q,
        'SELECT membership_version FROM im.groups WHERE app_id=$1 AND id=$2', [this.app, group]);
      await this.sync.emit(q, 'group.updated', group, { group_id: group, membership_version, visible: false }, target);
      await this.sync.emit(q, 'conversation.updated', conversation.id, { conversation_id: conversation.id, visible: false }, target);
    });
  }

  role(p: Principal, group: string, target: string, role: string) {
    if (role !== 'ADMIN' && role !== 'MEMBER') throw invalid();
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role !== 'OWNER') throw forbidden();
      if (target === user) throw conflict('Use owner transfer to change the owner.');
      const member = await this.member(q, group, target);
      if (member.role === role) return member;
      await q.query('UPDATE im.group_members SET role=$4 WHERE app_id=$1 AND group_id=$2 AND user_id=$3',
        [this.app, group, target, role]);
      await this.event(q, group);
      return { user_id: target, role };
    });
  }

  transfer(p: Principal, group: string, target: string) {
    if (target === p.user_id) throw invalid();
    return this.change(p, async (q, user) => {
      if ((await this.member(q, group, user)).role !== 'OWNER') throw forbidden();
      const member = await this.member(q, group, target);
      const room = await required<{ crypto_protocol: string | null; id: string }>(q,
        'SELECT crypto_protocol,id FROM im.conversations WHERE app_id=$1 AND group_id=$2', [this.app, group]);
      if (room.crypto_protocol === 'MLS_1') {
        const signer = member.role === 'ADMIN' && await first(q, `SELECT 1 FROM
          (SELECT roster FROM im.mls_epochs WHERE app_id=$1 AND conversation_id=$2 ORDER BY epoch DESC LIMIT 1) e,
          jsonb_array_elements(e.roster) r JOIN im.user_devices d ON d.app_id=$1 AND d.id=r->>'device_id'
          WHERE d.status='ACTIVE' AND d.user_id=$3 AND r->>'role'='ADMIN'`, [this.app, room.id, target]);
        if (!signer) throw fail(409, 'MLS_ADMIN_REQUIRED', 'Promote the successor and commit their active device as an MLS administrator.');
      }
      await q.query(`UPDATE im.group_members SET role='MEMBER' WHERE app_id=$1 AND group_id=$2 AND user_id=$3`,
        [this.app, group, user]);
      await q.query(`UPDATE im.group_members SET role='OWNER' WHERE app_id=$1 AND group_id=$2 AND user_id=$3`,
        [this.app, group, target]);
      await this.event(q, group);
      return { owner_user_id: target };
    });
  }
}

@Module({ imports: [IdentityModule, SocialModule, SyncModule], providers: [Groups], exports: [Groups] })
export class GroupsModule {}

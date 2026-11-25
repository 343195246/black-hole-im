import { Injectable, Module } from '@nestjs/common';
import { Database, FixtureConfig, fail, first, identifier, invalid, newId, required, type Principal, type Queryable } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { Social, SocialModule } from './social.js';
import { Sync, SyncModule } from './sync.js';
import { conversationList } from './projections.js';

type Member = { user_id: string; role: 'OWNER' | 'ADMIN' | 'MEMBER' };
type Invite = { invite_id: string; group_id: string; state: string; expires_at: Date };
const inviteColumns = 'id AS invite_id,group_id,state,expires_at';
const effectiveState = "CASE WHEN state='PENDING' AND expires_at<=now() THEN 'EXPIRED' ELSE state END";
const inviteStates = ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELED', 'EXPIRED'];
const groupCapacity = 200;
const conflict = (message: string) => fail(409, 'STATE_CONFLICT', message);
const forbidden = () => fail(403, 'FORBIDDEN', 'The group operation is unavailable.');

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

  private member(q: Queryable, group: string, user: string) {
    return required<Member>(q, `SELECT user_id,role FROM im.group_members
      WHERE app_id=$1 AND group_id=$2 AND user_id=$3 AND state='ACTIVE'`, [this.app, group, user]);
  }

  private async event(q: Queryable, group: string) {
    const state = await required<{ membership_version: string; crypto_state: string }>(q,
      'SELECT membership_version,crypto_state FROM im.groups WHERE app_id=$1 AND id=$2', [this.app, group]);
    const { rows } = await q.query<{ user_id: string }>(`SELECT user_id FROM im.group_members
      WHERE app_id=$1 AND group_id=$2 AND state='ACTIVE'`, [this.app, group]);
    await this.sync.emit(q, 'group.updated', group, {
      group_id: group, membership_version: state.membership_version, crypto_state: state.crypto_state, visible: true,
    }, ...rows.map(row => row.user_id));
  }

  private async rekey(q: Queryable, group: string) {
    await q.query(`UPDATE im.groups SET crypto_state='REKEY_PENDING',target_membership_version=target_membership_version+1
      WHERE app_id=$1 AND id=$2`, [this.app, group]);
    await this.event(q, group);
  }

  async create(p: Principal, name: string, description: string) {
    name = name.trim();
    if (!name || name.includes('\0') || description.includes('\0') || [...name].length > 80 || [...description].length > 500) throw invalid();
    return this.change(p, async (q, user) => {
      const group = newId('grp');
      const conversation = newId('conv');
      const crypto = await required<{ membership_version: string; crypto_state: string }>(q,
        `INSERT INTO im.groups(app_id,id,name,description) VALUES($1,$2,$3,$4) RETURNING membership_version,crypto_state`,
        [this.app, group, name, description]);
      await q.query(`INSERT INTO im.group_members(app_id,group_id,user_id,role,state)
        VALUES($1,$2,$3,'OWNER','ACTIVE')`, [this.app, group, user]);
      await q.query(`INSERT INTO im.conversations(app_id,id,kind,group_id) VALUES($1,$2,'GROUP',$3)`,
        [this.app, conversation, group]);
      await q.query('INSERT INTO im.conversation_members(app_id,conversation_id,user_id,from_seq) VALUES($1,$2,$3,1)',
        [this.app, conversation, user]);
      await q.query('INSERT INTO im.conversation_user_state(app_id,conversation_id,user_id) VALUES($1,$2,$3)',
        [this.app, conversation, user]);
      await this.event(q, group);
      const [summary] = await conversationList(q, this.app, user, '', 1, conversation);
      await this.sync.emit(q, 'conversation.updated', conversation, { conversation_id: conversation, visible: true, conversation: summary }, user);
      return { group_id: group, conversation_id: conversation, ...crypto };
    });
  }

  detail(p: Principal, group: string) {
    return required(this.db.pool, `
      SELECT g.id AS group_id,c.id AS conversation_id,g.name,g.description,m.role,m.user_id AS self_user_id,g.membership_version,g.crypto_state,
        (SELECT count(*)::integer FROM im.group_members WHERE app_id=g.app_id AND group_id=g.id AND state='ACTIVE') AS member_count
      FROM im.groups g
      JOIN im.conversations c ON c.app_id=g.app_id AND c.group_id=g.id
      JOIN im.group_members m ON m.app_id=g.app_id AND m.group_id=g.id AND m.user_id=$3 AND m.state='ACTIVE'
      WHERE g.app_id=$1 AND g.id=$2`, [this.app, group, p.user_id]);
  }

  async members(p: Principal, group: string, after: string, limit: number) {
    await this.member(this.db.pool, group, p.user_id);
    return (await this.db.pool.query<Member>(`
      SELECT m.user_id,m.role FROM im.group_members m
      WHERE m.app_id=$1 AND m.group_id=$2 AND m.state='ACTIVE' AND m.user_id>$4
      AND EXISTS (SELECT 1 FROM im.group_members viewer
        WHERE viewer.app_id=m.app_id AND viewer.group_id=m.group_id AND viewer.user_id=$3 AND viewer.state='ACTIVE')
      ORDER BY m.user_id LIMIT $5`, [this.app, group, p.user_id, after, limit])).rows;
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
      await this.rekey(q, group);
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
      await this.member(q, group, target);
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

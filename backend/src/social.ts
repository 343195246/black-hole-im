import { Injectable, Module } from '@nestjs/common';
import { Database, FixtureConfig, fail, first, identifier, invalid, newId, required, sortedPair, type Principal, type Queryable } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { Sync, SyncModule } from './sync.js';
import { validateAvatarPng } from './input.js';

type FriendRequest = { request_id: string; sender_id: string; target_user_id: string; state: string; expires_at: Date };
const friendColumns = 'id AS request_id,sender_id,target_user_id,state,expires_at';
const effectiveState = "CASE WHEN f.state='PENDING' AND f.expires_at<=now() THEN 'EXPIRED' ELSE f.state END";
const profileColumns = 'id AS user_id,username,display_name,bio,avatar_png';

@Injectable()
export class Social {
  constructor(
    private readonly db: Database, private readonly config: FixtureConfig,
    private readonly identity: Identity, private readonly sync: Sync,
  ) {}

  profile(p: Principal, user = p.user_id) {
    if (!identifier.test(user)) throw invalid();
    return required(this.db.pool, `SELECT ${profileColumns} FROM im.users
      WHERE app_id=$1 AND id=$2 AND phone_verified_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM im.user_blocks b WHERE b.app_id=$1 AND
        ((b.actor_user_id=$3 AND b.target_user_id=$2) OR (b.target_user_id=$3 AND b.actor_user_id=$2)))`,
    [this.config.app, user, p.user_id]);
  }

  updateProfile(p: Principal, patch: { display_name?: string; bio?: string; avatar_png?: string }) {
    const name = patch.display_name?.trim();
    const bio = patch.bio?.trim();
    if (name === undefined && bio === undefined && patch.avatar_png === undefined ||
        name !== undefined && (!name || [...name].length > 64 || /[\u0000-\u001f\u007f]/u.test(name)) ||
        bio !== undefined && ([...bio].length > 160 || /[\u0000-\u0009\u000b-\u001f\u007f]/u.test(bio))) throw invalid();
    validateAvatarPng(patch.avatar_png);
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      return required(tx, `UPDATE im.users SET display_name=COALESCE($3,display_name),bio=COALESCE($4,bio),
        avatar_png=CASE WHEN $5::text IS NULL THEN avatar_png ELSE NULLIF($5,'') END
        WHERE app_id=$1 AND id=$2 RETURNING ${profileColumns}`,
      [this.config.app, p.user_id, name ?? null, bio ?? null, patch.avatar_png ?? null]);
    });
  }

  async search(p: Principal, query: string, after: string, limit: number) {
    const q = query.trim();
    if (!identifier.test(q)) throw invalid();
    return (await this.db.pool.query(`SELECT id AS user_id,username,display_name,avatar_url FROM im.users
      WHERE app_id=$1 AND (id=$3 OR username_normalized=$4) AND id<>$2 AND id>$5 AND phone_verified_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM im.user_blocks b WHERE b.app_id=$1 AND
        ((b.actor_user_id=$2 AND b.target_user_id=users.id) OR (b.target_user_id=$2 AND b.actor_user_id=users.id)))
      ORDER BY id LIMIT $6`, [this.config.app, p.user_id, q, q.toLowerCase(), after, limit])).rows;
  }

  async contacts(p: Principal, after: string, limit: number) {
    return (await this.db.pool.query(`SELECT u.id AS user_id,u.username,u.display_name,u.avatar_url FROM im.friendships f
      JOIN im.users u ON u.app_id=f.app_id AND u.id=CASE WHEN f.user_low_id=$2 THEN f.user_high_id ELSE f.user_low_id END
      WHERE f.app_id=$1 AND (f.user_low_id=$2 OR f.user_high_id=$2) AND u.id>$3 ORDER BY u.id LIMIT $4`,
    [this.config.app, p.user_id, after, limit])).rows;
  }

  private async isBlocked(q: Queryable, user: string, target: string) {
    const { present } = await required<{ present: boolean }>(q, `SELECT EXISTS (SELECT 1 FROM im.user_blocks WHERE app_id=$1 AND
      ((actor_user_id=$2 AND target_user_id=$3) OR (actor_user_id=$3 AND target_user_id=$2))) AS present`,
    [this.config.app, user, target]);
    return present;
  }

  private async isFriend(q: Queryable, a: string, b: string) {
    const { present } = await required<{ present: boolean }>(q, `
      SELECT EXISTS(SELECT 1 FROM im.friendships WHERE app_id=$1 AND user_low_id=$2 AND user_high_id=$3) AS present`,
    [this.config.app, ...sortedPair(a, b)]);
    return present;
  }

  async assertFriends(q: Queryable, a: string, b: string) {
    if (await this.isBlocked(q, a, b)) throw fail(403, 'FORBIDDEN', 'This conversation is unavailable.');
    if (!await this.isFriend(q, a, b)) throw fail(403, 'CONTACT_REQUIRED', 'Add the recipient as a contact first.');
  }

  private async relationshipEvent(tx: Queryable, owner: string, userId: string, event: string, change: object) {
    const { last_position } = await required<{ last_position: string }>(tx,
      'SELECT last_position FROM im.sync_streams WHERE app_id=$1 AND user_id=$2', [this.config.app, owner]);
    const version = (BigInt(last_position) + 1n).toString();
    await this.sync.emit(tx, event, userId, { user_id: userId, ...change, version }, owner);
  }

  async request(p: Principal, target: string, note: string) {
    if (target === p.user_id || !identifier.test(target) || Buffer.byteLength(note) > 200) throw invalid();
    const app = this.config.app;
    const pair = sortedPair(p.user_id, target);
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      await required(tx, 'SELECT id FROM im.users WHERE app_id=$1 AND id=$2 AND phone_verified_at IS NOT NULL', [app, target]);
      if (await this.isBlocked(tx, p.user_id, target)) throw fail(403, 'FORBIDDEN', 'Friend request unavailable.');
      if (await this.isFriend(tx, p.user_id, target)) throw fail(409, 'STATE_CONFLICT', 'Already friends.');
      await tx.query(`UPDATE im.friend_requests SET state='EXPIRED',version=version+1 WHERE app_id=$1
        AND LEAST(sender_id,target_user_id)=$2 AND GREATEST(sender_id,target_user_id)=$3 AND state='PENDING' AND expires_at<=now()`,
      [app, ...pair]);
      const existing = await first<FriendRequest>(tx, 'SELECT ' + friendColumns + ` FROM im.friend_requests WHERE app_id=$1
        AND LEAST(sender_id,target_user_id)=$2 AND GREATEST(sender_id,target_user_id)=$3 AND state='PENDING'`, [app, ...pair]);
      if (existing) return { created: false, value: existing };
      const id = newId('fr');
      const request = await required<FriendRequest>(tx, `INSERT INTO im.friend_requests(app_id,id,sender_id,target_user_id,note,state,expires_at)
        VALUES($1,$2,$3,$4,$5,'PENDING',$6) RETURNING ` + friendColumns,
      [app, id, p.user_id, target, note, new Date(Date.now() + 7 * 86400000)]);
      await this.sync.emit(tx, 'friend_request.updated', id, { request, version: '1' }, ...pair);
      return { created: true, value: request };
    });
  }

  async requests(p: Principal, direction: string, state: string, after: string, limit: number) {
    if (!['INBOUND', 'OUTBOUND'].includes(direction) || (state && !['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELED', 'EXPIRED'].includes(state))) {
      throw invalid();
    }
    return (await this.db.pool.query<FriendRequest & { sender_username: string; target_username: string }>(`
      SELECT f.id AS request_id,f.sender_id,u.username AS sender_username,f.target_user_id,
        target.username AS target_username,${effectiveState} AS state,f.expires_at
      FROM im.friend_requests f JOIN im.users u ON u.app_id=f.app_id AND u.id=f.sender_id
      JOIN im.users target ON target.app_id=f.app_id AND target.id=f.target_user_id
      WHERE f.app_id=$1 AND f.id>$2 AND (CASE WHEN $3='INBOUND' THEN f.target_user_id ELSE f.sender_id END)=$4
        AND ($5='' OR (${effectiveState})=$5)
      ORDER BY f.id LIMIT $6`, [this.config.app, after, direction, p.user_id, state, limit])).rows;
  }

  async decide(p: Principal, id: string, decision: string) {
    const state = new Map([['ACCEPT', 'ACCEPTED'], ['REJECT', 'REJECTED'], ['CANCEL', 'CANCELED']]).get(decision);
    if (!state) throw invalid();
    const app = this.config.app;
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const request = await required<FriendRequest>(tx, 'SELECT ' + friendColumns + ` FROM im.friend_requests WHERE app_id=$1
        AND id=$2 AND (sender_id=$3 OR target_user_id=$3)`, [app, id, p.user_id]);
      if ((decision === 'CANCEL' ? request.sender_id : request.target_user_id) !== p.user_id) {
        throw fail(403, 'FORBIDDEN', 'The operation is unavailable.');
      }
      if (request.state === state) return request;
      if (request.state !== 'PENDING' || request.expires_at.getTime() <= Date.now()) {
        throw fail(409, 'STATE_CONFLICT', 'The request is no longer pending.');
      }
      if (await this.isBlocked(tx, request.sender_id, request.target_user_id)) throw fail(403, 'FORBIDDEN', 'The operation is unavailable.');
      const { version } = await required<{ version: string }>(tx,
        'UPDATE im.friend_requests SET state=$3,version=version+1 WHERE app_id=$1 AND id=$2 RETURNING version', [app, id, state]);
      const pair = sortedPair(request.sender_id, request.target_user_id);
      if (state === 'ACCEPTED') {
        const added = await tx.query('INSERT INTO im.friendships(app_id,user_low_id,user_high_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [app, ...pair]);
        if (added.rowCount) {
          for (const [owner, userId] of [[pair[0], pair[1]], [pair[1], pair[0]]]) {
            const profile = await required(tx,
              'SELECT id AS user_id,username,display_name,avatar_url FROM im.users WHERE app_id=$1 AND id=$2', [app, userId]);
            await this.relationshipEvent(tx, owner, userId, 'contact.updated', { active: true, profile });
          }
        }
      }
      request.state = state;
      await this.sync.emit(tx, 'friend_request.updated', id, { request, version }, ...pair);
      return request;
    });
  }

  async removeContact(p: Principal, target: string) {
    if (target === p.user_id || !identifier.test(target)) throw invalid();
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const removed = await tx.query('DELETE FROM im.friendships WHERE app_id=$1 AND user_low_id=$2 AND user_high_id=$3',
        [this.config.app, ...sortedPair(p.user_id, target)]);
      if (removed.rowCount) {
        await this.relationshipEvent(tx, p.user_id, target, 'contact.updated', { active: false });
        await this.relationshipEvent(tx, target, p.user_id, 'contact.updated', { active: false });
      }
    });
  }

  async blocks(p: Principal, after: string, limit: number) {
    return (await this.db.pool.query(`SELECT target_user_id AS user_id FROM im.user_blocks WHERE app_id=$1 AND actor_user_id=$2
      AND target_user_id>$3 ORDER BY target_user_id LIMIT $4`, [this.config.app, p.user_id, after, limit])).rows;
  }

  async block(p: Principal, target: string) {
    if (target === p.user_id || !identifier.test(target)) throw invalid();
    const app = this.config.app;
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      await required(tx, 'SELECT id FROM im.users WHERE app_id=$1 AND id=$2', [app, target]);
      const added = await tx.query('INSERT INTO im.user_blocks(app_id,actor_user_id,target_user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [app, p.user_id, target]);
      if (added.rowCount) await this.relationshipEvent(tx, p.user_id, target, 'block.updated', { blocked: true });
      const canceled = await tx.query<FriendRequest & { version: string }>(`UPDATE im.friend_requests SET state='CANCELED',version=version+1 WHERE app_id=$1
        AND LEAST(sender_id,target_user_id)=$2 AND GREATEST(sender_id,target_user_id)=$3 AND state='PENDING'
        RETURNING ` + friendColumns + ',version', [app, ...sortedPair(p.user_id, target)]);
      for (const { version, ...request } of canceled.rows) {
        await this.sync.emit(tx, 'friend_request.updated', request.request_id, { request, version }, request.sender_id, request.target_user_id);
      }
    });
  }

  async unblock(p: Principal, target: string) {
    if (target === p.user_id || !identifier.test(target)) throw invalid();
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const removed = await tx.query('DELETE FROM im.user_blocks WHERE app_id=$1 AND actor_user_id=$2 AND target_user_id=$3', [this.config.app, p.user_id, target]);
      if (removed.rowCount) await this.relationshipEvent(tx, p.user_id, target, 'block.updated', { blocked: false });
    });
  }
}

@Module({ imports: [IdentityModule, SyncModule], providers: [Social], exports: [Social] })
export class SocialModule {}

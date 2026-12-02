import { Injectable, Module, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { AccessToken, ParticipantInfo_State, RoomServiceClient, TokenVerifier, TrackSource, WebhookReceiver, type ParticipantInfo } from 'livekit-server-sdk';
import { ApiError, Database, FixtureConfig, fail, first, identifier, invalid, missing, newId, required, type Principal, type Queryable } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { conversationAccess, counterpart, roomRecipients } from './room-access.js';
import { Social, SocialModule } from './social.js';
import { Sync, SyncModule } from './sync.js';

type CallState = 'RINGING' | 'PREPARING' | 'CONNECTING' | 'ACTIVE' | 'ENDED';
type Call = {
  id: string; conversation_id: string; creator_id: string; kind: 'DIRECT' | 'GROUP';
  media_mode: 'AUDIO' | 'VIDEO'; state: CallState; version: string; generation: number;
  deadline_at: Date | null; connected_at: Date | null; ended_at: Date | null;
  created_at: Date; end_reason: string | null;
};
type Participant = {
  user_id: string; identity: string; device_id: string | null; session_id: string | null;
  status: 'INVITED' | 'JOINING' | 'CONNECTED' | 'RECONNECTING' | 'LEFT';
  deadline_at: Date | null; joined_at: Date | null; evicted: boolean;
};
type MediaRoom = { call_id: string; generation: number; name: string; status: 'PENDING' | 'READY' | 'RETIRE' };
const capacity = 12;
const after = (seconds: number) => new Date(Date.now() + seconds * 1000);
const expired = (deadline: Date | null) => deadline !== null && deadline.getTime() <= Date.now();
const busy = () => fail(409, 'CALL_BUSY', 'An account is already in a call.');
const ended = () => fail(409, 'CALL_EXPIRED', 'The call has ended.');
const unavailable = () => fail(503, 'CALL_UNAVAILABLE', 'Calling is unavailable.');

@Injectable()
export class Calls implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly app: string;
  private readonly url = process.env.IM_CALLS_URL;
  private readonly rooms?: RoomServiceClient;
  private readonly key = process.env.LIVEKIT_API_KEY ?? '';
  private readonly secret = process.env.LIVEKIT_API_SECRET ?? '';
  private timer?: NodeJS.Timeout;
  private working?: Promise<void>;

  constructor(private readonly db: Database, config: FixtureConfig, private readonly identity: Identity,
    private readonly social: Social, private readonly sync: Sync) {
    this.app = config.app;
    if (this.url && this.key && this.secret) {
      const url = new URL(this.url);
      if (!['ws:', 'wss:'].includes(url.protocol) || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
        throw new Error('IM_CALLS_URL must be a WebSocket origin.');
      }
      this.rooms = new RoomServiceClient(process.env.IM_CALLS_INTERNAL_URL || this.url, this.key, this.secret, { requestTimeout: 4 });
    }
  }

  async callSettings(q: Queryable = this.db.pool) {
    const { calls_allowed } = await required<{ calls_allowed: boolean }>(q,
      'SELECT calls_allowed FROM im.applications WHERE id=$1', [this.app]);
    return { calls_allowed, media_configured: !!this.rooms, enabled: calls_allowed && !!this.rooms };
  }

  async setCallSettings(allowed: boolean, actor: string) {
    const settings = await this.db.mutate(async q => {
      const updated = await q.query('UPDATE im.applications SET calls_allowed=$2 WHERE id=$1 AND calls_allowed<>$2',
        [this.app, allowed]);
      if (updated.rowCount) {
        if (!allowed) {
          const { rows } = await q.query<Call>("SELECT * FROM im.calls WHERE app_id=$1 AND state<>'ENDED'", [this.app]);
          for (const call of rows) await this.finish(q, call, 'ADMIN_ENDED');
        }
        await q.query(`INSERT INTO im.audit_logs(app_id,actor_subject,action,target_id,result)
          VALUES($1,$2,$3,'calls','SUCCESS')`, [this.app, 'service-admin:' + actor, allowed ? 'ENABLE_CALLS' : 'DISABLE_CALLS']);
      }
      return this.callSettings(q);
    });
    if (!allowed && this.rooms) this.wake();
    return settings;
  }

  private async requireEnabled(q: Queryable) {
    if (!this.rooms || !(await this.callSettings(q)).enabled) throw unavailable();
  }

  async endConversationCalls(q: Queryable, conversation: string) {
    const { rows } = await q.query<Call>(
      "SELECT * FROM im.calls WHERE app_id=$1 AND conversation_id=$2 AND state<>'ENDED'", [this.app, conversation]);
    for (const call of rows) await this.finish(q, call, 'ADMIN_ENDED');
  }

  onApplicationBootstrap() {
    if (!this.rooms) return;
    this.timer = setInterval(() => this.wake(), 700).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.working;
  }

  private wake() {
    this.working ??= this.reconcile().catch(() => {
      console.warn('Call state reconciliation failed.');
    }).finally(() => { this.working = undefined; });
  }

  private async get(q: Queryable, id: string) {
    if (!identifier.test(id)) throw invalid();
    return required<Call>(q, 'SELECT * FROM im.calls WHERE app_id=$1 AND id=$2', [this.app, id]);
  }

  private async members(q: Queryable, call: Call) {
    return (await q.query<Participant>('SELECT * FROM im.call_participants WHERE app_id=$1 AND call_id=$2', [this.app, call.id])).rows;
  }

  private async summarize(q: Queryable, p: Principal, call: Call) {
    const room = await conversationAccess(q, this.app, p, call.conversation_id);
    const members = await this.members(q, call);
    const mine = members.find(member => member.user_id === p.user_id);
    const title = room.kind === 'DIRECT'
      ? await first<{ label: string }>(q, "SELECT coalesce(nullif(display_name,''),username) AS label FROM im.users WHERE app_id=$1 AND id=$2",
        [this.app, counterpart(room, p.user_id)])
      : await first<{ label: string }>(q, 'SELECT name AS label FROM im.groups WHERE app_id=$1 AND id=$2', [this.app, room.group_id]);
    const direction = room.kind === 'GROUP' ? 'GROUP' : call.creator_id === p.user_id ? 'OUTGOING' : 'INCOMING';
    const settings = await first<{ muted: boolean }>(q,
      'SELECT muted FROM im.conversation_user_state WHERE app_id=$1 AND conversation_id=$2 AND user_id=$3',
      [this.app, call.conversation_id, p.user_id]);
    const { app_id: _tenant, ...view } = call as Call & { app_id: string };
    return { ...view, title: title?.label || '通话', direction,
      ...(room.kind === 'DIRECT' && { peer_user_id: counterpart(room, p.user_id) }),
      muted: settings?.muted ?? false,
      can_manage: room.role === 'OWNER' || room.role === 'ADMIN',
      participation: mine?.status ?? null,
      is_this_device: mine?.device_id === p.device_id && mine.session_id === p.session_id && mine.status !== 'LEFT',
      participant_count: members.filter(member => member.status === 'CONNECTED' || member.status === 'RECONNECTING').length,
      participants: direction === 'GROUP' && (mine?.status === 'CONNECTED' || mine?.status === 'JOINING' || mine?.status === 'RECONNECTING')
        ? members.filter(member => member.status === 'CONNECTED' || member.status === 'RECONNECTING')
          .map(member => ({ identity: member.identity, user_id: member.user_id })) : [],
    };
  }

  async active(p: Principal, conversation?: string) {
    if (!this.rooms || !(await this.callSettings()).enabled) return { enabled: false, call: null };
    const q = this.db.pool;
    if (conversation) await conversationAccess(q, this.app, p, conversation);
    const call = conversation
      ? await first<Call>(q, `SELECT * FROM im.calls WHERE app_id=$1 AND conversation_id=$2 AND state <> 'ENDED'
          AND (state <> 'PREPARING' OR creator_id=$3)`, [this.app, conversation, p.user_id])
      : await first<Call>(q, `SELECT c.* FROM im.calls c JOIN im.call_participants m
          ON m.app_id=c.app_id AND m.call_id=c.id WHERE c.app_id=$1 AND m.user_id=$2
          AND m.status <> 'LEFT' AND c.state <> 'ENDED'`, [this.app, p.user_id]);
    if (!call || expired(call.deadline_at)) return { enabled: true, call: null };
    try {
      if (call.kind === 'DIRECT') {
        const room = await conversationAccess(q, this.app, p, call.conversation_id);
        await this.social.assertFriends(q, p.user_id, counterpart(room, p.user_id));
      }
      return { enabled: true, call: await this.summarize(q, p, call) };
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) throw error;
      return { enabled: true, call: null };
    }
  }

  async view(p: Principal, id: string) {
    const call = await this.get(this.db.pool, id);
    if (call.state === 'PREPARING' && call.creator_id !== p.user_id) throw missing();
    if (call.kind === 'DIRECT' && call.state !== 'ENDED') {
      const room = await conversationAccess(this.db.pool, this.app, p, call.conversation_id);
      await this.social.assertFriends(this.db.pool, p.user_id, counterpart(room, p.user_id));
    }
    return this.summarize(this.db.pool, p, call);
  }

  async history(p: Principal, limit: number, before: string) {
    const { rows } = await this.db.pool.query<Call>(`SELECT c.* FROM im.calls c JOIN im.call_participants m
      ON m.app_id=c.app_id AND m.call_id=c.id JOIN im.conversations v ON v.app_id=c.app_id AND v.id=c.conversation_id
      WHERE c.app_id=$1 AND m.user_id=$2 AND c.state='ENDED' AND c.ended_at>now()-interval '30 days'
      AND ($3='' OR (c.created_at,c.id) < (SELECT created_at,id FROM im.calls WHERE app_id=$1 AND id=$3))
      AND NOT EXISTS (SELECT 1 FROM im.groups g WHERE g.app_id=c.app_id AND g.id=v.group_id AND g.banned)
      AND (c.kind='DIRECT' OR (m.joined_at IS NOT NULL AND EXISTS (SELECT 1 FROM im.group_members g
        WHERE g.app_id=c.app_id AND g.group_id=v.group_id AND g.user_id=$2 AND g.state='ACTIVE')))
      ORDER BY c.created_at DESC,c.id DESC LIMIT $4`, [this.app, p.user_id, before, limit + 1]);
    const items = [];
    for (const call of rows) {
      try { items.push(await this.summarize(this.db.pool, p, call)); }
      catch (error) { if (!(error instanceof ApiError) || (error.status !== 404 && error.code !== 'ROOM_BANNED')) throw error; }
    }
    return items;
  }

  private async replay(q: Queryable, p: Principal, request: string, fingerprint: string) {
    if (!identifier.test(request)) throw invalid();
    const old = await first<{ call_id: string; fingerprint: string }>(q,
      'SELECT call_id,fingerprint FROM im.call_requests WHERE app_id=$1 AND device_id=$2 AND request_id=$3',
      [this.app, p.device_id, request]);
    if (old && old.fingerprint !== fingerprint) throw fail(409, 'CALL_REQUEST_CONFLICT', 'Request ID was already used.');
    return old?.call_id;
  }

  private remember(q: Queryable, p: Principal, request: string, fingerprint: string, call: string) {
    return q.query('INSERT INTO im.call_requests VALUES($1,$2,$3,$4,$5)', [this.app, p.device_id, request, call, fingerprint]);
  }

  private async reserve(q: Queryable, call: Call, user: string, p?: Principal) {
    if (await first(q, "SELECT 1 FROM im.call_participants WHERE app_id=$1 AND user_id=$2 AND status <> 'LEFT'", [this.app, user])) throw busy();
    const { rowCount } = await q.query(`INSERT INTO im.call_participants
      (app_id,call_id,user_id,identity,session_id,device_id,status,deadline_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(app_id,call_id,user_id) DO UPDATE SET identity=excluded.identity,session_id=excluded.session_id,
      device_id=excluded.device_id,status=excluded.status,deadline_at=excluded.deadline_at
      WHERE NOT im.call_participants.evicted`,
    [this.app, call.id, user, newId('seat'), p?.session_id ?? null, p?.device_id ?? null, p ? 'JOINING' : 'INVITED',
      call.kind === 'DIRECT' ? call.deadline_at : after(20)]);
    if (!rowCount) throw missing();
  }

  private async queueRoom(q: Queryable, call: Call) {
    await q.query("INSERT INTO im.call_media_rooms(app_id,call_id,generation,name,status) VALUES($1,$2,$3,$4,'PENDING')",
      [this.app, call.id, call.generation, newId('rtc_' + this.db.instanceId)]);
  }

  private async changed(q: Queryable, call: Call, users: string[]) {
    const { version } = await required<{ version: string }>(q, 'UPDATE im.calls SET version=version+1 WHERE app_id=$1 AND id=$2 RETURNING version',
      [this.app, call.id]);
    await this.sync.emit(q, 'call.updated', call.id, { call_id: call.id, conversation_id: call.conversation_id, version }, ...users);
  }

  async start(p: Principal, conversation: string, request: string, mode: string) {
    if (!identifier.test(conversation) || (mode !== 'AUDIO' && mode !== 'VIDEO')) throw invalid();
    const result = await this.db.mutate(async q => {
      await this.requireEnabled(q);
      await this.identity.sessionPrincipal(q, p.session_id);
      const room = await conversationAccess(q, this.app, p, conversation);
      if (room.encryption_mode !== 'CLOUD' || room.kind === 'CHANNEL') throw missing();
      if (room.kind === 'DIRECT') await this.social.assertFriends(q, p.user_id, counterpart(room, p.user_id));
      const fingerprint = JSON.stringify(['START', conversation, mode]);
      const old = await this.replay(q, p, request, fingerprint);
      if (old) return this.get(q, old);
      const existing = await first<Call>(q, "SELECT * FROM im.calls WHERE app_id=$1 AND conversation_id=$2 AND state <> 'ENDED'", [this.app, conversation]);
      if (existing && !expired(existing.deadline_at)) {
        if (existing.state === 'PREPARING' && existing.creator_id !== p.user_id) throw fail(409, 'CALL_MEDIA_PENDING', 'Call is preparing.');
        await this.remember(q, p, request, fingerprint, existing.id);
        return existing;
      }
      if (room.kind === 'GROUP' && room.role === 'MEMBER') throw missing();
      if (existing) await this.finish(q, existing, existing.state === 'RINGING' ? 'NO_ANSWER' : 'TIMEOUT');
      const rate = await required<{ count: number }>(q, `SELECT count(*)::int AS count FROM im.calls WHERE app_id=$1
        AND creator_id=$2 AND created_at>now()-interval '1 minute'`, [this.app, p.user_id]);
      if (rate.count >= 10) throw fail(429, 'RATE_LIMITED', 'Too many calls.');
      const call = await required<Call>(q, `INSERT INTO im.calls
        (app_id,id,conversation_id,creator_id,kind,media_mode,state,deadline_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [this.app, newId('call'), conversation, p.user_id, room.kind, mode,
        room.kind === 'DIRECT' ? 'RINGING' : 'PREPARING', after(room.kind === 'DIRECT' ? 35 : 20)]);
      await this.reserve(q, call, p.user_id, p);
      if (room.kind === 'DIRECT') await this.reserve(q, call, counterpart(room, p.user_id));
      else await this.queueRoom(q, call);
      await this.remember(q, p, request, fingerprint, call.id);
      await this.changed(q, call, room.kind === 'DIRECT' ? await roomRecipients(q, this.app, room) : [p.user_id]);
      return call;
    });
    this.wake();
    return this.view(p, result.id);
  }

  private async finish(q: Queryable, call: Call, reason: string) {
    const members = await this.members(q, call);
    await q.query("UPDATE im.calls SET state='ENDED',ended_at=now(),deadline_at=NULL,end_reason=$3 WHERE app_id=$1 AND id=$2",
      [this.app, call.id, reason]);
    await q.query("UPDATE im.call_participants SET status='LEFT',deadline_at=NULL WHERE app_id=$1 AND call_id=$2", [this.app, call.id]);
    await q.query("UPDATE im.call_media_rooms SET status='RETIRE' WHERE app_id=$1 AND call_id=$2 AND status<>'DELETED'", [this.app, call.id]);
    await this.changed(q, call, [...members.map(member => member.user_id), ...await this.groupAudience(q, call)]);
  }

  private async groupAudience(q: Queryable, call: Call) {
    if (call.kind === 'DIRECT' || call.state === 'PREPARING') return [];
    const { rows } = await q.query<{ user_id: string }>(`SELECT m.user_id FROM im.conversations c
      JOIN im.group_members m ON m.app_id=c.app_id AND m.group_id=c.group_id AND m.state='ACTIVE'
      WHERE c.app_id=$1 AND c.id=$2`, [this.app, call.conversation_id]);
    return rows.map(member => member.user_id);
  }

  private async depart(q: Queryable, call: Call, member: Participant, evicted: boolean, rotate = evicted) {
    await q.query("UPDATE im.call_participants SET status='LEFT',deadline_at=NULL,evicted=$4 WHERE app_id=$1 AND call_id=$2 AND user_id=$3",
      [this.app, call.id, member.user_id, evicted]);
    if (rotate) {
      await q.query("UPDATE im.call_media_rooms SET status='RETIRE' WHERE app_id=$1 AND call_id=$2 AND generation=$3 AND status<>'DELETED'",
        [this.app, call.id, call.generation]);
      const next = await required<Call>(q, 'UPDATE im.calls SET generation=generation+1 WHERE app_id=$1 AND id=$2 RETURNING *',
        [this.app, call.id]);
      await q.query(`UPDATE im.call_participants SET status='RECONNECTING',deadline_at=$3
        WHERE app_id=$1 AND call_id=$2 AND status<>'LEFT'`, [this.app, call.id, after(30)]);
      await this.queueRoom(q, next);
    }
    const remaining = await first(q, "SELECT 1 FROM im.call_participants WHERE app_id=$1 AND call_id=$2 AND status <> 'LEFT'", [this.app, call.id]);
    if (!remaining) await q.query('UPDATE im.calls SET deadline_at=$3 WHERE app_id=$1 AND id=$2', [this.app, call.id, after(30)]);
    await this.changed(q, call, [member.user_id, ...await this.groupAudience(q, call)]);
  }

  async action(p: Principal, id: string, request: string, action: string, target?: string) {
    if (!['ACCEPT', 'DECLINE', 'CANCEL', 'JOIN', 'LEAVE', 'END', 'REMOVE_PARTICIPANT'].includes(action)
        || (action === 'REMOVE_PARTICIPANT' ? !target || !identifier.test(target) : target !== undefined)) throw invalid();
    await this.db.mutate(async q => {
      await this.requireEnabled(q);
      await this.identity.sessionPrincipal(q, p.session_id);
      const call = await this.get(q, id);
      const room = await conversationAccess(q, this.app, p, call.conversation_id);
      const fingerprint = JSON.stringify([id, action, target ?? null]);
      if (await this.replay(q, p, request, fingerprint)) return;
      const members = await this.members(q, call);
      const mine = members.find(member => member.user_id === p.user_id);
      const ownDevice = mine?.session_id === p.session_id && mine?.device_id === p.device_id && mine.status !== 'LEFT';
      if (call.state === 'ENDED' || expired(call.deadline_at)) throw ended();
      if (call.kind === 'DIRECT') {
        await this.social.assertFriends(q, p.user_id, counterpart(room, p.user_id));
        const incoming = call.creator_id !== p.user_id;
        if (action === 'ACCEPT' && incoming) {
          if (call.state !== 'RINGING' || mine?.status !== 'INVITED') {
            throw fail(409, 'CALL_ALREADY_ANSWERED', 'Another device already answered.');
          }
          const deadline = after(20);
          await q.query("UPDATE im.calls SET state='CONNECTING',deadline_at=$3 WHERE app_id=$1 AND id=$2", [this.app, id, deadline]);
          await q.query(`UPDATE im.call_participants SET deadline_at=$3,
            session_id=CASE WHEN user_id=$4 THEN $5 ELSE session_id END,
            device_id=CASE WHEN user_id=$4 THEN $6 ELSE device_id END,status='JOINING'
            WHERE app_id=$1 AND call_id=$2`, [this.app, id, deadline, p.user_id, p.session_id, p.device_id]);
          await this.queueRoom(q, call);
          await this.changed(q, call, members.map(member => member.user_id));
        } else if (action === 'DECLINE' && incoming && call.state === 'RINGING') await this.finish(q, call, 'DECLINED');
        else if (action === 'CANCEL' && ownDevice && !incoming && call.state === 'RINGING') await this.finish(q, call, 'CANCELED');
        else if (action === 'END' && ownDevice && call.state !== 'RINGING') await this.finish(q, call, 'HUNG_UP');
        else throw fail(409, 'CALL_STATE_CHANGED', 'Call state changed.');
      } else if (action === 'JOIN' && call.state === 'ACTIVE') {
        if (!ownDevice) {
          if (members.filter(member => member.status !== 'LEFT').length >= capacity) throw fail(409, 'CALL_FULL', 'The call is full.');
          await this.reserve(q, call, p.user_id, p);
          await q.query('UPDATE im.calls SET deadline_at=NULL WHERE app_id=$1 AND id=$2', [this.app, id]);
          await this.changed(q, call, [p.user_id]);
        }
      } else if (action === 'LEAVE' && ownDevice) {
        if (call.state === 'PREPARING') await this.finish(q, call, 'CANCELED');
        else await this.depart(q, call, mine, false);
      } else if ((room.role === 'OWNER' || room.role === 'ADMIN') && action === 'END') {
        await this.finish(q, call, 'ADMIN_ENDED');
      } else if ((room.role === 'OWNER' || room.role === 'ADMIN') && action === 'REMOVE_PARTICIPANT' && target !== p.user_id) {
        const member = members.find(member => member.user_id === target && member.status !== 'LEFT');
        if (!member) throw missing();
        const role = await first<{ role: string }>(q, "SELECT role FROM im.group_members WHERE app_id=$1 AND group_id=$2 AND user_id=$3 AND state='ACTIVE'",
          [this.app, room.group_id, target]);
        if (role?.role === 'OWNER' || (role?.role === 'ADMIN' && room.role !== 'OWNER')) throw missing();
        await this.depart(q, call, member, true);
      } else throw missing();
      await this.remember(q, p, request, fingerprint, id);
    });
    this.wake();
    return this.view(p, id);
  }

  private async grant(q: Queryable, p: Principal, id: string) {
    const call = await this.get(q, id);
    const room = await conversationAccess(q, this.app, p, call.conversation_id);
    if (call.kind === 'DIRECT') await this.social.assertFriends(q, p.user_id, counterpart(room, p.user_id));
    if (call.state === 'RINGING' || call.state === 'ENDED' || expired(call.deadline_at)) throw ended();
    const member = await required<Participant>(q, `SELECT * FROM im.call_participants WHERE app_id=$1 AND call_id=$2 AND user_id=$3
      AND device_id=$4 AND session_id=$5 AND status IN ('JOINING','CONNECTED','RECONNECTING')`,
    [this.app, id, p.user_id, p.device_id, p.session_id]);
    if (expired(member.deadline_at)) throw ended();
    return { call, member };
  }

  async token(p: Principal, id: string) {
    return this.db.mutate(async q => {
      await this.requireEnabled(q);
      await this.identity.sessionPrincipal(q, p.session_id);
      const { call, member } = await this.grant(q, p, id);
      const room = await first<{ name: string }>(q, "SELECT name FROM im.call_media_rooms WHERE app_id=$1 AND call_id=$2 AND generation=$3 AND status='READY'",
        [this.app, id, call.generation]);
      if (!room) throw fail(409, 'CALL_MEDIA_PENDING', 'Media room is preparing.');
      const profile = await required<{ name: string }>(q, "SELECT coalesce(nullif(display_name,''),username) AS name FROM im.users WHERE app_id=$1 AND id=$2", [this.app, p.user_id]);
      const token = new AccessToken(this.key, this.secret, { identity: member.identity, name: profile.name, ttl: 60 });
      token.addGrant({ room: room.name, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false,
        canPublishSources: [TrackSource.MICROPHONE, TrackSource.CAMERA] });
      return { url: this.url!, token: await token.toJwt(), generation: call.generation };
    });
  }

  async admit(token: string) {
    if (!this.rooms || !token) throw missing();
    let claims;
    try { claims = await new TokenVerifier(this.key, this.secret).verify(token); } catch { throw missing(); }
    if (!claims.sub || !claims.video?.room || !claims.video.roomJoin) throw missing();
    const { sub, video } = claims;
    await this.db.mutate(async q => {
      await this.requireEnabled(q);
      const entry = await required<{ call_id: string; session_id: string; generation: number }>(q, `SELECT m.call_id,m.session_id,r.generation
        FROM im.call_participants m JOIN im.call_media_rooms r ON r.app_id=m.app_id AND r.call_id=m.call_id
        WHERE m.app_id=$1 AND m.identity=$2 AND r.name=$3 AND r.status='READY' AND m.status <> 'LEFT'`,
      [this.app, sub, video.room]);
      const p = await this.identity.sessionPrincipal(q, entry.session_id);
      const { call, member } = await this.grant(q, p, entry.call_id);
      if (call.generation !== entry.generation || member.identity !== sub) throw missing();
    });
  }

  async webhook(body: string, authorization: string | undefined) {
    if (!this.rooms) throw missing();
    let event;
    try {
      event = await new WebhookReceiver(this.key, this.secret).receive(body, authorization);
    } catch { throw missing(); }
    if (event.room?.name && await first(this.db.pool,
      "SELECT 1 FROM im.call_media_rooms WHERE app_id=$1 AND name=$2 AND status<>'DELETED'", [this.app, event.room.name])) this.wake();
  }

  private async validSeat(q: Queryable, call: Call, member: Participant) {
    try {
      if (member.session_id) await this.identity.sessionPrincipal(q, member.session_id);
      if (call.kind === 'DIRECT') {
        const room = await required<{ user_low_id: string; user_high_id: string }>(q,
          'SELECT user_low_id,user_high_id FROM im.conversations WHERE app_id=$1 AND id=$2', [this.app, call.conversation_id]);
        await this.social.assertFriends(q, room.user_low_id, room.user_high_id);
      } else {
        await required(q, `SELECT 1 FROM im.group_members m JOIN im.conversations c ON c.app_id=m.app_id AND c.group_id=m.group_id
          WHERE c.app_id=$1 AND c.id=$2 AND m.user_id=$3 AND m.state='ACTIVE'`, [this.app, call.conversation_id, member.user_id]);
      }
      return true;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) throw error;
      return false;
    }
  }

  private async sweep() {
    await this.db.mutate(async q => {
      const { rows } = await q.query<Call>("SELECT * FROM im.calls WHERE app_id=$1 AND state<>'ENDED'", [this.app]);
      for (const call of rows) {
        if (expired(call.deadline_at)) {
          await this.finish(q, call, call.state === 'RINGING' ? 'NO_ANSWER' : call.state === 'ACTIVE' ? 'EMPTY' : 'TIMEOUT');
          continue;
        }
        for (const member of await this.members(q, call)) {
          if (member.status === 'LEFT') continue;
          const valid = await this.validSeat(q, call, member);
          if (valid && (!expired(member.deadline_at) || call.state === 'RINGING')) continue;
          if (call.kind === 'DIRECT' || call.state === 'PREPARING') {
            await this.finish(q, call, valid ? 'NETWORK_LOST' : 'ACCESS_CHANGED');
            break;
          }
          const current = await this.get(q, call.id);
          await this.depart(q, current, member, false, !valid);
        }
      }
      await q.query(`DELETE FROM im.calls c WHERE c.app_id=$1 AND c.ended_at<now()-interval '30 days'
        AND NOT EXISTS (SELECT 1 FROM im.call_media_rooms r WHERE r.app_id=c.app_id AND r.call_id=c.id AND r.status<>'DELETED')`, [this.app]);
    });
  }

  private async reconcile() {
    const rooms = this.rooms!;
    const lock = await this.db.pool.connect();
    try {
      const { acquired } = await required<{ acquired: boolean }>(lock,
        "SELECT pg_try_advisory_lock(hashtextextended($1, 1)) AS acquired", [this.app]);
      if (!acquired) return;
      try {
        await this.sweep();
        const { rows } = await lock.query<MediaRoom>(`SELECT r.* FROM im.call_media_rooms r WHERE r.app_id=$1
          AND r.status<>'DELETED' AND (r.status<>'PENDING' OR NOT EXISTS (SELECT 1 FROM im.call_media_rooms old
            WHERE old.app_id=r.app_id AND old.call_id=r.call_id AND old.generation<r.generation AND old.status<>'DELETED'))
          ORDER BY CASE r.status WHEN 'RETIRE' THEN 0 WHEN 'PENDING' THEN 1 ELSE 2 END,r.checked_at LIMIT 40`, [this.app]);
        for (let i = 0; i < rows.length; i += 8) {
          await Promise.all(rows.slice(i, i + 8).map(async room => {
            try { await this.reconcileRoom(rooms, room); }
            catch { console.warn('Media room reconciliation will retry.'); }
          }));
        }
      } finally {
        await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 1))", [this.app]);
      }
    } finally {
      lock.release();
    }
  }

  private async reconcileRoom(rooms: RoomServiceClient, room: MediaRoom) {
    const q = this.db.pool;
    const key = [this.app, room.call_id, room.generation];
    if (room.status === 'RETIRE') {
      try { await rooms.deleteRoom(room.name); } catch (error) {
        if (!(error instanceof Error) || !('status' in error) || error.status !== 404) throw error;
      }
      await q.query("UPDATE im.call_media_rooms SET status='DELETED' WHERE app_id=$1 AND call_id=$2 AND generation=$3 AND status='RETIRE'", key);
      return;
    }
    if (room.status === 'PENDING') {
      const call = await this.get(q, room.call_id);
      await rooms.createRoom({ name: room.name, maxParticipants: call.kind === 'DIRECT' ? 2 : capacity,
        emptyTimeout: 60, departureTimeout: 60 });
      await q.query("UPDATE im.call_media_rooms SET status='READY' WHERE app_id=$1 AND call_id=$2 AND generation=$3 AND status='PENDING'", key);
      return;
    }
    let remote: ParticipantInfo[];
    try { remote = await rooms.listParticipants(room.name); } catch (error) {
      if (!(error instanceof Error) || !('status' in error) || error.status !== 404) throw error;
      remote = [];
    }
    const active = new Set(remote.filter(member => member.state === ParticipantInfo_State.ACTIVE).map(member => member.identity));
    const stale = await this.db.mutate(async tx => {
      const call = await this.get(tx, room.call_id);
      if (call.state === 'ENDED' || call.generation !== room.generation) return [];
      const members = (await this.members(tx, call)).filter(member => member.status !== 'LEFT');
      let changed = false;
      for (const member of members) {
        if (active.has(member.identity) && member.status !== 'CONNECTED') {
          await tx.query(`UPDATE im.call_participants SET status='CONNECTED',deadline_at=NULL,joined_at=coalesce(joined_at,now())
            WHERE app_id=$1 AND identity=$2`, [this.app, member.identity]);
          member.status = 'CONNECTED';
          changed = true;
        } else if (!active.has(member.identity) && member.status === 'CONNECTED') {
          await tx.query("UPDATE im.call_participants SET status='RECONNECTING',deadline_at=$3 WHERE app_id=$1 AND identity=$2",
            [this.app, member.identity, after(20)]);
          member.status = 'RECONNECTING';
          changed = true;
        }
      }
      const threshold = call.kind === 'DIRECT' ? 2 : 1;
      if (call.state !== 'ACTIVE' && members.filter(member => member.status === 'CONNECTED').length >= threshold) {
        await tx.query("UPDATE im.calls SET state='ACTIVE',connected_at=now(),deadline_at=NULL WHERE app_id=$1 AND id=$2", [this.app, call.id]);
        call.state = 'ACTIVE';
        changed = true;
      }
      if (changed) await this.changed(tx, call, [...members.map(member => member.user_id), ...await this.groupAudience(tx, call)]);
      return remote.filter(member => !members.some(seat => seat.identity === member.identity)).map(member => member.identity);
    });
    for (const identity of stale) await rooms.removeParticipant(room.name, identity);
    await q.query('UPDATE im.call_media_rooms SET checked_at=now() WHERE app_id=$1 AND call_id=$2 AND generation=$3', key);
  }
}

@Module({ imports: [IdentityModule, SocialModule, SyncModule], providers: [Calls], exports: [Calls] })
export class CallsModule {}

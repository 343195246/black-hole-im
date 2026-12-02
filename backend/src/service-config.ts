import { Injectable, Module } from '@nestjs/common';
import { newMessageAlert, prepareApnsProbe, prepareFcmProbe } from './push-probes.js';
import bcrypt from 'bcryptjs';
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { Database, FixtureConfig, fail, first, invalid, missing, required, unauthorized, unavailable, type Queryable } from './core.js';
import { normalizeSettings, prepareProbe, prepareVerificationDelivery, serviceKinds, type ServiceKind, type Settings } from './service-probes.js';

const cookieName = 'im_service_config_session';
const sessionAge = 30 * 60 * 1000;
type Session = { subject_id: string; csrf_token: string; expires_at: number };
type Revision = {
  revision: number; settings: Settings; credential: Buffer | null; saved_at: Date;
  tested_at: Date | null; test_passed: boolean | null; enabled_at: Date | null; active: boolean;
};

function summary(row?: Revision) {
  if (!row) return null;
  const { credential, active: _active, ...metadata } = row;
  return { ...metadata, credential_set: credential !== null };
}

export function serviceKind(value: string): ServiceKind {
  if (!serviceKinds.some(kind => kind === value)) throw missing();
  return value as ServiceKind;
}

@Injectable()
export class ServiceConfigAdmin {
  private readonly user = process.env.IM_SERVICE_ADMIN_USER || '';
  private readonly passwordHash = process.env.IM_SERVICE_ADMIN_PASSWORD_HASH || '';
  private readonly origin = process.env.IM_SERVICE_ADMIN_ORIGIN || '';
  private readonly key = Buffer.from(process.env.IM_SERVICE_CONFIG_KEY || '', 'base64');
  private readonly sessions = new Map<string, Session>();
  private readonly testPending = new Set<ServiceKind>();
  private readonly lastTest = new Map<ServiceKind, number>();
  private signInWindow = 0;
  private attempts = 0;

  constructor(private readonly db: Database, private readonly config: FixtureConfig) {}

  private get app() { return this.config.app; }

  async notifyDevice(provider: string, recipient: string, environment: string, ttlSeconds: number) {
    const kind = provider.toLowerCase();
    if (kind !== 'apns' && kind !== 'fcm') throw unavailable();
    const row = await first<Revision>(this.db.pool,
      'SELECT revision,settings,credential FROM im.service_config_revisions WHERE app_id=$1 AND kind=$2 AND active', [this.app, kind]);
    if (!row || (kind === 'apns' && row.settings.environment !== environment)) throw unavailable();
    const deliver = kind === 'apns' ? prepareApnsProbe : prepareFcmProbe;
    await deliver(row.settings, this.readCredential(kind, row), recipient, newMessageAlert, ttlSeconds)();
  }

  async deliverCode(kind: 'sms' | 'smtp', recipient: string, code: string) {
    const row = await first<Revision>(this.db.pool,
      'SELECT revision,settings,credential FROM im.service_config_revisions WHERE app_id=$1 AND kind=$2 AND active', [this.app, kind]);
    try {
      if (row) {
        await prepareVerificationDelivery(kind, row.settings, this.readCredential(kind, row), recipient, code)();
        return;
      }
    } catch {
      // Provider responses can contain recipient details.
    }
    throw fail(503, 'DELIVERY_UNAVAILABLE', 'Verification delivery is unavailable.');
  }

  async attachmentStorage(q: Queryable, revision?: number) {
    const row = await first<Revision>(q, `SELECT revision,settings,credential FROM im.service_config_revisions
      WHERE app_id=$1 AND kind='minio' AND
        (($2::integer IS NULL AND active) OR (revision=$2 AND enabled_at IS NOT NULL))`, [this.app, revision ?? null]);
    if (!row) {
      if (revision !== undefined) throw fail(503, 'CONFIG_CREDENTIAL_UNAVAILABLE', 'The attachment storage is unavailable.');
      return null;
    }
    return { revision: row.revision, settings: row.settings, credential: this.readCredential('minio', row) };
  }

  private available() {
    if (!this.user || !/^\$2[aby]\$1[0-4]\$[./A-Za-z0-9]{53}$/.test(this.passwordHash) || this.key.length !== 32) {
      throw fail(503, 'SERVICE_ADMIN_UNAVAILABLE', 'Configure a service administrator and encryption key.');
    }
  }

  private checkOrigin(req: Request) {
    const received = req.get('origin');
    if (received) {
      const expected = this.origin || (this.config.production ? process.env.IM_MEDIA_ORIGIN : 'http://' + req.get('host'));
      try {
        const origin = new URL(received);
        if (origin.origin === received && received === expected) {
          if (origin.protocol === 'https:') return true;
          if (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) return false;
        }
      } catch { /* Invalid origins are rejected below. */ }
    }
    throw fail(403, 'FORBIDDEN', 'Invalid request origin.');
  }

  private cookie(req: Request) {
    return req.headers.cookie?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  }

  session(req: Request, mutation = false) {
    this.available();
    const id = this.cookie(req);
    const session = id && this.sessions.get(id);
    if (!session || session.expires_at <= Date.now()) {
      if (id) this.sessions.delete(id);
      throw unauthorized();
    }
    if (mutation) {
      this.checkOrigin(req);
      const csrf = req.get('x-csrf-token') || '';
      if (Buffer.byteLength(csrf) !== session.csrf_token.length ||
          !timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf_token))) throw fail(403, 'FORBIDDEN', 'Invalid session confirmation.');
    }
    return session;
  }

  async login(req: Request, res: Response, user: string, password: string) {
    this.available();
    const secure = this.checkOrigin(req);
    const now = Date.now();
    if (now > this.signInWindow) {
      this.attempts = 0;
      this.signInWindow = now + 60_000;
    }
    if (++this.attempts > 8) throw fail(429, 'RATE_LIMITED', 'Retry later.');
    if (Buffer.byteLength(password) > 72 || !await bcrypt.compare(password, this.passwordHash) || user !== this.user) throw unauthorized();
    this.attempts = 0;
    const previous = this.cookie(req);
    if (previous) this.sessions.delete(previous);
    for (const [id, session] of this.sessions) if (session.expires_at <= now) this.sessions.delete(id);
    if (this.sessions.size >= 16) this.sessions.delete(this.sessions.keys().next().value!);
    const id = randomBytes(32).toString('base64url');
    const session = { subject_id: this.user, csrf_token: randomBytes(24).toString('base64url'), expires_at: now + sessionAge };
    this.sessions.set(id, session);
    res.cookie(cookieName, id, { httpOnly: true, secure, path: '/', sameSite: 'strict', maxAge: sessionAge });
    return session;
  }

  logout(req: Request, res: Response) {
    this.session(req, true);
    this.sessions.delete(this.cookie(req)!);
    res.clearCookie(cookieName, { httpOnly: true, path: '/', sameSite: 'strict', secure: this.origin.startsWith('https:') });
  }

  async list(req: Request) {
    this.session(req);
    const { rows } = await this.db.pool.query<Omit<Revision, 'credential'> & { kind: ServiceKind; credential_set: boolean }>(`
      SELECT kind,revision,settings,credential IS NOT NULL AS credential_set,saved_at,tested_at,test_passed,enabled_at,active
      FROM im.service_config_revisions r WHERE app_id=$1 AND
      (active OR revision=(SELECT max(revision) FROM im.service_config_revisions WHERE app_id=r.app_id AND kind=r.kind))`, [this.app]);
    return serviceKinds.map(kind => {
      const status = rows.filter(row => row.kind === kind);
      const present = (row?: typeof rows[number]) => {
        if (!row) return null;
        const { kind: _kind, active: _active, ...fields } = row;
        return fields;
      };
      return { kind, active: present(status.find(row => row.active)), draft: present(status.find(row => !row.active)) };
    });
  }

  private latest(q: Queryable, kind: ServiceKind) {
    return first<Revision>(q, 'SELECT * FROM im.service_config_revisions WHERE app_id=$1 AND kind=$2 ORDER BY revision DESC LIMIT 1', [this.app, kind]);
  }

  private credential(kind: ServiceKind, revision: number, value: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([this.app, kind, revision])));
    return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  }

  private readCredential(kind: ServiceKind, row?: Revision) {
    const stored = row?.credential;
    if (!stored) return '';
    try {
      const cipher = createDecipheriv('aes-256-gcm', this.key, stored.subarray(0, 12));
      cipher.setAAD(Buffer.from(JSON.stringify([this.app, kind, row.revision])));
      cipher.setAuthTag(stored.subarray(-16));
      return Buffer.concat([cipher.update(stored.subarray(12, -16)), cipher.final()]).toString('utf8');
    } catch { throw fail(503, 'CONFIG_CREDENTIAL_UNAVAILABLE', 'The saved credential cannot be opened.'); }
  }

  private async audit(q: Queryable, actor: string, kind: ServiceKind, revision: number, action: string, result = 'SUCCESS') {
    await q.query('INSERT INTO im.audit_logs(app_id,actor_subject,action,target_id,result) VALUES($1,$2,$3,$4,$5)',
      [this.app, 'service-admin:' + actor, action, kind + ':' + revision, result]);
  }

  private conflict() { return fail(409, 'CONFIG_CHANGED', 'The configuration changed. Reload it and try again.'); }

  save(req: Request, kind: ServiceKind, previous: number, raw: unknown, secret: string) {
    const actor = this.session(req, true).subject_id;
    const settings = normalizeSettings(kind, raw);
    const credentialLimit = kind === 'fcm' ? 16384 : 4096;
    if (previous < 0 || Buffer.byteLength(secret) > credentialLimit) throw invalid();
    return this.db.mutate(async tx => {
      const latest = await this.latest(tx, kind);
      if (previous !== (latest?.revision ?? 0)) throw this.conflict();
      const revision = previous + 1;
      const value = secret || this.readCredential(kind, latest);
      const row = await required<Revision>(tx, `INSERT INTO im.service_config_revisions(app_id,kind,revision,settings,credential)
        VALUES($1,$2,$3,$4,$5) RETURNING *`, [this.app, kind, revision, settings, value ? this.credential(kind, revision, value) : null]);
      await this.audit(tx, actor, kind, revision, 'service_config.save');
      return summary(row);
    });
  }

  async test(req: Request, kind: ServiceKind, revision: number, recipient: string) {
    const actor = this.session(req, true).subject_id;
    const latest = await this.latest(this.db.pool, kind);
    if (!latest || latest.revision !== revision || latest.active) throw this.conflict();
    const probe = prepareProbe(kind, latest.settings, this.readCredential(kind, latest), recipient);
    if (this.testPending.has(kind) || Date.now() - (this.lastTest.get(kind) ?? 0) < 5000) {
      throw fail(429, 'RATE_LIMITED', 'Retry later.');
    }
    this.testPending.add(kind);
    this.lastTest.set(kind, Date.now());
    try {
      let passed = false;
      try { await probe(); passed = true; } catch { /* Report a sanitized failure to the operator. */ }
      return await this.db.mutate(async tx => {
        const current = await this.latest(tx, kind);
        await this.audit(tx, actor, kind, revision, 'service_config.test', passed ? 'SUCCESS' : 'FAILED');
        if (current?.revision !== revision || current.active) return null;
        const row = await required<Revision>(tx, `UPDATE im.service_config_revisions SET tested_at=now(),test_passed=$4
          WHERE app_id=$1 AND kind=$2 AND revision=$3 RETURNING *`, [this.app, kind, revision, passed]);
        return summary(row);
      }).then(result => { if (!result) throw this.conflict(); return result; });
    } finally { this.testPending.delete(kind); }
  }

  enable(req: Request, kind: ServiceKind, revision: number) {
    const actor = this.session(req, true).subject_id;
    return this.db.mutate(async tx => {
      const row = await this.latest(tx, kind);
      if (!row || row.revision !== revision) throw this.conflict();
      if (row.active) return summary(row);
      if (this.testPending.has(kind) || row.test_passed !== true) throw fail(409, 'CONFIG_TEST_REQUIRED', 'Test this draft before enabling it.');
      await tx.query('UPDATE im.service_config_revisions SET active=false WHERE app_id=$1 AND kind=$2 AND active', [this.app, kind]);
      const enabled = await required<Revision>(tx, `UPDATE im.service_config_revisions SET active=true,enabled_at=now()
        WHERE app_id=$1 AND kind=$2 AND revision=$3 RETURNING *`, [this.app, kind, revision]);
      await this.audit(tx, actor, kind, revision, 'service_config.enable');
      return summary(enabled);
    });
  }
}

@Module({ providers: [ServiceConfigAdmin], exports: [ServiceConfigAdmin] })
export class ServiceConfigModule {}

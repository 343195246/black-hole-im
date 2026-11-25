import { Injectable, Module } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  ApiError, Database, FixtureConfig, Tokens, fail, first, identifier, invalid, newId, nowSeconds,
  required, sqlState, unauthorized, type Principal, type Queryable,
} from './core.js';

export type DeviceProof = { challenge_id: string; payload: Buffer };
type AccessClaim = { App: string; Session: string; Expires: number };
const phoneNumber = /^\+[1-9][0-9]{1,14}$/;
const usernamePattern = /^[A-Za-z][A-Za-z0-9_]{2,31}$/;
const smsPattern = /^[0-9]{6}$/;
const passwordInput = (password: string) => createHash('sha256').update(password).digest('hex');
const validPassword = (password: string) => Buffer.byteLength(password) <= 128 && [...password].length >= 6;
const later = (minutes: number) => new Date(Date.now() + minutes * 60000);

@Injectable()
export class Identity {
  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly tokens: Tokens) {}

  async authenticate(token: string, active: boolean) {
    const claim = this.tokens.unseal<AccessClaim>('access', token);
    if (!claim || claim.App !== this.config.app) throw unauthorized();
    if (claim.Expires <= nowSeconds()) throw fail(401, 'TOKEN_EXPIRED', 'Session expired.');
    return this.sessionPrincipal(this.db.pool, claim.Session, active);
  }

  async sessionPrincipal(q: Queryable, sessionId: string, active = true): Promise<Principal> {
    const row = await first<Principal & { revoked: boolean }>(q, `
      SELECT d.user_id,d.id AS device_id,d.status,a.id AS session_id,a.revoked_at IS NOT NULL AS revoked
      FROM im.auth_sessions a JOIN im.user_devices d ON d.app_id=a.app_id AND d.id=a.device_id
      WHERE a.app_id=$1 AND a.id=$2 AND a.expires_at>now()`, [this.config.app, sessionId]);
    if (!row) throw unauthorized();
    if (row.status === 'REVOKED') throw fail(403, 'DEVICE_REVOKED', 'Device revoked.');
    if (row.revoked) throw unauthorized();
    if (active && row.status !== 'ACTIVE') throw fail(403, 'DEVICE_NOT_VERIFIED', 'Verify this device first.');
    return row;
  }

  private sessionResponse(id: string, device: string, status: string, refresh: string) {
    const expires = nowSeconds() + 900;
    return {
      access_token: this.tokens.seal('access', { App: this.config.app, Session: id, Expires: expires }),
      refresh_token: refresh, expires_at: new Date(expires * 1000), device_id: device, device_status: status,
    };
  }

  async sms(phone: string) {
    if (!phoneNumber.test(phone)) throw invalid();
    const app = this.config.app;
    const id = newId('verify');
    const expires = later(5);
    await this.db.mutate(async tx => {
      if (this.config.profile === 'strict') {
        const { retry_after } = await required<{ retry_after: number }>(tx, `
          SELECT greatest(
            0,
            ceil(extract(epoch FROM max(created_at)+interval '60 seconds'-statement_timestamp())),
            CASE WHEN count(*)=3 THEN
              ceil(extract(epoch FROM min(created_at)+interval '1 hour'-statement_timestamp()))
            END
          )::int AS retry_after
          FROM (
            SELECT created_at FROM im.auth_verification_requests
            WHERE app_id=$1 AND phone_e164=$2 AND purpose='REGISTER_PHONE'
              AND created_at>statement_timestamp()-interval '1 hour'
            ORDER BY created_at DESC LIMIT 3
          ) AS recent`, [app, phone]);
        if (retry_after > 0) throw new ApiError(429, 'RATE_LIMITED', 'Retry later.', retry_after);
      }
      await tx.query(`UPDATE im.auth_verification_requests SET consumed_at=now()
        WHERE app_id=$1 AND phone_e164=$2 AND purpose='REGISTER_PHONE' AND consumed_at IS NULL`, [app, phone]);
      await tx.query(`INSERT INTO im.auth_verification_requests(app_id,id,purpose,phone_e164,code_digest,expires_at)
        VALUES($1,$2,'REGISTER_PHONE',$3,$4,$5)`, [app, id, phone, this.tokens.digest('sms:' + id, this.config.sms), expires]);
    });
    return { verification_id: id, expires_at: expires, resend_after_seconds: this.config.profile === 'strict' ? 60 : 0 };
  }

  async register(id: string, code: string, username: string, password: string) {
    if (!identifier.test(id) || !smsPattern.test(code) || !usernamePattern.test(username) || !validPassword(password)) throw invalid();
    const hash = await bcrypt.hash(passwordInput(password), 10);
    const app = this.config.app;
    const user = newId('usr');
    const accepted = await this.db.mutate(async tx => {
      const verification = await first<{ phone_e164: string; code_digest: Buffer }>(tx, `
        SELECT phone_e164,code_digest FROM im.auth_verification_requests
        WHERE app_id=$1 AND id=$2 AND purpose='REGISTER_PHONE' AND ($3 OR attempt_count<5)
        AND consumed_at IS NULL AND expires_at>now() FOR UPDATE`, [app, id, this.config.profile === 'development']);
      if (!verification) return false;
      const expected = this.tokens.digest('sms:' + id, code);
      if (verification.code_digest.length !== expected.length || !timingSafeEqual(verification.code_digest, expected)) {
        if (this.config.profile === 'strict') {
          await tx.query('UPDATE im.auth_verification_requests SET attempt_count=attempt_count+1 WHERE app_id=$1 AND id=$2', [app, id]);
        }
        return false;
      }
      await tx.query('UPDATE im.auth_verification_requests SET consumed_at=now() WHERE app_id=$1 AND id=$2', [app, id]);
      try {
        await tx.query(`INSERT INTO im.users(app_id,id,username,username_normalized,phone_e164,phone_verified_at,password_hash,display_name)
          VALUES($1,$2,$3,$4,$5,now(),$6,$3)`, [app, user, username, username.toLowerCase(), verification.phone_e164, hash]);
      } catch (error) {
        if (sqlState(error) === '23505') throw fail(409, 'REGISTRATION_UNAVAILABLE', 'Registration unavailable.');
        throw error;
      }
      await tx.query('INSERT INTO im.sync_streams(app_id,user_id) VALUES($1,$2)', [app, user]);
      return true;
    });
    if (!accepted) throw fail(400, 'VERIFICATION_INVALID', 'The verification code is invalid or expired.');
    return { user_id: user, username };
  }

  async login(phone: string, password: string, name: string, device: string, proof?: DeviceProof) {
    if (!phoneNumber.test(phone) || !validPassword(password)
      || !name.trim() || Buffer.byteLength(name) > 80 || Boolean(device) !== Boolean(proof)) throw invalid();
    const app = this.config.app;
    const user = await first<{ id: string; password_hash: string }>(this.db.pool,
      'SELECT id,password_hash FROM im.users WHERE app_id=$1 AND phone_e164=$2 AND phone_verified_at IS NOT NULL', [app, phone]);
    if (!user || !await bcrypt.compare(passwordInput(password), user.password_hash)) throw unauthorized();

    const id = newId('session');
    const refresh = newId('refresh');
    const { deviceId, status } = await this.db.mutate(async tx => {
      const deviceId = device || newId('dev');
      let status = 'PENDING_VERIFICATION';
      if (!device) {
        await tx.query(`INSERT INTO im.user_devices(app_id,id,user_id,name,status,last_seen_at)
          VALUES($1,$2,$3,$4,$5,now())`, [app, deviceId, user.id, name, status]);
      } else {
        const row = await first<{ status: string }>(tx, 'SELECT status FROM im.user_devices WHERE app_id=$1 AND id=$2 AND user_id=$3',
          [app, deviceId, user.id]);
        if (!row) throw unauthorized();
        status = row.status;
        if (status === 'REVOKED') throw fail(403, 'DEVICE_REVOKED', 'Device revoked.');
        await this.useProof(tx, 'LOGIN', deviceId, proof);
        await tx.query('UPDATE im.user_devices SET last_seen_at=now() WHERE app_id=$1 AND id=$2', [app, deviceId]);
      }
      await tx.query(`INSERT INTO im.auth_sessions(app_id,id,device_id,refresh_token_digest,expires_at)
        VALUES($1,$2,$3,$4,now()+interval '30 days')`, [app, id, deviceId, this.tokens.digest('refresh', refresh)]);
      return { deviceId, status };
    });
    return this.sessionResponse(id, deviceId, status, refresh);
  }

  async refresh(token: string, proof?: DeviceProof) {
    if (!identifier.test(token)) throw unauthorized();
    const app = this.config.app;
    const newToken = newId('refresh');
    const principal = await this.db.mutate(async tx => {
      const row = await first<{ id: string }>(tx, 'SELECT id FROM im.auth_sessions WHERE app_id=$1 AND refresh_token_digest=$2 FOR UPDATE',
        [app, this.tokens.digest('refresh', token)]);
      if (!row) throw unauthorized();
      const p = await this.sessionPrincipal(tx, row.id, false);
      const { present } = await required<{ present: boolean }>(tx,
        'SELECT EXISTS(SELECT 1 FROM im.device_verifications WHERE app_id=$1 AND device_id=$2) AS present', [app, p.device_id]);
      if (present || proof) await this.useProof(tx, 'REFRESH', p.device_id, proof);
      await tx.query('UPDATE im.auth_sessions SET refresh_token_digest=$3 WHERE app_id=$1 AND id=$2',
        [app, p.session_id, this.tokens.digest('refresh', newToken)]);
      return p;
    });
    return this.sessionResponse(principal.session_id, principal.device_id, principal.status, newToken);
  }

  async logout(p: Principal) {
    await this.db.mutate(tx => tx.query('UPDATE im.auth_sessions SET revoked_at=now() WHERE app_id=$1 AND id=$2 AND revoked_at IS NULL',
      [this.config.app, p.session_id]));
  }

  async challenge(purpose: string, device: string) {
    if (!['LOGIN', 'REFRESH', 'REGISTER_DEVICE', 'APPROVE_DEVICE'].includes(purpose) || !identifier.test(device)) throw invalid();
    const id = newId('challenge');
    const nonce = Buffer.from(newId('nonce'));
    const expires = later(2);
    await this.db.pool.query(`INSERT INTO im.device_auth_challenges(app_id,id,device_hint,purpose,nonce_digest,expires_at)
      VALUES($1,$2,$3,$4,$5,$6)`, [this.config.app, id, device, purpose, this.tokens.digest('fixture-nonce', nonce), expires]);
    return { challenge_id: id, nonce: nonce.toString('base64'), expires_at: expires };
  }

  private async useProof(tx: Queryable, purpose: string, device: string, proof?: DeviceProof) {
    const bad = () => fail(400, 'VERIFICATION_INVALID', 'The device challenge is invalid.');
    if (!proof || !identifier.test(proof.challenge_id) || proof.payload.length < 1 || proof.payload.length > 128) throw bad();
    const result = await tx.query(`UPDATE im.device_auth_challenges SET consumed_at=now()
      WHERE app_id=$1 AND id=$2 AND device_hint=$3 AND purpose=$4 AND nonce_digest=$5
      AND consumed_at IS NULL AND expires_at>now()`,
    [this.config.app, proof.challenge_id, device, purpose, this.tokens.digest('fixture-nonce', proof.payload)]);
    if (result.rowCount !== 1) throw bad();
  }

  assertCurrentDevice(p: Principal, device: string) {
    if (p.device_id !== device) throw fail(403, 'FORBIDDEN', 'This operation requires the current device.');
  }

  async verification(p: Principal, device: string) {
    this.assertCurrentDevice(p, device);
    const row = await first<{ verification_id: string; expires_at: Date }>(this.db.pool, `
      SELECT id AS verification_id,expires_at FROM im.device_verifications WHERE app_id=$1 AND device_id=$2
      ORDER BY expires_at DESC,id DESC LIMIT 1`, [this.config.app, device]);
    return { status: p.status, verification_id: row?.verification_id ?? null, expires_at: row?.expires_at ?? null };
  }

  async submitDevice(p: Principal, identity: Buffer, proof?: DeviceProof) {
    if (!identity.length || identity.length > 4096) throw invalid();
    const app = this.config.app;
    const id = newId('device_verification');
    const expires = later(10);
    const status = await this.db.mutate(async tx => {
      const current = await this.sessionPrincipal(tx, p.session_id, false);
      if (current.status !== 'PENDING_VERIFICATION') throw fail(409, 'STATE_CONFLICT', 'Device is already verified.');
      await this.useProof(tx, 'REGISTER_DEVICE', p.device_id, proof);
      const fingerprint = createHash('sha256').update(identity).digest('hex');
      await tx.query('DELETE FROM im.device_verifications WHERE app_id=$1 AND device_id=$2 AND approved_at IS NULL', [app, p.device_id]);
      await tx.query(`INSERT INTO im.device_verifications(app_id,id,device_id,fingerprint,public_identity,expires_at)
        VALUES($1,$2,$3,$4,$5,$6)`, [app, id, p.device_id, fingerprint, identity, expires]);
      const updated = await tx.query(`UPDATE im.users SET identity_initialized_at=now()
        WHERE app_id=$1 AND id=$2 AND identity_initialized_at IS NULL`, [app, p.user_id]);
      if (updated.rowCount !== 1 && this.config.profile === 'strict') return 'PENDING_VERIFICATION';
      await this.activate(tx, p.user_id, p.device_id, id, p.device_id);
      return 'ACTIVE';
    });
    return { status, verification_id: id, expires_at: expires };
  }

  private async activate(tx: Queryable, user: string, device: string, verification: string, approver: string) {
    const app = this.config.app;
    const result = await tx.query(`UPDATE im.device_verifications SET approved_at=now(),approved_by_device_id=$4
      WHERE app_id=$1 AND id=$2 AND device_id=$3 AND approved_at IS NULL AND expires_at>now()`, [app, verification, device, approver]);
    if (result.rowCount !== 1) throw fail(400, 'VERIFICATION_INVALID', 'The device verification is invalid.');
    await tx.query(`INSERT INTO im.device_public_keys(app_id,device_id,protocol_version,public_identity,fingerprint)
      SELECT app_id,device_id,1,public_identity,fingerprint FROM im.device_verifications WHERE app_id=$1 AND id=$2`, [app, verification]);
    await tx.query("UPDATE im.user_devices SET status='ACTIVE' WHERE app_id=$1 AND id=$2", [app, device]);
    await this.bumpVersions(tx, user);
  }

  private async bumpVersions(tx: Queryable, user: string) {
    await tx.query(`UPDATE im.conversations SET device_set_version=device_set_version+1
      WHERE app_id=$1 AND (user_low_id=$2 OR user_high_id=$2)`, [this.config.app, user]);
  }

  async approveDevice(p: Principal, device: string, verification: string, proof?: DeviceProof) {
    await this.db.mutate(async tx => {
      await this.sessionPrincipal(tx, p.session_id);
      const { status } = await required<{ status: string }>(tx,
        'SELECT status FROM im.user_devices WHERE app_id=$1 AND id=$2 AND user_id=$3', [this.config.app, device, p.user_id]);
      if (status !== 'PENDING_VERIFICATION') throw fail(409, 'STATE_CONFLICT', 'Device is not awaiting approval.');
      await this.useProof(tx, 'APPROVE_DEVICE', device, proof);
      await this.activate(tx, p.user_id, device, verification, p.device_id);
    });
    return { device_id: device, status: 'ACTIVE' };
  }

  async revokeDevice(p: Principal, device: string) {
    const app = this.config.app;
    await this.db.mutate(async tx => {
      await this.sessionPrincipal(tx, p.session_id);
      const { status } = await required<{ status: string }>(tx,
        'SELECT status FROM im.user_devices WHERE app_id=$1 AND id=$2 AND user_id=$3', [app, device, p.user_id]);
      if (status === 'REVOKED') return;
      await tx.query("UPDATE im.user_devices SET status='REVOKED',revoked_at=now() WHERE app_id=$1 AND id=$2", [app, device]);
      await tx.query('UPDATE im.auth_sessions SET revoked_at=now() WHERE app_id=$1 AND device_id=$2 AND revoked_at IS NULL', [app, device]);
      await this.bumpVersions(tx, p.user_id);
    });
  }

  async devices(p: Principal, after: string, limit: number) {
    return (await this.db.pool.query(`
      SELECT d.id AS device_id,d.name AS device_name,d.status,k.fingerprint,d.last_seen_at FROM im.user_devices d
      LEFT JOIN im.device_public_keys k ON k.app_id=d.app_id AND k.device_id=d.id AND k.protocol_version=1
      WHERE d.app_id=$1 AND d.user_id=$2 AND d.id>$3 ORDER BY d.id LIMIT $4`,
    [this.config.app, p.user_id, after, limit])).rows;
  }
}

@Module({ providers: [Identity], exports: [Identity] })
export class IdentityModule {}

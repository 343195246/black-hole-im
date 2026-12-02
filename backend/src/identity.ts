import { Injectable, Module } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { deviceFingerprint, isSigningIdentity, signedDeviceNonce } from './device-proof.js';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { ServiceConfigAdmin, ServiceConfigModule } from './service-config.js';
import {
  ApiError, Database, FixtureConfig, Tokens, fail, first, identifier, invalid, newId, nowSeconds,
  required, sqlState, unauthorized, unavailable, type Principal, type Queryable,
} from './core.js';

export type DeviceProof = { challenge_id: string; payload: Buffer };
type AccessClaim = { App: string; Session: string; Expires: number };
type SessionState = Principal & { revoked: boolean; disabled: boolean };
const phoneNumber = /^\+[1-9][0-9]{1,14}$/;
const usernamePattern = /^[A-Za-z][A-Za-z0-9_]{2,31}$/;
const smsPattern = /^[0-9]{6}$/;
const passwordInput = (password: string) => createHash('sha256').update(password).digest('hex');
const validPassword = (password: string) => Buffer.byteLength(password) <= 128 && [...password].length >= 6;
const later = (minutes: number) => new Date(Date.now() + minutes * 60000);
type RecoveryPurpose = 'BIND_RECOVERY_EMAIL' | 'RESET_PASSWORD';
const badVerification = () => fail(400, 'VERIFICATION_INVALID', 'The verification code is invalid or expired.');
const invalidInvite = () => fail(403, 'INVITE_REQUIRED', 'Request a valid server invitation.');
const accountDisabled = () => fail(403, 'ACCOUNT_DISABLED', 'This account was disabled by the node administrator.');
const recoveryEmailPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*\.[A-Za-z]{2,}$/;

export async function revokeAccountSessions(tx: Queryable, app: string, user: string, reason: 'ACCOUNT_DISABLED' | null = null) {
  await tx.query(`UPDATE im.auth_sessions s SET revoked_at=now(),revocation_reason=$3 FROM im.user_devices d
    WHERE s.app_id=$1 AND d.app_id=s.app_id AND d.id=s.device_id AND d.user_id=$2 AND s.revoked_at IS NULL`, [app, user, reason]);
  await tx.query(`UPDATE im.device_push_registrations r SET disabled_at=now(),token_ciphertext=NULL FROM im.user_devices d
    WHERE r.app_id=$1 AND d.app_id=r.app_id AND d.id=r.device_id AND d.user_id=$2 AND r.disabled_at IS NULL`, [app, user]);
}

@Injectable()
export class Identity {
  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly tokens: Tokens,
    private readonly delivery: ServiceConfigAdmin) {}

  async authenticate(token: string, active: boolean) {
    const claim = this.tokens.unseal<AccessClaim>('access', token);
    if (!claim || claim.App !== this.config.app) throw unauthorized();
    if (claim.Expires <= nowSeconds()) throw fail(401, 'TOKEN_EXPIRED', 'Session expired.');
    return this.sessionPrincipal(this.db.pool, claim.Session, active);
  }

  async sessionPrincipal(q: Queryable, sessionId: string, active = true): Promise<Principal> {
    return this.checkSession(await this.sessionState(q, sessionId), active);
  }

  private async sessionState(q: Queryable, sessionId: string) {
    const row = await first<SessionState>(q, `
      SELECT d.user_id,d.id AS device_id,d.status,a.id AS session_id,a.revoked_at IS NOT NULL AS revoked,
        coalesce(a.revocation_reason='ACCOUNT_DISABLED',false) OR (a.revoked_at IS NULL AND NOT u.account_enabled) AS disabled
      FROM im.auth_sessions a JOIN im.user_devices d ON d.app_id=a.app_id AND d.id=a.device_id
      JOIN im.users u ON u.app_id=d.app_id AND u.id=d.user_id
      WHERE a.app_id=$1 AND a.id=$2 AND a.expires_at>now()`, [this.config.app, sessionId]);
    if (!row) throw unauthorized();
    if (row.status === 'REVOKED') throw fail(403, 'DEVICE_REVOKED', 'Device revoked.');
    if (row.revoked && !row.disabled) throw unauthorized();
    return row;
  }

  private checkSession(row: SessionState, active: boolean): Principal {
    if (row.disabled) throw accountDisabled();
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

  private async requiresInvite(tx: Queryable) {
    const row = await required<{ access_mode: string }>(tx,
      'SELECT access_mode FROM im.applications WHERE id=$1 FOR SHARE', [this.config.app]);
    return row.access_mode === 'INVITE';
  }

  async sms(phone: string, inviteCode?: string) {
    if (!phoneNumber.test(phone)) throw invalid();
    const app = this.config.app;
    const id = newId('verify');
    const expires = later(5);
    const code = this.config.production ? this.randomCode() : this.config.sms;
    await this.db.mutate(async tx => {
      let inviteId: string | undefined;
      if (await this.requiresInvite(tx)) {
        if (!inviteCode || !/^[A-Za-z0-9_-]{43}$/.test(inviteCode)) throw invalidInvite();
        const digest = createHash('sha256').update(inviteCode).digest();
        const invite = await first<{ id: string }>(tx, `
          SELECT id FROM im.registration_invites WHERE app_id=$1 AND digest=$2
          AND revoked_at IS NULL AND remaining>0 AND expires_at>clock_timestamp()`, [app, digest]);
        if (!invite) throw invalidInvite();
        inviteId = invite.id;
      }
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
      if (this.config.production) {
        const budget = await first(tx, `SELECT 1 FROM im.auth_verification_requests WHERE app_id=$1
          AND purpose='REGISTER_PHONE' AND created_at>now()-interval '1 hour' OFFSET $2 LIMIT 1`, [app, this.config.smsHourlyLimit - 1]);
        if (budget) throw new ApiError(429, 'RATE_LIMITED', 'Retry later.', 3600);
      }
      await tx.query(`UPDATE im.auth_verification_requests SET consumed_at=now()
        WHERE app_id=$1 AND phone_e164=$2 AND purpose='REGISTER_PHONE' AND consumed_at IS NULL`, [app, phone]);
      await tx.query(`INSERT INTO im.auth_verification_requests(app_id,id,purpose,phone_e164,code_digest,expires_at,invite_id)
        VALUES($1,$2,'REGISTER_PHONE',$3,$4,$5,$6)`, [app, id, phone, this.tokens.digest('sms:' + id, code), expires, inviteId]);
    });
    if (this.config.production) await this.deliverCode('sms', id, phone, code);
    return { verification_id: id, expires_at: expires, resend_after_seconds: this.config.profile === 'strict' ? 60 : 0 };
  }

  async register(id: string, code: string, username: string, password: string) {
    if (!identifier.test(id) || !smsPattern.test(code) || !usernamePattern.test(username) || !validPassword(password)) throw invalid();
    const app = this.config.app;
    const user = newId('usr');
    const accepted = await this.db.mutate(async tx => {
      const inviteRequired = await this.requiresInvite(tx);
      const verification = await first<{ phone_e164: string; code_digest: Buffer; invite_id: string | null }>(tx, `
        SELECT phone_e164,code_digest,invite_id FROM im.auth_verification_requests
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
      if (inviteRequired) {
        const consumed = await tx.query(`UPDATE im.registration_invites SET remaining=remaining-1
          WHERE app_id=$1 AND id=$2 AND revoked_at IS NULL AND remaining>0 AND expires_at>clock_timestamp()`,
        [app, verification.invite_id]);
        if (!consumed.rowCount) throw invalidInvite();
      }
      await tx.query('UPDATE im.auth_verification_requests SET consumed_at=now() WHERE app_id=$1 AND id=$2', [app, id]);
      const hash = await bcrypt.hash(passwordInput(password), 10);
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

  private randomCode() {
    return String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  private mailCode() {
    if (this.config.production) return this.randomCode();
    if (!this.config.recoveryMailCode) throw unavailable();
    return this.config.recoveryMailCode;
  }

  private async deliverCode(kind: 'sms' | 'smtp', id: string, recipient: string, code: string) {
    try {
      await this.delivery.deliverCode(kind, recipient, code);
    } catch (error) {
      await this.db.pool.query('UPDATE im.auth_verification_requests SET consumed_at=now() WHERE app_id=$1 AND id=$2 AND consumed_at IS NULL',
        [this.config.app, id]);
      throw error;
    }
  }

  private async issueRecoveryVerification(
    tx: Queryable, purpose: RecoveryPurpose, id: string, expires: Date, user: string, email: string, code: string, device?: string,
  ) {
    const app = this.config.app;
    const { count } = await required<{ count: number }>(tx, `
      SELECT count(*)::integer FROM im.auth_verification_requests WHERE app_id=$1 AND user_id=$2
      AND purpose=$3 AND created_at>now()-interval '1 hour'`, [app, user, purpose]);
    if (count >= 3) {
      if (purpose === 'BIND_RECOVERY_EMAIL') throw new ApiError(429, 'RATE_LIMITED', 'Retry later.', 3600);
      return false;
    }
    await tx.query(`UPDATE im.auth_verification_requests SET consumed_at=now()
      WHERE app_id=$1 AND user_id=$2 AND purpose=$3 AND consumed_at IS NULL`, [app, user, purpose]);
    await tx.query(`INSERT INTO im.auth_verification_requests
      (app_id,id,purpose,email_normalized,user_id,requester_device_id,code_digest,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [app, id, purpose, email, user, device ?? null, this.tokens.digest('fixture-mail:' + purpose + ':' + id, code), expires]);
    return true;
  }

  async requestRecoveryEmail(p: Principal, value: string) {
    const email = value.trim().toLowerCase();
    if (Buffer.byteLength(email) > 254 || !recoveryEmailPattern.test(email) || email.split('@')[0].length > 64) throw invalid();
    const code = this.mailCode();
    const id = newId('verify');
    const expires = later(10);
    await this.db.mutate(async tx => {
      await this.sessionPrincipal(tx, p.session_id);
      const row = await required<{ bound: boolean }>(tx,
        'SELECT recovery_email_verified_at IS NOT NULL AS bound FROM im.users WHERE app_id=$1 AND id=$2', [this.config.app, p.user_id]);
      if (row.bound) throw fail(409, 'STATE_CONFLICT', 'The recovery email has already been bound.');
      await this.issueRecoveryVerification(tx, 'BIND_RECOVERY_EMAIL', id, expires, p.user_id, email, code, p.device_id);
    });
    if (this.config.production) await this.deliverCode('smtp', id, email, code);
    return { verification_id: id, expires_at: expires };
  }

  async requestPasswordReset(account: string) {
    if (!phoneNumber.test(account) && !usernamePattern.test(account)) throw invalid();
    const code = this.mailCode();
    const id = newId('verify');
    const expires = later(10);
    const recipient = await this.db.mutate(async tx => {
      const row = await first<{ id: string; recovery_email_normalized: string }>(tx, `
        SELECT id,recovery_email_normalized FROM im.users WHERE app_id=$1
        AND (phone_e164=$2 OR username_normalized=$2) AND phone_verified_at IS NOT NULL
        AND recovery_email_verified_at IS NOT NULL`, [this.config.app, account.toLowerCase()]);
      if (row && await this.issueRecoveryVerification(tx, 'RESET_PASSWORD', id, expires, row.id, row.recovery_email_normalized, code)) {
        return row.recovery_email_normalized;
      }
    });
    if (this.config.production && recipient) {
      void this.deliverCode('smtp', id, recipient, code).catch(() => console.warn('Password reset delivery unavailable.'));
    }
    return { verification_id: id, expires_at: expires };
  }

  private async checkRecoveryVerification(tx: Queryable, purpose: RecoveryPurpose, id: string, code: string, p?: Principal) {
    const app = this.config.app;
    const row = await first<{ user_id: string; email_normalized: string; code_digest: Buffer }>(tx, `
      SELECT r.user_id,r.email_normalized,r.code_digest FROM im.auth_verification_requests r
      WHERE r.app_id=$1 AND r.id=$2 AND r.purpose=$3 AND r.expires_at>now()
        AND r.consumed_at IS NULL AND r.attempt_count<5
        AND r.requester_device_id IS NOT DISTINCT FROM $4::text AND ($5::text IS NULL OR r.user_id=$5)
        AND (SELECT COALESCE(sum(attempt_count),0) FROM im.auth_verification_requests recent
          WHERE recent.app_id=r.app_id AND recent.user_id=r.user_id AND recent.purpose=r.purpose
          AND recent.created_at>now()-interval '1 hour')<5 FOR UPDATE`, [app, id, purpose, p?.device_id ?? null, p?.user_id ?? null]);
    if (!row) return;
    if (timingSafeEqual(row.code_digest, this.tokens.digest('fixture-mail:' + purpose + ':' + id, code))) return row;
    await tx.query('UPDATE im.auth_verification_requests SET attempt_count=attempt_count+1 WHERE app_id=$1 AND id=$2', [app, id]);
  }

  async bindRecoveryEmail(p: Principal, id: string, code: string, proof?: DeviceProof) {
    if (!identifier.test(id) || !smsPattern.test(code)) throw invalid();
    if (!this.config.production) this.mailCode();
    const app = this.config.app;
    const accepted = await this.db.mutate(async tx => {
      await this.sessionPrincipal(tx, p.session_id);
      const mark = await this.checkRecoveryVerification(tx, 'BIND_RECOVERY_EMAIL', id, code, p);
      if (!mark) return false;
      await this.useProof(tx, 'MANAGE_RECOVERY', p.device_id, proof);
      const result = await tx.query(`UPDATE im.users SET recovery_email_normalized=$3,recovery_email_verified_at=now()
        WHERE app_id=$1 AND id=$2 AND recovery_email_verified_at IS NULL`, [app, p.user_id, mark.email_normalized]);
      if (!result.rowCount) throw fail(409, 'STATE_CONFLICT', 'The recovery email has already been bound.');
      await tx.query('UPDATE im.auth_verification_requests SET consumed_at=now() WHERE app_id=$1 AND id=$2', [app, id]);
      return true;
    });
    if (!accepted) throw badVerification();
  }

  async issueRecoveryCode(p: Principal, proof?: DeviceProof) {
    if (!this.config.production) this.mailCode();
    const app = this.config.app;
    const code = randomBytes(16).toString('base64url');
    await this.db.mutate(async tx => {
      await this.sessionPrincipal(tx, p.session_id);
      const row = await required<{ bound: boolean }>(tx,
        'SELECT recovery_email_verified_at IS NOT NULL AS bound FROM im.users WHERE app_id=$1 AND id=$2', [app, p.user_id]);
      if (!row.bound) throw fail(409, 'STATE_CONFLICT', 'A verified recovery email is required.');
      const { count } = await required<{ count: number }>(tx, `
        SELECT count(*)::integer FROM im.account_recovery_codes WHERE app_id=$1 AND user_id=$2
        AND issued_at>now()-interval '1 hour'`, [app, p.user_id]);
      if (count >= 3) throw new ApiError(429, 'RATE_LIMITED', 'Retry later.', 3600);
      await this.useProof(tx, 'MANAGE_RECOVERY', p.device_id, proof);
      await tx.query('UPDATE im.account_recovery_codes SET retired_at=now() WHERE app_id=$1 AND user_id=$2 AND retired_at IS NULL',
        [app, p.user_id]);
      await tx.query('INSERT INTO im.account_recovery_codes(app_id,user_id,id,code_digest) VALUES($1,$2,$3,$4)',
        [app, p.user_id, newId('rcode'), this.tokens.digest('recovery-code:' + p.user_id, code)]);
    });
    return { recovery_code: code };
  }

  async confirmPasswordReset(id: string, code: string, password: string) {
    if (!identifier.test(id) || !smsPattern.test(code) || !validPassword(password)) throw invalid();
    if (!this.config.production) this.mailCode();
    const app = this.config.app;
    const accepted = await this.db.mutate(async tx => {
      const mark = await this.checkRecoveryVerification(tx, 'RESET_PASSWORD', id, code);
      if (!mark) return false;
      const hash = await bcrypt.hash(passwordInput(password), 10);
      const changed = await tx.query(`UPDATE im.users SET password_hash=$3 WHERE app_id=$1 AND id=$2
        AND recovery_email_verified_at IS NOT NULL AND recovery_email_normalized=$4`,
      [app, mark.user_id, hash, mark.email_normalized]);
      if (!changed.rowCount) return false;
      await tx.query(`UPDATE im.auth_verification_requests SET consumed_at=now() WHERE app_id=$1 AND user_id=$2
        AND purpose IN ('BIND_RECOVERY_EMAIL','RESET_PASSWORD','RECOVER_ACCOUNT') AND consumed_at IS NULL`, [app, mark.user_id]);
      await revokeAccountSessions(tx, app, mark.user_id);
      return true;
    });
    if (!accepted) throw badVerification();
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
      const current = await first<{ account_enabled: boolean }>(tx, 'SELECT account_enabled FROM im.users WHERE app_id=$1 AND id=$2 AND password_hash=$3',
        [app, user.id, user.password_hash]);
      if (!current) throw unauthorized();
      if (!current.account_enabled) throw accountDisabled();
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
      await tx.query(`UPDATE im.device_push_registrations SET disabled_at=now(),token_ciphertext=NULL
        WHERE app_id=$1 AND device_id=$2 AND disabled_at IS NULL`, [app, deviceId]);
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
      const state = await this.sessionState(tx, row.id);
      const { present } = await required<{ present: boolean }>(tx,
        'SELECT EXISTS(SELECT 1 FROM im.device_verifications WHERE app_id=$1 AND device_id=$2) AS present', [app, state.device_id]);
      if (present || proof) await this.useProof(tx, 'REFRESH', state.device_id, proof);
      const p = this.checkSession(state, false);
      await tx.query('UPDATE im.auth_sessions SET refresh_token_digest=$3 WHERE app_id=$1 AND id=$2',
        [app, p.session_id, this.tokens.digest('refresh', newToken)]);
      return p;
    });
    return this.sessionResponse(principal.session_id, principal.device_id, principal.status, newToken);
  }

  async logout(p: Principal) {
    const app = this.config.app;
    await this.db.mutate(async tx => {
      await tx.query('UPDATE im.auth_sessions SET revoked_at=now() WHERE app_id=$1 AND id=$2 AND revoked_at IS NULL',
        [app, p.session_id]);
      await tx.query(`UPDATE im.device_push_registrations SET disabled_at=now(),token_ciphertext=NULL
        WHERE app_id=$1 AND device_id=$2 AND auth_session_id=$3 AND disabled_at IS NULL`,
      [app, p.device_id, p.session_id]);
    });
  }

  async challenge(purpose: string, device: string) {
    if (!['LOGIN', 'REFRESH', 'REGISTER_DEVICE', 'APPROVE_DEVICE', 'MANAGE_RECOVERY'].includes(purpose) || !identifier.test(device)) throw invalid();
    const id = newId('challenge');
    const nonce = Buffer.from(newId('nonce'));
    const expires = later(2);
    await this.db.pool.query(`INSERT INTO im.device_auth_challenges(app_id,id,device_hint,purpose,nonce_digest,expires_at)
      VALUES($1,$2,$3,$4,$5,$6)`, [this.config.app, id, device, purpose, this.tokens.digest('fixture-nonce', nonce), expires]);
    return { challenge_id: id, nonce: nonce.toString('base64'), expires_at: expires, app_id: this.config.app };
  }

  private async proofIdentity(tx: Queryable, device: string) {
    const existing = await first<{ public_identity: Buffer }>(tx, `SELECT public_identity FROM im.device_verifications
      WHERE app_id=$1 AND device_id=$2 ORDER BY expires_at DESC,id DESC LIMIT 1`, [this.config.app, device]);
    return existing?.public_identity;
  }

  private async useProof(tx: Queryable, purpose: string, device: string, proof?: DeviceProof,
    options: { signer?: string; identity?: Buffer; binding?: string[]; requireSigned?: boolean } = {}) {
    const bad = () => fail(400, 'VERIFICATION_INVALID', 'The device challenge is invalid.');
    if (!proof || !identifier.test(proof.challenge_id) || proof.payload.length < 1 || proof.payload.length > 128) throw bad();
    const signer = options.signer ?? device;
    const stored = await this.proofIdentity(tx, signer);
    if (stored && isSigningIdentity(stored) && options.identity && !stored.equals(options.identity)) throw bad();
    const identity = options.identity ?? stored;
    let nonce = proof.payload;
    if (identity && isSigningIdentity(identity)) {
      const verified = signedDeviceNonce(proof.payload, identity, [
        this.config.app, purpose, proof.challenge_id, signer, device, ...(options.binding ?? []),
      ]);
      if (!verified) throw bad();
      nonce = verified;
    } else if (this.config.production || options.requireSigned) {
      throw bad();
    }
    const result = await tx.query(`UPDATE im.device_auth_challenges SET consumed_at=now()
      WHERE app_id=$1 AND id=$2 AND device_hint=$3 AND purpose=$4 AND nonce_digest=$5
      AND consumed_at IS NULL AND expires_at>now()`,
    [this.config.app, proof.challenge_id, device, purpose, this.tokens.digest('fixture-nonce', nonce)]);
    if (result.rowCount !== 1) throw bad();
  }

  assertCurrentDevice(p: Principal, device: string) {
    if (p.device_id !== device) throw fail(403, 'FORBIDDEN', 'This operation requires the current device.');
  }

  async verification(p: Principal, device: string) {
    this.assertCurrentDevice(p, device);
    const row = await first<{ verification_id: string; expires_at: Date; fingerprint: string }>(this.db.pool, `
      SELECT id AS verification_id,expires_at,fingerprint FROM im.device_verifications WHERE app_id=$1 AND device_id=$2
      ORDER BY expires_at DESC,id DESC LIMIT 1`, [this.config.app, device]);
    return { status: p.status, verification_id: row?.verification_id ?? null, expires_at: row?.expires_at ?? null, fingerprint: row?.fingerprint ?? null };
  }

  async submitDevice(p: Principal, identity: Buffer, proof?: DeviceProof) {
    if (!identity.length || identity.length > 4096) throw invalid();
    const app = this.config.app;
    const id = newId('device_verification');
    const expires = later(10);
    const status = await this.db.mutate(async tx => {
      const current = await this.sessionPrincipal(tx, p.session_id, false);
      if (current.status !== 'PENDING_VERIFICATION') throw fail(409, 'STATE_CONFLICT', 'Device is already verified.');
      const fingerprint = deviceFingerprint(identity);
      await this.useProof(tx, 'REGISTER_DEVICE', p.device_id, proof, { identity, binding: [fingerprint] });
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
      WHERE app_id=$1 AND encryption_mode='E2EE' AND (user_low_id=$2 OR user_high_id=$2)`, [this.config.app, user]);
  }

  async approveDevice(p: Principal, device: string, verification: string, proof?: DeviceProof) {
    await this.db.mutate(async tx => {
      await this.sessionPrincipal(tx, p.session_id);
      const { status } = await required<{ status: string }>(tx,
        'SELECT status FROM im.user_devices WHERE app_id=$1 AND id=$2 AND user_id=$3', [this.config.app, device, p.user_id]);
      if (status !== 'PENDING_VERIFICATION') throw fail(409, 'STATE_CONFLICT', 'Device is not awaiting approval.');
      const target = await first<{ public_identity: Buffer; fingerprint: string }>(tx,
        `SELECT public_identity,fingerprint FROM im.device_verifications
        WHERE app_id=$1 AND id=$2 AND device_id=$3 AND approved_at IS NULL AND expires_at>now()`,
        [this.config.app, verification, device]);
      if (!target) throw fail(400, 'VERIFICATION_INVALID', 'The device verification is invalid.');
      await this.useProof(tx, 'APPROVE_DEVICE', device, proof, {
        signer: p.device_id, binding: [verification, target.fingerprint], requireSigned: isSigningIdentity(target.public_identity),
      });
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
      await tx.query(`UPDATE im.device_push_registrations SET disabled_at=now(),token_ciphertext=NULL
        WHERE app_id=$1 AND device_id=$2 AND disabled_at IS NULL`, [app, device]);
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

@Module({ imports: [ServiceConfigModule], providers: [Identity], exports: [Identity] })
export class IdentityModule {}

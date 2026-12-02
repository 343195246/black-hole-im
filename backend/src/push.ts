import { Injectable, Module } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Database, FixtureConfig, fail, first, invalid, required, type Principal } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { sealText, sealedTextKey } from './sealed-text.js';
import { PushDelivery } from './push-delivery.js';
import { ServiceConfigModule } from './service-config.js';

@Injectable()
export class PushRegistration {
  private readonly environment: string;
  private readonly androidProviders = new Set((process.env.IM_ANDROID_PUSH_PROVIDERS || 'FCM').split(',').map(entry => entry.trim()));
  private readonly key: Buffer;

  constructor(
    private readonly db: Database, private readonly config: FixtureConfig, private readonly identity: Identity,
  ) {
    this.environment = config.pushEnvironment;
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(this.environment) ||
        [...this.androidProviders].some(provider => !/^[A-Z][A-Z0-9_]{1,31}$/.test(provider) || provider === 'APNS')) {
      throw new Error('Invalid mobile push registration configuration.');
    }
    this.key = sealedTextKey(config.signingKey, config.app, 'device-push-token');
  }

  async register(p: Principal, { platform, provider, token }: { platform: string; provider: string; token: string }) {
    const allowed = platform === 'IOS' ? provider === 'APNS' : platform === 'ANDROID' && this.androidProviders.has(provider);
    if (!allowed || token.length === 0 || Buffer.byteLength(token) > 4096 || /[\p{Cc}\s]/u.test(token)) throw invalid();
    const digest = createHash('sha256').update(token).digest();
    const app = this.config.app;
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      const active = await first<{ device_id: string; auth_session_id: string; version: string }>(tx, `
        SELECT r.device_id,r.auth_session_id,r.version FROM im.device_push_registrations r
        JOIN im.auth_sessions a ON a.app_id=r.app_id AND a.id=r.auth_session_id
        JOIN im.user_devices d ON d.app_id=r.app_id AND d.id=r.device_id
        WHERE r.app_id=$1 AND r.provider=$2 AND r.provider_environment=$3 AND r.token_digest=$4
        AND r.disabled_at IS NULL AND a.revoked_at IS NULL AND a.expires_at>now() AND d.status='ACTIVE'`,
      [app, provider, this.environment, digest]);
      if (active?.device_id === p.device_id && active.auth_session_id === p.session_id) {
        return { registration_version: active.version };
      }
      if (active && active.device_id !== p.device_id) {
        throw fail(409, 'STATE_CONFLICT', 'Push registration unavailable.');
      }
      // Any other matching token is stale. Retain its version and discard the stored token.
      await tx.query(`UPDATE im.device_push_registrations SET disabled_at=now(),token_ciphertext=NULL
        WHERE app_id=$1 AND disabled_at IS NULL AND
        (device_id=$2 OR (provider=$3 AND provider_environment=$4 AND token_digest=$5))`,
      [app, p.device_id, provider, this.environment, digest]);
      const { version } = await required<{ version: string }>(tx, `
        INSERT INTO im.device_push_registrations
          (app_id,device_id,version,auth_session_id,platform,provider,provider_environment,token_digest,token_ciphertext)
        SELECT $1,$2,COALESCE(MAX(version),0)+1,$3,$4,$5,$6,$7,$8
        FROM im.device_push_registrations WHERE app_id=$1 AND device_id=$2 RETURNING version`,
      [app, p.device_id, p.session_id, platform, provider, this.environment, digest,
        sealText(this.key, token, JSON.stringify([p.device_id, p.session_id, provider, this.environment]))]);
      return { registration_version: version };
    });
  }

  async remove(p: Principal) {
    await this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      await tx.query(`UPDATE im.device_push_registrations SET disabled_at=now(),token_ciphertext=NULL
        WHERE app_id=$1 AND device_id=$2 AND auth_session_id=$3 AND disabled_at IS NULL`,
      [this.config.app, p.device_id, p.session_id]);
    });
  }
}

@Module({ imports: [IdentityModule, ServiceConfigModule], providers: [PushRegistration, PushDelivery], exports: [PushRegistration] })
export class PushModule {}

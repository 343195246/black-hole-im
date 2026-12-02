import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { Database, FixtureConfig, first } from './core.js';
import { loadMessage } from './projections.js';
import { PushTokenExpired } from './push-probes.js';
import { openText, sealedTextKey } from './sealed-text.js';
import { ServiceConfigAdmin } from './service-config.js';

type Job = { event_id: string; device_id: string; registration_version: string; attempts: number };
type Target = { user_id: string; session_id: string; message_id: string; provider: string; environment: string; token: Buffer; ttl: number };

@Injectable()
export class PushDelivery implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private task?: Promise<void>;
  private stopping = false;
  private readonly key: Buffer;

  constructor(private readonly db: Database, private readonly config: FixtureConfig, private readonly service: ServiceConfigAdmin) {
    this.key = sealedTextKey(config.signingKey, config.app, 'device-push-token');
  }

  onApplicationBootstrap() {
    if (this.config.production) this.schedule(0);
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearTimeout(this.timer);
    await this.task;
  }

  private schedule(delay: number) {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.task = this.dispatch().then(count => this.schedule(count >= 8 ? 0 : 2000), () => this.schedule(5000));
    }, delay).unref();
  }

  async dispatch() {
    const app = this.config.app;
    const { rows } = await this.db.pool.query<Job>(`WITH ready AS (
      SELECT app_id,event_id,device_id,registration_version FROM im.notification_deliveries
      WHERE app_id=$1 AND status='PENDING' AND next_attempt_at<=now() AND (leased_until IS NULL OR leased_until<=now())
      ORDER BY next_attempt_at,event_id LIMIT 8 FOR UPDATE SKIP LOCKED)
      UPDATE im.notification_deliveries n SET attempts=attempts+1,leased_until=now()+interval '90 seconds'
      FROM ready WHERE (n.app_id,n.event_id,n.device_id,n.registration_version) =
        (ready.app_id,ready.event_id,ready.device_id,ready.registration_version)
      RETURNING n.event_id,n.device_id,n.registration_version,n.attempts`, [app]);
    await Promise.all(rows.map(job => this.process(job)));
    return rows.length;
  }

  private async process(job: Job) {
    const ids = [this.config.app, job.event_id, job.device_id, job.registration_version, job.attempts];
    let status = 'SKIPPED';
    let invalidate = false;
    try {
      const recipient = await first<Target>(this.db.pool, `SELECT d.user_id,r.auth_session_id AS session_id,
        e.target_id AS message_id,r.provider,r.provider_environment AS environment,r.token_ciphertext AS token,
        floor(extract(epoch FROM n.expires_at-now()))::integer AS ttl
        FROM im.notification_deliveries n JOIN im.message_events e USING(app_id,event_id)
        JOIN im.device_push_registrations r ON r.app_id=n.app_id AND r.device_id=n.device_id AND r.version=n.registration_version
        JOIN im.auth_sessions s ON s.app_id=r.app_id AND s.id=r.auth_session_id AND s.device_id=r.device_id
        JOIN im.user_devices d ON d.app_id=r.app_id AND d.id=r.device_id
        JOIN im.messages m ON m.app_id=e.app_id AND m.id=e.target_id
        JOIN im.conversations c ON c.app_id=m.app_id AND c.id=m.conversation_id
        JOIN im.conversation_user_state u ON u.app_id=c.app_id AND u.conversation_id=c.id AND u.user_id=d.user_id
        WHERE n.app_id=$1 AND n.event_id=$2 AND n.device_id=$3 AND n.registration_version=$4 AND n.attempts=$5
          AND n.expires_at>now() AND n.status='PENDING' AND d.status='ACTIVE' AND s.revoked_at IS NULL AND s.expires_at>now()
          AND r.disabled_at IS NULL AND r.provider_environment=$6 AND NOT u.muted AND u.read_through_seq<m.seq
          AND NOT EXISTS(SELECT 1 FROM im.groups g WHERE g.app_id=c.app_id AND g.id=c.group_id AND g.banned)
          AND m.sender_user_id<>d.user_id AND m.recalled_at IS NULL AND (c.kind<>'DIRECT' OR
          (EXISTS(SELECT 1 FROM im.friendships f WHERE f.app_id=c.app_id AND f.user_low_id=c.user_low_id AND f.user_high_id=c.user_high_id)
          AND NOT EXISTS(SELECT 1 FROM im.user_blocks b WHERE b.app_id=c.app_id AND
            ((b.actor_user_id=c.user_low_id AND b.target_user_id=c.user_high_id) OR
             (b.actor_user_id=c.user_high_id AND b.target_user_id=c.user_low_id)))))`, [...ids, this.config.pushEnvironment]);
      if (recipient) {
        const message = await loadMessage(this.db.pool, this.config.app, { user_id: recipient.user_id, device_id: job.device_id,
          session_id: recipient.session_id, status: 'ACTIVE' }, recipient.message_id);
        if (message?.content_state === 'AVAILABLE') {
          const context = JSON.stringify([job.device_id, recipient.session_id, recipient.provider, recipient.environment]);
          await this.service.notifyDevice(recipient.provider, openText(this.key, recipient.token, context), recipient.environment, recipient.ttl);
          status = 'ACCEPTED';
        }
      }
    } catch (err) {
      invalidate = err instanceof PushTokenExpired;
      status = invalidate || job.attempts >= 8 ? 'FAILED' : 'PENDING';
    }
    // A delayed response must not overwrite a subsequent lease or disable a rotated token.
    await this.db.pool.query(`WITH finished AS (
      UPDATE im.notification_deliveries SET status=$6,leased_until=NULL,
        next_attempt_at=least(expires_at,now()+least(300,power(2,attempts)) * interval '1 second')
      WHERE app_id=$1 AND event_id=$2 AND device_id=$3 AND registration_version=$4 AND attempts=$5 AND status='PENDING'
      RETURNING app_id,device_id,registration_version)
      UPDATE im.device_push_registrations r SET disabled_at=now(),token_ciphertext=NULL FROM finished f
      WHERE $7 AND r.app_id=f.app_id AND r.device_id=f.device_id AND r.version=f.registration_version AND r.disabled_at IS NULL`,
    [...ids, status, invalidate]);
  }
}

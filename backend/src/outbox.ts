import { Injectable, Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { Database, FixtureConfig } from './core.js';

export function outboxChannel(app: string) {
  return 'im_outbox_' + createHash('sha256').update(app).digest('hex').slice(0, 32);
}

@Injectable()
export class Outbox implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly channel: string;
  private readonly listeners = new Map<string, Set<() => void>>();
  private connection?: pg.Client;
  private reconnectTimer?: NodeJS.Timeout;
  private dispatchTimer?: NodeJS.Timeout;
  private retentionTimer?: NodeJS.Timeout;
  private dispatchTask?: Promise<void>;
  private retentionTask?: Promise<void>;
  private stopped = false;
  private dispatchPending = false;
  private retryDelay = 250;

  constructor(private readonly db: Database, private readonly config: FixtureConfig) {
    this.channel = outboxChannel(config.app);
  }

  onApplicationBootstrap() {
    this.listen();
    this.scheduleDispatch(0);
    this.scheduleRetention(0);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.dispatchTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.retentionTimer);
    await Promise.all([this.connection?.end(), this.dispatchTask, this.retentionTask]);
  }

  subscribe(user: string, listener: () => void) {
    let subscriptions = this.listeners.get(user);
    if (!subscriptions) {
      subscriptions = new Set();
      this.listeners.set(user, subscriptions);
    }
    subscriptions.add(listener);
    return () => {
      subscriptions.delete(listener);
      if (!subscriptions.size) this.listeners.delete(user);
    };
  }

  private listen() {
    if (this.stopped) return;
    const connection = new pg.Client({
      connectionString: this.config.database, connectionTimeoutMillis: 5000, statement_timeout: 5000,
    });
    this.connection = connection;
    const reconnect = () => {
      if (this.stopped || this.connection !== connection) return;
      this.connection = undefined;
      void connection.end().catch(() => undefined);
      this.reconnectTimer = setTimeout(() => this.listen(), 1000).unref();
    };
    connection.on('error', reconnect);
    connection.on('end', reconnect);
    connection.on('notification', ({ channel, payload }) => {
      if (channel !== this.channel || !payload) return;
      if (payload === 'ready') {
        if (this.dispatchTask) this.dispatchPending = true;
        else {
          clearTimeout(this.dispatchTimer);
          this.scheduleDispatch(0);
        }
      } else if (payload.startsWith('user:')) {
        this.wakeUser(payload.slice(5));
      }
    });
    void connection.connect().then(() => connection.query('LISTEN ' + this.channel)).catch(reconnect);
  }

  private wakeUser(user: string) {
    for (const listener of this.listeners.get(user) ?? []) listener();
  }

  private scheduleDispatch(delay: number) {
    if (this.stopped) return;
    this.dispatchTimer = setTimeout(() => {
      this.dispatchPending = false;
      this.dispatchTask = this.dispatch().then(count => {
        this.retryDelay = 250;
        this.scheduleDispatch(count === 100 || this.dispatchPending ? 0 : 1000);
      }).catch(() => {
        console.error('Outbox dispatch failed.');
        this.scheduleDispatch(this.retryDelay);
        this.retryDelay = Math.min(10_000, this.retryDelay * 2);
      }).finally(() => { this.dispatchTask = undefined; });
    }, delay).unref();
  }

  private scheduleRetention(delay: number) {
    if (this.stopped) return;
    this.retentionTimer = setTimeout(() => {
      this.retentionTask = this.prune().then(more => {
        this.scheduleRetention(more ? 25 : 60_000);
      }).catch(() => {
        console.error('Sync retention cleanup failed.');
        this.scheduleRetention(60_000);
      });
    }, delay).unref();
  }

  async dispatch() {
    const { rows: [batch] } = await this.db.pool.query<{ count: number }>(`
      WITH ready AS (
        SELECT event_id FROM im.outbox_events
        WHERE app_id=$1 AND completed_at IS NULL AND next_attempt_at<=now()
          AND (leased_until IS NULL OR leased_until<=now())
        ORDER BY next_attempt_at,event_id LIMIT 100 FOR UPDATE SKIP LOCKED
      ), completed AS (
        UPDATE im.outbox_events o SET completed_at=now(),attempt_count=attempt_count+1,leased_until=NULL
        FROM ready WHERE o.app_id=$1 AND o.event_id=ready.event_id RETURNING o.event_id
      ), recipients AS (
        SELECT DISTINCT i.user_id FROM completed c JOIN im.sync_stream_items i ON i.app_id=$1 AND i.event_id=c.event_id
      ), notifications AS MATERIALIZED (
        SELECT pg_notify($2,'user:' || user_id) FROM recipients
      )
      SELECT (SELECT count(*)::integer FROM completed) AS count, count(*) AS notified
      FROM notifications`, [this.config.app, this.channel]);
    return batch.count;
  }

  async prune() {
    const app = this.config.app;
    return this.db.mutate(async tx => {
      // Only remove a contiguous prefix. Event timestamps can differ from commit order.
      const removedItems = await tx.query(`
        WITH candidates AS (
          SELECT s.user_id,s.min_resume_position FROM im.sync_streams s
          JOIN im.sync_stream_items i ON i.app_id=s.app_id AND i.user_id=s.user_id
            AND i.position=CASE WHEN s.min_resume_position<s.last_position THEN s.min_resume_position+1 END
          JOIN im.message_events e ON e.app_id=i.app_id AND e.event_id=i.event_id
          JOIN im.outbox_events o ON o.app_id=e.app_id AND o.event_id=e.event_id
          WHERE s.app_id=$1 AND e.occurred_at<now()-interval '7 days' AND o.completed_at IS NOT NULL
          ORDER BY e.occurred_at,s.user_id LIMIT 32
        ), prefixes AS (
          SELECT c.user_id,max(i.position) FILTER (WHERE i.blockers=0) AS floor
          FROM candidates c CROSS JOIN LATERAL (
            SELECT i.position,count(*) FILTER (WHERE e.occurred_at>=now()-interval '7 days' OR o.completed_at IS NULL)
              OVER (ORDER BY i.position) AS blockers
            FROM im.sync_stream_items i
            JOIN im.message_events e ON e.app_id=i.app_id AND e.event_id=i.event_id
            LEFT JOIN im.outbox_events o ON o.app_id=e.app_id AND o.event_id=e.event_id
            WHERE i.app_id=$1 AND i.user_id=c.user_id AND i.position>c.min_resume_position
            ORDER BY i.position LIMIT 200
          ) i GROUP BY c.user_id
        ), advanced AS (
          UPDATE im.sync_streams s SET min_resume_position=p.floor
          FROM prefixes p WHERE s.app_id=$1 AND s.user_id=p.user_id AND p.floor IS NOT NULL
          RETURNING s.user_id,s.min_resume_position
        )
        DELETE FROM im.sync_stream_items i USING advanced a
        WHERE i.app_id=$1 AND i.user_id=a.user_id AND i.position<=a.min_resume_position`, [app]);

      await tx.query(`DELETE FROM im.notification_deliveries WHERE ctid IN (SELECT ctid FROM im.notification_deliveries
        WHERE app_id=$1 AND status<>'PENDING' AND expires_at<now()-interval '7 days' LIMIT 1000)`, [app]);
      const { rows } = await tx.query<{ event_id: string }>(`
        SELECT e.event_id FROM im.message_events e
        JOIN im.outbox_events o ON o.app_id=e.app_id AND o.event_id=e.event_id
        WHERE e.app_id=$1 AND e.occurred_at<now()-interval '7 days' AND o.completed_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM im.sync_stream_items i WHERE i.app_id=e.app_id AND i.event_id=e.event_id)
          AND NOT EXISTS (SELECT 1 FROM im.notification_deliveries d WHERE d.app_id=e.app_id AND d.event_id=e.event_id)
        ORDER BY e.occurred_at,e.event_id LIMIT 1000`, [app]);
      if (rows.length) {
        const ids = rows.map(row => row.event_id);
        await tx.query('DELETE FROM im.outbox_events WHERE app_id=$1 AND event_id=ANY($2::text[])', [app, ids]);
        await tx.query('DELETE FROM im.message_events WHERE app_id=$1 AND event_id=ANY($2::text[])', [app, ids]);
      }
      const removedSnapshots = await tx.query(`DELETE FROM im.sync_snapshots WHERE app_id=$1 AND id IN (
        SELECT id FROM im.sync_snapshots WHERE app_id=$1 AND expires_at<=now() ORDER BY expires_at LIMIT 1000
      )`, [app]);
      return (removedItems.rowCount ?? 0) >= 32 || rows.length === 1000 || removedSnapshots.rowCount === 1000;
    });
  }
}

@Module({ providers: [Outbox], exports: [Outbox] })
export class OutboxModule {}

import { Injectable } from '@nestjs/common';
import { Database, FixtureConfig, identifier, invalid, required } from './core.js';
import { revokeAccountSessions } from './identity.js';
import { outboxChannel } from './outbox.js';

export type AccountPermissions = {
  account_enabled: boolean;
  can_create_groups: boolean;
  can_create_channels: boolean;
};

type NodeAccount = AccountPermissions & { user_id: string; username: string; display_name: string; test_archived_at: string | null };
const columns = 'id AS user_id,username,display_name,account_enabled,can_create_groups,can_create_channels,test_archived_at';

@Injectable()
export class NodeAccounts {
  constructor(private readonly db: Database, private readonly config: FixtureConfig) {}

  async list(search: string, after: string, limit: number, scope = 'current') {
    if (search.length > 128 || search.includes('\0') || (after && !identifier.test(after))
        || !Number.isInteger(limit) || limit < 1 || limit > 200 || !['current', 'archived'].includes(scope)) throw invalid();
    const { rows } = await this.db.pool.query<NodeAccount>(`
      SELECT ${columns} FROM im.users WHERE app_id=$1 AND id>$2 AND (test_archived_at IS NOT NULL)=$5 AND
        ($3='' OR strpos(lower(username),lower($3))>0 OR strpos(lower(display_name),lower($3))>0 OR id=$3)
      ORDER BY id LIMIT $4`, [this.config.app, after, search.trim(), limit + 1, scope === 'archived']);
    const items = rows.slice(0, limit);
    return { items, next_cursor: rows.length > limit ? items[limit - 1].user_id : null };
  }

  async patch(id: string, changes: Partial<AccountPermissions>, actor: string) {
    const { account_enabled, can_create_groups, can_create_channels } = changes;
    if (!identifier.test(id) || [account_enabled, can_create_groups, can_create_channels].every(value => value === undefined)) throw invalid();
    const app = this.config.app;
    return this.db.mutate(async tx => {
      const account = await required<NodeAccount>(tx, `
        UPDATE im.users SET account_enabled=coalesce($3,account_enabled),
          can_create_groups=coalesce($4,can_create_groups),can_create_channels=coalesce($5,can_create_channels)
        WHERE app_id=$1 AND id=$2 AND test_archived_at IS NULL RETURNING ${columns}`, [app, id, account_enabled, can_create_groups, can_create_channels]);
      if (account_enabled === false) {
        await revokeAccountSessions(tx, app, id, 'ACCOUNT_DISABLED');
        await tx.query('SELECT pg_notify($1,$2)', [outboxChannel(app), 'user:' + id]);
      }
      await tx.query(`INSERT INTO im.audit_logs(app_id,actor_subject,action,target_id,result)
        VALUES($1,$2,'ACCOUNT_PERMISSIONS_UPDATED',$3,'SUCCESS')`, [app, 'service-admin:' + actor, id]);
      return account;
    });
  }
}

import { Injectable, Module } from '@nestjs/common';
import { Database, FixtureConfig, identifier, invalid, missing, newId, required, type Principal } from './core.js';
import { Identity, IdentityModule } from './identity.js';
import { loadMessage } from './projections.js';
import { sealText, sealedTextKey } from './sealed-text.js';

type Submission = {
  target_type: string; target_id: string; reason: string; evidence_text?: string; consent?: boolean | null;
};

@Injectable()
export class Reports {
  private readonly key: Buffer;

  constructor(
    private readonly db: Database, private readonly config: FixtureConfig, private readonly identity: Identity,
  ) {
    this.key = sealedTextKey(config.signingKey, config.app, 'report-evidence');
  }

  async create(p: Principal, { target_type, target_id, reason, evidence_text, consent }: Submission) {
    if (!['USER', 'GROUP', 'MESSAGE'].includes(target_type) || !identifier.test(target_id) ||
        !reason.trim() || [...reason].length > 500 || reason.includes('\0') ||
        (evidence_text === undefined ? consent !== undefined :
          consent !== true || !evidence_text.trim() || [...evidence_text].length > 4000)) throw invalid();
    const app = this.config.app;
    const id = newId('rpt');
    return this.db.mutate(async tx => {
      await this.identity.sessionPrincipal(tx, p.session_id);
      switch (target_type) {
        case 'USER':
          await required(tx, 'SELECT id FROM im.users WHERE app_id=$1 AND id=$2 AND phone_verified_at IS NOT NULL', [app, target_id]);
          break;
        case 'GROUP':
          await required(tx, "SELECT group_id FROM im.group_members WHERE app_id=$1 AND group_id=$2 AND user_id=$3 AND state='ACTIVE'",
            [app, target_id, p.user_id]);
          break;
        case 'MESSAGE':
          if (!await loadMessage(tx, app, p, target_id)) throw missing();
          break;
      }
      await tx.query('INSERT INTO im.reports(app_id,id,reporter_id,target_type,target_id,reason) VALUES($1,$2,$3,$4,$5,$6)',
        [app, id, p.user_id, target_type, target_id, reason]);
      if (evidence_text !== undefined) {
        await tx.query('INSERT INTO im.report_evidence(app_id,report_id,evidence_ciphertext,consented_at) VALUES($1,$2,$3,now())',
          [app, id, sealText(this.key, evidence_text, id)]);
      }
      return { report_id: id, status: 'PENDING' };
    });
  }

  status(p: Principal, id: string) {
    return required(this.db.pool, 'SELECT id AS report_id,status,updated_at FROM im.reports WHERE app_id=$1 AND id=$2 AND reporter_id=$3',
      [this.config.app, id, p.user_id]);
  }
}

@Module({ imports: [IdentityModule], providers: [Reports], exports: [Reports] })
export class ReportsModule {}

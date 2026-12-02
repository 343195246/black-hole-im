import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';

const [command, ...args] = process.argv.slice(2);
const app = process.env.IM_APP_ID || 'local';
const db = new pg.Client({ connectionString: process.env.IM_DATABASE_URL, connectionTimeoutMillis: 5000 });

try {
  if (!process.env.IM_DATABASE_URL) throw new Error('Set IM_DATABASE_URL.');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(app)) throw new Error('Invalid IM_APP_ID.');
  await db.connect();
  if (command === 'mode' && args.length === 1 && ['PUBLIC', 'INVITE'].includes(args[0])) {
    await db.query(`INSERT INTO im.applications(id,name,access_mode) VALUES($1,$1,$2)
      ON CONFLICT (id) DO UPDATE SET access_mode=excluded.access_mode`, [app, args[0]]);
    console.log(app, args[0]);
  } else if (command === 'issue' && args.length === 2) {
    const [uses, hours] = args.map(Number);
    if (![uses, hours].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 10000)) {
      throw new Error('Uses and lifetime in hours must be integers between 1 and 10000.');
    }
    const code = randomBytes(32).toString('base64url');
    const { rows } = await db.query(`INSERT INTO im.registration_invites(app_id,digest,remaining,expires_at)
      VALUES($1,$2,$3,now()+$4::int * interval '1 hour') RETURNING id,expires_at`,
    [app, createHash('sha256').update(code).digest(), uses, hours]);
    console.log(JSON.stringify({ ...rows[0], invite_code: code }));
  } else if (command === 'revoke' && args.length === 1) {
    const result = await db.query(`UPDATE im.registration_invites SET revoked_at=coalesce(revoked_at,now())
      WHERE app_id=$1 AND id=$2`, [app, args[0]]);
    if (!result.rowCount) throw new Error('Invitation not found for this instance.');
    console.log('Invitation revoked.');
  } else {
    throw new Error('Expected mode PUBLIC|INVITE, issue <uses> <hours>, or revoke <invite-id>.');
  }
} catch (error) {
  console.error(error instanceof pg.DatabaseError ? 'Database operation failed (' + error.code + ').' : error.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

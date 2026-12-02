import { createHash } from 'node:crypto';
import { fail, invalid, required, type Principal, type Queryable } from './core.js';
import { verifyDeviceSignature } from './device-proof.js';
import { array, bytes, fields, integer, string } from './input.js';

export const packageKind = 'MLS_KEY_PACKAGE';
export const packageTargets = array(string);
export const packageInput = fields({
  protocol_version: integer, packages: array(fields({
    package_id: string, kind: string, public_payload: bytes, device_signature: bytes, expires_at: string,
  })),
});
export const unavailablePackages = () => fail(409, 'KEY_PACKAGE_UNAVAILABLE', 'A recipient must publish a fresh key package.');
type PackageRow = { device_id: string; id: string; public_payload: Buffer; device_signature: Buffer; expires_at: Date };

export async function publishPackages(tx: Queryable, app: string, p: Principal, req: ReturnType<typeof packageInput>) {
  const entries = req.packages;
  if (req.protocol_version !== 1 || entries.length < 1 || entries.length > 100 ||
      new Set(entries.map(entry => entry.package_id)).size !== entries.length) throw invalid();
  const { instance_id, public_identity } = await required<{ instance_id: string; public_identity: Buffer }>(tx,
    `SELECT a.instance_id,k.public_identity FROM im.applications a JOIN im.device_public_keys k ON k.app_id=a.id
     WHERE a.id=$1 AND k.device_id=$2 AND k.protocol_version=1`, [app, p.device_id]);
  const now = Date.now();
  for (const entry of entries) {
    const expiry = Date.parse(entry.expires_at);
    if (entry.kind !== packageKind || entry.public_payload.length < 1 || entry.public_payload.length > 16384 ||
        !Number.isFinite(expiry) || expiry <= now || expiry > now + 30 * 86400000 ||
        entry.expires_at !== new Date(expiry).toISOString() ||
        entry.package_id !== createHash('sha256').update(entry.public_payload).digest('hex')) throw invalid();
    const binding = Buffer.from(JSON.stringify(['blackhole-key-package-v1', instance_id, p.user_id, p.device_id,
      req.protocol_version, entry.kind, entry.package_id, entry.expires_at]));
    if (!verifyDeviceSignature(public_identity, binding, entry.device_signature)) throw invalid();
    const write = await tx.query(`INSERT INTO im.key_packages
      (app_id,device_id,id,protocol_version,kind,public_payload,is_single_use,device_signature,expires_at)
      VALUES($1,$2,$3,1,$4,$5,true,$6,$7)
      ON CONFLICT(app_id,device_id,id) DO UPDATE SET id=excluded.id
      WHERE im.key_packages.device_signature=excluded.device_signature`,
    [app, p.device_id, entry.package_id, entry.kind, entry.public_payload, entry.device_signature, entry.expires_at]);
    if (!write.rowCount) throw fail(409, 'IDEMPOTENCY_CONFLICT', 'This package is already registered with different metadata.');
  }
  const { count } = await required<{ count: number }>(tx, `SELECT count(*)::int AS count FROM im.key_packages
    WHERE app_id=$1 AND device_id=$2 AND claim_id IS NULL AND expires_at>clock_timestamp()`, [app, p.device_id]);
  if (count > 100) throw fail(409, 'STATE_CONFLICT', 'The unused package limit is 100 per device.');
  return { package_ids: entries.map(entry => entry.package_id) };
}

export async function claimPackages(tx: Queryable, app: string, requester: string, claim: string, devices: string[], fresh: boolean) {
  if (fresh) {
    // The application mutation lock serializes allocation with device changes and concurrent claims.
    const allocated = await tx.query(`UPDATE im.key_packages k SET claimed_by_device_id=$2,claim_id=$3
      FROM (SELECT DISTINCT ON (device_id) device_id,id FROM im.key_packages
        WHERE app_id=$1 AND device_id=ANY($4::text[]) AND kind=$5 AND claim_id IS NULL
        AND expires_at>clock_timestamp() ORDER BY device_id,expires_at,id) selected
      WHERE k.app_id=$1 AND k.device_id=selected.device_id AND k.id=selected.id`, [app, requester, claim, devices, packageKind]);
    if (allocated.rowCount !== devices.length) throw unavailablePackages();
  }
  const { rows } = await tx.query<PackageRow>(`SELECT device_id,id,public_payload,device_signature,expires_at FROM im.key_packages
    WHERE app_id=$1 AND claimed_by_device_id=$2 AND claim_id=$3 AND kind=$4 AND expires_at>clock_timestamp()`,
  [app, requester, claim, packageKind]);
  if (rows.length !== devices.length) throw unavailablePackages();
  return new Map(rows.map(row => [row.device_id, { package_id: row.id, kind: packageKind,
    public_payload: row.public_payload.toString('base64'), device_signature: row.device_signature.toString('base64'),
    // Use the same canonical UTC string the device signed.
    expires_at: row.expires_at.toISOString() }]));
}

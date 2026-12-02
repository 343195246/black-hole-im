import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const { Client } = createRequire(new URL('../../backend/package.json', import.meta.url))('pg');

// Prepare the enrollment records for 40 synthetic accounts, each with five real
// independent device keys. Only the public package reaches the test database.
export async function addOfflineDevices({ app, groupId, instanceId, libraryPath }) {
  const target = new URL(process.env.IM_DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname));
  assert.match(app, /^native-mls-[a-f0-9-]{36}$/);
  const cwd = fileURLToPath(new URL('../../packages/mls_client/', import.meta.url));
  const { flutterRoot } = JSON.parse(await readFile(join(cwd, '.dart_tool', 'package_config.json'), 'utf8'));
  const dart =
    process.platform === 'win32' && flutterRoot
      ? join(fileURLToPath(flutterRoot), 'bin', 'cache', 'dart-sdk', 'bin', 'dart.exe')
      : 'dart';
  const { stdout } = await promisify(execFile)(dart, ['test/offline_devices.dart', instanceId, libraryPath], {
    cwd,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  const entries = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 200);
  const db = new Client({ connectionString: target.toString() });
  await db.connect();
  try {
    await db.query('BEGIN');
    for (const userId of new Set(entries.map((row) => row.userId))) {
      const phone = '+12025552' + userId.slice('rosteruser'.length).padStart(3, '0');
      await db.query(
        `INSERT INTO im.users(app_id,id,username,username_normalized,phone_e164,phone_verified_at,password_hash)
        VALUES($1,$2,$2,$2,$3,now(),'disabled')`,
        [app, userId, phone]
      );
      await db.query('INSERT INTO im.sync_streams(app_id,user_id) VALUES($1,$2)', [app, userId]);
      await db.query(
        `INSERT INTO im.group_members(app_id,group_id,user_id,role,state,reservation_expires_at)
        VALUES($1,$2,$3,'MEMBER','JOIN_PENDING',now()+interval '30 minutes')`,
        [app, groupId, userId]
      );
    }
    for (const { userId, deviceId, publicIdentity, fingerprint, pkg } of entries) {
      await db.query(
        `INSERT INTO im.user_devices(app_id,id,user_id,name,status) VALUES($1,$2,$3,$2,'ACTIVE')`,
        [app, deviceId, userId]
      );
      await db.query(
        `INSERT INTO im.device_public_keys(app_id,device_id,protocol_version,public_identity,fingerprint)
        VALUES($1,$2,1,decode($3,'base64'),$4)`,
        [app, deviceId, publicIdentity, fingerprint]
      );
      await db.query(
        `INSERT INTO im.key_packages(app_id,device_id,id,protocol_version,kind,public_payload,is_single_use,device_signature,expires_at)
        VALUES($1,$2,$3,1,'MLS_KEY_PACKAGE',decode($4,'base64'),true,decode($5,'base64'),$6)`,
        [app, deviceId, pkg.package_id, pkg.public_payload, pkg.device_signature, pkg.expires_at]
      );
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    await db.end();
  }
  return entries.map(({ userId, deviceId, fingerprint }) => ({ userId, deviceId, fingerprint }));
}

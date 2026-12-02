import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [domain, output] = process.argv.slice(2);
if (!domain || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain) || !output) {
  throw new Error('Usage: node backend/scripts/configure-self-hosted.mjs <public-hostname> <new-private-env-file>');
}
const password = randomBytes(24).toString('base64url');
const config = [
  'IM_DOMAIN=' + domain,
  'IM_APP_ID=community',
  'IM_INITIAL_ACCESS_MODE=INVITE',
  'IM_DB_PASSWORD=' + randomBytes(32).toString('hex'),
  'IM_SIGNING_KEY=' + randomBytes(32).toString('hex'),
  'IM_CLOUD_CONTENT_KEY=' + randomBytes(32).toString('hex'),
  'IM_SERVICE_CONFIG_KEY=' + randomBytes(32).toString('base64'),
  'IM_SERVICE_ADMIN_USER=admin',
  "IM_SERVICE_ADMIN_PASSWORD_HASH='" + await bcrypt.hash(password, 12) + "'",
  'IM_SMS_HOURLY_LIMIT=60',
  'IM_SERVICE_CONFIG_TEST_DESTINATIONS=',
];
await writeFile(resolve(output), config.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
console.log('Configuration created. Store this service administrator password privately:', password);

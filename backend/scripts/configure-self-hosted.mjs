import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const [domain, output, option] = args;
const accessKey = randomBytes(32).toString('base64url');
const accessDigest = createHash('sha256').update(accessKey).digest('hex');
if (args.length === 1 && domain === '--new-access-key') {
  console.log('Instance access key (share privately):', accessKey);
  console.log('IM_INSTANCE_ACCESS_KEY_SHA256=' + accessDigest);
  process.exit(0);
}
if (!domain || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain) || !output ||
    args.length > 3 || (option !== undefined && option !== '--require-access-key')) {
  throw new Error('Usage: node backend/scripts/configure-self-hosted.mjs <public-hostname> <new-private-env-file> [--require-access-key]');
}
const password = randomBytes(24).toString('base64url');
const config = [
  'IM_DOMAIN=' + domain,
  'IM_APP_ID=community',
  'IM_INITIAL_ACCESS_MODE=INVITE',
  'IM_INSTANCE_ACCESS_KEY_SHA256=' + (option ? accessDigest : ''),
  'IM_DB_PASSWORD=' + randomBytes(32).toString('hex'),
  'IM_SIGNING_KEY=' + randomBytes(32).toString('hex'),
  'IM_CLOUD_CONTENT_KEY=' + randomBytes(32).toString('hex'),
  'IM_SERVICE_CONFIG_KEY=' + randomBytes(32).toString('base64'),
  'IM_SERVICE_ADMIN_USER=admin',
  "IM_SERVICE_ADMIN_PASSWORD_HASH='" + await bcrypt.hash(password, 12) + "'",
  'IM_SMS_HOURLY_LIMIT=60',
  'IM_PUSH_ENVIRONMENT=production',
  'IM_SERVICE_CONFIG_TEST_DESTINATIONS=',
];
const content = config.join('\n') + '\n';
// The installer captures stdout in a private file and displays the credentials separately.
const report = output === '-' ? console.error : console.log;
if (output === '-') process.stdout.write(content);
else await writeFile(resolve(output), content, { flag: 'wx', mode: 0o600 });
if (option) report('实例访问密钥 / Instance access key (share privately):', accessKey);
report('管理后台密码 / Store this service administrator password privately:', password);

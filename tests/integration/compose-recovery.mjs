// Run from the repository root with Docker Desktop or Docker Engine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const id = 'bhcheck' + randomUUID().replaceAll('-', '').slice(0, 14);
const temp = mkdtempSync(join(tmpdir(), id));
const envFile = join(temp, 'local.env');
const overlay = join(temp, 'compose.yaml');
const source = id + 'source';
const restored = id + 'restore';
const serviceEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('IM_')));
const domain = 'chat.example.test';

function run(exe, args, input) {
  const result = spawnSync(exe, args, { encoding: 'utf8', env: serviceEnv, input, timeout: 600000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(exe + ' failed: ' + (result.error?.message ?? result.stderr.slice(-4000)));
  return result.stdout.trim();
}
function compose(project, args, input) {
  return run('docker', ['compose', '-p', project, '--env-file', envFile, '-f',
    resolve('infrastructure/self-hosted/compose.yaml'), '-f', overlay, ...args], input);
}
function inside(project, service, args, input) {
  return compose(project, ['exec', '-T', service, ...args], input);
}
function apiConnection(project) {
  const address = compose(project, ['port', 'ingress', '443']);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  const ca = inside(project, 'ingress', ['cat', '/data/caddy/pki/authorities/local/root.crt']);
  return (path, { key, body } = {}) => new Promise((resolveResponse, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port: address.split(':')[1], servername: domain, ca,
      path, method: body ? 'POST' : 'GET', headers: { Host: domain, 'Content-Type': 'application/json', ...(key && { 'X-IM-Access-Key': key }) } }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', part => { text += part; });
      res.once('end', () => { try { resolveResponse({ status: res.statusCode, ...JSON.parse(text) }); } catch (error) { reject(error); } });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('HTTPS timeout')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const projects = [];
let imagesBuilt = false;
try {
  const config = run(process.execPath, ['backend/scripts/configure-self-hosted.mjs', domain, envFile, '--require-access-key']);
  const key = config.match(/share privately\): ([\w-]{43})/)?.[1];
  assert.ok(key);
  const caddyFile = join(temp, 'Caddyfile');
  writeFileSync(caddyFile, '{\n  local_certs\n  auto_https disable_redirects\n}\n' + readFileSync('infrastructure/self-hosted/Caddyfile', 'utf8'));
  const mount = JSON.stringify(caddyFile.replaceAll('\\', '/') + ':/etc/caddy/Caddyfile:ro');
  writeFileSync(overlay, `services:
  api:
    image: ${id}-api
  migrate:
    image: ${id}-api
  ingress:
    image: ${id}-ingress
    ports: !override ["127.0.0.1::443"]
    volumes:
      - ${mount}
`);
  projects.push(source);
  compose(source, ['build', 'api', 'ingress']);
  imagesBuilt = true;
  compose(source, ['up', '-d', '--no-build', '--wait']);
  const request = apiConnection(source);
  assert.equal((await request('/v1/instance')).error.code, 'INSTANCE_KEY_REQUIRED');
  const { data: instance } = await request('/v1/instance', { key });
  assert.equal(instance.access_mode, 'INVITE');
  assert.equal(instance.connection_mode, 'KEY');
  const invite = JSON.parse(inside(source, 'api', ['node', 'scripts/instance.mjs', 'issue', '1', '24']));
  // Exercise the actual registration transaction, substituting only the external SMS transport.
  const registration = JSON.parse(inside(source, 'api', ['node', '--input-type=module', '-'], `
    import { Database, FixtureConfig, Tokens } from './dist/core.js';
    import { Identity } from './dist/identity.js';
    process.argv[2]='--production';
    const config=new FixtureConfig(), db=new Database(config);
    let otp;
    try {
      const identity=new Identity(db,config,new Tokens(config),{ async deliverCode(_kind,_recipient,code){otp=code;} });
      const challenge=await identity.sms('+12025550190',${JSON.stringify(invite.invite_code)});
      console.log(JSON.stringify({verification_id:challenge.verification_id,verification_code:otp}));
    } finally {await db.onApplicationShutdown();}
  `));
  const body = { ...registration, username: 'RestoreCheck', password: randomUUID() };
  const account = await request('/v1/auth/register', { key, body });
  assert.equal(account.status, 201);
  const login = { username_or_phone: '+12025550190', password: body.password, device_name: 'recovery test' };
  assert.equal((await request('/v1/auth/login', { key, body: login })).status, 200);
  const marker = randomUUID();
  inside(source, 'api', ['node', '-e', "require('fs').writeFileSync('build/local-media/recovery-check',process.argv[1])", marker]);
  // Quiesce writers before copying both storage components.
  compose(source, ['stop', 'ingress', 'api']);
  inside(source, 'db', ['pg_dump', '-U', 'blackhole', '-Fc', '-f', '/tmp/backup.dump', 'black_hole_im']);
  compose(source, ['cp', 'db:/tmp/backup.dump', join(temp, 'backup.dump')]);
  compose(source, ['cp', 'api:/app/backend/build/local-media', join(temp, 'media')]);
  projects.push(restored);
  compose(restored, ['up', '-d', '--wait', 'db']);
  compose(restored, ['cp', join(temp, 'backup.dump'), 'db:/tmp/backup.dump']);
  inside(restored, 'db', ['pg_restore', '--exit-on-error', '--single-transaction', '-U', 'blackhole', '-d', 'black_hole_im', '/tmp/backup.dump']);
  // Restore into the target volume with the same application UID.
  compose(restored, ['run', '--rm', '--no-deps', '-T', '-v', join(temp, 'media') + ':/restore:ro', 'api',
    'cp', '-R', '/restore/.', '/app/backend/build/local-media']);
  compose(restored, ['up', '-d', '--no-build', '--wait']);
  const recovered = apiConnection(restored);
  assert.equal((await recovered('/v1/instance', { key })).data.instance_id, instance.instance_id);
  assert.equal((await recovered('/v1/auth/login', { key, body: login })).status, 200);
  assert.equal(inside(restored, 'api', ['cat', 'build/local-media/recovery-check']), marker);
  assert.equal(inside(restored, 'db', ['psql', '-At', '-U', 'blackhole', '-d', 'black_hole_im', '-c',
    'SELECT remaining FROM im.registration_invites']), '0');
  console.log('Verified fresh HTTPS deployment and restore: pinned UUID, key gate, registered account, consumed invite and local media volume.');
} finally {
  try {
    for (const project of projects.reverse()) compose(project, ['down', '--volumes', '--remove-orphans']);
    if (imagesBuilt) run('docker', ['image', 'rm', id + '-api', id + '-ingress']);
  } finally {
    assert.equal(dirname(resolve(temp)), resolve(tmpdir()));
    assert.ok(basename(temp).startsWith(id));
    rmSync(temp, { force: true, recursive: true });
  }
}

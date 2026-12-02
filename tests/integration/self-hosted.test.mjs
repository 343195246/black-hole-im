import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Database, Tokens } from '../../backend/dist/core.js';
import { Identity } from '../../backend/dist/identity.js';

for (const privateAccess of [false, true]) test('self-hosted accounts and devices with ' + (privateAccess ? 'key' : 'public') + ' access', { timeout: 60000 }, async t => {
  const config = { app: 'hosted-' + randomUUID(), database: process.env.IM_DATABASE_URL, signingKey: randomUUID(),
    production: true, initialAccessMode: 'PUBLIC', profile: 'strict', smsHourlyLimit: 60 };
  assert.ok(config.database && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.database).hostname),
    'Use a migrated local PostgreSQL test database.');
  const env = { ...process.env, NODE_ENV: 'production', IM_APP_ID: config.app, IM_SIGNING_KEY: config.signingKey,
    IM_CLOUD_CONTENT_KEY: randomBytes(32).toString('hex'), IM_MEDIA_ORIGIN: 'https://community.example',
    IM_ADDR: '127.0.0.1:0', IM_INITIAL_ACCESS_MODE: 'PUBLIC' };
  const key = randomBytes(32).toString('base64url');
  const access = privateAccess ? { 'X-IM-Access-Key': key } : {};
  env.IM_INSTANCE_ACCESS_KEY_SHA256 = privateAccess ? createHash('sha256').update(key).digest('hex') : '';
  for (const name of ['IM_DEV_FIXTURES', 'IM_DEV_SMS_CODE', 'IM_DEV_RECOVERY_MAIL_CODE']) delete env[name];
  const server = spawn(process.execPath, ['dist/main.js', '--production'], {
    cwd: fileURLToPath(new URL('../../backend/', import.meta.url)), env,
  });
  const exited = once(server, 'exit');
  t.after(async () => { server.kill(); await exited; });
  let origin;
  for await (const line of createInterface({ input: server.stdout })) {
    origin = line.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (origin) break;
  }
  assert.ok(origin);
  const health = await (await fetch(origin + '/healthz')).json();
  assert.equal(health.data.fixture_mode, false);
  const { data: instance } = await (await fetch(origin + '/v1/instance', { headers: access })).json();
  assert.equal(instance.connection_mode, privateAccess ? 'KEY' : 'PUBLIC');
  assert.equal(instance.device_proof, 'ED25519_V1');
  const wrongInstance = await fetch(origin + '/v1/instance', { headers: { ...access, 'X-IM-Instance': randomUUID() } });
  assert.equal(wrongInstance.status, 409);
  async function upgrade(pin, keyHeaders = access) {
    return new Promise((resolve, reject) => {
      const request = get(origin + '/v1/ws?instance_id=' + pin, { headers: {
        ...keyHeaders, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      } });
      request.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
      request.on('response', res => { res.resume(); resolve(res.statusCode); });
      request.on('error', reject);
    });
  }
  assert.equal(await upgrade(randomUUID()), 409);
  assert.equal(await upgrade(instance.instance_id), 101);
  if (privateAccess) {
    for (const path of ['instance', 'auth/login', 'media/blob/download/example', 'conversations']) {
      const response = await fetch(origin + '/v1/' + path, { headers: { 'X-IM-Access-Key': 'wrong' } });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('x-im-instance'), instance.instance_id);
      assert.equal((await response.json()).error.code, 'INSTANCE_KEY_REQUIRED');
    }
    assert.equal(await upgrade(instance.instance_id, {}), 401);
  }
  async function api(path, body, status, session, method = 'POST') {
    const res = await fetch(origin + '/v1/' + path, { method, headers: {
      ...access, 'X-IM-Instance': instance.instance_id, 'Content-Type': 'application/json',
      ...(session ? { authorization: 'Bearer ' + session.access_token } : {}),
    }, body: JSON.stringify(body) });
    const json = await res.json();
    assert.equal(res.status, status, path + ' ' + (json.error?.code ?? ''));
    return json.data ?? json.error;
  }
  // With no enabled provider the public endpoint fails closed. Capture a real
  // generated OTP at the delivery boundary for the rest of the account flow.
  assert.equal((await api('auth/sms-verifications', { phone_number: '+12025550102' }, 503)).code, 'DELIVERY_UNAVAILABLE');
  const db = new Database(config);
  t.after(() => db.onApplicationShutdown());
  let otp;
  const phone = '+12025550101';
  const identity = new Identity(db, config, new Tokens(config), {
    async deliverCode(kind, dest, code) {
      assert.equal(kind, 'sms');
      assert.equal(dest, phone);
      otp = code;
    },
  });
  const { verification_id } = await identity.sms(phone);
  assert.match(otp, /^\d{6}$/);
  const password = 'local-integration';
  await api('auth/register', { verification_id, verification_code: otp, password, username: 'FirstUser' }, 201);
  async function enroll(label, status) {
    const session = await api('auth/login', { username_or_phone: phone, password, device_name: label }, 200);
    const device = session.device_id;
    const keys = generateKeyPairSync('ed25519');
    const publicIdentity = Buffer.concat([Buffer.from('BHDP1'), keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)]);
    const fingerprint = createHash('sha256').update(publicIdentity).digest('hex');
    const proof = async (purpose, target, ...binding) => {
      const c = await api('auth/device-challenges', { purpose, device_id: target }, 201);
      const content = JSON.stringify(['blackhole-device-proof-v1', config.app, purpose, c.challenge_id, device, target, ...binding, c.nonce]);
      return { challenge_id: c.challenge_id, payload: Buffer.concat([Buffer.from(c.nonce, 'base64'),
        sign(null, Buffer.from(content), keys.privateKey)]).toString('base64') };
    };
    const path = 'devices/' + device + '/verification';
    const challenge = await api('auth/device-challenges', { purpose: 'REGISTER_DEVICE', device_id: device }, 201);
    const unsigned = { public_identity: randomBytes(32).toString('base64'),
      device_proof: { challenge_id: challenge.challenge_id, payload: challenge.nonce } };
    assert.equal((await api(path, unsigned, 400, session, 'PUT')).code, 'VERIFICATION_INVALID');
    const result = await api(path, { public_identity: publicIdentity.toString('base64'),
      device_proof: await proof('REGISTER_DEVICE', device, fingerprint) }, 200, session, 'PUT');
    assert.equal(result.status, status);
    return { device, proof, session, fingerprint, verification: result.verification_id };
  }
  const primary = await enroll('First device', 'ACTIVE');
  const other = await enroll('Second device', 'PENDING_VERIFICATION');
  const approval = await primary.proof('APPROVE_DEVICE', other.device, other.verification, other.fingerprint);
  const approved = await api('devices/' + other.device + '/verify', { verification_id: other.verification,
    approval_proof: approval }, 200, primary.session);
  assert.equal(approved.status, 'ACTIVE');
  const refreshed = await api('auth/refresh', { refresh_token: other.session.refresh_token,
    device_proof: await other.proof('REFRESH', other.device) }, 200);
  assert.equal(refreshed.device_status, 'ACTIVE');
  const fixture = new Database({ ...config, production: false });
  try { await assert.rejects(fixture.onModuleInit(), /another runtime/); } finally { await fixture.onApplicationShutdown(); }
});

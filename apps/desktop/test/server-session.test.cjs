const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomBytes, randomUUID, verify } = require('node:crypto');
const test = require('node:test');
const { DesktopApi } = require('../src/api.cjs');

test('production enrollment signs bound challenges and pins all authenticated requests', async t => {
  const instanceId = randomUUID();
  const keys = new Map();
  const devices = new Map();
  const challenges = new Map();
  const sessions = new Map();
  const reqs = [];
  let identity;
  let presentedId = instanceId;
  function assertProof(proof, purpose, target, ...binding) {
    const challenge = challenges.get(proof.challenge_id);
    assert.equal(challenge.purpose, purpose);
    const bytes = Buffer.from(proof.payload, 'base64');
    const content = ['blackhole-device-proof-v1', 'app', purpose, proof.challenge_id, 'device1', target, ...binding, challenge.nonce];
    assert.equal(bytes.subarray(0, -64).toString('base64'), challenge.nonce);
    assert.ok(verify(null, Buffer.from(JSON.stringify(content)), [...keys.values()][0].publicKey, bytes.subarray(-64)));
  }
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const { pathname } = new URL(value);
    assert.equal(options.headers['X-IM-Instance'], instanceId);
    reqs.push(pathname);
    const body = options.body && JSON.parse(options.body);
    let data;
    if (pathname === '/v1/instance') data = { instance_id: presentedId, device_proof: 'ED25519_V1' };
    else if (pathname === '/v1/auth/device-challenges') {
      data = { app_id: 'app', challenge_id: randomUUID(), nonce: Buffer.from('nonce_' + randomBytes(16).toString('hex')).toString('base64') };
      challenges.set(data.challenge_id, { ...data, purpose: body.purpose });
    } else if (pathname === '/v1/auth/login') {
      if (body.device_id) assertProof(body.device_proof, 'LOGIN', 'device1');
      data = { device_id: 'device1', device_status: body.device_id ? 'ACTIVE' : 'PENDING_VERIFICATION', access_token: 'fixture-token' };
    } else if (pathname === '/v1/devices/device1/verification') {
      identity = Buffer.from(body.public_identity, 'base64');
      assert.equal(identity.subarray(0, 5).toString(), 'BHDP1');
      assertProof(body.device_proof, 'REGISTER_DEVICE', 'device1', createHash('sha256').update(identity).digest('hex'));
      data = { status: 'ACTIVE' };
    } else if (pathname === '/v1/devices/device2/verify') {
      assertProof(body.approval_proof, 'APPROVE_DEVICE', 'device2', body.verification_id, 'a'.repeat(64));
      data = { status: 'ACTIVE' };
    } else if (pathname === '/v1/auth/logout') data = {};
    else throw Error('Unexpected route: ' + pathname);
    return Response.json({ data });
  });
  const options = {
    url: 'https://instance.test', fixtures: false, instanceId,
    deviceStore: {
      get: key => devices.get(key), set: (key, value) => devices.set(key, value),
      signer(key, create) {
        if (!keys.has(key) && create) keys.set(key, generateKeyPairSync('ed25519'));
        return keys.get(key).privateKey;
      },
    },
    cache: { saveSession: (key, value) => sessions.set(key, value), session: key => sessions.get(key) },
  };
  const api = new DesktopApi(options);
  const credentials = { phone: '+12025550100', password: 'test-password' };
  await api.login(credentials);
  const result = await api.activate();
  assert.equal(result.fingerprint, createHash('sha256').update(identity).digest('hex'));
  await api.approve({ deviceId: 'device2', verificationId: 'verification2', fingerprint: 'a'.repeat(64) });
  assert.match(api.realtimeCredentials().url, new RegExp(instanceId));
  await assert.rejects(api.send({ conversationId: 'room', message: 'private', encryptionMode: 'E2EE' }), { code: 'CRYPTO_NOT_CONFIGURED' });
  assert(!reqs.includes('/v1/messages'));
  await api.logout();
  await api.login(credentials);
  const replaced = new DesktopApi({ ...options, instanceId: randomUUID() });
  assert.equal(await replaced.restoreSession(), null);
  presentedId = randomUUID();
  await assert.rejects(new DesktopApi(options).restoreSession(), { code: 'INSTANCE_CHANGED' });
});

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { serverDirectory } = require('../src/server-directory.cjs');
const { DesktopApi } = require('../src/api.cjs');

test('private origins challenge before receiving keys and bind stored secrets to their instance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-server-key-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, 'servers.json');
  const sealed = new Map();
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(value) { const id = randomUUID(); sealed.set(id, value); return Buffer.from(id); },
    decryptString(bytes) { return sealed.get(bytes.toString()); },
  };
  const url = 'https://private.example';
  const shared = randomBytes(32).toString('base64url');
  const uuid = randomUUID();
  let presented = uuid;
  const traffic = [];
  const logs = [];
  t.mock.method(globalThis, 'fetch', async (value, options) => {
    const address = new URL(value);
    assert.equal(options.redirect, 'error');
    assert.equal(address.searchParams.has('access_key'), false);
    const sent = options.headers['X-IM-Access-Key'];
    traffic.push({ origin: address.origin, path: address.pathname, keyed: Boolean(sent) });
    if (address.origin !== url) {
      assert.equal(sent, undefined);
      return Response.json({ data: { instance_id: randomUUID(), access_mode: 'PUBLIC', name: 'Elsewhere' } });
    }
    if (!sent || sent !== shared) return Response.json({ error: { code: 'INSTANCE_KEY_REQUIRED' } },
      { status: 401, headers: { 'X-IM-Instance': presented } });
    assert.equal(options.headers['X-IM-Instance'], presented);
    if (address.pathname === '/v1/instance') return Response.json({ data: {
      instance_id: presented, name: 'Private', access_mode: 'INVITE', device_proof: 'ED25519_V1',
    } });
    if (address.pathname === '/v1/auth/login') return Response.json({ data: {
      access_token: 'synthetic', device_id: 'device', device_status: 'ACTIVE',
    } });
    return Response.json({ data: {} });
  });
  const directory = serverDirectory(filename, false, storage);
  await assert.rejects(directory.discover(url), { code: 'INSTANCE_KEY_REQUIRED', instanceId: uuid });
  const privateProfile = await directory.discover(url, uuid, shared);
  assert.equal(privateProfile.requiresAccessKey, true);
  await directory.save(privateProfile, shared);
  assert.equal((await readFile(filename, 'utf8')).includes(shared), false);
  assert.equal(JSON.stringify(directory.list()).includes('sealedKey'), false);
  const reopened = serverDirectory(filename, false, storage);
  await reopened.load();
  const pinned = reopened.list()[0];
  assert.equal(reopened.accessKey(pinned), shared);
  assert.equal(reopened.accessKey({ url, instanceId: randomUUID() }), undefined);
  assert.equal(reopened.accessKey({ url: 'https://other.example', instanceId: uuid }), undefined);
  await reopened.discover('https://other.example');
  await assert.rejects(reopened.discover('http://127.0.0.1', uuid, shared), { code: 'INVALID_ENDPOINT' });
  const api = new DesktopApi({ url, instanceId: uuid, accessKey: () => reopened.accessKey(pinned), fixtures: false,
    deviceStore: { async get() {} }, trace: row => logs.push(row) });
  await api.login({ phone: '+12025550101', password: 'synthetic' });
  const token = randomBytes(24).toString('base64url');
  await api.room({ operation: 'preview', target: token });
  const credentials = api.realtimeCredentials();
  assert.equal(credentials.headers['X-IM-Access-Key'], shared);
  assert.ok(!credentials.url.includes(shared));
  assert.ok(!JSON.stringify(logs).includes(token));
  assert.ok(!JSON.stringify(logs).includes(shared));
  const count = traffic.length;
  presented = randomUUID();
  await assert.rejects(reopened.discover(url, uuid), { code: 'INSTANCE_CHANGED' });
  assert.deepEqual(traffic.slice(count), [{ origin: url, path: '/v1/instance', keyed: false }]);
});

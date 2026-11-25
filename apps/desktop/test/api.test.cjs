const assert = require('node:assert/strict');
const { mkdtemp, unlink, rmdir, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { DesktopApi, endpoint } = require('../src/api.cjs');
const { desktopConfig } = require('../src/runtime-config.cjs');

const active = {
  access_token: 'secret-access', refresh_token: 'secret-refresh',
  device_id: 'dev_1', device_status: 'ACTIVE',
};
const ack = { message_id: 'msg_1', conversation_id: 'conv_1', seq: '1' };

async function start(t, handler, trace) {
  const server = createServer(async (request, response) => {
    const buffers = [];
    for await (const buffer of request) buffers.push(buffer);
    const body = buffers.length ? JSON.parse(Buffer.concat(buffers)) : undefined;
    const data = (value, status = 200, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(status >= 400 ? { error: { code: value } } : { data: value }));
    };
    return handler(request, body, data);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return new DesktopApi({
    url: 'http://127.0.0.1:' + server.address().port,
    fixtures: true,
    deviceStore: { get: async () => null, set: async () => {} },
    trace,
  });
}

test('insecure and remote fixture endpoints are rejected', () => {
  assert.equal(endpoint('http://127.0.0.1:8080', true), 'http://127.0.0.1:8080');
  assert.equal(endpoint('https://im.example.test', false), 'https://im.example.test');
  for (const [address, fixtures] of [
    ['http://127.0.0.1:8080', false], ['https://im.example.test', true],
    ['https://test:password@im.example.test', false], ['https://im.example.test/v1', false],
  ]) assert.throws(() => endpoint(address, fixtures), { code: 'INVALID_ENDPOINT' });
});

test('direct desktop startup uses the local fixture address and honors overrides', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'black-hole-desktop-config-'));
  const envFile = join(dir, '.env');
  await writeFile(envFile, 'IM_ADDR=127.0.0.1:8097\nBLACK_HOLE_IM_DESKTOP_FIXTURES=1\nBLACK_HOLE_IM_API_URL=\n');
  t.after(async () => {
    await unlink(envFile);
    await rmdir(dir);
  });

  assert.deepEqual(await desktopConfig({ packaged: false, env: {}, envFile }),
    { url: 'http://127.0.0.1:8097', fixtures: true });
  assert.deepEqual(await desktopConfig({
    packaged: false, envFile,
    env: { IM_ADDR: '127.0.0.1:8081', BLACK_HOLE_IM_API_URL: 'http://127.0.0.1:8082' },
  }), { url: 'http://127.0.0.1:8082', fixtures: true });
  assert.deepEqual(await desktopConfig({
    packaged: false, envFile,
    env: { BLACK_HOLE_IM_DESKTOP_FIXTURES: '0', BLACK_HOLE_IM_API_URL: 'https://im.example.test' },
  }), { url: 'https://im.example.test', fixtures: false });
  assert.deepEqual(await desktopConfig({
    packaged: true, envFile, env: { BLACK_HOLE_IM_DESKTOP_FIXTURES: '1' },
  }), { url: 'https://localhost:8080', fixtures: false });
});

test('fixture mode is rejected before credentials are sent to a server without fixture support', async t => {
  const routes = [];
  const api = await start(t, (req, _body, data) => {
    routes.push(req.url);
    data({ fixture_mode: false });
  });
  await assert.rejects(api.login({ phone: 'demo', password: 'a password' }), { code: 'REQUEST_INVALID' });
  assert.deepEqual(routes, []);
  await assert.rejects(api.login({ phone: '+15551234567', password: 'a password' }), { code: 'FIXTURE_SERVER_REQUIRED' });
  assert.deepEqual(routes, ['/healthz']);
});

test('SMS rate limits preserve the retry delay', async t => {
  const api = await start(t, (_req, _body, data) => data('RATE_LIMITED', 429, { 'Retry-After': '123' }));
  await assert.rejects(api.requestSms('+15550109999'), { code: 'RATE_LIMITED', status: 429, retryAfter: 123 });
});

test('development traces report HTTP metadata without credentials, queries or resource IDs', async t => {
  const traces = [];
  const api = await start(t, (request, _body, data) => {
    if (request.url === '/healthz') return data({ fixture_mode: true });
    if (request.url === '/v1/auth/login') return data(active);
    if (request.url.startsWith('/v1/users/search?')) return data({});
    if (request.url === '/v1/devices/dev_private_id') return data('DEVICE_REVOKED', 403);
    return data('RESOURCE_NOT_FOUND', 404);
  }, entry => traces.push(entry));

  await api.login({ phone: '+15551234567', password: 'private-password' });
  await api.search('private-query');
  await assert.rejects(api.revoke('dev_private_id'), { status: 403 });
  assert.deepEqual(traces.map(({ method, route, status }) => [method, route, status]), [
    ['GET', '/healthz', 200],
    ['POST', '/v1/auth/login', 200],
    ['GET', '/v1/users/search', 200],
    ['DELETE', '/v1/devices/:id', 403],
  ]);
  assert.ok(traces.every(({ elapsedMs }) => Number.isInteger(elapsedMs) && elapsedMs >= 0));
  assert.doesNotMatch(JSON.stringify(traces), /5551234567|private-|dev_private_id|secret-access|secret-refresh/);
});

test('ambiguous submission reuses identical payload and does not expose tokens', async t => {
  const attempts = [];
  let claims = 0;
  const api = await start(t, (request, body, data) => {
    switch (request.url) {
      case '/healthz': return data({ fixture_mode: true });
      case '/v1/auth/login':
        assert.equal(body.username_or_phone, '+15551234567');
        return data(active);
      case '/v1/keys/bundles/claim':
        claims++;
        return data({ device_set_version: '7', bundles: [{ device_id: 'dev_2' }] });
      case '/v1/messages':
        attempts.push(body);
        assert.equal(request.headers.authorization, 'Bearer secret-access');
        if (attempts.length === 1) return data('TEMPORARILY_UNAVAILABLE', 503);
        return data(ack);
      default: return data('RESOURCE_NOT_FOUND', 404);
    }
  });
  await assert.rejects(api.login({ phone: '+15551234567', password: 'abcde' }), { code: 'REQUEST_INVALID' });
  assert.deepEqual(await api.login({ phone: '+15551234567', password: 'abcdef' }), {
    device_id: 'dev_1', device_status: 'ACTIVE',
  });
  await assert.rejects(api.send({ conversationId: 'conv_1', message: '测试' }), { code: 'TEMPORARILY_UNAVAILABLE' });
  assert.equal(api.pending('conv_1'), '测试');
  await assert.rejects(api.send({ conversationId: 'conv_1', message: 'different' }), { code: 'RETRY_PREVIOUS_MESSAGE' });
  assert.deepEqual(await api.send({ conversationId: 'conv_1', message: '测试' }), ack);
  assert.equal(api.pending('conv_1'), null);
  assert.equal(claims, 1);
  assert.deepEqual(attempts[0], attempts[1]);
});

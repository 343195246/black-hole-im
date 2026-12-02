import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('smoke validates both target applications before the first registration request', async t => {
  const requests = [];
  async function listen(app) {
    const http = createServer((req, res) => {
      requests.push([app, req.method, req.url]);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: { app_id: app, fixture_mode: true, fixture_profile: 'strict' } }));
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => new Promise(resolve => http.close(resolve)));
    return 'http://127.0.0.1:' + http.address().port;
  }
  const first = await listen('smoke-dedicated');
  const second = await listen('local');
  async function rejects(overrides, message) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./smoke.mjs', import.meta.url))], {
      env: { ...process.env, IM_APP_ID: 'everyday', IM_TEST_API: first, IM_TEST_APP_ID: 'smoke-dedicated',
        IM_TEST_SECOND_API: second, IM_TEST_SECOND_APP_ID: 'smoke-secondary', ...overrides },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    const [code] = await once(child, 'close');
    assert.equal(code, 1);
    assert.match(error, message);
  }
  await rejects({ IM_TEST_APP_ID: '' }, /Set IM_TEST_APP_ID/);
  await rejects({ IM_TEST_APP_ID: 'everyday' }, /separate application/);
  assert.deepEqual(requests, []);
  await rejects({}, /Fixture health must match/);
  assert.deepEqual(requests, [['smoke-dedicated', 'GET', '/healthz'], ['local', 'GET', '/healthz']]);
});

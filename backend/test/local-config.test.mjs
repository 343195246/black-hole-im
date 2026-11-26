import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

test('LAN startup reports an existing service instead of returning foreground success', async t => {
  const app = 'launcher-test';
  const server = createServer((_request, response) => {
    response.setHeader('X-IM-Backend', 'NestJS');
    response.end(JSON.stringify({ data: {
      service: 'black-hole-im', app_id: app, status: 'ok', fixture_mode: true, fixture_profile: 'development',
    } }));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '0.0.0.0');
  await once(server, 'listening');

  const entry = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const args = [entry, '--dev', '--port', String(server.address().port)];
  const options = { env: { ...process.env, IM_APP_ID: app, IM_DEV_FIXTURES: '1' }, timeout: 10000 };
  const local = await exec(process.execPath, args, options);
  assert.match(local.stdout, /already running and healthy/);
  await assert.rejects(exec(process.execPath, [...args, '--host'], options), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Ctrl\+C in the original terminal/);
    return true;
  });
});

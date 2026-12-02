import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const backend = fileURLToPath(new URL('../../backend/', import.meta.url));

test('instance discovery and transactional invitation redemption', { timeout: 60000 }, async t => {
  const env = {
    ...process.env, IM_APP_ID: 'admission-' + randomUUID(), IM_ADDR: '127.0.0.1:0',
    IM_DEV_FIXTURES: '1', IM_SIGNING_KEY: randomUUID(), IM_DEV_SMS_CODE: '012345',
  };
  const server = spawn(process.execPath, ['dist/main.js', '--local-strict'], { cwd: backend, env });
  const exited = once(server, 'exit');
  t.after(async () => { server.kill(); await exited; });
  let origin;
  for await (const line of createInterface({ input: server.stdout })) {
    origin = line.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (origin) break;
  }
  assert.ok(origin, 'Start a local PostgreSQL database, apply migrations, and set IM_DATABASE_URL.');
  async function operator(...args) {
    const result = await exec(process.execPath, ['scripts/instance.mjs', ...args], { cwd: backend, env });
    return result.stdout;
  }
  const discover = async () => (await (await fetch(origin + '/v1/instance')).json()).data;
  async function post(path, body) {
    const res = await fetch(origin + '/v1/auth/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, ...await res.json() };
  }
  const sms = (phone, invite) => post('sms-verifications', { phone_number: phone, invite_code: invite });
  const register = (sms, user, code = env.IM_DEV_SMS_CODE) => post('register', {
    verification_id: sms.data.verification_id, verification_code: code, username: user, password: 'fixture-only',
  });
  const initial = await discover();
  assert.equal(initial.access_mode, 'PUBLIC');
  const pending = await sms('+12025550100');
  await operator('mode', 'INVITE');
  assert.deepEqual(await discover(), { ...initial, access_mode: 'INVITE' });
  assert.equal((await register(pending, 'OldRequest')).error.code, 'INVITE_REQUIRED');
  assert.equal((await sms('+12025550101')).error.code, 'INVITE_REQUIRED');
  const issue = async () => JSON.parse(await operator('issue', '1', '1'));
  const revoked = await issue();
  const third = await sms('+12025550103', revoked.invite_code);
  await operator('revoke', revoked.id);
  assert.equal((await register(third, 'Revoked')).error.code, 'INVITE_REQUIRED');
  const invite = await issue();
  const first = await sms('+12025550101', invite.invite_code);
  const second = await sms('+12025550102', invite.invite_code);
  assert.equal((await register(first, 'FirstUser', '999999')).error.code, 'VERIFICATION_INVALID');
  const results = await Promise.all([register(first, 'FirstUser'), register(second, 'SecondUser')]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 403]);
  assert.equal(results.find(r => r.error).error.code, 'INVITE_REQUIRED');
  assert.equal((await sms('+12025550104', invite.invite_code)).error.code, 'INVITE_REQUIRED');
});

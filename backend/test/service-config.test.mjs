import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { ServiceConfigAdmin } from '../dist/service-config.js';
import { normalizeSettings, prepareProbe, prepareVerificationDelivery } from '../dist/service-probes.js';

test('config sessions reject another origin and require their own CSRF token', async () => {
  const password = 'synthetic admin password';
  process.env.IM_SERVICE_ADMIN_USER = 'fixture-admin';
  process.env.IM_SERVICE_ADMIN_PASSWORD_HASH = bcrypt.hashSync(password, 10);
  process.env.IM_SERVICE_CONFIG_KEY = randomBytes(32).toString('base64');
  process.env.IM_SERVICE_ADMIN_ORIGIN = 'https://admin.example.invalid';
  const service = new ServiceConfigAdmin({}, { app: 'fixture' });
  let cookie;
  const req = (origin, csrf) => ({
    headers: { cookie },
    get(name) { return name === 'origin' ? origin : csrf; },
  });
  const res = {
    cookie(name, value, options) {
      assert.equal(options.httpOnly, true);
      assert.equal(options.secure, true);
      assert.equal(options.sameSite, 'strict');
      cookie = name + '=' + value;
    },
    clearCookie() {},
  };
  await assert.rejects(service.login(req('https://other.example.invalid'), res, 'fixture-admin', password), { status: 403 });
  const origin = 'https://admin.example.invalid';
  const result = await service.login(req(origin), res, 'fixture-admin', password);
  assert.equal(service.session(req(origin)).subject_id, 'fixture-admin');
  assert.throws(() => service.session(req(origin, 'wrong'), true), { status: 403 });
  assert.throws(() => service.session(req('https://other.example.invalid', result.csrf_token), true), { status: 403 });
  service.logout(req(origin, result.csrf_token), res);
  assert.throws(() => service.session(req(origin)), { status: 401 });
});

test('config probes validate required values and allowlisted targets before dispatch', () => {
  process.env.IM_SERVICE_CONFIG_TEST_DESTINATIONS = 'mail.example.invalid:587';
  assert.throws(() => normalizeSettings('sms', { unknown: 'unexpected' }), { status: 400 });
  const smtp = normalizeSettings('smtp', {
    host: 'mail.example.invalid', port: '587', security: 'starttls', sender: 'sender@example.invalid', username: 'smtp',
  });
  assert.equal(typeof prepareProbe('smtp', smtp, 'password', 'sink@example.invalid'), 'function');
  assert.throws(() => prepareProbe('smtp', { ...smtp, port: '25' }, 'password', 'sink@example.invalid'),
    { code: 'TEST_DESTINATION_UNAVAILABLE' });
  assert.throws(() => prepareProbe('sms', normalizeSettings('sms', {}), '', ''), { status: 400 });
});

test('registration SMS delivers the code generated for the account challenge', async t => {
  const sid = 'AC' + '0'.repeat(32);
  const send = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json');
    assert.deepEqual(Object.fromEntries(opts.body), { From: '+12025550100', To: '+12025550101', Body: 'Use 005678.' });
    return new Response(null, { status: 201 });
  });
  await prepareVerificationDelivery('sms', { account_sid: sid, sender: '+12025550100', template: 'Use {code}.' },
    'synthetic', '+12025550101', '005678')();
  assert.equal(send.mock.callCount(), 1);
});

import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http2 from 'node:http2';
import { test } from 'node:test';
import { prepareProbe } from '../dist/service-probes.js';
import { newMessageAlert, prepareApnsProbe, prepareFcmProbe, PushTokenExpired } from '../dist/push-probes.js';

function decodeToken(jwt) {
  const [header, claims, signature] = jwt.split('.');
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString()),
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString()),
    data: Buffer.from(header + '.' + claims),
    signature: Buffer.from(signature, 'base64url'),
  };
}

test('APNs test signs a sandbox request for the configured bundle and explicit device', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const settings = {
    team_id: 'TEAM000001', key_id: 'AUTH000001', bundle_id: 'im.example.chat', environment: 'sandbox',
  };
  const recipient = 'C0'.repeat(32);
  let responseStatus = 200;
  let destroyed = 0;
  const connect = t.mock.method(http2, 'connect', (origin, options) => {
    assert.equal(origin, 'https://api.sandbox.push.apple.com');
    assert.equal(options.minVersion, 'TLSv1.2');
    const session = new EventEmitter();
    session.destroy = () => { destroyed++; };
    session.request = headers => {
      assert.equal(headers[':method'], 'POST');
      assert.equal(headers[':path'], '/3/device/' + recipient.toLowerCase());
      assert.equal(headers['apns-topic'], settings.bundle_id);
      assert.equal(headers['apns-push-type'], 'alert');
      const jwt = decodeToken(headers.authorization.slice('bearer '.length));
      assert.deepEqual(jwt.header, { alg: 'ES256', kid: settings.key_id });
      assert.equal(jwt.claims.iss, settings.team_id);
      assert.equal(verify('sha256', jwt.data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, jwt.signature), true);
      const stream = new EventEmitter();
      stream.resume = () => {};
      stream.end = body => {
        const parsed = JSON.parse(body);
        assert.deepEqual(Object.keys(parsed), ['aps']);
        if (responseStatus === 410) {
          assert.deepEqual(parsed.aps, {
            alert: { title: 'Black Hole IM', body: '你有新消息' }, sound: 'message.wav',
          });
          assert.ok(Number(headers['apns-expiration']) > Date.now() / 1000);
        } else assert.deepEqual(Object.keys(parsed.aps), ['alert']);
        assert.equal(body.includes(recipient), false);
        queueMicrotask(() => {
          stream.emit('response', { ':status': responseStatus });
          stream.emit('end');
        });
      };
      return stream;
    };
    return session;
  });
  assert.throws(() => prepareProbe('apns', settings, key, '/bad-device-token'), { status: 400 });
  assert.equal(connect.mock.callCount(), 0);
  await prepareProbe('apns', settings, key, recipient)();
  responseStatus = 403;
  await assert.rejects(prepareProbe('apns', settings, key, recipient)(), /APNs rejected the test/);
  responseStatus = 410;
  await assert.rejects(prepareApnsProbe(settings, key, recipient, newMessageAlert, 90)(), PushTokenExpired);
  assert.equal(destroyed, 3);
});

test('FCM test exchanges a signed assertion at the fixed Google issuer and targets one device', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = {
    type: 'service_account', client_email: 'notifier@example.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), private_key_id: 'test-key',
    token_uri: 'https://untrusted.example.invalid/token',
  };
  const project = { project_id: 'black-hole-test' };
  const recipient = 'test-device:Fcm_token';
  let authorized = true;
  let unregistered = false;
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(options.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const jwt = decodeToken(options.body.get('assertion'));
      assert.equal(jwt.header.alg, 'RS256');
      assert.equal(jwt.claims.iss, account.client_email);
      assert.equal(jwt.claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
      assert.equal(jwt.claims.aud, url);
      assert.equal(verify('sha256', jwt.data, publicKey, jwt.signature), true);
      return authorized ? Response.json({ access_token: 'test-access' }) : new Response('', { status: 401 });
    }
    assert.equal(url, 'https://fcm.googleapis.com/v1/projects/black-hole-test/messages:send');
    assert.equal(options.headers.Authorization, 'Bearer test-access');
    const { message } = JSON.parse(options.body);
    assert.equal(message.token, recipient);
    assert.equal(message.notification.title, 'Black Hole IM');
    if (unregistered) {
      assert.deepEqual(message, {
        token: recipient, notification: newMessageAlert, android: { ttl: '90s', notification: { sound: 'message' } },
      });
      return Response.json({ error: { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }, { status: 404 });
    }
    assert.deepEqual(Object.keys(message).sort(), ['notification', 'token']);
    return Response.json({ name: 'projects/black-hole-test/messages/test' });
  });
  assert.throws(() => prepareProbe('fcm', project, '{bad-json', recipient), { status: 400 });
  assert.equal(request.mock.callCount(), 0);
  await prepareProbe('fcm', project, JSON.stringify(account), recipient)();
  assert.equal(request.mock.callCount(), 2);
  authorized = false;
  await assert.rejects(prepareProbe('fcm', project, JSON.stringify(account), recipient)(), /Google rejected the credentials/);
  assert.equal(request.mock.callCount(), 3);
  authorized = true;
  unregistered = true;
  await assert.rejects(prepareFcmProbe(project, JSON.stringify(account), recipient, newMessageAlert, 90)(), PushTokenExpired);
});

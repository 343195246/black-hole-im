import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Database, Tokens } from '../../backend/dist/core.js';
import { Identity } from '../../backend/dist/identity.js';
import { Messages, sendInput } from '../../backend/dist/messages.js';
import { PushRegistration } from '../../backend/dist/push.js';
import { PushDelivery } from '../../backend/dist/push-delivery.js';
import { PushTokenExpired } from '../../backend/dist/push-probes.js';
import { Social } from '../../backend/dist/social.js';
import { Sync } from '../../backend/dist/sync.js';

test('message notifications survive retries and respect mute, session and token changes', async t => {
  const config = { app: 'push-test-' + randomUUID(), database: process.env.IM_DATABASE_URL, signingKey: randomUUID(),
    production: true, profile: 'strict', initialAccessMode: 'PUBLIC', pushEnvironment: 'production', smsHourlyLimit: 60, cloudContentKey: randomBytes(32).toString('hex') };
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.database).hostname));
  const db = new Database(config);
  t.after(() => db.onApplicationShutdown());
  await db.onModuleInit();
  const tokens = new Tokens(config);
  let otp;
  const identity = new Identity(db, config, tokens, { async deliverCode(_kind, _dest, code) { otp = code; } });
  const sync = new Sync(db, config, tokens, identity);
  const social = new Social(db, config, identity, sync);
  const messages = new Messages(db, config, identity, social, sync);
  const push = new PushRegistration(db, config, identity);
  async function enroll(phone, username) {
    const { verification_id } = await identity.sms(phone);
    const { user_id } = await identity.register(verification_id, otp, username, 'test-pass');
    const p = { user_id, device_id: 'dev_' + randomUUID(), session_id: 'session_' + randomUUID(), status: 'ACTIVE' };
    await db.mutate(async q => {
      await q.query("INSERT INTO im.user_devices(app_id,id,user_id,name,status) VALUES($1,$2,$3,'Test','ACTIVE')", [config.app,p.device_id,user_id]);
      await q.query("INSERT INTO im.auth_sessions(app_id,id,device_id,refresh_token_digest,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')",
        [config.app,p.session_id,p.device_id,randomBytes(32)]);
    });
    return p;
  }
  const alice = await enroll('+12025550101', 'Sender');
  const bob = await enroll('+12025550102', 'Reader');
  await db.pool.query('INSERT INTO im.friendships(app_id,user_low_id,user_high_id) VALUES ($1,$2,$3)',
    [config.app,...[alice.user_id,bob.user_id].sort()]);
  const { value: { conversation_id } } = await messages.open(alice, 'DIRECT', bob.user_id, 'CLOUD');
  const register = (p, token) => push.register(p, { platform: 'ANDROID', provider: 'FCM', token });
  await register(alice, 'own-token');
  await register(bob, 'reader-token');
  const send = () => messages.send(alice, sendInput({ client_message_id: randomUUID(), conversation_id, encryption_mode:'CLOUD',
    protocol_version:1, cloud_content:'content omitted from all provider calls' }));
  const sentTo = [];
  let duringSend;
  const worker = new PushDelivery(db, config, { async notifyDevice(provider, destination, _env, ttl) {
    assert.equal(provider, 'FCM');
    assert.ok(ttl >= 0 && ttl <= 600);
    sentTo.push(destination);
    if (duringSend) await duringSend();
  } });
  const jobs = () => db.pool.query('SELECT status,attempts FROM im.notification_deliveries WHERE app_id=$1 ORDER BY event_id', [config.app]);
  await send();
  await Promise.all([worker.dispatch(), worker.dispatch()]);
  assert.deepEqual(sentTo, ['reader-token']);
  assert.deepEqual((await jobs()).rows, [{status:'ACCEPTED', attempts:1}]);
  await send();
  await messages.settings(bob, conversation_id, null, true);
  await worker.dispatch();
  await send();
  assert.equal((await jobs()).rowCount, 2);
  assert.deepEqual(sentTo, ['reader-token']);
  await messages.settings(bob, conversation_id, null, false);
  await send();
  duringSend = () => { throw Error('temporary outage'); };
  await worker.dispatch();
  assert.equal((await jobs()).rows.filter(r => r.status === 'PENDING').length, 1);
  await db.pool.query("UPDATE im.notification_deliveries SET next_attempt_at=now() WHERE app_id=$1 AND status='PENDING'", [config.app]);
  duringSend = async () => { await register(bob, 'rotated-token'); throw new PushTokenExpired(); };
  await worker.dispatch();
  await send();
  duringSend = undefined;
  await worker.dispatch();
  assert.deepEqual(sentTo, ['reader-token','reader-token','reader-token','rotated-token']);
  await send();
  await push.remove(bob);
  await worker.dispatch();
  assert.equal(sentTo.length, 4);
});

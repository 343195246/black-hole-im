import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Calls } from '../../backend/dist/calls.js';
import { Database, Tokens } from '../../backend/dist/core.js';
import { Identity } from '../../backend/dist/identity.js';
import { Messages } from '../../backend/dist/messages.js';
import { Social } from '../../backend/dist/social.js';
import { Sync } from '../../backend/dist/sync.js';

async function waitFor(check) {
  const deadline = Date.now() + 10000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for media reconciliation');
    await delay(50);
  }
}

test('closing calls rejects issued media tokens and retires only owned media rooms after restart', async t => {
  const config = { app: 'call-policy-' + randomUUID(), database: process.env.IM_DATABASE_URL, signingKey: randomUUID(),
    production: true, profile: 'strict', initialAccessMode: 'PUBLIC', smsHourlyLimit: 60, cloudContentKey: randomBytes(32).toString('hex') };
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.database).hostname));
  const db = new Database(config);
  const otherRoom = 'rtc_' + randomUUID();
  const remoteRooms = new Set([otherRoom]);
  const deletions = [];
  let acceptDeletion = false;
  const media = createServer(async (request, response) => {
    let text = '';
    for await (const part of request) text += part;
    const data = JSON.parse(text);
    response.setHeader('Content-Type', 'application/json');
    switch (request.url.split('/').pop()) {
      case 'CreateRoom':
        remoteRooms.add(data.name);
        return response.end(JSON.stringify({ name: data.name }));
      case 'ListParticipants':
        return response.end('{"participants":[]}');
      case 'DeleteRoom':
        deletions.push(data.room);
        if (!acceptDeletion) {
          response.writeHead(409);
          return response.end('{"code":"aborted","msg":"Temporary media conflict"}');
        }
        remoteRooms.delete(data.room);
        return response.end('{}');
      default:
        response.writeHead(404);
        response.end('{}');
    }
  });
  await new Promise(resolve => media.listen(0, '127.0.0.1', resolve));
  const savedEnv = process.env;
  process.env = { ...savedEnv, IM_CALLS_URL: 'ws://127.0.0.1:' + media.address().port, IM_CALLS_INTERNAL_URL: '',
    LIVEKIT_API_KEY: 'fixture', LIVEKIT_API_SECRET: randomBytes(32).toString('hex') };
  const tokens = new Tokens(config);
  let otp;
  const identity = new Identity(db, config, tokens, { async deliverCode(_kind, _dest, code) { otp = code; } });
  const sync = new Sync(db, config, tokens, identity);
  const social = new Social(db, config, identity, sync);
  let calls = new Calls(db, config, identity, social, sync);
  t.after(async () => {
    await calls.onModuleDestroy();
    await db.onApplicationShutdown();
    await new Promise(resolve => media.close(resolve));
    process.env = savedEnv;
  });
  await db.onModuleInit();
  calls.onApplicationBootstrap();
  const participants = [];
  for (const [username, phone] of [['Caller', '+12025550101'], ['Peer', '+12025550102']]) {
    const { verification_id } = await identity.sms(phone);
    const { user_id } = await identity.register(verification_id, otp, username, 'test-password');
    const p = { user_id, device_id: randomUUID(), session_id: randomUUID(), status: 'ACTIVE' };
    await db.mutate(async q => {
      await q.query("INSERT INTO im.user_devices(app_id,id,user_id,name,status) VALUES($1,$2,$3,'Fixture','ACTIVE')",
        [config.app, p.device_id, user_id]);
      await q.query(`INSERT INTO im.auth_sessions(app_id,id,device_id,refresh_token_digest,expires_at)
        VALUES($1,$2,$3,$4,now()+interval '1 hour')`, [config.app, p.session_id, p.device_id, randomBytes(32)]);
    });
    participants.push(p);
  }
  const [caller, peer] = participants;
  await db.pool.query('INSERT INTO im.friendships(app_id,user_low_id,user_high_id) VALUES($1,$2,$3)',
    [config.app, ...participants.map(p => p.user_id).sort()]);
  const messages = new Messages(db, config, identity, social, sync);
  const { value: { conversation_id } } = await messages.open(caller, 'DIRECT', peer.user_id, 'CLOUD');
  const { id } = await calls.start(caller, conversation_id, randomUUID(), 'VIDEO');
  await calls.action(peer, id, randomUUID(), 'ACCEPT');
  const room = async () => (await db.pool.query('SELECT name,status FROM im.call_media_rooms WHERE app_id=$1 AND call_id=$2',
    [config.app, id])).rows[0];
  await waitFor(async () => (await room())?.status === 'READY');
  const { name } = await room();
  assert.ok(name.includes(db.instanceId) && remoteRooms.has(name));
  const { token } = await calls.token(caller, id);
  await calls.admit(token);
  await calls.setCallSettings(false, 'fixture-admin');
  await assert.rejects(calls.admit(token), { code: 'CALL_UNAVAILABLE' });
  await assert.rejects(calls.token(caller, id), { code: 'CALL_UNAVAILABLE' });
  await waitFor(() => deletions.length > 0);
  assert.equal((await room()).status, 'RETIRE');
  assert.ok(remoteRooms.has(name));

  await calls.onModuleDestroy();
  acceptDeletion = true;
  calls = new Calls(db, config, identity, social, sync);
  calls.onApplicationBootstrap();
  assert.equal((await calls.callSettings()).enabled, false);
  await waitFor(async () => (await room()).status === 'DELETED');
  assert.deepEqual([...remoteRooms], [otherRoom]);
  assert.deepEqual([...new Set(deletions)], [name]);
  await calls.setCallSettings(true, 'fixture-admin');
  await assert.rejects(calls.admit(token), { status: 404 });
  assert.equal((await calls.view(caller, id)).state, 'ENDED');
});

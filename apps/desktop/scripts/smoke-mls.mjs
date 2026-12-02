import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Database, Tokens } from '../../../backend/dist/core.js';
import { Identity } from '../../../backend/dist/identity.js';
import { DesktopApi } from '../src/api.cjs';
import { startMlsWorker } from '../src/mls-worker.cjs';

const database = process.env.IM_DATABASE_URL;
assert.ok(database && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname), 'Set a migrated local test database.');
const testRoot = await mkdtemp(join(tmpdir(), 'desktop-mls-smoke-'));
const target = new URL('../../../backend/', import.meta.url);
const bundle = fileURLToPath(new URL('../out/mls/bundle/', import.meta.url));
let upstream;
const proxy = createServer({
  cert: await readFile(process.env.IM_TEST_TLS_CERT), key: await readFile(process.env.IM_TEST_TLS_KEY),
}, (req, res) => {
  const forward = request(new URL(req.url, upstream), { method: req.method, headers: req.headers }, result => {
    res.writeHead(result.statusCode, result.headers);
    result.pipe(res);
  });
  forward.on('error', () => res.destroy());
  req.pipe(forward);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const url = 'https://127.0.0.1:' + proxy.address().port;
const config = { app: 'desktop-' + randomUUID(), database, signingKey: randomUUID(), production: true,
  initialAccessMode: 'PUBLIC', profile: 'strict', smsHourlyLimit: 60 };
const env = { ...process.env, NODE_ENV: 'production', IM_APP_ID: config.app, IM_SIGNING_KEY: config.signingKey,
  IM_CLOUD_CONTENT_KEY: randomBytes(32).toString('hex'), IM_MEDIA_ORIGIN: url, IM_ADDR: '127.0.0.1:0' };
for (const key of ['IM_DEV_FIXTURES', 'IM_DEV_SMS_CODE', 'IM_DEV_RECOVERY_MAIL_CODE']) delete env[key];
const server = spawn(process.execPath, ['dist/main.js', '--production'], { cwd: fileURLToPath(target), env });
const exited = once(server, 'exit');
const db = new Database(config);
const clients = [];
try {
  for await (const line of createInterface({ input: server.stdout })) {
    upstream = line.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (upstream) break;
  }
  assert.ok(upstream, 'Could not start production test server.');
  const { data: instance } = await (await fetch(url + '/v1/instance')).json();
  assert.ok(instance.encryption_protocols?.includes('MLS_1'));

  async function enroll(phone, username) {
    const keys = new Map();
    const devices = new Map();
    const api = new DesktopApi({ url, instanceId: instance.instance_id, fixtures: false, deviceStore: {
      get: k => devices.get(k), set: (k, v) => devices.set(k, v), signer(k, create) {
        if (!keys.has(k) && create) keys.set(k, generateKeyPairSync('ed25519').privateKey);
        return keys.get(k);
      },
    }, async mlsFactory(owner, args, http) {
      const worker = startMlsWorker(join(bundle, 'bin', 'worker.exe'), http);
      try {
        await worker.run('open', { ...args, directory: join(testRoot, owner), libraryPath: join(bundle, 'lib', 'openmls_frb.dll') });
        return worker;
      } catch (error) { worker.stop(); throw error; }
    } });
    clients.push(api);
    let otp;
    const identity = new Identity(db, config, new Tokens(config), { async deliverCode(_kind, dest, code) {
      assert.equal(dest, phone);
      otp = code;
    } });
    const { verification_id } = await identity.sms(phone);
    const password = 'fixture-password';
    const { user_id: userId } = await api.register({ verificationId: verification_id, code: otp, username, password });
    await api.login({ phone, password });
    const { fingerprint, device_id: deviceId } = await api.activate();
    await api.replenishKeys();
    return { api, userId, deviceId, fingerprint };
  }
  const a = await enroll('+12025550101', 'Alpha');
  const b = await enroll('+12025550102', 'Beta');
  const friend = await a.api.requestFriend(b.userId);
  await b.api.decide({ requestId: friend.request_id, decision: 'ACCEPT' });

  async function verify(owner, peer, conversationId) {
    const list = await owner.api.unverifiedDevices(conversationId);
    assert.deepEqual(list, [{ userId: peer.userId, deviceId: peer.deviceId, fingerprint: peer.fingerprint }]);
    await owner.api.trustDevices({ conversationId, reviewed: list });
  }
  async function sendAndRead(sender, recipient, conversationId, message) {
    const ack = await sender.api.send({ conversationId, encryptionMode: 'E2EE', message });
    const history = await recipient.api.history({ conversationId });
    const received = history.items.find(row => row.message_id === ack.message_id);
    assert.equal(received?.fixture_text, message, received?.crypto_error);
    const { rows } = await db.pool.query(`SELECT group_ciphertext,cloud_content FROM im.messages WHERE app_id=$1 AND id=$2`,
      [config.app, ack.message_id]);
    assert.ok(rows[0].group_ciphertext.length);
    assert.equal(rows[0].group_ciphertext.includes(Buffer.from(message)), false);
    assert.equal(rows[0].cloud_content, null);
  }
  for (const type of ['DIRECT', 'GROUP', 'CHANNEL']) {
    const room = type === 'DIRECT' ? await a.api.open(b.userId) : await a.api.createGroup({
      name: 'Synthetic ' + type, description: '', type, encryptionMode: 'E2EE',
    });
    if (type === 'GROUP') {
      const invitation = await a.api.room({ operation: 'link', target: room.group_id, body: { hours: 24 } });
      assert.equal(new URL(invitation.url).searchParams.get('instance'), instance.instance_id);
      const foreign = invitation.url.replace(instance.instance_id, randomUUID());
      await assert.rejects(b.api.room({ operation: 'preview', target: foreign }), { code: 'WRONG_INVITE_SERVER' });
      assert.equal((await b.api.room({ operation: 'preview', target: invitation.url })).group_id, room.group_id);
      await b.api.room({ operation: 'joinLink', target: invitation.url });
    } else if (type === 'CHANNEL') {
      await a.api.inviteGroupMember({ groupId: room.group_id, userId: b.userId });
      const invite = (await b.api.groupInvites()).items.find(i => i.group_id === room.group_id);
      await b.api.decideGroupInvite({ inviteId: invite.invite_id, decision: 'ACCEPT' });
    }
    await verify(a, b, room.conversation_id);
    await verify(b, a, room.conversation_id);
    await sendAndRead(a, b, room.conversation_id, 'synthetic sealed ' + type);
    if (type === 'CHANNEL') {
      await assert.rejects(b.api.send({ conversationId: room.conversation_id, encryptionMode: 'E2EE', message: 'forbidden' }),
        error => ['FORBIDDEN','MLS_INVALID'].includes(error.code));
    } else await sendAndRead(b, a, room.conversation_id, 'synthetic response ' + type);
    if (type === 'DIRECT') {
      const original = Buffer.from('synthetic private attachment');
      const source = join(testRoot, 'message.txt');
      const output = join(testRoot, 'received.txt');
      await writeFile(source, original);
      const ack = await a.api.sendAttachment(room.conversation_id, source);
      const history = await b.api.history({ conversationId: room.conversation_id });
      const attachment = history.items.find(row => row.message_id === ack.message_id)?.fixture_attachment;
      assert.equal(attachment?.name, 'message.txt');
      await b.api.saveAttachment(attachment.id, output);
      assert.deepEqual(await readFile(output), original);
    }
    console.log('Verified signed enrollment, mutual trust, MLS delivery and ciphertext persistence for ' + type);
  }
} finally {
  for (const client of clients) client.stopEncryption();
  server.kill();
  proxy.closeAllConnections();
  await Promise.all([exited, db.onApplicationShutdown(), new Promise(resolve => proxy.close(resolve))]);
  await rm(testRoot, { recursive: true, force: true, maxRetries: 3 });
}

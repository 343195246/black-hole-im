import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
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
import { WebSocket } from 'undici';
import { loadFrames } from '../src/realtime.cjs';
import { chatCache } from '../src/chat-cache.cjs';
import { desktopPeerOptions } from './peer-mls.mjs';

const database = process.env.IM_DATABASE_URL;
assert.ok(database && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname), 'Set a migrated local test database.');
const testRoot = await mkdtemp(join(tmpdir(), 'desktop-mls-smoke-'));
const target = new URL('../../../backend/', import.meta.url);
const accessKey = randomBytes(32).toString('base64url');
let upstream;
let offline = false;
const proxy = createServer({
  cert: await readFile(process.env.IM_TEST_TLS_CERT), key: await readFile(process.env.IM_TEST_TLS_KEY),
}, (req, res) => {
  if (offline) return req.socket.destroy();
  const forward = request(new URL(req.url, upstream), { method: req.method, headers: req.headers }, result => {
    res.writeHead(result.statusCode, result.headers);
    result.pipe(res);
  });
  forward.on('error', () => res.destroy());
  req.pipe(forward);
});
proxy.on('upgrade', (req, client, head) => {
  assert.ok(req.headers['x-im-access-key'] === accessKey);
  assert.ok(!req.url.includes(accessKey));
  const forward = request(new URL(req.url, upstream), { headers: req.headers });
  forward.on('upgrade', (response, peer, buffer) => {
    client.write('HTTP/1.1 101 Switching Protocols\r\n');
    for (let i = 0; i < response.rawHeaders.length; i += 2) client.write(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\r\n');
    client.write('\r\n');
    if (buffer.length) client.write(buffer);
    if (head.length) peer.write(head);
    client.pipe(peer).pipe(client);
    client.on('error', () => peer.destroy());
    peer.on('error', () => client.destroy());
  });
  forward.on('error', () => client.destroy());
  forward.on('response', () => client.destroy());
  forward.end();
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const url = 'https://127.0.0.1:' + proxy.address().port;
const config = { app: 'desktop-' + randomUUID(), database, signingKey: randomUUID(), production: true,
  initialAccessMode: 'PUBLIC', profile: 'strict', smsHourlyLimit: 60 };
const env = { ...process.env, NODE_ENV: 'production', IM_APP_ID: config.app, IM_SIGNING_KEY: config.signingKey,
  IM_INSTANCE_ACCESS_KEY_SHA256: createHash('sha256').update(accessKey).digest('hex'),
  IM_CLOUD_CONTENT_KEY: randomBytes(32).toString('hex'), IM_MEDIA_ORIGIN: url, IM_ADDR: '127.0.0.1:0' };
for (const key of ['IM_DEV_FIXTURES', 'IM_DEV_SMS_CODE', 'IM_DEV_RECOVERY_MAIL_CODE']) delete env[key];
const server = spawn(process.execPath, ['dist/main.js', '--production'], { cwd: fileURLToPath(target), env });
const exited = once(server, 'exit');
const db = new Database(config);
const clients = [];
const caches = [];
const storageKey = randomBytes(32);
const protectedStorage = {
  encryptString(value) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', storageKey, nonce);
    return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
  },
  decryptString(bytes) {
    const decipher = createDecipheriv('aes-256-gcm', storageKey, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString();
  },
};
try {
  for await (const line of createInterface({ input: server.stdout })) {
    upstream = line.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (upstream) break;
  }
  assert.ok(upstream, 'Could not start production test server.');
  const denied = await fetch(url + '/v1/instance');
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error.code, 'INSTANCE_KEY_REQUIRED');
  const instanceId = denied.headers.get('x-im-instance');
  const { data: instance } = await (await fetch(url + '/v1/instance', { headers: {
    'X-IM-Instance': instanceId, 'X-IM-Access-Key': accessKey,
  } })).json();
  assert.equal(instance.instance_id, instanceId);
  assert.ok(instance.encryption_protocols?.includes('MLS_1'));

  async function enroll(phone, username) {
    const cache = chatCache(join(testRoot, username + '.sqlite'), protectedStorage);
    caches.push(cache);
    const options = desktopPeerOptions({ url, instanceId, accessKey, cache, directory: testRoot });
    const api = new DesktopApi(options);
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
    return { api, userId, deviceId, fingerprint, options };
  }
  const a = await enroll('+12025550101', 'Alpha');
  const b = await enroll('+12025550102', 'Beta');
  const connection = a.api.realtimeCredentials();
  const frames = loadFrames();
  const socket = new WebSocket(connection.url, { headers: connection.headers });
  try {
    socket.binaryType = 'arraybuffer';
    await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
    const packet = once(socket, 'message', { signal: AbortSignal.timeout(10000) });
    socket.send(frames.client.encode({ version: 1, requestId: randomUUID(), connectionAuth: { accessToken: connection.token } }).finish());
    const [message] = await packet;
    assert.equal(frames.server.decode(new Uint8Array(message.data)).connectionAuthenticated.deviceId, a.deviceId);
  } finally { socket.close(); }
  const checked = [];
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
    checked.push([room, type]);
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
  await b.api.list('conversations');
  b.api.stopEncryption();
  offline = true;
  const resumed = new DesktopApi(b.options);
  assert.equal((await resumed.restoreSession()).device_status, 'ACTIVE');
  for (const [room, type] of checked) {
    assert.ok(resumed.cachedConversations().items.some(row => row.conversation_id === room.conversation_id));
    assert.ok(resumed.cachedHistory({ conversationId: room.conversation_id }).items.some(row => row.fixture_text === 'synthetic sealed ' + type));
  }
  const other = new DesktopApi({ ...b.options, instanceId: randomUUID() });
  assert.equal(await other.restoreSession(), null);
  assert.equal(other.cachedConversations(), undefined);
  offline = false;
  const [[direct], [group], [channel]] = checked;
  const directId = direct.conversation_id;
  const recalled = resumed.cachedHistory({ conversationId: directId }).items.find(row => row.fixture_text === 'synthetic sealed DIRECT');
  let cursor = (await b.api.syncSnapshot()).sync_cursor;
  await a.api.recallMessage({ messageId: recalled.message_id, conversationId: directId });
  await b.api.removeGroupMember({ groupId: group.group_id, userId: b.userId, leavingConversation: group.conversation_id });
  const conversations = (await b.api.list('conversations')).items;
  let more;
  do {
    const page = await b.api.syncPage(cursor);
    cursor = page.next_cursor;
    more = page.has_more;
    b.api.saveSyncCheckpoint({ conversations, cursor, events: page.items, deliveries: [] });
  } while (more);
  offline = true;
  const final = new DesktopApi(b.options);
  await final.restoreSession();
  const tombstone = final.cachedHistory({ conversationId: directId }).items.find(row => row.message_id === recalled.message_id);
  assert.equal(tombstone.content_state, 'RECALLED');
  assert.equal(tombstone.fixture_text, undefined);
  assert.equal(final.cachedHistory({ conversationId: group.conversation_id }), null);
  assert.ok(!final.cachedConversations().items.some(row => row.conversation_id === group.conversation_id));
  assert.ok(final.cachedHistory({ conversationId: channel.conversation_id }).items.length);
  console.log('Verified recall and leaving an MLS room remain effective in the offline cache.');
  console.log('Verified shared-key WSS authentication and isolated offline MLS history after restart.');
} finally {
  for (const cache of caches) cache.close();
  for (const client of clients) client.stopEncryption();
  server.kill();
  proxy.closeAllConnections();
  await Promise.all([exited, db.onApplicationShutdown(), new Promise(resolve => proxy.close(resolve))]);
  await rm(testRoot, { recursive: true, force: true, maxRetries: 3 });
}

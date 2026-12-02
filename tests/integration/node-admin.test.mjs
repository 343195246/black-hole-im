import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';

const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
const backendRequire = createRequire(new URL('../../backend/package.json', import.meta.url));
const bcrypt = backendRequire('bcryptjs');
const { Client } = backendRequire('pg');
const WebSocket = backendRequire('ws');
const schema = protobuf.loadSync(fileURLToPath(new URL('../../contracts/protobuf/blackhole/im/v1/ws.proto', import.meta.url)));

async function startNode(t, database, mediaUrl, passwordHash, replica) {
  const app = replica?.app ?? 'node-admin-' + randomUUID();
  const signingKey = replica?.signingKey ?? randomUUID();
  const cloudKey = replica?.cloudKey ?? randomBytes(32).toString('hex');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(IM_|LIVEKIT_)/.test(key)));
  Object.assign(env, {
    IM_APP_ID: app, IM_DATABASE_URL: database, IM_ADDR: '127.0.0.1:0', IM_DEV_FIXTURES: '1',
    IM_DEV_SMS_CODE: '012345', IM_SIGNING_KEY: signingKey, IM_CLOUD_CONTENT_KEY: cloudKey,
    IM_SERVICE_ADMIN_USER: 'operator',
    IM_SERVICE_ADMIN_PASSWORD_HASH: passwordHash, IM_SERVICE_CONFIG_KEY: randomBytes(32).toString('base64'),
    IM_CALLS_URL: mediaUrl, LIVEKIT_API_KEY: 'test', LIVEKIT_API_SECRET: 'isolated-test-key-for-media-service',
  });
  const server = spawn(process.execPath, ['dist/main.js', '--local-strict'], { cwd: backend, env });
  const exited = once(server, 'exit');
  t.after(async () => { server.kill(); await exited; });
  let origin;
  for await (const line of createInterface({ input: server.stdout })) {
    origin = line.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (origin) break;
  }
  assert.ok(origin, 'Start the local test database and apply the migrations first.');
  async function request(path, { method = 'GET', body, headers = {}, status = 200 } = {}) {
    const res = await fetch(origin + '/v1/' + path, { method, headers: { 'Content-Type': 'application/json', origin, ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    const json = res.status === 204 ? {} : await res.json();
    assert.equal(res.status, status, method + ' ' + path + ': ' + (json.error?.code ?? res.status));
    return { data: json.data ?? json.error, cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  return { app, request, origin, signingKey, cloudKey };
}

async function onlineSocket(t, node, member) {
  const socket = new WebSocket(node.origin.replace('http:', 'ws:') + '/v1/ws');
  t.after(() => socket.terminate());
  const ready = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  const auth = { version: 1, requestId: 'auth', connectionAuth: { accessToken: member.headers.authorization.slice(7) } };
  socket.send(schema.lookupType('blackhole.im.v1.ClientFrame').encode(auth).finish());
  const [response] = await ready;
  assert.equal(schema.lookupType('blackhole.im.v1.ServerFrame').decode(response).connectionAuthenticated.deviceId, member.device_id);
  return socket;
}

async function assertSocketPostBlocked(socket, conversationId, code) {
  const requestId = randomUUID();
  const frames = on(socket, 'message', { signal: AbortSignal.timeout(5000) });
  const message = { version: 1, requestId, messageSend: { clientMessageId: randomUUID(), conversationId,
    protocolVersion: 1, encryptionMode: 'CLOUD', cloudContent: 'Socket post' } };
  const type = schema.lookupType('blackhole.im.v1.ClientFrame');
  socket.send(type.encode(type.fromObject(message)).finish());
  for await (const [bytes] of frames) {
    const frame = schema.lookupType('blackhole.im.v1.ServerFrame').decode(bytes);
    if (frame.requestId === requestId) {
      assert.equal(frame.error?.code, code);
      return;
    }
  }
  assert.fail('Socket closed before the command response.');
}

async function signIn(node, password) {
  const result = await node.request('admin/service-configuration/session', {
    method: 'POST', body: { username: 'operator', password },
  });
  return { cookie: result.cookie, 'X-CSRF-Token': result.data.csrf_token };
}

async function createAccount(node, username, phone) {
  const sms = await node.request('auth/sms-verifications', { method: 'POST', status: 202, body: { phone_number: phone } });
  const password = randomUUID();
  const { data: account } = await node.request('auth/register', { method: 'POST', status: 201, body: {
    verification_id: sms.data.verification_id, verification_code: '012345', username, password } });
  return { id: account.user_id, password };
}

async function register(node, username, phone) {
  const { id, password } = await createAccount(node, username, phone);
  const login = await node.request('auth/login', { method: 'POST', body: { username_or_phone: phone, password, device_name: 'test' } });
  const { device_id, access_token, refresh_token } = login.data;
  const headers = { authorization: 'Bearer ' + access_token };
  const challenge = await node.request('auth/device-challenges', { method: 'POST', status: 201, body: { purpose: 'REGISTER_DEVICE', device_id } });
  await node.request('devices/' + device_id + '/verification', { method: 'PUT', headers, body: {
    public_identity: randomBytes(32).toString('base64'),
    device_proof: { challenge_id: challenge.data.challenge_id, payload: challenge.data.nonce },
  } });
  return { id, headers, device_id, refresh_token, password };
}

test('node moderation pauses publishing and bans access only on the selected local room', { timeout: 90000 }, async t => {
  const database = process.env.IM_DATABASE_URL;
  assert.ok(database && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname));
  const password = randomUUID();
  const hash = await bcrypt.hash(password, 10);
  const [a, b] = await Promise.all([startNode(t, database, '', hash), startNode(t, database, '', hash)]);
  const [admin, otherAdmin] = await Promise.all([signIn(a, password), signIn(b, password)]);
  const [owner, member, other] = await Promise.all([register(a, 'RoomOwner', '+12025550123'),
    register(a, 'RoomReader', '+12025550124'), register(b, 'RoomOwner', '+12025550123')]);
  const room = async (node, user, type, encryption_mode = 'CLOUD') => (await node.request('groups', {
    method: 'POST', headers: user.headers, body: { type, name: 'Town ' + type, encryption_mode }, status: 201,
  })).data;
  const post = (node, user, id, status = 201, attachment_ids = []) => node.request('messages', { method: 'POST', headers: user.headers, status,
    body: { conversation_id: id, client_message_id: randomUUID(), protocol_version: 1, encryption_mode: 'CLOUD', cloud_content: 'History', attachment_ids } });
  const legacy = await room(a, owner, 'GROUP', 'E2EE');
  const rooms = { GROUP: await room(a, owner, 'GROUP'), CHANNEL: await room(a, owner, 'CHANNEL') };
  const socket = await onlineSocket(t, a, owner);
  for (const kind of ['GROUP', 'CHANNEL']) {
    const foreign = await room(b, other, kind);
    const { group_id, conversation_id } = rooms[kind];
    const path = 'admin/node/' + (kind === 'GROUP' ? 'groups' : 'channels');
    const client = 'groups/' + group_id;
    const conversation = 'conversations/' + conversation_id;
    const history = conversation + '/messages';
    const patch = (body, status = 200, id = group_id, headers = admin) =>
      a.request(path + '/' + id, { method: 'PATCH', headers, body, status }).then(r => r.data);
    const read = (path, status = 200) => a.request(path, { headers: member.headers, status }).then(r => r.data);
    const summary = async () => (await read('conversations')).items.find(r => r.conversation_id === conversation_id);
    const ownSettings = body => a.request(client + '/settings', { method: 'PATCH', headers: owner.headers, body, status: 204 });

    await a.request(path, { headers: owner.headers, status: 401 });
    await b.request(path, { headers: admin, status: 401 });
    await a.request(path + '?app_id=' + b.app, { headers: admin, status: 400 });
    await patch({ banned: true }, 403, group_id, { cookie: admin.cookie });
    await patch({ banned: true }, 403, group_id, { ...admin, origin: 'https://other.example' });
    await patch({ banned: true }, 404, foreign.group_id);
    await patch({ banned: true }, 404, rooms[kind === 'GROUP' ? 'CHANNEL' : 'GROUP'].group_id);
    await a.request(path, { method: 'POST', headers: admin, body: { name: 'Disallowed', owner_id: owner.id }, status: 501 });
    for (const body of [{}, { name: 'Changed' }, { public_name: '' }, { join_approval: true }, { members_can_send: false },
      { description: 'Changed' }, { banned: 'true' }, { banned: true, app_id: b.app }]) await patch(body, 400);

    const alias = 'town_' + kind.toLowerCase();
    await ownSettings({ public_name: alias });
    const invite = (await a.request(client + '/links', { method: 'POST', headers: owner.headers, body: { hours: 1 }, status: 201 })).data;
    const invitePath = 'room-links/' + invite.token;
    const listed = (await a.request(path + '?search=%40' + alias, { headers: admin })).data.items;
    assert.equal(listed.length, 1);
    assert.deepEqual([listed[0].group_id, listed[0].owner_id, listed[0].owner_username, listed[0].member_count,
      listed[0].banned, listed[0].publishing_paused], [group_id, owner.id, 'RoomOwner', 1, false, false]);
    await a.request(client + '/join', { method: 'POST', headers: member.headers });
    const snapshot = await read('sync/snapshot?limit=1');
    const bytes = Buffer.from('room test');
    const allocate = (status = 201) => a.request('media/uploads', { method: 'POST', headers: owner.headers, status,
      body: { conversation_id, ciphertext_size: bytes.length, ciphertext_sha256: createHash('sha256').update(bytes).digest('hex') } });
    const attachment = (await allocate()).data;
    const upload = await fetch(attachment.upload_url, { method: 'PUT', headers: attachment.required_headers, body: bytes });
    assert.equal(upload.status, 200);
    await upload.arrayBuffer();
    assert.match(attachment.attachment_id, /^att_[0-9a-f]{32}$/);
    t.after(() => unlink(new URL('../../backend/build/local-media/' + attachment.attachment_id, import.meta.url)));
    await a.request('media/uploads/' + attachment.attachment_id + '/complete', { method: 'POST',
      headers: owner.headers, body: { object_version_id: upload.headers.get('x-amz-version-id') } });
    const published = (await post(a, owner, conversation_id, 201, [attachment.attachment_id])).data;
    const downloadPath = 'media/attachments/' + attachment.attachment_id + '/download';
    const { download_url } = await read(downloadPath);
    const ticket = (await allocate()).data;
    async function blockedUpload(code) {
      const res = await fetch(ticket.upload_url, { method: 'PUT', headers: ticket.required_headers, body: bytes });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error.code, code);
      const response = await a.request('media/uploads/' + ticket.attachment_id + '/complete', { method: 'POST',
        headers: owner.headers, body: { object_version_id: ticket.attachment_id }, status: 403 });
      assert.equal(response.data.code, code);
    }

    await patch({ publishing_paused: true });
    assert.equal((await summary()).can_send, false);
    assert.equal((await read(client)).publishing_paused, true);
    assert.equal((await read(history)).items[0].message_id, published.message_id);
    await post(a, owner, conversation_id, 403);
    await post(a, member, conversation_id, 403);
    await allocate(403);
    await blockedUpload('FORBIDDEN');
    await assertSocketPostBlocked(socket, conversation_id, 'FORBIDDEN');

    await patch({ banned: true });
    assert.deepEqual([(await summary()).banned, (await summary()).publishing_paused], [true, true]);
    for (const endpoint of [client, client + '/members', client + '/topics', history, 'messages/' + published.message_id]) {
      assert.equal((await read(endpoint, 403)).code, 'ROOM_BANNED');
    }
    assert.equal((await post(a, owner, conversation_id, 403)).data.code, 'ROOM_BANNED');
    assert.equal((await allocate(403)).data.code, 'ROOM_BANNED');
    await blockedUpload('ROOM_BANNED');
    await assertSocketPostBlocked(socket, conversation_id, 'ROOM_BANNED');
    assert.equal((await read(downloadPath, 403)).code, 'ROOM_BANNED');
    const denied = await fetch(download_url);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'ROOM_BANNED');
    assert.deepEqual((await read('room-directory?q=' + alias)).items, []);
    assert.equal((await read(invitePath, 403)).code, 'ROOM_BANNED');
    assert.equal((await a.request(invitePath + '/join', { method: 'POST', headers: member.headers, status: 403 })).data.code, 'ROOM_BANNED');
    assert.equal((await a.request(conversation + '/settings', {
      method: 'PATCH', headers: member.headers, body: { pinned: true }, status: 403,
    })).data.code, 'ROOM_BANNED');
    assert.equal((await a.request(client + '/join', { method: 'POST', headers: member.headers, status: 403 })).data.code, 'ROOM_BANNED');
    if (snapshot.next_page_token) assert.equal((await read('sync/snapshot?page_token=' + snapshot.next_page_token, 410)).code, 'SNAPSHOT_EXPIRED');
    const events = (await read('sync?cursor=' + snapshot.sync_cursor)).items;
    assert.ok(events.some(e => e.event === 'conversation.updated' && e.data.conversation?.banned));
    assert.ok(!events.some(e => e.event === 'message.receive' && e.data.message_id === published.message_id));
    assert.equal((await b.request(path, { headers: otherAdmin })).data.items[0].banned, false);
    await post(b, other, foreign.conversation_id);

    const reopened = await patch({ banned: false });
    assert.equal(reopened.publishing_paused, true);
    assert.equal((await read(invitePath)).group_id, group_id);
    assert.equal((await read(history)).items[0].cloud_content, 'History');
    const restored = await fetch((await read(downloadPath)).download_url);
    assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
    await post(a, owner, conversation_id, 403);
    await patch({ publishing_paused: false });
    await post(a, owner, conversation_id);
    await post(a, member, conversation_id, kind === 'GROUP' ? 201 : 403);
    assert.equal((await read(client)).member_count, 2);
    if (kind === 'GROUP') {
      await ownSettings({ members_can_send: false });
      await patch({ banned: true, publishing_paused: true });
      await patch({ banned: false, publishing_paused: false });
      assert.equal((await read(client)).members_can_send, false);
      await post(a, member, conversation_id, 403);
      assert.equal((await patch({ banned: true }, 200, legacy.group_id)).crypto_protocol, null);
      assert.equal((await a.request('groups/' + legacy.group_id, { headers: owner.headers, status: 403 })).data.code, 'ROOM_BANNED');
      await patch({ banned: false }, 200, legacy.group_id);
      const page = (await a.request(path + '?limit=1', { headers: admin })).data;
      const rest = (await a.request(path + '?after=' + page.next_cursor, { headers: admin })).data;
      assert.deepEqual([...page.items, ...rest.items].map(r => r.group_id), [group_id, legacy.group_id].sort());
    }
  }
});

test('node administrator controls local accounts and active calls independently of another node', { timeout: 90000 }, async t => {
  const database = process.env.IM_DATABASE_URL;
  assert.ok(database && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname));
  const media = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(req.url.endsWith('/ListParticipants') ? '{"participants":[]}' : '{}');
  });
  media.listen(0, '127.0.0.1');
  await once(media, 'listening');
  t.after(() => { media.closeAllConnections(); media.close(); });
  const address = 'ws://127.0.0.1:' + media.address().port;
  const password = randomUUID();
  const hash = await bcrypt.hash(password, 10);
  const [a, b] = await Promise.all([startNode(t, database, address, hash), startNode(t, database, address, hash)]);
  const [adminA, adminB] = await Promise.all([signIn(a, password), signIn(b, password)]);
  const phone = '+12025550163';
  const [alice, bob] = await Promise.all([register(a, 'LocalOwner', phone), register(b, 'LocalOwner', phone)]);
  await register(a, 'LocalMember', '+12025550164');

  const users = 'admin/node/users';
  const calls = 'admin/node/calls';
  await a.request(users, { headers: alice.headers, status: 401 });
  await b.request(calls, { headers: adminA, status: 401 });
  await a.request(users + '?app_id=' + b.app, { headers: adminA, status: 400 });
  const first = (await a.request(users + '?limit=1', { headers: adminA })).data;
  const next = (await a.request(users + '?limit=1&after=' + first.next_cursor, { headers: adminA })).data;
  assert.equal(first.items.length, 1);
  assert.equal(next.items.length, 1);
  assert.notEqual(first.items[0].user_id, next.items[0].user_id);
  assert.equal(next.next_cursor, null);
  const found = (await a.request(users + '?search=owner', { headers: adminA })).data.items;
  assert.deepEqual(found.map(user => user.user_id), [alice.id]);
  const path = users + '/' + alice.id;
  const patch = (body, status = 200, headers = adminA) => a.request(path, { method: 'PATCH', body, headers, status });
  await a.request(users + '/' + bob.id, { method: 'PATCH', body: { account_enabled: false }, headers: adminA, status: 404 });
  await patch({ account_enabled: false }, 403, { cookie: adminA.cookie });
  await patch({ account_enabled: false }, 403, { ...adminA, origin: 'https://other.example' });
  await patch({ app_id: b.app, account_enabled: false }, 400);
  await patch({}, 400);
  await patch({ account_enabled: null }, 400);
  const create = async (node, member, type, status = 201) => (await node.request('groups', {
    method: 'POST', headers: member.headers, status, body: { type, name: 'Test room', description: '', encryption_mode: 'CLOUD' },
  })).data;
  await patch({ can_create_groups: false });
  await create(a, alice, 'GROUP', 403);
  await create(a, alice, 'CHANNEL');
  await patch({ can_create_groups: true, can_create_channels: false });
  await create(a, alice, 'CHANNEL', 403);
  await create(b, bob, 'CHANNEL');
  const groupA = await create(a, alice, 'GROUP');
  const groupB = await create(b, bob, 'GROUP');

  const start = async (node, member, group, mode, status = 200) => (await node.request('conversations/' + group.conversation_id + '/calls',
    { method: 'POST', headers: member.headers, status, body: { client_request_id: randomUUID(), media_mode: mode } })).data;
  const [callA, callB] = await Promise.all([start(a, alice, groupA, 'AUDIO'), start(b, bob, groupB, 'VIDEO')]);
  const put = (allowed, headers = adminA, status = 200) => a.request(calls, { method: 'PUT', headers, status, body: { calls_allowed: allowed } });
  await put(false, { cookie: adminA.cookie }, 403);
  await a.request(calls + '?app_id=' + b.app, { method: 'PUT', headers: adminA, status: 400, body: { calls_allowed: false } });
  assert.deepEqual((await put(false)).data, { calls_allowed: false, media_configured: true, enabled: false });
  assert.deepEqual((await a.request('calls/active', { headers: alice.headers })).data, { enabled: false, call: null });
  assert.equal((await a.request('calls/' + callA.id, { headers: alice.headers })).data.end_reason, 'ADMIN_ENDED');
  await start(a, alice, groupA, 'AUDIO', 503);
  await start(a, alice, groupA, 'VIDEO', 503);
  assert.equal((await b.request(calls, { headers: adminB })).data.enabled, true);
  assert.notEqual((await b.request('calls/' + callB.id, { headers: bob.headers })).data.state, 'ENDED');
  assert.equal((await put(true)).data.enabled, true);
  const restartedCall = await start(a, alice, groupA, 'VIDEO');
  assert.notEqual(restartedCall.id, callA.id);
  const moderateGroup = (banned) => a.request('admin/node/groups/' + groupA.group_id,
    { method: 'PATCH', headers: adminA, body: { banned } });
  await moderateGroup(true);
  assert.equal((await a.request('calls/active', { headers: alice.headers })).data.call, null);
  const deniedCall = await a.request('conversations/' + groupA.conversation_id + '/calls', {
    method: 'POST', headers: alice.headers, status: 403, body: { client_request_id: randomUUID(), media_mode: 'AUDIO' },
  });
  assert.equal(deniedCall.data.code, 'ROOM_BANNED');
  assert.notEqual((await b.request('calls/' + callB.id, { headers: bob.headers })).data.state, 'ENDED');
  await moderateGroup(false);
  assert.equal((await a.request('calls/' + restartedCall.id, { headers: alice.headers })).data.end_reason, 'ADMIN_ENDED');

  const login = { username_or_phone: phone, password: alice.password, device_name: 'again' };
  const signedOut = (await a.request('auth/login', { method: 'POST', body: login })).data;
  const oldHeaders = { authorization: 'Bearer ' + signedOut.access_token };
  await a.request('auth/logout', { method: 'POST', headers: oldHeaders, status: 204 });
  const replica = await startNode(t, database, address, hash, a);
  const [socket, replicaSocket, otherNodeSocket] = await Promise.all([
    onlineSocket(t, a, alice), onlineSocket(t, replica, alice), onlineSocket(t, b, bob),
  ]);
  const closed = Promise.all([socket, replicaSocket].map(s => once(s, 'close', { signal: AbortSignal.timeout(5000) })));
  await patch({ account_enabled: false });
  assert.equal((await a.request(users + '?search=owner', { headers: adminA })).data.items[0].account_enabled, false);
  assert.equal((await a.request('conversations', { headers: alice.headers, status: 403 })).data.code, 'ACCOUNT_DISABLED');
  assert.equal((await a.request('auth/refresh', { method: 'POST', status: 400, body: { refresh_token: alice.refresh_token } })).data.code, 'VERIFICATION_INVALID');
  const refreshChallenge = (await a.request('auth/device-challenges', { method: 'POST', status: 201, body: { purpose: 'REFRESH', device_id: alice.device_id } })).data;
  assert.equal((await a.request('auth/refresh', { method: 'POST', status: 403, body: { refresh_token: alice.refresh_token,
    device_proof: { challenge_id: refreshChallenge.challenge_id, payload: refreshChallenge.nonce } } })).data.code, 'ACCOUNT_DISABLED');
  assert.equal((await a.request('auth/login', { method: 'POST', body: login, status: 403 })).data.code, 'ACCOUNT_DISABLED');
  assert.equal((await a.request('auth/login', { method: 'POST', body: { ...login, password: randomUUID() }, status: 401 })).data.code, 'AUTH_REQUIRED');
  assert.equal((await a.request('conversations', { headers: oldHeaders, status: 401 })).data.code, 'AUTH_REQUIRED');
  await b.request('conversations', { headers: bob.headers });
  assert.equal((await b.request(users, { headers: adminB })).data.items[0].account_enabled, true);
  await patch({ account_enabled: true });
  assert.equal((await a.request('conversations', { headers: alice.headers, status: 403 })).data.code, 'ACCOUNT_DISABLED');
  for (const [code, reason] of await closed) {
    assert.equal(code, 4403);
    assert.equal(reason.toString(), 'ACCOUNT_DISABLED');
  }
  assert.equal(otherNodeSocket.readyState, WebSocket.OPEN);
  await a.request('auth/login', { method: 'POST', body: login });

  const db = new Client({ connectionString: database });
  await db.connect();
  try {
    await db.query('UPDATE im.users SET account_enabled=false,test_archived_at=now() WHERE app_id=$1 AND id=$2', [a.app, alice.id]);
  } finally { await db.end(); }
  const queryUsers = async (node, headers, query) => (await node.request(users + query, { headers })).data.items;
  assert.deepEqual(await queryUsers(a, adminA, '?search=owner'), []);
  const archive = await queryUsers(a, adminA, '?scope=archived&search=owner');
  assert.deepEqual(archive.map(row => [row.user_id, row.account_enabled]), [[alice.id, false]]);
  assert.ok(Number.isFinite(Date.parse(archive[0].test_archived_at)));
  assert.deepEqual(await queryUsers(b, adminB, '?scope=archived'), []);
  await a.request(users + '?scope=anything', { headers: adminA, status: 400 });
  await patch({ account_enabled: true }, 404);
  assert.equal((await a.request('auth/login', { method: 'POST', body: login, status: 403 })).data.code, 'ACCOUNT_DISABLED');
});

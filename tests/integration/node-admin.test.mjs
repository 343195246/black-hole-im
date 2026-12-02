import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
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
  const schema = await protobuf.load(fileURLToPath(new URL('../../contracts/protobuf/blackhole/im/v1/ws.proto', import.meta.url)));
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

test('channel administration operates only on local channels and preserves published history', { timeout: 90000 }, async t => {
  const database = process.env.IM_DATABASE_URL;
  assert.ok(database && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname));
  const password = randomUUID();
  const hash = await bcrypt.hash(password, 10);
  const [a, b] = await Promise.all([startNode(t, database, '', hash), startNode(t, database, '', hash)]);
  const [adminA, adminB] = await Promise.all([signIn(a, password), signIn(b, password)]);
  const [alice, bob] = await Promise.all([register(a, 'ChannelOwner', '+12025550122'), register(b, 'ChannelOwner', '+12025550122')]);
  const path = 'admin/node/channels';
  const data = (result) => result.data;
  const create = (node, headers, owner, name, status = 201) =>
    node.request(path, { method: 'POST', headers, body: { owner_id: owner.id, name }, status }).then(data);
  const edit = (node, headers, id, body, status = 200) =>
    node.request(path + '/' + id, { method: 'PATCH', headers, body, status }).then(data);
  const list = (node, headers, suffix = '') => node.request(path + suffix, { headers }).then(data);
  const clientRoom = (node, user, type) => node.request('groups', { method: 'POST', headers: user.headers,
    body: { type, name: 'Local bulletin', encryption_mode: 'CLOUD' }, status: 201 }).then(data);

  await a.request(path, { headers: alice.headers, status: 401 });
  await a.request(path + '?app_id=' + b.app, { headers: adminA, status: 400 });
  await b.request(path, { headers: adminA, status: 401 });
  await create(a, { cookie: adminA.cookie }, alice, 'Missing CSRF', 403);
  await create(a, adminA, bob, 'Foreign account', 404);
  const setOwner = body => a.request('admin/node/users/' + alice.id, { method: 'PATCH', headers: adminA, body });
  await setOwner({ can_create_channels: false });
  await create(a, adminA, alice, 'Missing permission', 403);
  await setOwner({ can_create_channels: true });
  const channel = await create(a, adminA, alice, 'Bulletin');
  assert.equal(channel.encryption_mode, 'E2EE');
  assert.equal(channel.owner_id, alice.id);
  assert.equal(channel.owner_username, 'ChannelOwner');
  assert.equal(channel.member_count, 1);
  assert.equal(channel.publishing_paused, false);
  assert.equal((await a.request('groups/' + channel.group_id, { headers: alice.headers })).data.crypto_protocol, 'MLS_1');

  const cloud = await clientRoom(a, alice, 'CHANNEL');
  const group = await clientRoom(a, alice, 'GROUP');
  const foreign = await clientRoom(b, bob, 'CHANNEL');
  await edit(a, adminA, group.group_id, { publishing_paused: true }, 404);
  await edit(a, adminA, foreign.group_id, { name: 'Wrong node' }, 404);
  await edit(a, adminA, channel.group_id, { app_id: b.app, name: 'Wrong node' }, 400);
  await edit(a, adminA, channel.group_id, { name: null }, 400);
  await edit(a, adminA, channel.group_id, {}, 400);
  await edit(a, { ...adminA, origin: 'https://other.example' }, channel.group_id, { name: 'Wrong origin' }, 403);
  const page1 = await list(a, adminA, '?limit=1');
  const page2 = await list(a, adminA, '?limit=1&after=' + page1.next_cursor);
  assert.deepEqual([page1.items[0].group_id, page2.items[0].group_id].sort(), [cloud.group_id, channel.group_id].sort());
  assert.equal(page2.next_cursor, null);
  const alias = 'node_bulletin';
  await edit(b, adminB, foreign.group_id, { public_name: alias });
  const updated = await edit(a, adminA, channel.group_id, { name: 'Town news', description: 'Local notices', public_name: alias, join_approval: true });
  assert.equal(updated.public_name, alias);
  assert.deepEqual((await list(a, adminA, '?search=%40' + alias)).items, [updated]);
  assert.deepEqual((await list(a, adminA, '?search=town')).items, [updated]);
  assert.deepEqual((await list(a, adminA, '?search=' + channel.group_id)).items, [updated]);
  const ownerView = (await a.request('groups/' + channel.group_id, { headers: alice.headers })).data;
  assert.deepEqual([ownerView.name, ownerView.description, ownerView.join_approval], ['Town news', 'Local notices', true]);
  await edit(a, adminA, cloud.group_id, { public_name: alias }, 409);
  await edit(a, adminA, channel.group_id, { public_name: '' });
  assert.deepEqual((await list(a, adminA, '?search=%40' + alias)).items, []);
  assert.equal((await list(b, adminB, '?search=%40' + alias)).items[0].group_id, foreign.group_id);

  const post = (node, user, room, content, status = 201) => node.request('messages', { method: 'POST', headers: user.headers, status,
    body: { conversation_id: room.conversation_id, client_message_id: randomUUID(), protocol_version: 1,
      encryption_mode: 'CLOUD', cloud_content: content } });
  await post(a, alice, cloud, 'Before pause');
  await edit(a, adminA, cloud.group_id, { publishing_paused: true });
  await post(a, alice, cloud, 'During pause', 403);
  const history = (await a.request('conversations/' + cloud.conversation_id + '/messages', { headers: alice.headers })).data.items;
  assert.deepEqual(history.map(m => m.cloud_content), ['Before pause']);
  await post(a, alice, group, 'Group still open');
  await post(b, bob, foreign, 'Other node still open');
  await edit(a, adminA, cloud.group_id, { publishing_paused: false });
  await post(a, alice, cloud, 'After resume');
  await setOwner({ account_enabled: false });
  await create(a, adminA, alice, 'Disabled account', 403);
});

test('node administrator manages local groups with protocol-specific settings and enforced member rights', { timeout: 90000 }, async t => {
  const database = process.env.IM_DATABASE_URL;
  assert.ok(database && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname));
  const password = randomUUID();
  const hash = await bcrypt.hash(password, 10);
  const [a, b] = await Promise.all([startNode(t, database, '', hash), startNode(t, database, '', hash)]);
  const admin = await signIn(a, password);
  const [owner, member, foreign] = await Promise.all([register(a, 'GroupOwner', '+12025550123'),
    register(a, 'GroupReader', '+12025550124'), register(b, 'GroupOwner', '+12025550123')]);
  const path = 'admin/node/groups';
  const create = (owner_id, status = 201) => a.request(path, { method: 'POST', headers: admin, body: { name: 'Private group', owner_id }, status });
  const update = (id, body, status = 200) => a.request(path + '/' + id, { method: 'PATCH', headers: admin, body, status });
  const room = async (node, user, type, encryption_mode) => (await node.request('groups', { method: 'POST', headers: user.headers,
    body: { type, encryption_mode, name: 'Test room' }, status: 201 })).data;
  const local = await room(a, owner, 'GROUP', 'CLOUD');
  const channel = await room(a, owner, 'CHANNEL', 'CLOUD');
  const legacy = await room(a, owner, 'GROUP', 'E2EE');
  const other = await room(b, foreign, 'GROUP', 'CLOUD');
  const offline = await createAccount(a, 'OfflineOwner', '+12025550125');
  const provisioned = (await create(offline.id)).data;
  assert.equal(provisioned.crypto_protocol, 'MLS_1');
  assert.equal(provisioned.owner_id, offline.id);
  assert.equal(provisioned.member_count, 1);
  assert.equal(provisioned.public_name, null);
  assert.equal(provisioned.members_can_send, true);
  assert.equal('publishing_paused' in provisioned, false);
  const one = (await a.request(path + '?limit=1', { headers: admin })).data;
  const rest = (await a.request(path + '?after=' + one.next_cursor, { headers: admin })).data;
  assert.deepEqual([...one.items, ...rest.items].map(x => x.group_id), [local.group_id, legacy.group_id, provisioned.group_id].sort());
  await b.request(path, { headers: admin, status: 401 });
  await a.request(path, { headers: owner.headers, status: 401 });
  await a.request(path, { method: 'POST', headers: { cookie: admin.cookie }, body: { owner_id: owner.id, name: 'Denied' }, status: 403 });
  await a.request(path + '?app_id=' + b.app, { headers: admin, status: 400 });
  await create(foreign.id, 404);
  await update(other.group_id, { name: 'Wrong node' }, 404);
  await update(channel.group_id, { name: 'Wrong kind' }, 404);
  await update(local.group_id, { publishing_paused: true }, 400);
  assert.equal((await update(legacy.group_id, { description: 'Retained' })).data.crypto_protocol, null);
  assert.equal((await update(legacy.group_id, { public_name: 'unsupported' }, 409)).data.code, 'PROTOCOL_UNSUPPORTED');
  await a.request('admin/node/users/' + owner.id, { method: 'PATCH', headers: admin, body: { can_create_groups: false } });
  await create(owner.id, 403);

  const updated = (await update(local.group_id, { name: 'Town group', public_name: 'town_group', members_can_send: false })).data;
  assert.equal(updated.members_can_send, false);
  assert.deepEqual((await a.request(path + '?search=%40town_group', { headers: admin })).data.items, [updated]);
  await update(provisioned.group_id, { public_name: 'town_group' }, 409);
  await a.request('groups/' + local.group_id + '/join', { method: 'POST', headers: member.headers });
  const post = (user, status) => a.request('messages', { method: 'POST', headers: user.headers, status,
    body: { conversation_id: local.conversation_id, client_message_id: randomUUID(), protocol_version: 1, encryption_mode: 'CLOUD', cloud_content: 'Group post' } });
  await post(member, 403);
  await post(owner, 201);
  await update(local.group_id, { members_can_send: true, join_approval: true });
  await post(member, 201);
  const detail = (await a.request('groups/' + local.group_id, { headers: member.headers })).data;
  assert.equal(detail.join_approval, true);
  assert.equal(detail.member_count, 2);
  assert.equal((await update(local.group_id, { public_name: '' })).data.public_name, null);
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
  assert.notEqual((await start(a, alice, groupA, 'VIDEO')).id, callA.id);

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

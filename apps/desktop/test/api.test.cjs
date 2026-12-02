const assert = require('node:assert/strict');
const { mkdtemp, unlink, rmdir, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { DesktopApi, endpoint } = require('../src/api.cjs');
const { chatCache } = require('../src/chat-cache.cjs');
const { desktopConfig } = require('../src/runtime-config.cjs');
const { albumMarker, marker, pack } = require('../src/attachments.cjs');

const active = {
  access_token: 'secret-access', refresh_token: 'secret-refresh',
  device_id: 'dev_1', device_status: 'ACTIVE',
};
const ack = { message_id: 'msg_1', conversation_id: 'conv_1', seq: '1' };

async function start(t, handler, trace, createClient) {
  const server = createServer(async (request, response) => {
    const buffers = [];
    for await (const buffer of request) buffers.push(buffer);
    const body = buffers.length ? JSON.parse(Buffer.concat(buffers)) : undefined;
    const data = (value, status = 200, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(status >= 400 ? { error: { code: value } } : { data: value }));
    };
    return handler(request, body, data, response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const options = {
    url: 'http://127.0.0.1:' + server.address().port,
    fixtures: true,
    deviceStore: { get: async () => null, set: async () => {} },
    trace,
  };
  return createClient ? createClient(options) : new DesktopApi(options);
}

test('insecure and remote fixture endpoints are rejected', () => {
  assert.equal(endpoint('http://127.0.0.1:8080', true), 'http://127.0.0.1:8080');
  assert.equal(endpoint('https://im.example.test', false), 'https://im.example.test');
  for (const [address, fixtures] of [
    ['http://127.0.0.1:8080', false], ['https://im.example.test', true],
    ['https://test:password@im.example.test', false], ['https://im.example.test/v1', false],
  ]) assert.throws(() => endpoint(address, fixtures), { code: 'INVALID_ENDPOINT' });
});

test('media forwarding retries the persisted destination request without another clone or reordering', async t => {
  const copies = [];
  let grants = 0;
  const photo = { ...pack(Buffer.from('photo'), 'photo.png').metadata, id: 'old_photo' };
  const video = { ...pack(Buffer.from('video'), 'video.webm').metadata, id: 'old_video' };
  const source = { message_id: 'original', conversation_id: 'source', protocol_version: 1, encryption_mode: 'CLOUD',
    attachment_ids: [video.id, photo.id], cloud_content: albumMarker + JSON.stringify({ caption: 'caption', items: [photo, video] }) };
  const api = await start(t, (req, body, data) => {
    if (req.url === '/healthz') return data({ fixture_mode: true });
    if (req.url === '/v1/auth/login') return data(active);
    if (req.url === '/v1/messages/original') return data(source);
    if (req.url === '/v1/messages/original/forward-media') {
      grants++;
      return data({ attachments: [video, photo].map(item => ({ source_attachment_id: item.id, attachment_id: 'copy_' + item.id })) });
    }
    if (req.url === '/v1/messages') {
      copies.push(body);
      return copies.length === 1 ? data('TEMPORARILY_UNAVAILABLE', 503) : data(ack);
    }
    return data('RESOURCE_NOT_FOUND', 404);
  });
  await api.login({ phone: '+15551234567', password: 'abcdef' });
  const args = { messageId: 'original', conversationId: 'dest', encryptionMode: 'CLOUD', clientId: '77777777-7777-4777-8777-777777777777' };
  await assert.rejects(api.forwardMedia(args), { code: 'TEMPORARILY_UNAVAILABLE' });
  await api.forwardMedia(args);
  assert.equal(grants, 1);
  assert.deepEqual(copies[0], copies[1]);
  assert.equal(copies[0].client_message_id, args.clientId);
  assert.deepEqual(copies[0].attachment_ids, ['copy_old_photo', 'copy_old_video']);
  const payload = JSON.parse(copies[0].cloud_content.slice(albumMarker.length));
  assert.equal(payload.caption, 'caption');
  assert.deepEqual(payload.items.map(item => item.key), [photo.key, video.key]);
});

test('preview falls back on a missing legacy route and respects explicit media denials', async t => {
  const file = { ...pack(Buffer.from('photo'), 'photo.png').metadata, id: 'photo' };
  let failure = 'missing';
  let exports = 0;
  const api = await start(t, (req, _body, data, response) => {
    if (req.url === '/healthz') return data({ fixture_mode: true });
    if (req.url === '/v1/auth/login') return data(active);
    if (req.url === '/v1/messages/media') return data({ message_id: 'media', conversation_id: 'room', protocol_version: 1,
      encryption_mode: 'CLOUD', attachment_ids: [file.id], cloud_content: marker + JSON.stringify(file) });
    if (req.url.endsWith('/preview')) {
      if (failure === 'unimplemented') return data('NOT_IMPLEMENTED', 501);
      if (failure === 'denied') return data('FORBIDDEN', 403);
      if (failure === 'gone') return data('RESOURCE_NOT_FOUND', 404);
      response.writeHead(404, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ statusCode: 404, message: 'Cannot GET ' + req.url, error: 'Not Found' }));
    }
    if (req.url.endsWith('/download')) { exports++; return data('MEDIA_DOWNLOAD_FORBIDDEN', 403); }
    return data('RESOURCE_NOT_FOUND', 404);
  });
  await api.login({ phone: '+15551234567', password: 'abcdef' });
  const row = await api.room({ operation: 'message', target: 'media' });
  for (const reason of ['missing', 'unimplemented', 'denied', 'gone']) {
    failure = reason;
    const code = reason === 'denied' ? 'FORBIDDEN' : reason === 'gone' ? 'RESOURCE_NOT_FOUND' : 'MEDIA_DOWNLOAD_FORBIDDEN';
    await assert.rejects(api.previewAttachment(row.fixture_attachment.id), { code });
  }
  assert.equal(exports, 2);
});

test('direct desktop startup uses the local fixture address and honors overrides', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'black-hole-desktop-config-'));
  const envFile = join(dir, '.env');
  await writeFile(envFile, 'IM_ADDR=127.0.0.1:8097\nBLACK_HOLE_IM_DESKTOP_FIXTURES=1\nBLACK_HOLE_IM_API_URL=\n');
  t.after(async () => {
    await unlink(envFile);
    await rmdir(dir);
  });

  assert.deepEqual(await desktopConfig({ packaged: false, env: {}, envFile }),
    { url: 'http://127.0.0.1:8097', fixtures: true });
  assert.deepEqual(await desktopConfig({
    packaged: false, envFile,
    env: { IM_ADDR: '127.0.0.1:8081', BLACK_HOLE_IM_API_URL: 'http://127.0.0.1:8082' },
  }), { url: 'http://127.0.0.1:8082', fixtures: true });
  assert.deepEqual(await desktopConfig({
    packaged: false, envFile,
    env: { BLACK_HOLE_IM_DESKTOP_FIXTURES: '0', BLACK_HOLE_IM_API_URL: 'https://im.example.test' },
  }), { url: 'https://im.example.test', fixtures: false });
  assert.deepEqual(await desktopConfig({
    packaged: true, envFile, env: { BLACK_HOLE_IM_DESKTOP_FIXTURES: '1' },
  }), { url: 'https://localhost:8080', fixtures: false });
});

test('fixture mode is rejected before credentials are sent to a server without fixture support', async t => {
  const routes = [];
  const api = await start(t, (req, _body, data) => {
    routes.push(req.url);
    data({ fixture_mode: false });
  });
  await assert.rejects(api.login({ phone: 'demo', password: 'a password' }), { code: 'REQUEST_INVALID' });
  assert.deepEqual(routes, []);
  await assert.rejects(api.login({ phone: '+15551234567', password: 'a password' }), { code: 'FIXTURE_SERVER_REQUIRED' });
  assert.deepEqual(routes, ['/healthz']);
});

test('registration discovers the instance and sends its invitation with the SMS request', async t => {
  const api = await start(t, (req, body, data) => {
    if (req.url === '/v1/instance') return data({ access_mode: 'INVITE' });
    assert.equal(req.url, '/v1/auth/sms-verifications');
    assert.deepEqual(body, { phone_number: '+15550109999', invite_code: 'test-invite' });
    data({ verification_id: 'test' });
  });
  assert.equal((await api.instance()).access_mode, 'INVITE');
  assert.equal((await api.requestSms({ phone: '+15550109999', inviteCode: 'test-invite' })).verification_id, 'test');
});

test('SMS rate limits preserve the retry delay', async t => {
  const api = await start(t, (_req, _body, data) => data('RATE_LIMITED', 429, { 'Retry-After': '123' }));
  await assert.rejects(api.requestSms('+15550109999'), { code: 'RATE_LIMITED', status: 429, retryAfter: 123 });
});

test('desktop moderation actions use the authenticated REST contract', async t => {
  const requests = [];
  const api = await start(t, (request, body, data) => {
    switch (request.url) {
      case '/healthz': return data({ fixture_mode: true });
      case '/v1/auth/login': return data(active);
    }
    requests.push([request.method, request.url, body, request.headers.authorization]);
    if (request.method === 'DELETE' || request.method === 'PUT') return data({}, 204);
    return data({});
  });
  await api.login({ phone: '+15551234567', password: 'private-password' });
  await api.removeContact('usr_2');
  await api.blockContact('usr_2');
  await api.unblockContact('usr_2');
  await api.list({ kind: 'blocks', pageToken: 'opaque+/=' });
  await api.conversationSettings({ conversationId: 'conv_1', field: 'muted', value: true });
  await api.recallMessage('msg_1');
  await api.deleteMessageView('msg_1');
  assert.deepEqual(requests, [
    ['DELETE', '/v1/contacts/usr_2', undefined, 'Bearer secret-access'],
    ['PUT', '/v1/blocks/usr_2', undefined, 'Bearer secret-access'],
    ['DELETE', '/v1/blocks/usr_2', undefined, 'Bearer secret-access'],
    ['GET', '/v1/blocks?page_token=opaque%2B%2F%3D', undefined, 'Bearer secret-access'],
    ['PATCH', '/v1/conversations/conv_1/settings', { muted: true }, 'Bearer secret-access'],
    ['POST', '/v1/messages/msg_1/recall', undefined, 'Bearer secret-access'],
    ['DELETE', '/v1/messages/msg_1/view', undefined, 'Bearer secret-access'],
  ]);
});

test('desktop contacts, requests and devices accept opaque cursors and requests support cancellation', async t => {
  const requests = [];
  const api = await start(t, (request, body, data) => {
    if (request.url === '/healthz') return data({ fixture_mode: true });
    if (request.url === '/v1/auth/login') return data(active);
    requests.push([request.method, request.url, body, request.headers.authorization]);
    return data({});
  });
  await api.login({ phone: '+15551234567', password: 'private-password' });
  await api.list({ kind: 'contacts', pageToken: 'a+/=' });
  await api.list({ kind: 'inbox', pageToken: 'b+/=' });
  await api.list({ kind: 'outgoing', pageToken: 'c+/=' });
  await api.list({ kind: 'devices', pageToken: 'd+/=' });
  await api.decide({ requestId: 'request_1', decision: 'CANCEL' });
  assert.deepEqual(requests, [
    ['GET', '/v1/contacts?page_token=a%2B%2F%3D', undefined, 'Bearer secret-access'],
    ['GET', '/v1/friend-requests?direction=INBOUND&page_token=b%2B%2F%3D', undefined, 'Bearer secret-access'],
    ['GET', '/v1/friend-requests?direction=OUTBOUND&state=PENDING&page_token=c%2B%2F%3D', undefined, 'Bearer secret-access'],
    ['GET', '/v1/devices?page_token=d%2B%2F%3D', undefined, 'Bearer secret-access'],
    ['POST', '/v1/friend-requests/request_1/decision', { decision: 'CANCEL' }, 'Bearer secret-access'],
  ]);
});

test('desktop approves another device with the verification ID shown on that device', async t => {
  const requests = [];
  const api = await start(t, (request, body, data) => {
    if (request.url === '/healthz') return data({ fixture_mode: true });
    if (request.url === '/v1/auth/login') return data(active);
    requests.push([request.method, request.url, body, request.headers.authorization]);
    if (request.url === '/v1/auth/device-challenges') return data({ challenge_id: 'challenge_1', nonce: 'bm9uY2U=' }, 201);
    return data({ device_id: 'dev_2', status: 'ACTIVE' });
  });
  await api.login({ phone: '+15551234567', password: 'private-password' });
  await assert.rejects(api.approve({ deviceId: 'dev_2' }), { code: 'REQUEST_INVALID' });
  assert.deepEqual(await api.approve({ deviceId: 'dev_2', verificationId: 'verification_2' }),
    { device_id: 'dev_2', status: 'ACTIVE' });
  assert.deepEqual(requests, [
    ['POST', '/v1/auth/device-challenges', { purpose: 'APPROVE_DEVICE', device_id: 'dev_2' }, undefined],
    ['POST', '/v1/devices/dev_2/verify', {
      verification_id: 'verification_2', approval_proof: { challenge_id: 'challenge_1', payload: 'bm9uY2U=' },
    }, 'Bearer secret-access'],
  ]);
});

test('device activation cannot update a desktop session after logout', async t => {
  let beginActivation;
  let finishActivation;
  const started = new Promise(resolve => { beginActivation = resolve; });
  const released = new Promise(resolve => { finishActivation = resolve; });
  const saved = [];
  const api = await start(t, async (request, _body, data) => {
    if (request.url === '/healthz') return data({ fixture_mode: true });
    if (request.url === '/v1/auth/login') return data({ ...active, device_status: 'PENDING_VERIFICATION' });
    if (request.url === '/v1/auth/device-challenges') return data({ challenge_id: 'challenge_1', nonce: 'bm9uY2U=' }, 201);
    if (request.url === '/v1/devices/dev_1/verification') {
      beginActivation();
      await released;
      return data({ status: 'ACTIVE', verification_id: 'verification_1' });
    }
    return data(null, 204);
  }, undefined, options => new DesktopApi({ ...options, deviceStore: {
    ...options.deviceStore, set: async (_key, device) => { saved.push(device); },
  } }));
  await api.login({ phone: '+15551234567', password: 'private-password' });
  const canceled = assert.rejects(api.activate(), { code: 'AUTH_REQUIRED' });
  await started;
  try {
    await api.logout();
  } finally {
    finishActivation();
  }
  await canceled;
  assert.deepEqual(saved, []);
});

test('development traces report HTTP metadata without credentials, queries or resource IDs', async t => {
  const traces = [];
  const api = await start(t, (request, _body, data) => {
    if (request.url === '/healthz') return data({ fixture_mode: true });
    if (request.url === '/v1/auth/login') return data(active);
    if (request.url.startsWith('/v1/users/search?')) return data({});
    if (request.url === '/v1/devices/dev_private_id') return data('DEVICE_REVOKED', 403);
    return data('RESOURCE_NOT_FOUND', 404);
  }, entry => traces.push(entry));

  await api.login({ phone: '+15551234567', password: 'private-password' });
  await api.search('private-query');
  await assert.rejects(api.revoke('dev_private_id'), { status: 403 });
  assert.deepEqual(traces.map(({ method, route, status }) => [method, route, status]), [
    ['GET', '/healthz', 200],
    ['POST', '/v1/auth/login', 200],
    ['GET', '/v1/users/search', 200],
    ['DELETE', '/v1/devices/:id', 403],
  ]);
  assert.ok(traces.every(({ elapsedMs }) => Number.isInteger(elapsedMs) && elapsedMs >= 0));
  assert.doesNotMatch(JSON.stringify(traces), /5551234567|private-|dev_private_id|secret-access|secret-refresh/);
});

test('a banned room stays in the offline list and loses its cached history and media', async t => {
  const cache = chatCache(':memory:', {
    encryptString: value => Buffer.from(value), decryptString: value => value.toString(),
  });
  t.after(() => cache.close());
  const room = { group_id: 'grp_1', conversation_id: 'conv_1', type: 'GROUP', encryption_mode: 'CLOUD', banned: false };
  const channel = { group_id: 'grp_2', conversation_id: 'conv_2', type: 'CHANNEL', encryption_mode: 'E2EE', crypto_protocol: 'MLS_1' };
  const api = await start(t, (request, _body, data) => {
    if (request.url === '/healthz') return data({ fixture_mode: true });
    if (request.url === '/v1/auth/login') return data(active);
    if (request.url === '/v1/groups/grp_1') return data('ROOM_BANNED', 403);
    if (request.url === '/v1/conversations/conv_2/messages?limit=50') return data('ROOM_BANNED', 403);
    assert.fail(request.url);
  }, undefined, options => new DesktopApi({ ...options, cache }));
  await api.login({ phone: '+15551234567', password: 'private-password' });
  const save = t.mock.method(cache, 'saveConversations');
  api.rememberConversations({ items: [room, channel] });
  const owner = save.mock.calls[0].arguments[0];
  const mediaKey = room.conversation_id + '|msg_1|photo';
  cache.saveHistory(owner, room.conversation_id, { items: [ack] });
  cache.saveMedia(owner, mediaKey, Buffer.of(1));
  assert.equal(api.cachedHistory({ conversationId: room.conversation_id }).items.length, 1);
  await assert.rejects(api.groupDetails(room.group_id), { code: 'ROOM_BANNED' });
  await assert.rejects(api.history({ conversationId: channel.conversation_id }), { code: 'ROOM_BANNED' });
  assert.deepEqual(api.cachedConversations().items.map(row => row.banned), [true, true]);
  assert.equal(api.cachedHistory({ conversationId: room.conversation_id }), null);
  assert.equal(cache.media(owner, mediaKey), null);

  // Writes that began before the refusal cannot repopulate the offline history.
  cache.saveHistory(owner, room.conversation_id, { items: [ack] });
  cache.saveMedia(owner, mediaKey, Buffer.of(2));
  cache.sync(owner, { conversations: [room, channel], events: [], cursor: 'after-ban' });
  assert.equal(cache.history(owner, room.conversation_id), null);
  assert.equal(cache.media(owner, mediaKey), null);
  assert.ok(cache.checkpoint(owner).conversations.every(row => row.banned));
  const event = { event: 'conversation.updated', data: { conversation_id: room.conversation_id, conversation: room, visible: true } };
  cache.sync(owner, { conversations: [room, channel], events: [event], cursor: 'restored' });
  cache.saveHistory(owner, room.conversation_id, { items: [ack] });
  assert.equal(api.cachedHistory({ conversationId: room.conversation_id }).items.length, 1);
  assert.deepEqual(api.cachedConversations().items.map(row => row.banned), [false, true]);
  const banned = { ...room, banned: true };
  cache.sync(owner, { conversations: [banned], events: [{ ...event, data: { ...event.data, conversation: banned } }], cursor: 'banned-again' });
  assert.equal(api.cachedHistory({ conversationId: room.conversation_id }), null);
  assert.equal(api.cachedConversations().items[0].banned, true);
});

test('desktop group operations use documented request fields and opaque page tokens', async t => {
  const requests = [];
  const api = await start(t, (request, body, data) => {
    switch (request.url) {
      case '/healthz': return data({ fixture_mode: true });
      case '/v1/auth/login': return data(active);
    }
    requests.push([request.method, request.url, body, request.headers.authorization]);
    return data(request.method === 'DELETE' ? null : {}, request.method === 'DELETE' ? 204 : 200);
  });
  await api.login({ phone: '+15551234567', password: 'private-password' });
  await api.createGroup({ name: 'Project', description: '' });
  await api.groupDetails('grp_1');
  await api.listGroups({ pageToken: 'a+/=' });
  await api.groupMembers({ groupId: 'grp_1', pageToken: 'b-/=' });
  await api.groupInvites('c-/=');
  await api.inviteGroupMember({ groupId: 'grp_1', userId: 'usr_2' });
  await api.decideGroupInvite({ inviteId: 'inv_1', decision: 'ACCEPT' });
  await api.setGroupRole({ groupId: 'grp_1', userId: 'usr_2', role: 'ADMIN' });
  await api.transferGroup({ groupId: 'grp_1', userId: 'usr_2' });
  await api.removeGroupMember({ groupId: 'grp_1', userId: 'usr_2' });
  assert.ok(requests.every(entry => entry[3] === 'Bearer secret-access'));
  assert.deepEqual(requests.map(entry => entry.slice(0, 3)), [
    ['POST', '/v1/groups', { name: 'Project', description: '' }],
    ['GET', '/v1/groups/grp_1', undefined],
    ['GET', '/v1/conversations?page_token=a%2B%2F%3D', undefined],
    ['GET', '/v1/groups/grp_1/members?page_token=b-%2F%3D', undefined],
    ['GET', '/v1/group-invites?page_token=c-%2F%3D', undefined],
    ['POST', '/v1/groups/grp_1/members', { user_id: 'usr_2' }],
    ['POST', '/v1/group-invites/inv_1/decision', { decision: 'ACCEPT' }],
    ['PUT', '/v1/groups/grp_1/members/usr_2/role', { role: 'ADMIN' }],
    ['POST', '/v1/groups/grp_1/transfer', { new_owner_user_id: 'usr_2' }],
    ['DELETE', '/v1/groups/grp_1/members/usr_2', undefined],
  ]);
});

test('desktop reporting only sends evidence after explicit consent', async t => {
  const requests = [];
  const api = await start(t, (request, body, data) => {
    switch (request.url) {
      case '/healthz': return data({ fixture_mode: true });
      case '/v1/auth/login': return data(active);
    }
    requests.push([request.method, request.url, body]);
    return data({ report_id: 'rpt_1', status: 'PENDING' });
  });
  await api.login({ phone: '+15551234567', password: 'private-password' });
  assert.throws(() => api.report({
    targetType: 'MESSAGE', targetId: 'msg_1', reason: 'Report reason', evidence: 'Optional evidence',
  }), { code: 'REQUEST_INVALID' });
  await api.report({ targetType: 'USER', targetId: 'usr_2', reason: 'Report reason' });
  await api.report({
    targetType: 'MESSAGE', targetId: 'msg_1', reason: 'Report reason', evidence: 'Optional evidence', consent: true,
  });
  assert.equal((await api.reportStatus('rpt_1')).status, 'PENDING');
  assert.deepEqual(requests, [
    ['POST', '/v1/reports', { target_type: 'USER', target_id: 'usr_2', reason: 'Report reason' }],
    ['POST', '/v1/reports', {
      target_type: 'MESSAGE', target_id: 'msg_1', reason: 'Report reason', evidence_text: 'Optional evidence', consent: true,
    }],
    ['GET', '/v1/reports/rpt_1', undefined],
  ]);
});

test('recovery binds with device proof and password reset has no authorization header', async t => {
  const requests = [];
  const api = await start(t, (request, body, data) => {
    switch (request.url) {
      case '/healthz': return data({ fixture_mode: true });
      case '/v1/auth/login': return data(active);
    }
    requests.push([request.method, request.url, body, request.headers.authorization]);
    switch (request.url) {
      case '/v1/auth/device-challenges': return data({ challenge_id: 'challenge_1', nonce: 'challenge-text' });
      case '/v1/auth/recovery-email/verifications': return data({ verification_id: 'mail_1' }, 202);
      case '/v1/auth/recovery-email': return data({}, 204);
      case '/v1/auth/recovery-codes': return data({ recovery_code: 'test-recovery-code' }, 201);
      case '/v1/auth/password-resets': return data({ verification_id: 'reset_1' }, 202);
      case '/v1/auth/password-resets/confirm': return data({}, 204);
    }
    return data('RESOURCE_NOT_FOUND', 404);
  });
  await api.login({ phone: '+15551234567', password: 'private-password' });
  assert.equal((await api.requestRecoveryEmail('demo@example.test')).verification_id, 'mail_1');
  await api.bindRecoveryEmail({ verificationId: 'mail_1', code: '123456' });
  assert.equal((await api.issueRecoveryCode()).recovery_code, 'test-recovery-code');
  assert.equal((await api.requestPasswordReset('+15551234567')).verification_id, 'reset_1');
  await api.confirmPasswordReset({ verificationId: 'reset_1', code: '123456', password: 'new-password' });
  const expectedProof = { challenge_id: 'challenge_1', payload: 'challenge-text' };
  assert.deepEqual(requests, [
    ['POST', '/v1/auth/recovery-email/verifications', { email: 'demo@example.test' }, 'Bearer secret-access'],
    ['POST', '/v1/auth/device-challenges', { purpose: 'MANAGE_RECOVERY', device_id: 'dev_1' }, undefined],
    ['PUT', '/v1/auth/recovery-email', { verification_id: 'mail_1', verification_code: '123456', device_proof: expectedProof }, 'Bearer secret-access'],
    ['POST', '/v1/auth/device-challenges', { purpose: 'MANAGE_RECOVERY', device_id: 'dev_1' }, undefined],
    ['POST', '/v1/auth/recovery-codes', { device_proof: expectedProof }, 'Bearer secret-access'],
    ['POST', '/v1/auth/password-resets', { username_or_phone: '+15551234567' }, undefined],
    ['POST', '/v1/auth/password-resets/confirm', { verification_id: 'reset_1', verification_code: '123456', new_password: 'new-password' }, undefined],
  ]);
});

test('ambiguous submission reuses identical payload and does not expose tokens', async t => {
  const attempts = [];
  const drafts = new Map();
  const localState = {
    async load() { return Array.from(drafts.values(), draft => [draft.body.conversation_id, structuredClone(draft)]); },
    async save(_key, draft) { drafts.set(draft.body.client_message_id, structuredClone(draft)); },
    async remove(_key, draft) { drafts.delete(draft.body.client_message_id); },
  };
  let claims = 0;
  const create = await start(t, (request, body, data) => {
    switch (request.url) {
      case '/healthz': return data({ fixture_mode: true });
      case '/v1/auth/login':
        assert.equal(body.username_or_phone, '+15551234567');
        return data(active);
      case '/v1/keys/bundles/claim':
        claims++;
        return data({ device_set_version: '7', bundles: [{ device_id: 'dev_2' }] });
      case '/v1/messages':
        attempts.push(body);
        assert.equal(request.headers.authorization, 'Bearer secret-access');
        if (attempts.length === 1) return data('TEMPORARILY_UNAVAILABLE', 503);
        return data(ack);
      default: return data('RESOURCE_NOT_FOUND', 404);
    }
  }, undefined, options => () => new DesktopApi({ ...options, localState }));
  const api = create();
  await assert.rejects(api.login({ phone: '+15551234567', password: 'abcde' }), { code: 'REQUEST_INVALID' });
  assert.deepEqual(await api.login({ phone: '+15551234567', password: 'abcdef' }), {
    device_id: 'dev_1', device_status: 'ACTIVE',
  });
  await assert.rejects(api.send({ conversationId: 'conv_1', message: '测试' }), { code: 'TEMPORARILY_UNAVAILABLE' });
  assert.equal(drafts.size, 1);
  const restarted = create();
  await restarted.login({ phone: '+15551234567', password: 'abcdef' });
  assert.equal(restarted.pending('conv_1'), '测试');
  assert.equal(api.pending('conv_1'), '测试');
  await assert.rejects(api.send({ conversationId: 'conv_1', message: 'different' }), { code: 'RETRY_PREVIOUS_MESSAGE' });
  assert.deepEqual(await restarted.send({ conversationId: 'conv_1', message: '测试' }), ack);
  assert.equal(restarted.pending('conv_1'), null);
  assert.equal(drafts.size, 0);
  assert.equal(claims, 1);
  assert.deepEqual(attempts[0], attempts[1]);
});

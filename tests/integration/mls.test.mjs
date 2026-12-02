import assert from 'node:assert/strict';
import Ajv2020 from 'ajv/dist/2020.js';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../../apps/desktop/src/mls-worker.cjs';
import { albumMarker, pack, unpack } from '../../apps/desktop/src/attachments.cjs';
import { addOfflineDevices } from './mls-roster-fixture.mjs';

const { components } = JSON.parse(readFileSync(new URL('../../contracts/openapi/v1.json', import.meta.url), 'utf8'));
const validConversation = new Ajv2020({ strict: false, validateFormats: false })
  .compile({ components, $ref: '#/components/schemas/Conversation' });

test('native MLS clients exchange messages through the HTTP relay', { timeout: 360000 }, async (t) => {
  assert.ok(
    process.env.IM_DATABASE_URL &&
      ['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.IM_DATABASE_URL).hostname)
  );
  const app = 'native-mls-' + randomUUID();
  const adminPassword = randomUUID();
  const bcrypt = createRequire(new URL('../../backend/package.json', import.meta.url))('bcryptjs');
  const env = {
    ...process.env,
    IM_APP_ID: app,
    IM_ADDR: '127.0.0.1:0',
    IM_DEV_FIXTURES: '1',
    IM_SIGNING_KEY: randomUUID(),
    IM_DEV_SMS_CODE: '012345',
    IM_SERVICE_ADMIN_USER: 'node-operator',
    IM_SERVICE_ADMIN_PASSWORD_HASH: await bcrypt.hash(adminPassword, 10),
    IM_SERVICE_CONFIG_KEY: randomBytes(32).toString('base64'),
    IM_SERVICE_ADMIN_ORIGIN: '',
  };
  const server = spawn(process.execPath, ['dist/main.js', '--local-strict'], {
    cwd: fileURLToPath(new URL('../../backend/', import.meta.url)),
    env,
  });
  const exit = once(server, 'exit');
  t.after(async () => {
    server.kill();
    await exit;
  });
  let url;
  for await (const line of createInterface({ input: server.stdout })) {
    url = line.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (url) break;
  }
  assert.ok(url, 'Start PostgreSQL and apply all migrations before running this test.');
  async function api(method, path, body, token) {
    const res = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
      body: body == null ? undefined : JSON.stringify(body),
    });
    if (res.status === 204) return;
    const value = await res.json();
    if (!res.ok)
      throw Object.assign(new Error(method + ' ' + path + ' ' + value.error.code), {
        code: value.error.code,
      });
    return value.data;
  }
  const { instance_id: instanceId } = await api('GET', '/v1/instance');
  const temp = await mkdtemp(join(tmpdir(), 'bh-mls-test-'));
  const clients = [];
  let lostAck, invalidateEpoch, receiveBob, observeClaim;
  t.after(async () => {
    for (const c of clients) {
      try {
        await c.run('close');
      } finally {
        c.stop();
      }
    }
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const bundle = fileURLToPath(
    new URL('../../packages/mls_client/build/cli/windows_x64/bundle/', import.meta.url)
  );
  async function enroll(username, phone) {
    const { verification_id } = await api('POST', '/v1/auth/sms-verifications', { phone_number: phone });
    const password = 'test-secret';
    const { user_id: userId } = await api('POST', '/v1/auth/register', {
      username,
      password,
      verification_code: env.IM_DEV_SMS_CODE,
      verification_id,
    });
    const { access_token: token, device_id: deviceId } = await api('POST', '/v1/auth/login', {
      username_or_phone: phone,
      password,
      device_name: 'test',
    });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    const identity = Buffer.concat([Buffer.from('BHDP1'), raw]);
    const fingerprint = createHash('sha256').update(identity).digest('hex');
    const c = await api('POST', '/v1/auth/device-challenges', {
      purpose: 'REGISTER_DEVICE',
      device_id: deviceId,
    });
    const signed = Buffer.from(
      JSON.stringify([
        'blackhole-device-proof-v1',
        app,
        'REGISTER_DEVICE',
        c.challenge_id,
        deviceId,
        deviceId,
        fingerprint,
        c.nonce,
      ])
    );
    await api(
      'PUT',
      '/v1/devices/' + deviceId + '/verification',
      {
        public_identity: identity.toString('base64'),
        device_proof: {
          challenge_id: c.challenge_id,
          payload: Buffer.concat([Buffer.from(c.nonce, 'base64'), sign(null, signed, privateKey)]).toString(
            'base64'
          ),
        },
      },
      token
    );
    const request = async (method, path, body) => {
      if (invalidateEpoch && path.endsWith('/mls/messages')) {
        const invalidate = invalidateEpoch;
        invalidateEpoch = null;
        await invalidate();
      }
      const value = await api(method, path, body, token);
      if (path === '/v1/keys/bundles/claim') {
        assert.deepEqual(await api(method, path, body, token), value);
        observeClaim?.(body);
      }
      if (username === 'Bob' && receiveBob && path.includes('/mls/updates?')) receiveBob(value);
      if (lostAck && body?.request_id === lostAck && path.endsWith('/mls/messages')) {
        lostAck = null;
        throw Object.assign(new Error('Synthetic lost ACK'), { code: 'NETWORK' });
      }
      return value;
    };
    const device = worker.startMlsWorker(
      process.env.IM_TEST_MLS_WORKER || join(bundle, 'bin', 'worker.exe'),
      request
    );
    clients.push(device);
    const open = {
      instanceId,
      userId,
      deviceId,
      signingSeed: Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url').toString('base64'),
      signingPublicKey: raw.toString('base64'),
      storageKey: randomBytes(32).toString('base64'),
      directory: temp,
      libraryPath: process.env.IM_TEST_MLS_LIBRARY || join(bundle, 'lib', 'openmls_frb.dll'),
    };
    await device.run('open', open);
    await device.run('replenish');
    return {
      userId,
      deviceId,
      fingerprint,
      request,
      run: device.run,
      reopen: async () => {
        await device.run('close');
        await device.run('open', open);
      },
    };
  }
  const alice = await enroll('Alice', '+12025550101');
  const bob = await enroll('Bob', '+12025550102');
  const friend = await alice.request('POST', '/v1/friend-requests', { target_user_id: bob.userId });
  await bob.request('POST', '/v1/friend-requests/' + friend.request_id + '/decision', { decision: 'ACCEPT' });
  let directConversation;
  for (const type of ['DIRECT', 'GROUP', 'CHANNEL']) {
    const mode = { type, encryption_mode: 'E2EE', crypto_protocol: 'MLS_1' };
    const room = await alice.request(
      'POST',
      type === 'DIRECT' ? '/v1/conversations' : '/v1/groups',
      type === 'DIRECT' ? { ...mode, peer_user_id: bob.userId } : { ...mode, name: 'Test ' + type }
    );
    const id = room.conversation_id;
    if (type === 'DIRECT') directConversation = id;
    const page = await alice.request('GET', '/v1/conversations');
    const summary = page.items.find(item => item.conversation_id === id);
    assert.ok(validConversation(summary), JSON.stringify(validConversation.errors));
    if (type === 'CHANNEL') {
      assert.ok(validConversation({ ...summary, encryption_mode: 'CLOUD', crypto_protocol: null }));
      assert.equal(validConversation({ ...summary, crypto_protocol: null }), false);
    }
    if (type !== 'DIRECT') {
      const invite = await alice.request('POST', '/v1/groups/' + room.group_id + '/members', {
        user_id: bob.userId,
      });
      await bob.request('POST', '/v1/group-invites/' + invite.invite_id + '/decision', {
        decision: 'ACCEPT',
      });
    }
    await assert.rejects(alice.run('prepare', { conversationId: id }), { code: 'MLS_TRUST_REQUIRED' });
    for (const [self, other] of [
      [alice, bob],
      [bob, alice],
    ]) {
      const reviewed = await self.run('unverified', { conversationId: id });
      assert.deepEqual(reviewed, [
        { deviceId: other.deviceId, userId: other.userId, fingerprint: other.fingerprint },
      ]);
      await self.run('trust', { conversationId: id, reviewed });
    }
    const clientId = randomUUID();
    const msg = 'synthetic offline ' + type;
    const args = { conversationId: id, message: msg, clientId };
    if (type === 'DIRECT') {
      lostAck = clientId;
      await assert.rejects(alice.run('sendText', args), { code: 'NETWORK' });
      await alice.reopen();
    }
    const ack = await alice.run('sendText', args);
    assert.deepEqual(await alice.run('sendText', args), ack);
    const feed = await bob.request('GET', '/v1/conversations/' + id + '/mls/updates?after=0');
    const message = feed.items.find((e) => e.request_id === clientId);
    assert.ok(message);
    assert.equal(Buffer.from(message.ciphertext, 'base64').includes(Buffer.from(msg)), false);
    if (type === 'GROUP') {
      // A rejected membership transition must be rechecked before any later application message.
      receiveBob = (value) => {
        value.items.find((row) => row.kind === 'COMMIT').signature = Buffer.alloc(64).toString('base64');
      };
      await assert.rejects(bob.run('readText', { conversationId: id, message }), { code: 'MLS_INVALID' });
      receiveBob = null;
    }
    assert.equal(await bob.run('readText', { conversationId: id, message }), msg);
    if (type === 'GROUP') await t.test('a mixed MLS album forwards into an encrypted direct chat with its source policy', async () => {
      await testMediaForward(alice, bob, room, directConversation);
    });
    const history = '/v1/conversations/' + id + '/messages';
    const received = (await bob.request('GET', history)).items.find(
      (row) => row.message_id === ack.message_id
    );
    assert.equal(received.receipt_pending, type !== 'CHANNEL');
    if (type === 'DIRECT') {
      await bob.request('PUT', '/v1/conversations/' + id + '/read-cursor', { read_through_seq: ack.seq });
      const sent = (await alice.request('GET', history)).items.find(
        (row) => row.message_id === ack.message_id
      );
      assert.equal(sent.read_by_peer, true);
      const ids = [];
      for (const text of ['damaged', 'wrong sender', 'valid successor']) {
        const request = randomUUID();
        await alice.run('sendText', { conversationId: id, message: text, clientId: request });
        ids.push(request);
      }
      const after = await bob.request(
        'GET',
        '/v1/conversations/' + id + '/mls/updates?after=' + ack.position
      );
      const [damaged, wrong, valid] = ids.map((request) =>
        after.items.find((row) => row.request_id === request)
      );
      receiveBob = () => {
        throw Object.assign(new Error('Synthetic interrupted read'), { code: 'NETWORK' });
      };
      await assert.rejects(bob.run('prepare', { conversationId: id }), { code: 'NETWORK' });
      receiveBob = (value) => {
        // Only the local test's copy of these downloads is damaged.
        for (const row of value.items) {
          if (row.request_id === damaged.request_id) {
            const bytes = Buffer.from(row.ciphertext, 'base64');
            bytes[bytes.length - 1] ^= 1;
            row.ciphertext = bytes.toString('base64');
          }
          if (row.request_id === wrong.request_id) row.sender_device_id = 'unknown-test-device';
        }
      };
      assert.equal(await bob.run('readText', { conversationId: id, message: valid }), 'valid successor');
      receiveBob = null;
      await bob.reopen();
      for (const rejected of [damaged, wrong]) {
        await assert.rejects(bob.run('readText', { conversationId: id, message: rejected }), {
          code: 'MLS_INVALID',
        });
      }
      assert.equal(await bob.run('readText', { conversationId: id, message: valid }), 'valid successor');
      assert.ok(
        await bob.run('sendText', { conversationId: id, message: 'acknowledged', clientId: randomUUID() })
      );
    }
    await assert.rejects(
      bob.run('readText', { conversationId: id, message: { ...message, sender_user_id: 'wrong' } }),
      { code: 'MLS_INVALID' }
    );
    if (type === 'CHANNEL')
      await assert.rejects(
        bob.run('sendText', { conversationId: id, message: 'subscriber', clientId: randomUUID() })
      );
    if (type !== 'DIRECT') {
      // Remove a member after the next message was sealed but before admission.
      invalidateEpoch = () =>
        alice.request('DELETE', '/v1/groups/' + room.group_id + '/members/' + bob.userId);
      const next = await alice.run('sendText', {
        conversationId: id,
        message: 'after removal',
        clientId: randomUUID(),
      });
      assert.ok(next.epoch > ack.epoch);
      await assert.rejects(bob.request('GET', '/v1/conversations/' + id + '/mls/updates?after=0'));
      const invite = await alice.request('POST', '/v1/groups/' + room.group_id + '/members', {
        user_id: bob.userId,
      });
      await bob.request('POST', '/v1/group-invites/' + invite.invite_id + '/decision', {
        decision: 'ACCEPT',
      });
      const again = randomUUID();
      await alice.run('sendText', { conversationId: id, message: 'after rejoin', clientId: again });
      const events = await bob.request('GET', '/v1/conversations/' + id + '/mls/updates?after=0');
      const rejoined = events.items.find((e) => e.request_id === again);
      assert.ok(rejoined);
      assert.equal(
        events.items.some((e) => e.position === next.position),
        false
      );
      assert.equal(await bob.run('readText', { conversationId: id, message: rejoined }), 'after rejoin');
      const transfer = () =>
        alice.request('POST', '/v1/groups/' + room.group_id + '/transfer', { new_owner_user_id: bob.userId });
      await assert.rejects(transfer(), { code: 'MLS_ADMIN_REQUIRED' });
      await alice.request('PUT', '/v1/groups/' + room.group_id + '/members/' + bob.userId + '/role', {
        role: 'ADMIN',
      });
      await assert.rejects(transfer(), { code: 'MLS_ADMIN_REQUIRED' });
      await assert.rejects(bob.run('prepare', { conversationId: id }), { code: 'MLS_PENDING' });
      await alice.run('prepare', { conversationId: id });
      assert.equal((await transfer()).owner_user_id, bob.userId);
      const publication = randomUUID();
      await bob.run('sendText', { conversationId: id, message: 'new owner', clientId: publication });
      const timeline = await alice.request(
        'GET',
        '/v1/conversations/' + id + '/mls/updates?after=' + rejoined.position
      );
      assert.equal(
        await alice.run('readText', {
          conversationId: id,
          message: timeline.items.find((e) => e.request_id === publication),
        }),
        'new owner'
      );
    }
  }
  async function nodeAdmin(resource) {
    const login = await fetch(url + '/v1/admin/service-configuration/session', {
      method: 'POST', headers: { origin: url, 'content-type': 'application/json' },
      body: JSON.stringify({ username: env.IM_SERVICE_ADMIN_USER, password: adminPassword }),
    });
    assert.equal(login.status, 200);
    const headers = { origin: url, 'content-type': 'application/json', cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await login.json()).data.csrf_token };
    return async (method, suffix, body) => {
      const response = await fetch(url + '/v1/admin/node/' + resource + suffix, { method, headers, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      return (await response.json()).data;
    };
  }

  await t.test('node-provisioned MLS group applies member posting changes through signed epochs', async () => {
    const manage = await nodeAdmin('groups');
    const room = await alice.request('POST', '/v1/groups', {
      type: 'GROUP', encryption_mode: 'E2EE', crypto_protocol: 'MLS_1', name: 'Existing provisioned group',
    });
    // Historical node-provisioned rooms have no designated creator device.
    const { Client } = createRequire(new URL('../../backend/package.json', import.meta.url))('pg');
    const db = new Client({ connectionString: env.IM_DATABASE_URL });
    await db.connect();
    try {
      await db.query('UPDATE im.conversations SET mls_creator=NULL WHERE app_id=$1 AND id=$2', [app, room.conversation_id]);
    } finally {
      await db.end();
    }
    const id = room.conversation_id;
    const base = '/v1/conversations/' + id + '/mls/';
    const invite = await alice.request('POST', '/v1/groups/' + room.group_id + '/members', { user_id: bob.userId });
    await bob.request('POST', '/v1/group-invites/' + invite.invite_id + '/decision', { decision: 'ACCEPT' });
    const initial = await bob.request('GET', base + 'state');
    assert.equal(initial.bootstrap_device_id, alice.deviceId);
    assert.equal(initial.can_commit, false);
    for (const client of [alice, bob]) {
      const reviewed = await client.run('unverified', { conversationId: id });
      if (reviewed.length) await client.run('trust', { conversationId: id, reviewed });
    }
    const args = { conversationId: id, message: 'Group history', clientId: randomUUID() };
    await alice.run('prepare', { conversationId: id });
    const prior = await bob.run('sendText', args);
    const moderate = body => manage('PATCH', '/' + room.group_id, body);
    await moderate({ publishing_paused: true });
    for (const client of [alice, bob]) {
      await assert.rejects(client.run('sendText', { ...args, clientId: randomUUID() }), { code: 'FORBIDDEN' });
    }
    await moderate({ banned: true });
    for (const suffix of ['state', 'updates?after=0']) await assert.rejects(bob.request('GET', base + suffix), { code: 'ROOM_BANNED' });
    await assert.rejects(alice.run('sendText', { ...args, clientId: randomUUID() }), { code: 'ROOM_BANNED' });
    await moderate({ banned: false, publishing_paused: false });
    await alice.request('PATCH', '/v1/groups/' + room.group_id + '/settings', { members_can_send: false });
    const policy = await alice.request('GET', base + 'state');
    assert.notEqual(policy.roster_version, policy.committed_version);
    await alice.run('prepare', { conversationId: id });
    await assert.rejects(bob.run('sendText', { ...args, clientId: randomUUID() }), { code: 'FORBIDDEN' });
    const history = (await alice.request('GET', base + 'updates?after=0')).items.find(item => item.position === prior.position);
    assert.equal(await alice.run('readText', { conversationId: id, message: history }), args.message);
    await alice.request('PATCH', '/v1/groups/' + room.group_id + '/settings', { members_can_send: true });
    await alice.run('prepare', { conversationId: id });
    const resumed = await bob.run('sendText', { ...args, clientId: randomUUID() });
    assert.ok(resumed.epoch > prior.epoch);
  });

  await t.test('channel keeps MLS membership and history during a publication pause', async () => {
    const manage = await nodeAdmin('channels');
    const room = await alice.request('POST', '/v1/groups', {
      type: 'CHANNEL', encryption_mode: 'E2EE', crypto_protocol: 'MLS_1', name: 'Channel',
    });
    const id = room.conversation_id;
    const change = (paused) => manage('PATCH', '/' + room.group_id, { publishing_paused: paused });
    const base = '/v1/conversations/' + id;
    const invite = await alice.request('POST', '/v1/groups/' + room.group_id + '/members', { user_id: bob.userId });
    await bob.request('POST', '/v1/group-invites/' + invite.invite_id + '/decision', { decision: 'ACCEPT' });
    const initial = await bob.request('GET', base + '/mls/state');
    assert.equal(initial.bootstrap_device_id, alice.deviceId);
    assert.equal(initial.can_commit, false);
    assert.equal(initial.epoch, -1);
    for (const client of [alice, bob]) {
      const reviewed = await client.run('unverified', { conversationId: id });
      if (reviewed.length) await client.run('trust', { conversationId: id, reviewed });
    }
    const published = { conversationId: id, message: 'before pause', clientId: randomUUID() };
    await alice.run('sendText', published);
    await change(true);
    const summary = (await alice.request('GET', '/v1/conversations')).items.find(row => row.conversation_id === id);
    assert.equal(summary.can_send, false);
    assert.equal(summary.publishing_paused, true);
    const before = (await bob.request('GET', base + '/mls/updates?after=0')).items.find(row => row.request_id === published.clientId);
    assert.equal(await bob.run('readText', { conversationId: id, message: before }), published.message);
    await alice.request('PUT', '/v1/groups/' + room.group_id + '/members/' + bob.userId + '/role', { role: 'ADMIN' });
    await alice.run('prepare', { conversationId: id });
    const args = { conversationId: id, message: 'after resume', clientId: randomUUID() };
    await assert.rejects(alice.run('sendText', args), { code: 'FORBIDDEN' });
    await assert.rejects(bob.run('sendText', { ...args, clientId: randomUUID() }), { code: 'FORBIDDEN' });
    assert.equal((await alice.request('GET', base + '/messages')).items.length, 1);
    await change(false);
    await alice.run('sendText', args);
    const after = (await bob.request('GET', base + '/mls/updates?after=' + before.position)).items.find(row => row.request_id === args.clientId);
    assert.equal(await bob.run('readText', { conversationId: id, message: after }), args.message);
  });
  await t.test('201 offline additions use two durable claims and one MLS transition', async () => {
    const { conversation_id: id, group_id: groupId } = await alice.request('POST', '/v1/groups', {
      type: 'GROUP',
      name: 'Large roster',
      encryption_mode: 'E2EE',
      crypto_protocol: 'MLS_1',
    });
    await alice.run('prepare', { conversationId: id });
    const invite = await alice.request('POST', '/v1/groups/' + groupId + '/members', { user_id: bob.userId });
    await bob.request('POST', '/v1/group-invites/' + invite.invite_id + '/decision', { decision: 'ACCEPT' });
    const devices = await addOfflineDevices({
      app,
      groupId,
      instanceId,
      libraryPath: process.env.IM_TEST_MLS_LIBRARY || join(bundle, 'lib', 'openmls_frb.dll'),
    });
    function peer({ userId, deviceId, fingerprint }) {
      return { userId, deviceId, fingerprint };
    }
    await alice.run('trust', { conversationId: id, reviewed: [peer(bob), ...devices] });
    await bob.run('trust', { conversationId: id, reviewed: [peer(alice), ...devices] });
    const claims = [];
    observeClaim = (body) => {
      claims.push({ count: body.target_device_ids.length, id: body.claim_id });
      if (claims.length === 2)
        throw Object.assign(new Error('Synthetic lost batch ACK'), { code: 'NETWORK' });
    };
    await assert.rejects(alice.run('prepare', { conversationId: id }), { code: 'NETWORK' });
    const base = '/v1/conversations/' + id + '/mls/';
    assert.equal((await alice.request('GET', base + 'state')).epoch, 0);
    await alice.reopen();
    const request = randomUUID();
    const ack = await alice.run('sendText', {
      conversationId: id,
      message: 'full roster',
      clientId: request,
    });
    observeClaim = null;
    assert.equal(ack.epoch, 1);
    assert.deepEqual(
      claims.map((v) => v.count),
      [200, 1, 1]
    );
    assert.equal(claims[1].id, claims[2].id);
    const state = await alice.request('GET', base + 'state');
    assert.equal(state.committed_devices.length, 202);
    const events = await bob.request('GET', base + 'updates?after=0');
    const message = events.items.find((m) => m.request_id === request);
    assert.equal(await bob.run('readText', { conversationId: id, message }), 'full roster');
  });
});

async function testMediaForward(alice, bob, room, direct) {
  const original = room.conversation_id;
  const files = [
    { name: 'menu.png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXsQAAAAASUVORK5CYII=', 'base64') },
    { name: 'copper.webm', bytes: readFileSync(new URL('./fixtures/copper.webm', import.meta.url)) },
  ];
  const items = [];
  for (const file of files) {
    const encrypted = pack(file.bytes, file.name);
    const upload = await alice.request('POST', '/v1/media/uploads', {
      conversation_id: original, ciphertext_size: encrypted.bytes.length,
      ciphertext_sha256: createHash('sha256').update(encrypted.bytes).digest('hex'),
    });
    const response = await fetch(upload.upload_url, { method: 'PUT', body: encrypted.bytes, headers: upload.required_headers });
    assert.equal(response.ok, true);
    await alice.request('POST', '/v1/media/uploads/' + upload.attachment_id + '/complete',
      { object_version_id: response.headers.get('x-amz-version-id') });
    items.push({ ...encrypted.metadata, id: upload.attachment_id });
  }
  const caption = '周末散步';
  const body = entries => albumMarker + JSON.stringify({ caption, items: entries });
  const settings = '/v1/groups/' + room.group_id + '/settings';
  const directOnly = { media_allow_download: false, media_share_targets: ['DIRECT'] };
  await assert.rejects(bob.request('PATCH', settings, directOnly), { code: 'FORBIDDEN' });
  await alice.request('PATCH', settings, directOnly);
  const sent = await alice.run('sendText', { conversationId: original, clientId: randomUUID(),
    message: body(items), attachmentIds: items.map(item => item.id) });
  async function read(receiver, conversation, ack) {
    const log = await receiver.request('GET', '/v1/conversations/' + conversation + '/mls/updates?after=0');
    const event = log.items.find(row => row.message_id === ack.message_id);
    assert.ok(event);
    assert.equal(Buffer.from(event.ciphertext, 'base64').includes(Buffer.from(caption)), false);
    const text = await receiver.run('readText', { conversationId: conversation, message: event });
    assert.ok(text.startsWith(albumMarker));
    return JSON.parse(text.slice(albumMarker.length));
  }
  assert.deepEqual(await read(bob, original, sent), { caption, items });
  const clientId = randomUUID();
  const prepare = '/v1/messages/' + sent.message_id + '/forward-media';
  const target = { conversation_id: direct, client_message_id: clientId };
  const grant = await bob.request('POST', prepare, target);
  assert.deepEqual(await bob.request('POST', prepare, target), grant);
  const alias = new Map(grant.attachments.map(item => [item.source_attachment_id, item.attachment_id]));
  const copies = items.map(item => ({ ...item, id: alias.get(item.id) }));
  const send = { conversationId: direct, clientId, message: body(copies), attachmentIds: copies.map(item => item.id) };
  const forward = await bob.run('sendText', send);
  assert.deepEqual(await bob.run('sendText', send), forward);
  const received = await read(alice, direct, forward);
  assert.deepEqual(received, { caption, items: copies });
  const message = await alice.request('GET', '/v1/messages/' + forward.message_id);
  assert.equal(message.cloud_content, undefined);
  assert.equal(message.media_allow_download, false);
  assert.deepEqual(message.media_share_targets, ['DIRECT']);
  for (const [i, item] of received.items.entries()) {
    const resource = '/v1/media/attachments/' + item.id;
    await assert.rejects(alice.request('GET', resource + '/download'), { code: 'MEDIA_DOWNLOAD_FORBIDDEN' });
    const ticket = await alice.request('GET', resource + '/preview');
    const data = await fetch(ticket.download_url);
    assert.equal(data.status, 200);
    assert.deepEqual(unpack(Buffer.from(await data.arrayBuffer()), item), files[i].bytes);
  }
  await assert.rejects(alice.request('POST', '/v1/messages/' + forward.message_id + '/forward-media',
    { conversation_id: original, client_message_id: randomUUID() }), { code: 'MEDIA_SHARE_FORBIDDEN' });
}

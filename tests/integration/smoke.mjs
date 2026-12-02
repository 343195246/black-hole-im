import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rmdir, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import protobuf from 'protobufjs';
import desktop from '../../apps/desktop/src/api.cjs';
import { checkMediaAlbums } from './media-albums.mjs';

let localSettings = {};
try {
  localSettings = parseEnv(readFileSync(new URL('../../.env', import.meta.url), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
if (!process.env.IM_TEST_API) {
  const { runIsolatedSmoke } = await import('./smoke-fixtures.mjs');
  process.exit(await runIsolatedSmoke(localSettings));
}
const base = new URL(process.env.IM_TEST_API);
const smsCode = process.env.IM_DEV_SMS_CODE || localSettings.IM_DEV_SMS_CODE || '012345';
const recoveryMailCode = process.env.IM_DEV_RECOVERY_MAIL_CODE || localSettings.IM_DEV_RECOVERY_MAIL_CODE;
const viaSocket = process.env.IM_TEST_WS !== '0';
const secondBase = process.env.IM_TEST_SECOND_API ? new URL(process.env.IM_TEST_SECOND_API) : null;
for (const origin of [base, secondBase].filter(Boolean)) {
  assert.equal(origin.protocol, 'http:');
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), 'Fixture tests require a loopback API.');
}
if (secondBase) assert.notEqual(secondBase.origin, base.origin);

async function request(path, { method = 'GET', body, token, status = 200, errorCode, origin = base } = {}) {
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(new URL(path, origin), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
    redirect: 'error'
  });
  const result = response.status === 204 ? undefined : await response.json();
  assert.equal(response.status, status, method + ' ' + path.split('?')[0] + ' ' + (result?.error?.code ?? ''));
  if (errorCode) assert.equal(result.error.code, errorCode);
  return result?.data;
}

const suffix = randomUUID().slice(0, 8);

function deviceSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const identity = Buffer.concat([Buffer.from('BHDP1'), publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)]);
  return {
    identity: identity.toString('base64'),
    fingerprint: createHash('sha256').update(identity).digest('hex'),
    proof(challenge, purpose, signer, target, ...binding) {
      const content = Buffer.from(JSON.stringify([
        'blackhole-device-proof-v1', challenge.app_id, purpose, challenge.challenge_id,
        signer, target, ...binding, challenge.nonce,
      ]));
      return {
        challenge_id: challenge.challenge_id,
        payload: Buffer.concat([Buffer.from(challenge.nonce, 'base64'), sign(null, content, privateKey)]).toString('base64'),
      };
    },
  };
}

async function submitDevice(login, requestAt = request, signer) {
  assert.equal(login.device_status, 'PENDING_VERIFICATION');
  const token = login.access_token;
  await requestAt('/v1/conversations', { token, status: 403, errorCode: 'DEVICE_NOT_VERIFIED' });
  const challenge = await requestAt('/v1/auth/device-challenges', {
    method: 'POST', body: { purpose: 'REGISTER_DEVICE', device_id: login.device_id }, status: 201
  });
  return requestAt('/v1/devices/' + login.device_id + '/verification', {
    method: 'PUT',
    token,
    body: {
      public_identity: signer?.identity ?? randomBytes(32).toString('base64'),
      device_proof: signer ? signer.proof(challenge, 'REGISTER_DEVICE', login.device_id, login.device_id, signer.fingerprint) :
        { challenge_id: challenge.challenge_id, payload: challenge.nonce },
    },
  });
}

async function register(prefix, { origin = base, fixtureProfile = health.fixture_profile, signer } = {}) {
  const requestAt = (path, options) => request(path, { ...options, origin });
  const development = fixtureProfile === 'development';
  const phone = '+1999' + randomInt(100_000_000, 999_999_999);
  const username = prefix + suffix;
  const password = randomBytes(3).toString('hex');
  const previous = await requestAt('/v1/auth/sms-verifications', {
    method: 'POST', body: { phone_number: phone }, status: 202
  });
  assert.equal(previous.resend_after_seconds, development ? 0 : 60);
  let otp = previous;
  if (development) {
    otp = await requestAt('/v1/auth/sms-verifications', {
      method: 'POST', body: { phone_number: phone }, status: 202
    });
    assert.notEqual(otp.verification_id, previous.verification_id);
    await requestAt('/v1/auth/register', {
      method: 'POST',
      body: { verification_id: previous.verification_id, verification_code: smsCode, username, password },
      status: 400, errorCode: 'VERIFICATION_INVALID',
    });
    for (let i = 0; i < 6; i++) {
      await requestAt('/v1/auth/register', {
        method: 'POST',
        body: { verification_id: otp.verification_id, verification_code: smsCode === '999999' ? '000000' : '999999', username, password },
        status: 400, errorCode: 'VERIFICATION_INVALID',
      });
    }
  } else {
    await requestAt('/v1/auth/sms-verifications', {
      method: 'POST', body: { phone_number: phone }, status: 429, errorCode: 'RATE_LIMITED'
    });
  }
  await requestAt('/v1/auth/register', {
    method: 'POST',
    body: { verification_id: otp.verification_id, verification_code: smsCode, username, password: password.slice(1) },
    status: 400, errorCode: 'REQUEST_INVALID'
  });
  const profile = await requestAt('/v1/auth/register', {
    method: 'POST',
    body: { verification_id: otp.verification_id, verification_code: smsCode, username, password },
    status: 201
  });
  await requestAt('/v1/auth/login', {
    method: 'POST', body: { username_or_phone: username, password, device_name: prefix + ' test device' },
    status: 400, errorCode: 'REQUEST_INVALID'
  });
  await requestAt('/v1/auth/login', {
    method: 'POST', body: { username_or_phone: phone, password: password.slice(1), device_name: prefix + ' test device' },
    status: 400, errorCode: 'REQUEST_INVALID'
  });
  const login = await requestAt('/v1/auth/login', {
    method: 'POST', body: { username_or_phone: phone, password, device_name: prefix + ' test device' }
  });
  const activation = await submitDevice(login, requestAt, signer);
  assert.equal(activation.status, 'ACTIVE');
  return { phone, username, password, token: login.access_token, userId: profile.user_id, deviceId: login.device_id };
}

async function approveSecondary(primary) {
  const login = await request('/v1/auth/login', {
    method: 'POST',
    body: { username_or_phone: primary.phone, password: primary.password, device_name: 'secondary test device' }
  });
  const verification = await submitDevice(login);
  if (development) {
    assert.equal(verification.status, 'ACTIVE');
    return { token: login.access_token, deviceId: login.device_id };
  }
  assert.equal(verification.status, 'PENDING_VERIFICATION');
  const challenge = await request('/v1/auth/device-challenges', {
    method: 'POST', body: { purpose: 'APPROVE_DEVICE', device_id: login.device_id }, status: 201
  });
  const activation = await request('/v1/devices/' + login.device_id + '/verify', {
    method: 'POST',
    token: primary.token,
    body: {
      verification_id: verification.verification_id,
      approval_proof: { challenge_id: challenge.challenge_id, payload: challenge.nonce }
    }
  });
  assert.equal(activation.status, 'ACTIVE');
  return { token: login.access_token, deviceId: login.device_id };
}

async function retryUsingWebSocket(token, message) {
  const frame = await socketCommand(token, {
    messageSend: {
      clientMessageId: message.client_message_id,
      conversationId: message.conversation_id,
      encryptionMode: message.encryption_mode,
      protocolVersion: message.protocol_version,
      attachmentIds: message.attachment_ids,
      ...(message.encryption_mode === 'CLOUD' ? { cloudContent: message.cloud_content } : { direct: {
        deviceSetVersion: message.device_set_version,
        envelopes: message.envelopes.map(e => ({ recipientDeviceId: e.recipient_device_id, ciphertext: e.ciphertext })),
      } }),
    },
  });
  return frame.messageAck;
}

async function socketCommand(token, command) {
  const schema = await protobuf.load(fileURLToPath(new URL('../../contracts/protobuf/blackhole/im/v1/ws.proto', import.meta.url)));
  const clientFrame = schema.lookupType('blackhole.im.v1.ClientFrame');
  const serverFrame = schema.lookupType('blackhole.im.v1.ServerFrame');
  const url = new URL('/v1/ws', base);
  url.protocol = 'ws:';

  return new Promise((resolve, reject) => {
    const client = new WebSocket(url);
    client.binaryType = 'arraybuffer';
    const timer = setTimeout(() => finish(new Error('Timed out waiting for a WebSocket command response.')), 10000);
    let finished = false;
    const finish = (error, ack) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      client.close();
      if (error) reject(error);
      else resolve(ack);
    };
    function send(frame) {
      client.send(clientFrame.encode(clientFrame.fromObject({ version: 1, ...frame })).finish());
    }
    client.addEventListener('open', () => send({
      requestId: 'smoke_auth', connectionAuth: { accessToken: token }
    }));
    client.addEventListener('message', ({ data }) => {
      try {
        const frame = serverFrame.decode(new Uint8Array(data));
        if (frame.error) {
          finish(new Error('WebSocket error ' + frame.error.code));
        } else if (frame.connectionAuthenticated) {
          send({ requestId: 'smoke_command', ...command });
        } else if (frame.requestId === 'smoke_command') {
          finish(undefined, frame);
        }
      } catch (error) {
        finish(error);
      }
    });
    client.addEventListener('error', () => finish(new Error('Unable to connect the WebSocket.')));
    client.addEventListener('close', ({ code }) => finish(new Error('WebSocket closed with code ' + code)));
  });
}

async function checkFixture(origin, expectedApp, variable) {
  assert.ok(expectedApp, 'Set ' + variable + ' to the dedicated fixture application ID.');
  const ordinaryApps = ['local', localSettings.IM_APP_ID, process.env.IM_APP_ID];
  assert.ok(!ordinaryApps.includes(expectedApp), 'Smoke tests require a separate application from the everyday node.');
  const health = await request('/healthz', { origin });
  assert.equal(health?.fixture_mode, true, 'The API must explicitly report fixture mode.');
  assert.ok(['development', 'strict'].includes(health.fixture_profile), 'Use an up-to-date fixture server.');
  assert.equal(health.app_id, expectedApp, 'Fixture health must match the requested test application.');
  return health;
}
const health = await checkFixture(base, process.env.IM_TEST_APP_ID, 'IM_TEST_APP_ID');
const otherHealth = secondBase
  ? await checkFixture(secondBase, process.env.IM_TEST_SECOND_APP_ID, 'IM_TEST_SECOND_APP_ID') : null;
if (otherHealth) assert.notEqual(otherHealth.app_id, health.app_id, 'Use different application IDs for the two services.');
const development = health.fixture_profile === 'development';

const signer = deviceSigner();
const signedAccount = await register('signed', { signer });
const challengeFor = (purpose, device) => request('/v1/auth/device-challenges', {
  method: 'POST', body: { purpose, device_id: device }, status: 201,
});
const signedLogin = {
  username_or_phone: signedAccount.phone, password: signedAccount.password,
  device_id: signedAccount.deviceId, device_name: 'Signed fixture',
};
const loginChallenge = await challengeFor('LOGIN', signedAccount.deviceId);
assert.equal(loginChallenge.app_id, health.app_id);
const relogin = (proof, status = 200) => request('/v1/auth/login', {
  method: 'POST', body: { ...signedLogin, device_proof: proof },
  status, errorCode: status === 400 ? 'VERIFICATION_INVALID' : undefined,
});
await relogin({ challenge_id: loginChallenge.challenge_id, payload: loginChallenge.nonce }, 400);
await relogin(signer.proof({ ...loginChallenge, app_id: 'other' }, 'LOGIN', signedAccount.deviceId, signedAccount.deviceId), 400);
const loginProof = signer.proof(loginChallenge, 'LOGIN', signedAccount.deviceId, signedAccount.deviceId);
const signedSession = await relogin(loginProof);
await relogin(loginProof, 400);
const refreshChallenge = await challengeFor('REFRESH', signedAccount.deviceId);
const refreshed = await request('/v1/auth/refresh', {
  method: 'POST', body: {
    refresh_token: signedSession.refresh_token,
    device_proof: signer.proof(refreshChallenge, 'REFRESH', signedAccount.deviceId, signedAccount.deviceId),
  },
});
assert.equal(refreshed.device_id, signedAccount.deviceId);
if (!development) {
  const pending = await request('/v1/auth/login', {
    method: 'POST', body: { ...signedLogin, device_id: undefined },
  });
  const newSigner = deviceSigner();
  const enrollment = await submitDevice(pending, request, newSigner);
  assert.equal(enrollment.status, 'PENDING_VERIFICATION');
  const approval = await challengeFor('APPROVE_DEVICE', pending.device_id);
  const approve = (fingerprint, status = 200) => request('/v1/devices/' + pending.device_id + '/verify', {
    method: 'POST', token: signedAccount.token, status,
    errorCode: status === 400 ? 'VERIFICATION_INVALID' : undefined,
    body: { verification_id: enrollment.verification_id, approval_proof: signer.proof(
      approval, 'APPROVE_DEVICE', signedAccount.deviceId, pending.device_id, enrollment.verification_id, fingerprint,
    ) },
  });
  await approve(signer.fingerprint, 400);
  assert.equal((await approve(newSigner.fingerprint)).status, 'ACTIVE');
}
console.log('Passed: signed device enrollment, login, refresh, replay rejection and strict approval binding.');

const sender = await register('sender');
const recipient = await register('receiver');
const senderProfile = '/v1/users/' + sender.userId + '/profile';
const profilePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXsQAAAAASUVORK5CYII=';
const profilePatch = { display_name: '沈桥', bio: '合成资料测试', avatar_png: profilePng };
await request('/v1/users/me', { status: 401 });
const originalProfile = await request('/v1/users/me', { token: sender.token });
assert.equal(originalProfile.avatar_png, null);
const updateProfile = (body, status = 200) =>
  request('/v1/users/me', { method: 'PATCH', token: sender.token, body, status });
await updateProfile({ avatar_png: 'invalid' }, 400);
await updateProfile({ bio: 'a'.repeat(161) }, 400);
await updateProfile({ user_id: recipient.userId }, 400);
const updatedProfile = await updateProfile(profilePatch);
assert.deepEqual(updatedProfile, { ...originalProfile, ...profilePatch });
assert.deepEqual(await request(senderProfile, { token: recipient.token }), updatedProfile);
assert.deepEqual(await updateProfile({ avatar_png: '', bio: '' }), {
  ...updatedProfile, avatar_png: null, bio: '',
});
const secondDevice = await approveSecondary(recipient);
const recipientDevices = [
  recipient, secondDevice, ...await Promise.all(Array.from({ length: 3 }, () => approveSecondary(recipient))),
];
assert.equal(new Set(recipientDevices.map(device => device.deviceId)).size, 5);
const canceledInvitation = await request('/v1/friend-requests', {
  method: 'POST', token: sender.token, body: { target_user_id: recipient.userId }, status: 201,
});
const outgoing = await request('/v1/friend-requests?direction=OUTBOUND&state=PENDING', { token: sender.token });
assert.equal(outgoing.items.find(item => item.request_id === canceledInvitation.request_id)?.target_username, recipient.username);
const cancelPath = '/v1/friend-requests/' + canceledInvitation.request_id + '/decision';
const cancellation = { method: 'POST', body: { decision: 'CANCEL' } };
await request(cancelPath, { ...cancellation, token: recipient.token, status: 403, errorCode: 'FORBIDDEN' });
assert.equal((await request(cancelPath, { ...cancellation, token: sender.token })).state, 'CANCELED');
const invitation = await request('/v1/friend-requests', {
  method: 'POST', token: sender.token, body: { target_user_id: recipient.userId }, status: 201
});
const inbox = await request('/v1/friend-requests?direction=INBOUND&state=PENDING', { token: recipient.token });
const received = inbox.items.find(item => item.request_id === invitation.request_id);
assert.equal(received?.sender_username, sender.username);
assert.equal(received?.sender_id, sender.userId);
await request('/v1/friend-requests/' + invitation.request_id + '/decision', {
  method: 'POST', token: recipient.token, body: { decision: 'ACCEPT' }
});
const group = await request('/v1/groups', {
  method: 'POST', token: sender.token, status: 201, body: { name: 'Fixture group' },
});
assert.equal(group.crypto_state, 'REKEY_PENDING');
assert.equal(group.membership_version, '0');
const groupPath = '/v1/groups/' + group.group_id;
const membersPath = groupPath + '/members';
const ownerGroup = await request(groupPath, { token: sender.token });
assert.equal(ownerGroup.role, 'OWNER');
assert.equal(ownerGroup.self_user_id, sender.userId);
assert.deepEqual((await request(membersPath, { token: sender.token })).items,
  [{ user_id: sender.userId, role: 'OWNER', username: sender.username }]);
assert.ok((await request('/v1/conversations', { token: sender.token })).items
  .some(item => item.conversation_id === group.conversation_id && item.group_id === group.group_id &&
    item.type === 'GROUP' && item.group_name === 'Fixture group'));
await request(groupPath, { token: recipient.token, status: 404 });
await request(membersPath + '/' + sender.userId, { method: 'DELETE', token: sender.token, status: 409 });
const groupInvitation = await request(membersPath, {
  method: 'POST', token: sender.token, status: 201, body: { user_id: recipient.userId },
});
assert.equal(groupInvitation.group_name, 'Fixture group');
assert.deepEqual(await request(membersPath, {
  method: 'POST', token: sender.token, body: { user_id: recipient.userId },
}), groupInvitation);
assert.ok((await request('/v1/group-invites?state=PENDING', { token: recipient.token })).items
  .some(invite => invite.invite_id === groupInvitation.invite_id));
const groupDecisionPath = '/v1/group-invites/' + groupInvitation.invite_id + '/decision';
await request(groupDecisionPath, { method: 'POST', token: sender.token, body: { decision: 'ACCEPT' }, status: 404 });
const acceptedGroup = await request(groupDecisionPath, { method: 'POST', token: recipient.token, body: { decision: 'ACCEPT' } });
assert.equal(acceptedGroup.state, 'ACCEPTED');
assert.deepEqual(await request(groupDecisionPath, {
  method: 'POST', token: recipient.token, body: { decision: 'ACCEPT' },
}), acceptedGroup);
await request(groupPath, { token: recipient.token, status: 404 });
assert.equal((await request(groupPath, { token: sender.token })).member_count, 1);
assert.ok(!(await request('/v1/conversations', { token: recipient.token })).items
  .some(item => item.conversation_id === group.conversation_id));
assert.ok((await request('/v1/sync/snapshot', { token: recipient.token })).items
  .some(item => item.type === 'GROUP_INVITE' && item.data.invite_id === groupInvitation.invite_id && item.data.state === 'ACCEPTED'));

const opened = await request('/v1/conversations', {
  method: 'POST', token: sender.token, body: { type: 'DIRECT', peer_user_id: recipient.userId, encryption_mode: 'E2EE' }, status: 201
});
const snapshot = await request('/v1/sync/snapshot', { token: recipient.token });
const bundle = await request('/v1/keys/bundles/claim', {
  method: 'POST', token: sender.token, body: { conversation_id: opened.conversation_id, claim_id: randomUUID() }
});
const message = {
  client_message_id: randomUUID(),
  conversation_id: opened.conversation_id,
  encryption_mode: 'E2EE',
  protocol_version: 1,
  device_set_version: bundle.device_set_version,
  envelopes: recipientDevices.map(({ deviceId }) => ({ recipient_device_id: deviceId, ciphertext: 'AAEC' })),
};
const sent = await request('/v1/messages', { method: 'POST', token: sender.token, body: message, status: 201 });
const replay = await request('/v1/messages', { method: 'POST', token: sender.token, body: message });
assert.deepEqual(replay, sent);
if (viaSocket) {
  const ack = await retryUsingWebSocket(sender.token, message);
  assert.equal(ack.messageId, sent.message_id);
  assert.equal(ack.seq.toString(), sent.seq);
}
await request('/v1/messages', {
  method: 'POST',
  token: sender.token,
  body: { ...message, envelopes: [{ recipient_device_id: recipient.deviceId, ciphertext: 'AQID' }] },
  status: 409,
  errorCode: 'IDEMPOTENCY_CONFLICT'
});
const history = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: recipient.token });
assert.equal(history.items.filter(item => item.message_id === sent.message_id).length, 1);
assert.equal(history.items[0].envelope.ciphertext, 'AAEC');
const sync = await request('/v1/sync?cursor=' + encodeURIComponent(snapshot.sync_cursor), { token: recipient.token });
assert.equal(sync.items.filter(event => event.event === 'message.receive' && event.data.message_id === sent.message_id).length, 1);
for (const device of recipientDevices.slice(1)) {
  const deviceHistory = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: device.token });
  assert.equal(deviceHistory.items[0].envelope.recipient_device_id, device.deviceId);
  assert.equal(deviceHistory.items[0].receipt_pending, true);
}
if (viaSocket) {
  const senderSnapshot = await request('/v1/sync/snapshot', { token: sender.token });
  for (const device of [...recipientDevices, secondDevice]) {
    const response = await socketCommand(device.token, { messageDelivered: { messageId: sent.message_id } });
    assert.ok(response.commandOk);
  }
  const senderHistory = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: sender.token });
  assert.equal(senderHistory.items[0].is_own, true);
  assert.ok(senderHistory.items[0].delivered_at);
  const receiverHistory = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: recipient.token });
  assert.equal(receiverHistory.items[0].is_own, false);
  assert.equal(receiverHistory.items[0].receipt_pending, false);
  assert.equal(receiverHistory.items[0].delivered_at, undefined);
  const senderEvents = await request('/v1/sync?cursor=' + encodeURIComponent(senderSnapshot.sync_cursor), { token: sender.token });
  assert.equal(senderEvents.items.filter(event => event.event === 'message.delivered' &&
    event.data.message_id === sent.message_id).length, 1);
}
await request('/v1/conversations/' + opened.conversation_id + '/read-cursor', {
  method: 'PUT', token: secondDevice.token, body: { read_through_seq: sent.seq }
});
const conversations = await request('/v1/conversations', { token: recipient.token });
assert.equal(conversations.items.find(item => item.conversation_id === opened.conversation_id).read_through_seq, sent.seq);
const readHistory = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: sender.token });
assert.equal(readHistory.items[0].read_by_peer, true);

const attachment = randomBytes(64);
const upload = await request('/v1/media/uploads', { method: 'POST', token: sender.token, status: 201, body: {
  conversation_id: opened.conversation_id, ciphertext_size: attachment.length,
  ciphertext_sha256: createHash('sha256').update(attachment).digest('hex'),
} });
const transfer = body => fetch(upload.upload_url, {
  method: 'PUT', body, headers: upload.required_headers, signal: AbortSignal.timeout(5000),
});
const invalidUpload = await transfer(Buffer.alloc(attachment.length));
assert.equal(invalidUpload.status, 400);
await invalidUpload.arrayBuffer();
const transferred = await transfer(attachment);
assert.equal(transferred.status, 200);
const version = transferred.headers.get('x-amz-version-id');
assert.ok(version);
const complete = '/v1/media/uploads/' + upload.attachment_id + '/complete';
await request(complete, { method: 'POST', token: sender.token, status: 409,
  body: { object_version_id: 'invalid-version' } });
if (version === upload.attachment_id) {
  await request(complete, { method: 'POST', token: sender.token, body: { object_version_id: version } });
} else {
  const again = await transfer(attachment);
  assert.equal(again.status, 200);
  const secondVersion = again.headers.get('x-amz-version-id');
  assert.ok(secondVersion && secondVersion !== version);
  await again.arrayBuffer();
  const versions = [version, secondVersion];
  const responses = await Promise.all(versions.map(object_version_id => fetch(new URL(complete, base), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + sender.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ object_version_id }),
    signal: AbortSignal.timeout(5000),
  })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  await Promise.all(responses.map(response => response.arrayBuffer()));
  const chosen = responses.findIndex(response => response.status === 200);
  await request(complete, { method: 'POST', token: sender.token, body: { object_version_id: versions[chosen] } });
  await request(complete, { method: 'POST', token: sender.token, status: 409, body: { object_version_id: versions[1 - chosen] } });
}
const download = '/v1/media/attachments/' + upload.attachment_id + '/download';
await request(download, { token: recipient.token, status: 404 });
const withAttachment = {
  ...message, client_message_id: randomUUID(), attachment_ids: [upload.attachment_id],
  envelopes: [...message.envelopes, { recipient_device_id: sender.deviceId, ciphertext: 'AAEC' }],
};
const mediaAck = await request('/v1/messages', { method: 'POST', token: sender.token, body: withAttachment, status: 201 });
assert.deepEqual(await request('/v1/messages', { method: 'POST', token: sender.token, body: withAttachment }), mediaAck);
if (viaSocket) assert.equal((await retryUsingWebSocket(sender.token, withAttachment)).messageId, mediaAck.message_id);
const mediaHistory = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: recipient.token });
assert.deepEqual(mediaHistory.items.find(row => row.message_id === mediaAck.message_id).attachment_ids, [upload.attachment_id]);
const downloaded = await request(download, { token: recipient.token });
if (secondBase) {
  const other = await register('isolated', { origin: secondBase, fixtureProfile: otherHealth.fixture_profile });
  const scope = { origin: secondBase, token: other.token };
  await request('/v1/conversations', { origin: secondBase, token: recipient.token, status: 401 });
  await request('/v1/conversations', { token: other.token, status: 401 });
  await request('/v1/conversations/' + opened.conversation_id + '/messages', { ...scope, status: 404 });
  await request('/v1/messages', { ...scope, method: 'POST', body: message, status: 404 });
  await request(download, { ...scope, status: 404 });
  await request('/v1/sync?cursor=' + encodeURIComponent(snapshot.sync_cursor), {
    ...scope, status: 410, errorCode: 'CURSOR_EXPIRED',
  });
  const paged = await request('/v1/sync/snapshot?limit=1', { token: recipient.token });
  assert.ok(paged.next_page_token);
  await request('/v1/sync/snapshot?page_token=' + encodeURIComponent(paged.next_page_token), {
    ...scope, status: 410, errorCode: 'SNAPSHOT_EXPIRED',
  });
  console.log('Passed: cross-application token, history, send, attachment, cursor and snapshot isolation.');
}
const blob = await fetch(downloaded.download_url, { signal: AbortSignal.timeout(5000) });
assert.equal(blob.status, 200);
assert.deepEqual(Buffer.from(await blob.arrayBuffer()), attachment);
await request('/v1/messages/' + mediaAck.message_id + '/recall', { method: 'POST', token: sender.token });
await request(download, { token: recipient.token, status: 404 });
const staleDownload = await fetch(downloaded.download_url, { signal: AbortSignal.timeout(5000) });
assert.equal(staleDownload.status, 404);
await staleDownload.arrayBuffer();

const desktopFor = async user => {
  const client = new desktop.DesktopApi({
    url: base.origin, fixtures: true, deviceStore: { get: async () => user.deviceId },
  });
  const login = await client.login({ phone: user.phone, password: user.password });
  assert.equal(login.device_id, user.deviceId);
  return client;
};
const directory = await mkdtemp(join(tmpdir(), 'black-hole-attachment-smoke-'));
const imagePath = join(directory, 'source.png');
const videoPath = join(directory, 'clip.mp4');
const savedPath = join(directory, 'saved.png');
const limitPath = join(directory, 'limit.bin');
const limitDownloadPath = join(directory, 'received.bin');
try {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXsQAAAAASUVORK5CYII=', 'base64');
  await writeFile(imagePath, png);
  const desktopSender = await desktopFor(sender);
  const desktopReceiver = await desktopFor(recipient);
  const uploadProgress = [];
  const imageAck = await desktopSender.sendAttachment(opened.conversation_id, imagePath, event => uploadProgress.push(event));
  assert.ok(uploadProgress.some(event => event.kind === 'image' && event.percent === 100));
  const { items } = await desktopReceiver.history({ conversationId: opened.conversation_id });
  const image = items.find(row => row.message_id === imageAck.message_id).fixture_attachment;
  assert.equal(image.name, 'source.png');
  assert.equal(image.preview, true);
  const downloadProgress = [];
  const preview = await desktopReceiver.previewAttachment(image.id, event => downloadProgress.push(event));
  assert.ok(downloadProgress.some(event => event.kind === 'image' && event.percent === 100));
  assert.equal(preview.type, 'image/png');
  assert.deepEqual(preview.bytes, png);
  await desktopReceiver.saveAttachment(image.id, savedPath);
  assert.deepEqual(await readFile(savedPath), png);
  const videoBytes = randomBytes(2 * 512 * 1024 + 39);
  await writeFile(videoPath, videoBytes);
  const videoAck = await desktopSender.sendAttachment(opened.conversation_id, videoPath);
  const videoHistory = await desktopReceiver.history({ conversationId: opened.conversation_id });
  const video = videoHistory.items.find(row => row.message_id === videoAck.message_id).fixture_attachment;
  assert.equal(video.streaming, true);
  const start = 512 * 1024 - 11;
  const end = 512 * 1024 + 13;
  const streamed = [];
  for await (const chunk of desktopReceiver.videoBytes(video.id, start, end, AbortSignal.timeout(5000))) streamed.push(chunk);
  assert.equal(streamed.length, 2);
  assert.deepEqual(Buffer.concat(streamed), videoBytes.subarray(start, end + 1));
  const { download_url: mediaUrl } = await request('/v1/media/attachments/' + video.id + '/download', { token: recipient.token });
  const tail = await fetch(mediaUrl, { headers: { Range: 'bytes=-8' } });
  assert.equal(tail.status, 206);
  assert.equal((await tail.arrayBuffer()).byteLength, 8);
  const invalidRange = await fetch(mediaUrl, { headers: { Range: 'bytes=999999999-' } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get('content-range'), `bytes */${videoBytes.length + 3 * 16}`);
  const senderAfterRestart = await desktopFor(sender);
  const own = await senderAfterRestart.history({ conversationId: opened.conversation_id });
  assert.equal(own.items.find(row => row.message_id === imageAck.message_id).fixture_attachment?.name, 'source.png');
  if (process.env.IM_TEST_ATTACHMENT_LIMIT === '1') {
    const limit = 100_000_000;
    await writeFile(limitPath, '');
    await truncate(limitPath, limit + 1);
    await assert.rejects(desktopSender.sendAttachment(opened.conversation_id, limitPath), { code: 'PAYLOAD_TOO_LARGE' });
    await truncate(limitPath, limit);
    const limitAck = await desktopSender.sendAttachment(opened.conversation_id, limitPath);
    const page = await desktopReceiver.history({ conversationId: opened.conversation_id });
    const file = page.items.find(row => row.message_id === limitAck.message_id)?.fixture_attachment;
    assert.equal(file?.size, limit);
    await desktopReceiver.saveAttachment(file.id, limitDownloadPath);
    const bytes = await readFile(limitDownloadPath);
    assert.equal(bytes.length, limit);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),
      createHash('sha256').update(await readFile(limitPath)).digest('hex'));
    console.log('Passed: 100 MB attachment round trip and 100 MB + 1 byte rejection.');
  }
} finally {
  for (const filename of [imagePath, videoPath, savedPath, limitPath, limitDownloadPath]) {
    await unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await rmdir(directory);
}

const [recipientSnapshot, senderSnapshot] = await Promise.all([
  request('/v1/sync/snapshot', { token: secondDevice.token }),
  request('/v1/sync/snapshot', { token: sender.token }),
]);
const cloud = await request('/v1/conversations', {
  method: 'POST', token: sender.token, body: { type: 'DIRECT', peer_user_id: recipient.userId }, status: 201,
});
assert.equal(cloud.encryption_mode, 'CLOUD');
assert.notEqual(cloud.conversation_id, opened.conversation_id);
assert.deepEqual(await request('/v1/conversations', {
  method: 'POST', token: recipient.token, body: { type: 'DIRECT', peer_user_id: sender.userId },
}), cloud);
const cloudSnapshot = await request('/v1/sync/snapshot', { token: recipient.token });
const cloudMessage = {
  client_message_id: randomUUID(), conversation_id: cloud.conversation_id,
  encryption_mode: 'CLOUD', protocol_version: 1, cloud_content: 'synthetic cloud history',
};
await request('/v1/messages', { method: 'POST', token: sender.token, status: 409,
  body: { ...cloudMessage, conversation_id: opened.conversation_id } });
const cloudAck = await request('/v1/messages', { method: 'POST', token: sender.token, body: cloudMessage, status: 201 });
if (viaSocket) assert.equal((await retryUsingWebSocket(sender.token, cloudMessage)).messageId, cloudAck.message_id);
await request('/v1/messages', { method: 'POST', token: sender.token, status: 409, errorCode: 'IDEMPOTENCY_CONFLICT',
  body: { ...cloudMessage, cloud_content: 'changed' } });
const cloudEvents = await request('/v1/sync?cursor=' + encodeURIComponent(cloudSnapshot.sync_cursor), { token: recipient.token });
assert.equal(cloudEvents.items.find(row => row.event === 'message.receive' && row.data.message_id === cloudAck.message_id)?.data.cloud_content,
  cloudMessage.cloud_content);
const laterDevice = await approveSecondary(recipient);
const cloudHistoryPath = '/v1/conversations/' + cloud.conversation_id + '/messages';
for (const token of [sender.token, laterDevice.token]) {
  const row = (await request(cloudHistoryPath, { token })).items[0];
  assert.equal(row.cloud_content, cloudMessage.cloud_content);
  assert.equal(row.content_state, 'AVAILABLE');
  assert.equal(row.envelope, undefined);
}
const olderSecret = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: laterDevice.token });
assert.equal(olderSecret.items.find(row => row.message_id === sent.message_id)?.content_state, 'KEY_UNAVAILABLE');
await request(cloudHistoryPath, { token: signedAccount.token, status: 404 });
await request('/v1/messages/' + cloudAck.message_id + '/recall', { method: 'POST', token: sender.token });
const cloudRecalled = (await request(cloudHistoryPath, { token: laterDevice.token })).items[0];
assert.equal(cloudRecalled.content_state, 'RECALLED');
assert.equal(cloudRecalled.cloud_content, undefined);
const cloudDirectory = await mkdtemp(join(tmpdir(), 'black-hole-cloud-smoke-'));
const cloudFile = join(cloudDirectory, 'cloud.txt');
const cloudDownload = join(cloudDirectory, 'received.txt');
try {
  const fileContent = Buffer.from('synthetic cloud attachment');
  await writeFile(cloudFile, fileContent);
  const desktopSender = await desktopFor(sender);
  const fileAck = await desktopSender.sendAttachment(cloud.conversation_id, cloudFile, undefined, undefined, 'CLOUD');
  const newestDevice = await approveSecondary(recipient);
  const desktopReceiver = await desktopFor({ ...recipient, ...newestDevice });
  const page = await desktopReceiver.history({ conversationId: cloud.conversation_id });
  const attachment = page.items.find(row => row.message_id === fileAck.message_id)?.fixture_attachment;
  assert.equal(attachment?.name, 'cloud.txt');
  await desktopReceiver.saveAttachment(attachment.id, cloudDownload);
  assert.deepEqual(await readFile(cloudDownload), fileContent);
  const wav = Buffer.alloc(44 + 16000 * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  const voiceAck = await desktopSender.sendAttachment(cloud.conversation_id, '语音.wav', undefined, undefined,
    'CLOUD', undefined, undefined, undefined, { bytes: wav, duration: 1000 });
  const voiceHistory = await desktopReceiver.history({ conversationId: cloud.conversation_id });
  const voice = voiceHistory.items.find(row => row.message_id === voiceAck.message_id)?.fixture_attachment;
  assert.equal(voice?.voiceDuration, 1000);
  assert.equal(voice?.type, 'audio/wav');
  assert.deepEqual((await desktopReceiver.previewAttachment(voice.id)).bytes, wav);
} finally {
  for (const filename of [cloudFile, cloudDownload]) {
    await unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await rmdir(cloudDirectory);
}
console.log('Passed: default cloud history on a newly authorized device, separate E2EE history, and recalled cloud content.');

if (process.env.IM_TEST_CALLS === '1') {
  const requestId = randomUUID();
  const values = { client_request_id: requestId, media_mode: 'VIDEO' };
  const path = '/v1/conversations/' + cloud.conversation_id + '/calls';
  const active = token => request('/v1/calls/active', { token });
  assert.deepEqual(await active(sender.token), { enabled: true, call: null });
  await request('/v1/conversations/' + opened.conversation_id + '/calls', {
    method: 'POST', token: sender.token, status: 404, body: values,
  });
  const invitation = await request(path, { method: 'POST', token: sender.token, body: values });
  assert.equal(invitation.state, 'RINGING');
  assert.equal((await request(path, { method: 'POST', token: sender.token, body: values })).id, invitation.id);
  assert.equal((await active(recipient.token)).call.direction, 'INCOMING');
  assert.equal((await active(laterDevice.token)).call.id, invitation.id);
  const callPath = '/v1/calls/' + invitation.id;
  const answer = token => fetch(new URL(callPath + '/actions', base), {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ client_request_id: randomUUID(), action: 'ACCEPT' }),
  });
  const attempts = await Promise.all([recipient.token, laterDevice.token].map(answer));
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
  const denied = await attempts.find(response => response.status === 409).json();
  assert.equal(denied.error.code, 'CALL_ALREADY_ANSWERED');
  const rejected = attempts[0].status === 409 ? recipient.token : laterDevice.token;
  await request(callPath + '/media-token', { method: 'POST', token: rejected, status: 404 });
  await request(callPath + '/actions', { method: 'POST', token: sender.token,
    body: { client_request_id: randomUUID(), action: 'END' } });
  assert.equal((await active(sender.token)).call, null);
  const history = await request('/v1/calls', { token: recipient.token });
  assert.ok(history.items.some(item => item.id === invitation.id && item.end_reason === 'HUNG_UP'));
  console.log('Passed: call idempotency, private conversation policy, multi-device pickup and call history.');
}

{
  const create = (type, name) => request('/v1/groups', { method: 'POST', token: sender.token, status: 201,
    body: { type, name, description: '', encryption_mode: 'CLOUD' } });
  const room = await create('GROUP', 'Cloud group ' + suffix);
  const channel = await create('CHANNEL', 'Channel ' + suffix);
  const groupApi = '/v1/groups/' + room.group_id;
  const channelApi = '/v1/groups/' + channel.group_id;
  const history = conversationId => '/v1/conversations/' + conversationId + '/messages';
  const send = (token, conversation, content, extra = {}, status = 201) => request('/v1/messages', { method: 'POST', token, status,
    body: { conversation_id: conversation, client_message_id: randomUUID(), encryption_mode: 'CLOUD', protocol_version: 1, cloud_content: content, ...extra } });
  await send(sender.token, room.conversation_id, 'Before joining');
  await request(groupApi + '/settings', { method: 'PATCH', token: sender.token, status: 204, body: { join_approval: true } });
  const link = await request(groupApi + '/links', { method: 'POST', token: sender.token, status: 201, body: { hours: 24 } });
  const linkPath = '/v1/room-links/' + link.token;
  assert.equal((await request(linkPath, { token: recipient.token })).join_approval, true);
  assert.equal((await request(linkPath + '/join', { method: 'POST', token: recipient.token })).pending, true);
  await request(history(room.conversation_id), { token: recipient.token, status: 404 });
  const pending = await request(groupApi + '/requests', { token: sender.token });
  assert.equal(pending.items[0].user_id, recipient.userId);
  await request(groupApi + '/requests/' + recipient.userId + '/decision', { method: 'POST', token: sender.token, status: 204, body: { decision: 'ACCEPT' } });
  await request(groupApi + '/links', { method: 'DELETE', token: sender.token, status: 204 });
  await request(linkPath, { token: recipient.token, status: 404 });
  assert.deepEqual((await request(history(room.conversation_id), { token: recipient.token })).items, []);
  const topic = await request(groupApi + '/topics', { method: 'POST', token: sender.token, status: 201, body: { name: 'Releases' } });
  const topicMessage = await send(recipient.token, room.conversation_id, 'Topic message', { topic_id: topic.topic_id });
  await send(sender.token, room.conversation_id, 'Group reply', { topic_id: topic.topic_id, reply_message_id: topicMessage.message_id });
  const topicHistory = await request(history(room.conversation_id) + '?topic_id=' + topic.topic_id, { token: recipient.token });
  assert.deepEqual(topicHistory.items.map(item => item.cloud_content), ['Group reply', 'Topic message']);
  const sameRoomOnAnotherDevice = await request(history(room.conversation_id), { token: laterDevice.token });
  assert.deepEqual(sameRoomOnAnotherDevice.items.map(item => item.cloud_content), ['Group reply', 'Topic message']);
  await request(groupApi + '/settings', { method: 'PATCH', token: sender.token, status: 204, body: { slow_seconds: 60 } });
  await send(recipient.token, room.conversation_id, 'Slow mode blocked', {}, 429);
  await request(groupApi + '/settings', { method: 'PATCH', token: sender.token, status: 204, body: { slow_seconds: 0 } });

  const post = await send(sender.token, channel.conversation_id, 'An announcement');
  const publicName = 'news_' + suffix;
  await request(channelApi + '/settings', { method: 'PATCH', token: sender.token, status: 204,
    body: { public_name: publicName, discussion_group_id: room.group_id } });
  const found = await request('/v1/room-directory?q=' + publicName, { token: recipient.token });
  assert.equal(found.items[0].group_id, channel.group_id);
  await request(channelApi + '/join', { method: 'POST', token: recipient.token });
  const postHistory = await request(history(channel.conversation_id), { token: recipient.token });
  assert.equal(postHistory.items[0].cloud_content, 'An announcement');
  assert.equal(postHistory.items[0].sender_user_id, channel.group_id);
  assert.deepEqual((await request(channelApi + '/members', { token: recipient.token })).items, []);
  await send(recipient.token, channel.conversation_id, 'Forbidden post', {}, 403);
  const attachDenied = { conversation_id: channel.conversation_id, ciphertext_size: 8, ciphertext_sha256: '0'.repeat(64) };
  await request('/v1/media/uploads', { method: 'POST', token: recipient.token, status: 403, body: attachDenied });
  const rolePath = channelApi + '/members/' + recipient.userId + '/role';
  await request(rolePath, { method: 'PUT', token: sender.token, body: { role: 'ADMIN' } });
  await send(recipient.token, channel.conversation_id, 'Authorized administrator post');
  await request(rolePath, { method: 'PUT', token: sender.token, body: { role: 'MEMBER' } });
  await send(recipient.token, channel.conversation_id, 'Forbidden after demotion', {}, 403);
  await request('/v1/messages/' + post.message_id + '/post', { method: 'PATCH', token: sender.token, body: { content: 'Edited announcement' } });
  await request(channelApi + '/pin', { method: 'PUT', token: sender.token, status: 204, body: { message_id: post.message_id } });
  assert.equal((await request(channelApi, { token: recipient.token })).pinned_message_id, post.message_id);
  const discussion = await request('/v1/messages/' + post.message_id + '/discussion', { token: recipient.token });
  assert.equal(discussion.conversation_id, room.conversation_id);
  const comment = await send(recipient.token, room.conversation_id, 'A comment', { reply_message_id: post.message_id });
  const thread = await request(history(room.conversation_id) + '?reply_to=' + post.message_id, { token: recipient.token });
  assert.deepEqual(thread.items.map(item => item.message_id), [comment.message_id]);
  assert.ok((await request(history(room.conversation_id), { token: sender.token })).items.some(item => item.message_id === comment.message_id));
  await checkMediaAlbums({ request, sender, recipient, room, channel, direct: cloud.conversation_id, desktopFor });
  await request(groupApi + '/members/' + recipient.userId, { method: 'DELETE', token: sender.token, status: 204 });
  await request(history(room.conversation_id), { token: recipient.token, status: 404 });
  await request('/v1/messages/' + post.message_id + '/discussion', { token: recipient.token, status: 404 });
  console.log('Passed: cloud group membership and history, topics, public channel publishing, moderation, and linked comments.');
}

const settingsPath = '/v1/conversations/' + opened.conversation_id + '/settings';
assert.deepEqual(await request(settingsPath, { method: 'PATCH', token: recipient.token,
  body: { pinned: true, muted: true } }), { pinned: true, muted: true });
assert.deepEqual(await request(settingsPath, { method: 'PATCH', token: recipient.token,
  body: { muted: false } }), { pinned: true, muted: false });
const reportBody = { target_type: 'MESSAGE', target_id: sent.message_id, reason: 'synthetic report' };
await request('/v1/reports', { method: 'POST', token: recipient.token, body: { ...reportBody, evidence_text: 'synthetic' },
  status: 400, errorCode: 'REQUEST_INVALID' });
const report = await request('/v1/reports', { method: 'POST', token: recipient.token, status: 201,
  body: { ...reportBody, evidence_text: 'synthetic', consent: true } });
assert.deepEqual(Object.keys(report).sort(), ['report_id', 'status']);
const reportPath = '/v1/reports/' + report.report_id;
assert.deepEqual(Object.keys(await request(reportPath, { token: secondDevice.token })).sort(), ['report_id', 'status', 'updated_at']);
await request(reportPath, { token: sender.token, status: 404, errorCode: 'RESOURCE_NOT_FOUND' });
await request('/v1/messages/' + sent.message_id + '/view', {
  method: 'DELETE', token: recipient.token, status: 204
});
const historyPath = '/v1/conversations/' + opened.conversation_id + '/messages';
assert.ok(!(await request(historyPath, { token: secondDevice.token })).items.some(row => row.message_id === sent.message_id));
assert.ok((await request(historyPath, { token: sender.token })).items.some(row => row.message_id === sent.message_id));
await request('/v1/reports', { method: 'POST', token: secondDevice.token, body: reportBody,
  status: 404, errorCode: 'RESOURCE_NOT_FOUND' });

const blockPath = '/v1/blocks/' + sender.userId;
await request(blockPath, { method: 'PUT', token: recipient.token, status: 204 });
await request(senderProfile, { token: recipient.token, status: 404 });
await request('/v1/users/' + recipient.userId + '/profile', { token: sender.token, status: 404 });
assert.ok((await request('/v1/blocks', { token: recipient.token })).items.some(row => row.user_id === sender.userId));
await request(blockPath, { method: 'DELETE', token: recipient.token, status: 204 });
assert.ok(!(await request('/v1/blocks', { token: recipient.token })).items.some(row => row.user_id === sender.userId));
await request('/v1/contacts/' + recipient.userId, { method: 'DELETE', token: sender.token, status: 204 });
assert.ok(!(await request('/v1/contacts', { token: sender.token })).items.some(row => row.user_id === recipient.userId));

const recipientChanges = (await request('/v1/sync?cursor=' + encodeURIComponent(recipientSnapshot.sync_cursor),
  { token: secondDevice.token })).items;
assert.deepEqual(recipientChanges.filter(row => row.event === 'block.updated').map(row => row.data.blocked), [true, false]);
assert.ok(recipientChanges.some(row => row.event === 'conversation.updated' && row.data.conversation_id === opened.conversation_id));
assert.ok(recipientChanges.some(row => row.event === 'contact.updated' && row.data.user_id === sender.userId && row.data.active === false));
assert.ok(recipientChanges.some(row => row.event === 'message.view_deleted' && row.data.message_id === sent.message_id));
const senderChanges = (await request('/v1/sync?cursor=' + encodeURIComponent(senderSnapshot.sync_cursor),
  { token: sender.token })).items;
assert.ok(senderChanges.some(row => row.event === 'contact.updated' && row.data.user_id === recipient.userId && row.data.active === false));
assert.ok(!senderChanges.some(row => ['block.updated', 'message.view_deleted'].includes(row.event) ||
  (row.event === 'conversation.updated' && row.data.conversation_id === opened.conversation_id)));

const pushPath = '/v1/devices/me/push-registration';
const push = { platform: 'IOS', provider: 'APNS', token: randomBytes(32).toString('hex') };
const registerPush = (token, body, status = 200, errorCode) => request(pushPath, { method: 'PUT', token, body, status, errorCode });
const registeredPush = await registerPush(recipient.token, push);
assert.match(registeredPush.registration_version, /^[1-9][0-9]*$/);
assert.deepEqual(await registerPush(recipient.token, push), registeredPush);
await registerPush(secondDevice.token, push, 409, 'STATE_CONFLICT');
await registerPush(recipient.token, { ...push, platform: 'ANDROID' }, 400, 'REQUEST_INVALID');
await request(pushPath, { method: 'DELETE', token: recipient.token, status: 204 });
const reRegisteredPush = await registerPush(recipient.token, push);
assert.equal(BigInt(reRegisteredPush.registration_version), BigInt(registeredPush.registration_version) + 1n);

for (const device of recipientDevices.slice(1)) {
  await request('/v1/devices/' + device.deviceId, { method: 'DELETE', token: recipient.token, status: 204 });
  await request('/v1/conversations', { token: device.token, status: 403, errorCode: 'DEVICE_REVOKED' });
}
await request('/v1/devices/' + recipient.deviceId, { method: 'DELETE', token: recipient.token, status: 204 });
await request('/v1/conversations', { token: recipient.token, status: 403, errorCode: 'DEVICE_REVOKED' });
await request('/v1/group-invites', { token: recipient.token, status: 403, errorCode: 'DEVICE_REVOKED' });
await registerPush(sender.token, push);
await request(pushPath, { method: 'DELETE', token: sender.token, status: 204 });

if (recoveryMailCode) {
  const otherDevice = await approveSecondary(sender);
  const proofFor = async (purpose, device) => {
    const challenge = await request('/v1/auth/device-challenges', {
      method: 'POST', status: 201, body: { purpose, device_id: device },
    });
    return { challenge_id: challenge.challenge_id, payload: challenge.nonce };
  };
  const bind = await request('/v1/auth/recovery-email/verifications', {
    method: 'POST', status: 202, token: sender.token, body: { email: sender.username + '@example.test' },
  });
  assert.deepEqual(Object.keys(bind).sort(), ['expires_at', 'verification_id']);
  await request('/v1/auth/recovery-email', {
    method: 'PUT', status: 400, token: otherDevice.token, errorCode: 'VERIFICATION_INVALID',
    body: { verification_id: bind.verification_id, verification_code: recoveryMailCode,
      device_proof: await proofFor('MANAGE_RECOVERY', otherDevice.deviceId) },
  });
  await request('/v1/auth/recovery-email', {
    method: 'PUT', status: 204, token: sender.token,
    body: { verification_id: bind.verification_id, verification_code: recoveryMailCode,
      device_proof: await proofFor('MANAGE_RECOVERY', sender.deviceId) },
  });
  await request('/v1/auth/recovery-email/verifications', {
    method: 'POST', status: 409, token: sender.token, body: { email: 'another@example.test' }, errorCode: 'STATE_CONFLICT',
  });
  const issueCode = (deviceProof, status = 201) => request('/v1/auth/recovery-codes', {
    method: 'POST', token: sender.token, status, body: { device_proof: deviceProof },
  });
  const reuse = await proofFor('MANAGE_RECOVERY', sender.deviceId);
  const first = await issueCode(reuse);
  await issueCode(reuse, 400);
  const rotated = await issueCode(await proofFor('MANAGE_RECOVERY', sender.deviceId));
  assert.ok(/^[A-Za-z0-9_-]{21}[AQgw]$/.test(rotated.recovery_code));
  assert.ok(first.recovery_code !== rotated.recovery_code);

  const startReset = username_or_phone => request('/v1/auth/password-resets', {
    method: 'POST', status: 202, body: { username_or_phone },
  });
  const unknown = await startReset('nonexistent' + suffix);
  const previous = await startReset(sender.username.toUpperCase());
  const reset = await startReset(sender.phone);
  assert.deepEqual(Object.keys(reset).sort(), Object.keys(unknown).sort());
  const newPassword = randomBytes(9).toString('hex');
  const confirmReset = (id, code, status = 204) => request('/v1/auth/password-resets/confirm', {
    method: 'POST', status, ...(status === 400 && { errorCode: 'VERIFICATION_INVALID' }),
    body: { verification_id: id, verification_code: code, new_password: newPassword },
  });
  await confirmReset(unknown.verification_id, recoveryMailCode, 400);
  await confirmReset(previous.verification_id, recoveryMailCode, 400);
  const wrongCode = recoveryMailCode === '999999' ? '000000' : '999999';
  await confirmReset(reset.verification_id, wrongCode, 400);
  await confirmReset(reset.verification_id, recoveryMailCode);
  await confirmReset(reset.verification_id, recoveryMailCode, 400);
  for (const token of [sender.token, otherDevice.token]) {
    await request('/v1/conversations', { token, status: 401 });
  }
  const loginAs = async (password, status) => request('/v1/auth/login', {
    method: 'POST', status,
    body: { username_or_phone: sender.phone, password, device_name: 'existing test device',
      device_id: sender.deviceId, device_proof: await proofFor('LOGIN', sender.deviceId) },
  });
  await loginAs(sender.password, 401);
  const restored = await loginAs(newPassword, 200);
  assert.equal(restored.device_id, sender.deviceId);
  assert.equal(restored.device_status, 'ACTIVE');
  const last = await startReset(sender.phone);
  const throttled = await startReset(sender.phone);
  await confirmReset(throttled.verification_id, recoveryMailCode, 400);
  for (let attempt = 0; attempt < 4; attempt++) {
    await confirmReset(last.verification_id, wrongCode, 400);
  }
  await confirmReset(last.verification_id, recoveryMailCode, 400);
}
console.log('Passed: accounts and devices, group management, social and conversation events, reports, push registration, direct messages and history, sync, and attachment upload/download/recall' +
  (recoveryMailCode ? ', including recovery mail fixtures' : '') + (viaSocket ? ', including binary WebSocket replay.' : '.'));

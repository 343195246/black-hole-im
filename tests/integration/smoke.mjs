import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import protobuf from 'protobufjs';
import desktop from '../../apps/desktop/src/api.cjs';

let localSettings = {};
try {
  localSettings = parseEnv(readFileSync(new URL('../../.env', import.meta.url), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const address = process.env.IM_ADDR || localSettings.IM_ADDR || '127.0.0.1:8080';
const base = new URL(process.env.IM_TEST_API || 'http://' + address);
const smsCode = process.env.IM_DEV_SMS_CODE || localSettings.IM_DEV_SMS_CODE || '012345';
const viaSocket = process.env.IM_TEST_WS !== '0';
assert.equal(base.protocol, 'http:');
assert(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Fixture tests require a loopback API.');

async function request(path, { method = 'GET', body, token, status = 200, errorCode } = {}) {
  const headers = { accept: 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(new URL(path, base), {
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

async function submitDevice(login) {
  assert.equal(login.device_status, 'PENDING_VERIFICATION');
  const token = login.access_token;
  await request('/v1/conversations', { token, status: 403, errorCode: 'DEVICE_NOT_VERIFIED' });
  const challenge = await request('/v1/auth/device-challenges', {
    method: 'POST', body: { purpose: 'REGISTER_DEVICE', device_id: login.device_id }, status: 201
  });
  return request('/v1/devices/' + login.device_id + '/verification', {
    method: 'PUT',
    token,
    body: { public_identity: randomBytes(32).toString('base64'), device_proof: { challenge_id: challenge.challenge_id, payload: challenge.nonce } }
  });
}

async function register(prefix) {
  const phone = '+1999' + randomInt(100_000_000, 999_999_999);
  const username = prefix + suffix;
  const password = randomBytes(3).toString('hex');
  const previous = await request('/v1/auth/sms-verifications', {
    method: 'POST', body: { phone_number: phone }, status: 202
  });
  assert.equal(previous.resend_after_seconds, development ? 0 : 60);
  let otp = previous;
  if (development) {
    otp = await request('/v1/auth/sms-verifications', {
      method: 'POST', body: { phone_number: phone }, status: 202
    });
    assert.notEqual(otp.verification_id, previous.verification_id);
    await request('/v1/auth/register', {
      method: 'POST',
      body: { verification_id: previous.verification_id, verification_code: smsCode, username, password },
      status: 400, errorCode: 'VERIFICATION_INVALID',
    });
    for (let i = 0; i < 6; i++) {
      await request('/v1/auth/register', {
        method: 'POST',
        body: { verification_id: otp.verification_id, verification_code: smsCode === '999999' ? '000000' : '999999', username, password },
        status: 400, errorCode: 'VERIFICATION_INVALID',
      });
    }
  } else {
    await request('/v1/auth/sms-verifications', {
      method: 'POST', body: { phone_number: phone }, status: 429, errorCode: 'RATE_LIMITED'
    });
  }
  await request('/v1/auth/register', {
    method: 'POST',
    body: { verification_id: otp.verification_id, verification_code: smsCode, username, password: password.slice(1) },
    status: 400, errorCode: 'REQUEST_INVALID'
  });
  const profile = await request('/v1/auth/register', {
    method: 'POST',
    body: { verification_id: otp.verification_id, verification_code: smsCode, username, password },
    status: 201
  });
  await request('/v1/auth/login', {
    method: 'POST', body: { username_or_phone: username, password, device_name: prefix + ' test device' },
    status: 400, errorCode: 'REQUEST_INVALID'
  });
  await request('/v1/auth/login', {
    method: 'POST', body: { username_or_phone: phone, password: password.slice(1), device_name: prefix + ' test device' },
    status: 400, errorCode: 'REQUEST_INVALID'
  });
  const login = await request('/v1/auth/login', {
    method: 'POST', body: { username_or_phone: phone, password, device_name: prefix + ' test device' }
  });
  const activation = await submitDevice(login);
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
  const schema = await protobuf.load(fileURLToPath(new URL('../../contracts/protobuf/blackhole/im/v1/ws.proto', import.meta.url)));
  const clientFrame = schema.lookupType('blackhole.im.v1.ClientFrame');
  const serverFrame = schema.lookupType('blackhole.im.v1.ServerFrame');
  const url = new URL('/v1/ws', base);
  url.protocol = 'ws:';

  return new Promise((resolve, reject) => {
    const client = new WebSocket(url);
    client.binaryType = 'arraybuffer';
    const timer = setTimeout(() => finish(new Error('Timed out waiting for WebSocket message ACK.')), 10000);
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
          send({
            requestId: 'smoke_retry',
            messageSend: {
              clientMessageId: message.client_message_id,
              conversationId: message.conversation_id,
              encryptionMode: 'E2EE',
              protocolVersion: message.protocol_version,
              attachmentIds: message.attachment_ids,
              direct: {
                deviceSetVersion: message.device_set_version,
                envelopes: message.envelopes.map(e => ({ recipientDeviceId: e.recipient_device_id, ciphertext: e.ciphertext }))
              }
            }
          });
        } else if (frame.messageAck && frame.requestId === 'smoke_retry') {
          finish(undefined, frame.messageAck);
        }
      } catch (error) {
        finish(error);
      }
    });
    client.addEventListener('error', () => finish(new Error('Unable to connect the WebSocket.')));
    client.addEventListener('close', ({ code }) => finish(new Error('WebSocket closed with code ' + code)));
  });
}

const health = await request('/healthz');
assert.equal(health?.fixture_mode, true, 'The API must explicitly report fixture mode.');
assert.ok(['development', 'strict'].includes(health.fixture_profile), 'Use an up-to-date fixture server.');
const development = health.fixture_profile === 'development';
const sender = await register('sender');
const recipient = await register('receiver');
const secondDevice = await approveSecondary(recipient);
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
const opened = await request('/v1/conversations', {
  method: 'POST', token: sender.token, body: { type: 'DIRECT', peer_user_id: recipient.userId }, status: 201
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
  envelopes: [recipient.deviceId, secondDevice.deviceId].map(recipient_device_id => ({ recipient_device_id, ciphertext: 'AAEC' }))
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
const secondaryHistory = await request('/v1/conversations/' + opened.conversation_id + '/messages', { token: secondDevice.token });
assert.equal(secondaryHistory.items[0].envelope.recipient_device_id, secondDevice.deviceId);
await request('/v1/conversations/' + opened.conversation_id + '/read-cursor', {
  method: 'PUT', token: secondDevice.token, body: { read_through_seq: sent.seq }
});
const conversations = await request('/v1/conversations', { token: recipient.token });
assert.equal(conversations.items.find(item => item.conversation_id === opened.conversation_id).read_through_seq, sent.seq);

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
await request(complete, { method: 'POST', token: sender.token, body: { object_version_id: version } });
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
const savedPath = join(directory, 'saved.png');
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
  const senderAfterRestart = await desktopFor(sender);
  const own = await senderAfterRestart.history({ conversationId: opened.conversation_id });
  assert.equal(own.items.find(row => row.message_id === imageAck.message_id).fixture_attachment?.name, 'source.png');
} finally {
  for (const filename of [imagePath, savedPath]) {
    await unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await rmdir(directory);
}

await request('/v1/devices/' + secondDevice.deviceId, { method: 'DELETE', token: recipient.token, status: 204 });
await request('/v1/conversations', { token: secondDevice.token, status: 403, errorCode: 'DEVICE_REVOKED' });
await request('/v1/devices/' + recipient.deviceId, { method: 'DELETE', token: recipient.token, status: 204 });
await request('/v1/conversations', { token: recipient.token, status: 403, errorCode: 'DEVICE_REVOKED' });
console.log('Passed: SMS fixture registration, device authorization and revocation, friends, direct send, idempotency, history, offline sync, multi-device read cursor, and attachment upload, version binding, download and recall' + (viaSocket ? ', including binary WebSocket replay.' : '.'));

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import attachments from '../../apps/desktop/src/attachments.cjs';

const marker = 'BLACKHOLE-ALBUM-1:';

export async function checkMediaAlbums({ request, sender, recipient, room, channel, direct, desktopFor }) {
  const settings = (user, policy, status = 204) => request('/v1/groups/' + room.group_id + '/settings', {
    method: 'PATCH', token: user.token, body: policy, status,
  });
  const message = (user, target, caption, items, clientId, status, errorCode) => request('/v1/messages', {
    method: 'POST', token: user.token, status, errorCode, body: {
      client_message_id: clientId, conversation_id: target, encryption_mode: 'CLOUD', protocol_version: 1,
      cloud_content: marker + JSON.stringify({ caption, items }), attachment_ids: items.map(item => item.id),
    },
  });
  const prepare = (user, source, target, clientId, status = 200, errorCode) => request('/v1/messages/' + source + '/forward-media', {
    method: 'POST', token: user.token, status, errorCode, body: { conversation_id: target, client_message_id: clientId },
  });
  const ticket = (id, action, status = 200, errorCode) =>
    request('/v1/media/attachments/' + id + '/' + action, { token: recipient.token, status, errorCode });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXsQAAAAASUVORK5CYII=', 'base64');
  const clip = readFileSync(new URL('./fixtures/copper.webm', import.meta.url));
  const items = [];
  const ciphertexts = [];
  // Alternate image and video descriptors to exercise both whole-file and chunked encryption.
  for (let index = 0; index < 9; index++) {
    const video = index % 2 === 1;
    const packed = attachments.pack(video ? clip : png, index + (video ? '.webm' : '.png'));
    const upload = await request('/v1/media/uploads', { method: 'POST', token: sender.token, status: 201, body: {
      conversation_id: room.conversation_id, ciphertext_size: packed.bytes.length,
      ciphertext_sha256: createHash('sha256').update(packed.bytes).digest('hex'),
    } });
    const result = await fetch(upload.upload_url, { method: 'PUT', body: packed.bytes, headers: upload.required_headers });
    assert.equal(result.status, 200);
    await result.arrayBuffer();
    await request('/v1/media/uploads/' + upload.attachment_id + '/complete', {
      method: 'POST', token: sender.token, body: { object_version_id: result.headers.get('x-amz-version-id') },
    });
    items.push({ ...packed.metadata, id: upload.attachment_id });
    ciphertexts.push(packed.bytes);
  }

  const caption = '雨后的山径\n九张图和视频';
  const batchId = randomUUID();
  await message(sender, room.conversation_id, caption, [...items, { ...items[0], id: 'extra_attachment' }], batchId, 400);
  const original = await message(sender, room.conversation_id, caption, items, batchId, 201);
  const retry = await message(sender, room.conversation_id, caption, items, batchId, 200);
  assert.equal(retry.message_id, original.message_id);
  const history = async target => (await request('/v1/conversations/' + target + '/messages', { token: recipient.token })).items;
  const matches = (await history(room.conversation_id)).filter(row => row.client_message_id === batchId);
  assert.equal(matches.length, 1);
  assert.deepEqual(JSON.parse(matches[0].cloud_content.slice(marker.length)), { caption, items });
  assert.deepEqual(matches[0].attachment_ids, items.map(item => item.id));
  const priorTicket = await ticket(items[0].id, 'download');
  await settings(recipient, { media_allow_download: false }, 403);
  const snapshot = await request('/v1/sync/snapshot', { token: recipient.token });
  await settings(sender, { media_allow_download: false, media_share_targets: ['DIRECT'] });
  const updates = await request('/v1/sync?cursor=' + encodeURIComponent(snapshot.sync_cursor), { token: recipient.token });
  const groupChange = updates.items.find(item => item.event === 'group.updated' && item.data.group_id === room.group_id);
  const conversationChange = updates.items.find(item => item.event === 'conversation.updated' && item.data.conversation_id === room.conversation_id);
  for (const change of [groupChange?.data, conversationChange?.data.conversation]) {
    assert.equal(change?.media_allow_download, false);
    assert.deepEqual(change.media_share_targets, ['DIRECT']);
  }
  await ticket(items[0].id, 'download', 403, 'MEDIA_DOWNLOAD_FORBIDDEN');
  const nowDenied = await fetch(priorTicket.download_url);
  assert.equal(nowDenied.status, 403);
  await nowDenied.arrayBuffer();
  const viewing = await ticket(items[0].id, 'preview');
  const image = await fetch(viewing.download_url);
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), ciphertexts[0]);

  const forwardId = randomUUID();
  await prepare(sender, original.message_id, channel.conversation_id, randomUUID(), 403, 'MEDIA_SHARE_FORBIDDEN');
  await prepare(sender, original.message_id, room.conversation_id, randomUUID(), 403, 'MEDIA_SHARE_FORBIDDEN');
  const result = await prepare(recipient, original.message_id, direct, forwardId);
  assert.deepEqual(await prepare(recipient, original.message_id, direct, forwardId), result);
  const ids = new Map(result.attachments.map(item => [item.source_attachment_id, item.attachment_id]));
  const forwarded = items.map(item => ({ ...item, id: ids.get(item.id) }));
  assert.equal(new Set(forwarded.map(item => item.id)).size, 9);
  assert(forwarded.every((item, i) => item.id && item.id !== items[i].id));
  await settings(sender, { media_share_targets: [] });
  await message(recipient, direct, caption, forwarded, forwardId, 403, 'MEDIA_SHARE_FORBIDDEN');
  await settings(sender, { media_share_targets: ['DIRECT'] });
  const copy = await message(recipient, direct, caption, forwarded, forwardId, 201);
  const projected = (await history(direct)).find(row => row.message_id === copy.message_id);
  assert.deepEqual(projected.media_share_targets, ['DIRECT']);
  assert.equal(projected.media_allow_download, false);
  await ticket(forwarded[0].id, 'download', 403, 'MEDIA_DOWNLOAD_FORBIDDEN');
  await prepare(sender, copy.message_id, channel.conversation_id, randomUUID(), 403, 'MEDIA_SHARE_FORBIDDEN');
  await settings(sender, { media_allow_download: true, media_share_targets: ['GROUP','CHANNEL'] });
  await prepare(recipient, original.message_id, direct, randomUUID(), 403, 'MEDIA_SHARE_FORBIDDEN');
  for (const target of [channel, room]) {
    assert.equal((await prepare(sender, original.message_id, target.conversation_id, randomUUID())).attachments.length, 9);
  }
  const copyTicket = await ticket(forwarded[0].id, 'download');
  const response = await fetch(copyTicket.download_url);
  assert.equal(response.status, 200);
  assert.deepEqual(attachments.unpack(Buffer.from(await response.arrayBuffer()), forwarded[0]), png);
  const desktop = await desktopFor(sender);
  const viaClient = await desktop.forwardMedia({
    messageId: original.message_id, conversationId: channel.conversation_id, encryptionMode: 'CLOUD', clientId: randomUUID(),
  });
  const viewer = await desktopFor(recipient);
  const row = (await viewer.history({ conversationId: channel.conversation_id })).items.find(item => item.message_id === viaClient.message_id);
  assert.equal(row.fixture_text, caption);
  assert.deepEqual(row.fixture_album.map(item => item.name), items.map(item => item.name));
  assert.deepEqual((await viewer.previewAttachment(row.fixture_album[0].id)).bytes, png);
  console.log('Passed: a mixed nine-item message, caption and order, idempotent forwards, preview, revocation and multi-hop media policy.');
}

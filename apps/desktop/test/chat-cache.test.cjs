const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { chatCache } = require('../src/chat-cache.cjs');

test('cloud history and its cursor survive restart and apply remote removals', t => {
  const directory = mkdtempSync(join(tmpdir(), 'blackhole-cache-test-'));
  const file = join(directory, 'cache.sqlite');
  const key = randomBytes(32);
  const storage = {
    encryptString(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
    },
    decryptString(value) {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(-16));
      return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()]).toString();
    },
  };
  const owner = 'test-device';
  const conversation = 'conv_cloud';
  let cache = chatCache(file, storage);
  t.after(() => {
    cache.close();
    rmSync(directory, { recursive: true });
  });
  const summary = { conversation_id: conversation, type: 'DIRECT', encryption_mode: 'CLOUD' };
  const secret = { conversation_id: 'conv_secret', type: 'DIRECT', encryption_mode: 'E2EE' };
  const first = { ...summary, seq: '1', message_id: 'msg_first', fixture_text: 'private offline history' };
  const later = { ...summary, seq: '2', message_id: 'msg_later', fixture_text: 'arrived after reconnect' };
  cache.saveSession('https://example.test', { device_id: owner });
  cache.saveConversations(owner, { items: [summary, secret] });
  cache.saveHistory(owner, conversation, { items: [first] });
  cache.saveMedia(owner, conversation + '|msg_first|photo', Buffer.of(1, 2, 3));
  cache.saveMedia(owner, conversation + '|msg_later|photo', Buffer.of(4, 5));
  cache.sync(owner, { cursor: 'one', conversations: [summary, secret], events: [], deliveries: [] });
  cache.close();
  assert.equal(readFileSync(file).includes(Buffer.from(first.fixture_text)), false);
  cache = chatCache(file, storage);

  assert.equal(cache.session('https://example.test').device_id, owner);
  assert.deepEqual(cache.conversations(owner).items.map(row => row.conversation_id), [conversation]);
  assert.deepEqual(cache.history(owner, conversation).items, [first]);
  assert.equal(cache.history('another-device', conversation), null);
  assert.equal(cache.checkpoint(owner).cursor, 'one');

  cache.sync(owner, {
    cursor: 'two', conversations: [summary], deliveries: [],
    events: [
      { event: 'message.receive', data: later },
      { event: 'message.recall', data: first },
    ],
  });
  assert.equal(cache.checkpoint(owner).cursor, 'two');
  assert.deepEqual(cache.history(owner, conversation).items, [
    later, { ...first, fixture_text: undefined, content_state: 'RECALLED' },
  ].map(row => JSON.parse(JSON.stringify(row))));
  assert.equal(cache.media(owner, conversation + '|msg_first|photo'), null);
  assert.deepEqual(cache.media(owner, conversation + '|msg_later|photo'), Buffer.of(4, 5));
  cache.clearMedia(owner);
  assert.ok(cache.history(owner, conversation));
  assert.equal(cache.media(owner, conversation + '|msg_later|photo'), null);
  cache.sync(owner, {
    cursor: 'three', conversations: [], deliveries: [],
    events: [{ event: 'conversation.updated', data: { conversation_id: conversation, visible: false } }],
  });
  assert.equal(cache.history(owner, conversation), null);
  assert.deepEqual(cache.conversations(owner).items, []);
});

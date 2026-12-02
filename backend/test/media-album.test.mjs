import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateAlbum } from '../dist/message-media.js';

const body = (items, caption = '') => 'BLACKHOLE-ALBUM-1:' + JSON.stringify({ caption, items });
const images = Array.from({ length: 9 }, (_, i) => ({ id: 'att_' + i, type: i % 2 ? 'video/mp4' : 'image/jpeg' }));
const ids = images.map(item => item.id);

test('a media album matches the bound IDs independently of transport order', () => {
  validateAlbum(body(images, '九张照片和视频'), [...ids].reverse());
  validateAlbum(body(images.slice(0, 1)), ids.slice(0, 1));
  validateAlbum('普通消息', []);
  validateAlbum('BLACKHOLE-ATTACHMENT-1:legacy', [ids[0]]);
});

test('cloud albums reject excess, missing or substituted attachments before publication', () => {
  for (const [content, bound] of [
    [body([]), []],
    [body([...images, { id: 'att_9', type: 'image/jpeg' }]), [...ids, 'att_9']],
    [body([images[1], images[1]]), ids.slice(0, 2)],
    [body([images[0]]), [ids[1]]],
    [body([{ id: ids[0], type: 'audio/wav' }]), [ids[0]]],
    [body([images[0]], 1), [ids[0]]],
    ['BLACKHOLE-ALBUM-1:invalid', []],
  ]) assert.throws(() => validateAlbum(content, bound), { code: 'REQUEST_INVALID' });
});

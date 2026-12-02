const assert = require('node:assert/strict');
const { test } = require('node:test');
const { marker, albumMarker, pack, unpack, parseAttachment, parseAlbum, canPreview, canLoadInline, videoChunkSize, tagSize, unpackChunk } = require('../src/attachments.cjs');

test('albums bind ordered media to the complete attachment set and reject partial projections', () => {
  const frame = Buffer.from([255, 216, 255, 224, 255, 217]).toString('base64');
  const photo = { ...pack(Buffer.from('photo'), 'photo.png', frame).metadata, id: 'photo' };
  const video = { ...pack(Buffer.from('video'), 'clip.webm', frame).metadata, id: 'video' };
  const body = (items, caption = '同一条说明') => albumMarker + JSON.stringify({ items, caption });
  const projected = parseAlbum(body([photo, video]), ['video', 'photo']);
  assert.equal(projected.caption, '同一条说明');
  assert.deepEqual(projected.items.map(item => item.id), ['photo', 'video']);
  assert.equal(projected.items[0].thumbnail, frame);
  assert.equal(projected.items[1].poster, frame);
  assert.equal(parseAlbum(body([{ ...photo, thumbnail: 'not jpeg' }]), ['photo']).items[0].thumbnail, undefined);
  assert.equal(parseAlbum(body([photo, photo]), ['photo', 'video']), null);
  assert.equal(parseAlbum(body([photo]), ['photo', 'video']), null);
  assert.equal(parseAlbum(body([{ ...photo, name: 'unrelated.txt' }]), ['photo']), null);
  const ten = Array.from({ length: 10 }, (_, n) => ({ ...photo, id: 'photo' + n }));
  assert.equal(parseAlbum(body(ten), ten.map(item => item.id)), null);
});

test('attachment metadata is bound to a message and object bytes authenticate', () => {
  const plain = Buffer.from('fixture');
  const packed = pack(plain, 'picture.png');
  const descriptor = marker + JSON.stringify({ ...packed.metadata, id: 'att_fixture' });
  assert.equal(parseAttachment(descriptor, ['other']), null);
  const attachment = parseAttachment(descriptor, ['att_fixture']);
  assert.equal(attachment.type, 'image/png');
  assert.deepEqual(unpack(packed.bytes, attachment), plain);
  packed.bytes[0] ^= 1;
  assert.throws(() => unpack(packed.bytes, attachment));
});

test('existing video attachments are playable by extension and only raster images are offered as images', () => {
  const describe = (name, type, size) => parseAttachment(marker + JSON.stringify({
    id: 'att_fixture', name, type, size,
    key: Buffer.alloc(32).toString('base64'), nonce: Buffer.alloc(12).toString('base64'),
  }), ['att_fixture']);
  const clip = describe('clip.MP4', null, 25_000_000);
  assert.equal(clip.type, 'video/mp4');
  assert.equal(canPreview(clip.type, clip.size), true);
  assert.equal(canLoadInline(clip.type, clip.size), true);
  assert.equal(canLoadInline(clip.type, 100_000_001), false);
  const file = describe('report.svg', 'image/png', 20);
  assert.equal(file.type, null);
  assert.equal(canPreview(file.type, file.size), false);
  assert.equal(canPreview('image/png', 8_000_001), true);
  assert.equal(canPreview('image/png', 100_000_000), true);
  assert.equal(canPreview('image/png', 100_000_001), false);
  assert.equal(canLoadInline('image/png', 512_000), true);
  assert.equal(canLoadInline('image/png', 512_001), false);
});

test('the optional first frame is bounded and only accepted for a video descriptor', () => {
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString('base64');
  const descriptor = pack(Buffer.from('video'), 'clip.webm', frame).metadata;
  assert.equal(descriptor.poster, frame);
  const parse = metadata => parseAttachment(marker + JSON.stringify({ ...metadata, id: 'att_clip' }), ['att_clip']);
  assert.equal(parse(descriptor).poster, frame);
  assert.equal(parse({ ...descriptor, poster: '<svg/>' }).poster, undefined);
  assert.equal(parse({ ...descriptor, poster: frame.repeat(401) }).poster, undefined);
  assert.equal(parse({ ...descriptor, name: 'clip.txt' }), null);
  assert.equal(parse(pack(Buffer.from('old video'), 'old.mp4').metadata).poster, undefined);
});

test('voice messages carry 32 measured peaks and tolerate legacy descriptors', () => {
  const wav = Buffer.alloc(44 + 8000 * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  wav.writeInt16LE(-12000, 44 + 4000 * 2);
  const { metadata } = pack(wav, 'voice.wav', undefined, 500);
  const peaks = Array(32).fill(0);
  peaks[16] = 31;
  const parse = fields => parseAttachment(marker + JSON.stringify({ ...metadata, id: 'voice', ...fields }), ['voice']);
  assert.deepEqual(parse({}).voice_waveform, peaks);
  assert.equal(parse({ voice_waveform: [999] }).voice_waveform, undefined);
  assert.equal(parse({ voice_waveform: undefined }).voice_duration_ms, 500);
  assert.equal(parse({ voice_duration_ms: undefined }).voice_waveform, undefined);
});

test('video chunks authenticate independently and cannot be reordered', () => {
  const plain = Buffer.concat([Buffer.alloc(videoChunkSize, 1), Buffer.alloc(videoChunkSize, 2), Buffer.from('end')]);
  const { bytes, metadata } = pack(plain, 'clip.mp4');
  const stride = videoChunkSize + tagSize;
  assert.equal(metadata.video_chunks, 1);
  assert.deepEqual(unpackChunk(bytes.subarray(stride, stride * 2), metadata, 1), plain.subarray(videoChunkSize, 2 * videoChunkSize));
  assert.throws(() => unpackChunk(bytes.subarray(0, stride), metadata, 1));
  assert.deepEqual(unpack(bytes, metadata), plain);
  bytes[stride] ^= 1;
  assert.throws(() => unpack(bytes, metadata));
});

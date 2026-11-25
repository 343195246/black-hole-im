const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { basename } = require('node:path');

const marker = 'BLACKHOLE-ATTACHMENT-1:';
const maxAttachmentSize = 100_000_000;
const previewLimit = 8_000_000;
const thumbnailLimit = 512_000;
const posterLimit = 1800;
const mediaTypes = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};

function safeName(value) {
  return basename(value).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 160) || 'attachment';
}

function mediaType(name) {
  const ext = name.split('.').at(-1).toLowerCase();
  return Object.hasOwn(mediaTypes, ext) ? mediaTypes[ext] : null;
}

function canPreview(type, size) {
  return Boolean(type?.startsWith('video/') || (type?.startsWith('image/') && size <= previewLimit));
}

function canLoadInline(type, size) {
  return Boolean((type?.startsWith('video/') && size <= maxAttachmentSize)
    || (type?.startsWith('image/') && size <= thumbnailLimit));
}

function videoPoster(value, type) {
  if (!type?.startsWith('video/') || typeof value !== 'string' || value.length > posterLimit * 4 / 3) return;
  const jpeg = Buffer.from(value, 'base64');
  if (jpeg.length >= 5 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[2] === 0xff &&
      jpeg.at(-2) === 0xff && jpeg.at(-1) === 0xd9 && jpeg.toString('base64') === value) return value;
}

function pack(bytes, filename, firstFrame) {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const name = safeName(filename);
  const type = mediaType(name);
  const poster = videoPoster(firstFrame, type);
  return {
    bytes: Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]),
    metadata: {
      name, size: bytes.length, type, key: key.toString('base64'), nonce: nonce.toString('base64'),
      ...(poster ? { poster } : {}),
    },
  };
}

function unpack(bytes, entry) {
  if (bytes.length !== entry.size + 16) throw new Error('Invalid attachment size');
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(entry.key, 'base64'), Buffer.from(entry.nonce, 'base64'));
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]);
}

function parseAttachment(text, ids) {
  if (!text?.startsWith(marker)) return null;
  try {
    const entry = JSON.parse(text.slice(marker.length));
    if (!ids?.includes(entry.id) || typeof entry.name !== 'string' || !Number.isInteger(entry.size)
      || entry.size < 0 || entry.size > maxAttachmentSize || typeof entry.key !== 'string'
      || typeof entry.nonce !== 'string' || Buffer.from(entry.key, 'base64').length !== 32
      || Buffer.from(entry.nonce, 'base64').length !== 12) return null;
    const name = safeName(entry.name);
    const type = mediaType(name);
    return { ...entry, name, type, poster: videoPoster(entry.poster, type) };
  } catch {
    return null;
  }
}

module.exports = { marker, maxAttachmentSize, pack, unpack, parseAttachment, mediaType, canPreview, canLoadInline };

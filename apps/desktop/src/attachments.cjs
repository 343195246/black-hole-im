const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { basename } = require('node:path');

const marker = 'BLACKHOLE-ATTACHMENT-1:';
const maxAttachmentSize = 100_000_000;
const maxVoiceDuration = 120000;
const maxVoiceSize = 4_000_000;
const waveformBars = 32;
const previewLimit = 8_000_000;
const thumbnailLimit = 512_000;
const posterLimit = 1800;
const videoChunkSize = 512 * 1024;
const tagSize = 16;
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
  return Boolean(type?.startsWith('video/') || (type === 'audio/wav' && size <= maxVoiceSize) ||
    (type?.startsWith('image/') && size <= previewLimit));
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

function pack(bytes, filename, firstFrame, voiceDuration) {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const name = safeName(filename);
  const type = voiceDuration ? 'audio/wav' : mediaType(name);
  const poster = videoPoster(firstFrame, type);
  const waveform = voiceDuration ? voiceWaveform(bytes) : undefined;
  const chunked = bytes.length > 0 && type?.startsWith('video/');
  const chunks = [];
  if (chunked) {
    for (let offset = 0; offset < bytes.length; offset += videoChunkSize) {
      const cipher = createCipheriv('aes-256-gcm', key, chunkNonce(nonce, offset / videoChunkSize));
      chunks.push(cipher.update(bytes.subarray(offset, offset + videoChunkSize)), cipher.final(), cipher.getAuthTag());
    }
  } else {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    chunks.push(cipher.update(bytes), cipher.final(), cipher.getAuthTag());
  }
  return {
    bytes: Buffer.concat(chunks),
    metadata: {
      name, size: bytes.length, type, key: key.toString('base64'), nonce: nonce.toString('base64'),
      ...(chunked ? { video_chunks: 1 } : {}),
      ...(poster ? { poster } : {}),
      ...(voiceDuration ? { voice_duration_ms: voiceDuration } : {}),
      ...(waveform ? { voice_waveform: waveform } : {}),
    },
  };
}

function validVoiceDuration(duration, size) {
  return Number.isInteger(duration) && duration >= 300 && duration <= maxVoiceDuration &&
    Number.isInteger(size) && size > 44 && size <= maxVoiceSize;
}

function voiceWaveform(bytes) {
  if (bytes.length <= 44 || bytes.length > maxVoiceSize ||
      bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return;
  let pcm16 = false;
  for (let start = 12; start + 8 <= bytes.length;) {
    const chunk = bytes.toString('ascii', start, start + 4);
    const length = bytes.readUInt32LE(start + 4);
    const data = start + 8;
    const end = data + length;
    if (end > bytes.length) return;
    if (chunk === 'fmt ' && length >= 16) {
      pcm16 = bytes.readUInt16LE(data) === 1 && bytes.readUInt16LE(data + 14) === 16;
    } else if (chunk === 'data' && pcm16 && length >= 2) {
      const count = Math.floor(length / 2);
      const peaks = Array(waveformBars).fill(0);
      for (let sample = 0; sample < count; sample++) {
        const bar = Math.floor(sample * waveformBars / count);
        peaks[bar] = Math.max(peaks[bar], Math.abs(bytes.readInt16LE(data + sample * 2)));
      }
      const scale = Math.max(1024, ...peaks);
      return peaks.map(peak => Math.round(peak * 31 / scale));
    }
    start = end + (length % 2);
  }
}

function chunkNonce(base, index) {
  const nonce = Buffer.from(base);
  nonce.writeUInt32BE(index, 8);
  return nonce;
}

function ciphertextSize(entry) {
  const tags = entry.video_chunks === 1 ? Math.ceil(entry.size / videoChunkSize) : 1;
  return entry.size + tags * tagSize;
}

function unpackChunk(bytes, entry, index) {
  const nonce = Buffer.from(entry.nonce, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(entry.key, 'base64'),
    index === undefined ? nonce : chunkNonce(nonce, index));
  cipher.setAuthTag(bytes.subarray(-tagSize));
  return Buffer.concat([cipher.update(bytes.subarray(0, -tagSize)), cipher.final()]);
}

function unpack(bytes, entry) {
  if (bytes.length !== ciphertextSize(entry)) throw new Error('Invalid attachment size');
  if (entry.video_chunks !== 1) return unpackChunk(bytes, entry);
  const verified = [];
  const stride = videoChunkSize + tagSize;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    verified.push(unpackChunk(bytes.subarray(offset, offset + stride), entry, offset / stride));
  }
  return Buffer.concat(verified, entry.size);
}

function requestedVideoRange(header, size) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const from = Number(match[1]);
  const to = Number(match[2]);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return;
  const start = match[1] ? from : Math.max(0, size - to);
  const end = match[1] && match[2] ? Math.min(to, size - 1) : size - 1;
  if (start <= end) return { start, end };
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
    const voice = name.toLowerCase().endsWith('.wav') && validVoiceDuration(entry.voice_duration_ms, entry.size);
    if (!voice) delete entry.voice_duration_ms;
    const type = voice ? 'audio/wav' : mediaType(name);
    if (entry.video_chunks !== undefined && (entry.video_chunks !== 1 || !type?.startsWith('video/') || !entry.size)) return null;
    const waveform = entry.voice_waveform;
    const validWaveform = voice && Array.isArray(waveform) && waveform.length === waveformBars &&
      waveform.every(bar => Number.isInteger(bar) && bar >= 0 && bar <= 31);
    return { ...entry, name, type, poster: videoPoster(entry.poster, type),
      voice_waveform: validWaveform ? waveform : undefined };
  } catch {
    return null;
  }
}

module.exports = { marker, maxAttachmentSize, pack, unpack, parseAttachment, mediaType, canPreview, canLoadInline,
  videoChunkSize, tagSize, ciphertextSize, unpackChunk, requestedVideoRange, validVoiceDuration, voiceWaveform };

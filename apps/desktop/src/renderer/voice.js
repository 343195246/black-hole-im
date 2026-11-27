const voiceLimitMs = 120000;

function voiceTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

async function voiceWav(recording) {
  // Keep the wire format playable by Chromium, Android and iOS.
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const decoded = await decoder.decodeAudioData(await recording.arrayBuffer());
  const frames = Math.min(decoded.length, voiceLimitMs * decoded.sampleRate / 1000);
  const duration = Math.round(frames * 1000 / decoded.sampleRate);
  if (duration < 300) throw new Error('VOICE_TOO_SHORT');
  const output = new Uint8Array(44 + frames * 2);
  const header = new DataView(output.buffer);
  const signature = (offset, value) => output.set(new TextEncoder().encode(value), offset);
  signature(0, 'RIFF');
  header.setUint32(4, output.length - 8, true);
  signature(8, 'WAVEfmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, decoded.sampleRate, true);
  header.setUint32(28, decoded.sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  signature(36, 'data');
  header.setUint32(40, frames * 2, true);
  const samples = decoded.getChannelData(0);
  for (let i = 0; i < frames; i++) {
    header.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
  }
  return { bytes: output, duration };
}

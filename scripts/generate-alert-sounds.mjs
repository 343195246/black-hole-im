// Run with Node to render the same original score for both packaged clients.
import { mkdirSync, writeFileSync } from 'node:fs';

const sampleRate = 44100;
const tau = 2 * Math.PI;
const noteHz = midi => 440 * 2 ** ((midi - 69) / 12);

// A struck metal tine has a rounded fundamental and upper modes that die away
// at different speeds. A small falling pitch bend is shared by all three cues.
function strike(buffer, start, midi, strength, decay, brightness) {
  const hz = noteHz(midi);
  const offset = Math.round(start * sampleRate);
  const length = Math.min(buffer.length - offset, Math.ceil(9 * decay * sampleRate));
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const attack = 1 - Math.exp(-t / 0.009);
    const phase = tau * hz * (t + 0.00051 * (1 - Math.exp(-t / 0.065)));
    const body = Math.sin(phase + 0.58 * Math.exp(-t / 0.060) * Math.sin(2 * phase));
    const rim = 0.29 * Math.exp(-t / (decay * 0.66)) * Math.sin(2.002 * phase)
      + 0.15 * Math.exp(-t / (decay * 0.41)) * Math.sin(3.91 * phase)
      + 0.055 * Math.exp(-t / 0.048) * Math.sin(5.37 * phase);
    buffer[offset + i] += strength * attack
      * (Math.exp(-t / decay) * body + brightness * rim);
  }
}

const scores = [
  {
    file: 'message.wav', seconds: 0.68, peakDb: -10, decay: 0.086, brightness: 0.84,
    // One light pickup and a brighter fifth. Leave room for the second note to decay.
    notes: [[0.008, 74, 0.72], [0.114, 81, 1]],
  },
  {
    file: 'voice-call.wav', seconds: 4, peakDb: -6, decay: 0.205, brightness: 0.90,
    // Two low, widely spaced doublets with an air gap before the next ring.
    notes: [[0.018, 62, 1], [0.333, 69, 0.86], [1.352, 62, 0.96], [1.667, 69, 0.83]],
  },
  {
    file: 'video-call.wav', seconds: 3.8, peakDb: -6.5, decay: 0.160, brightness: 1.16,
    // The answering triplet traces the same arc in reverse.
    notes: [[0.018, 74, 0.90], [0.179, 78, 0.77], [0.361, 81, 1],
      [1.285, 81, 0.83], [1.466, 78, 0.72], [1.687, 74, 0.95]],
  },
];

function render(score) {
  const samples = new Float64Array(Math.round(score.seconds * sampleRate));
  for (const [time, midi, strength] of score.notes) {
    strike(samples, time, midi, strength, score.decay, score.brightness);
  }

  // A pair of quiet early reflections gives the metal a little space in mono.
  const dry = samples.slice();
  for (const [seconds, gain] of [[0.037, 0.105], [0.073, 0.058]]) {
    const delay = Math.round(seconds * sampleRate);
    for (let i = delay; i < samples.length; i++) samples[i] += dry[i - delay] * gain;
  }
  const fade = Math.round(0.025 * sampleRate);
  for (let i = 0; i < fade; i++) samples[samples.length - 1 - i] *= i / fade;
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  const scale = 32767 * 10 ** (score.peakDb / 20) / peak;

  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // Linear PCM
  wav.writeUInt16LE(1, 22); // Mono, including the early reflections
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < samples.length; i++) wav.writeInt16LE(Math.round(samples[i] * scale), 44 + 2 * i);
  return wav;
}

const destinations = [
  new URL('../apps/mobile/assets/sounds/', import.meta.url),
  new URL('../apps/desktop/src/renderer/assets/sounds/', import.meta.url),
];
for (const directory of destinations) mkdirSync(directory, { recursive: true });
for (const score of scores) {
  const wav = render(score);
  for (const directory of destinations) writeFileSync(new URL(score.file, directory), wav);
}

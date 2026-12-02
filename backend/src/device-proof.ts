import { createHash, createPublicKey, verify } from 'node:crypto';

const marker = Buffer.from('BHDP1');
const spki = Buffer.from('302a300506032b6570032100', 'hex');
const signatureLength = 64;

export const isSigningIdentity = (identity?: Buffer) =>
  Boolean(identity?.subarray(0, marker.length).equals(marker));

export const deviceFingerprint = (identity: Buffer) => createHash('sha256').update(identity).digest('hex');

export function verifyDeviceSignature(identity: Buffer, data: Buffer, signature: Buffer) {
  if (!isSigningIdentity(identity) || identity.length !== marker.length + 32 || signature.length !== signatureLength) return false;
  const key = createPublicKey({ key: Buffer.concat([spki, identity.subarray(marker.length)]), format: 'der', type: 'spki' });
  return verify(null, data, key, signature);
}

export function signedDeviceNonce(payload: Buffer, identity: Buffer, context: readonly string[]) {
  if (!isSigningIdentity(identity) || identity.length !== marker.length + 32 ||
      payload.length !== 'nonce_'.length + 32 + signatureLength) return;
  const nonce = payload.subarray(0, -signatureLength);
  if (!/^nonce_[a-f0-9]{32}$/.test(nonce.toString('latin1'))) return;
  const signed = Buffer.from(JSON.stringify(['blackhole-device-proof-v1', ...context, nonce.toString('base64')]));
  if (verifyDeviceSignature(identity, signed, payload.subarray(-signatureLength))) return nonce;
}

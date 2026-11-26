import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export function sealedTextKey(signingKey: string, app: string, purpose: string) {
  return Buffer.from(hkdfSync('sha256', signingKey, app, 'black-hole-im/' + purpose + '/v1', 32));
}

export function cloudMessageKey(config: { cloudContentKey?: string; app: string }) {
  return config.cloudContentKey ? sealedTextKey(config.cloudContentKey.toLowerCase(), config.app, 'cloud-message') : undefined;
}

export function sealText(key: Buffer, value: string, context: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  return Buffer.concat([Buffer.from([1]), nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
}

export function openText(key: Buffer, value: Buffer, context: string) {
  if (value.length < 29 || value[0] !== 1) throw new Error('Invalid sealed text.');
  const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(1, 13));
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(value.subarray(-16));
  return Buffer.concat([decipher.update(value.subarray(13, -16)), decipher.final()]).toString('utf8');
}

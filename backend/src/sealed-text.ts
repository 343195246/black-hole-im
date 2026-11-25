import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';

export function sealedTextKey(signingKey: string, app: string, purpose: string) {
  return Buffer.from(hkdfSync('sha256', signingKey, app, 'black-hole-im/' + purpose + '/v1', 32));
}

export function sealText(key: Buffer, value: string, context: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  return Buffer.concat([Buffer.from([1]), nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
}

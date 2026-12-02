import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import http2 from 'node:http2';
import { invalid, nowSeconds } from './core.js';

const notification = { title: 'Black Hole IM', body: '这是一条消息推送测试。' };
export const newMessageAlert = { title: 'Black Hole IM', body: '你有新消息' };
export class PushTokenExpired extends Error {}
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const messagingScope = 'https://www.googleapis.com/auth/firebase.messaging';

function privateKey(value: string) {
  try { return createPrivateKey(value); } catch { throw invalid(); }
}

function tokenPart(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function signedToken(header: object, claims: object, key: KeyObject) {
  const text = tokenPart(header) + '.' + tokenPart(claims);
  const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' });
  return text + '.' + signature.toString('base64url');
}

function sendApns(origin: string, headers: http2.OutgoingHttpHeaders, aps: { alert: typeof notification; sound?: string }) {
  return new Promise<void>((resolve, reject) => {
    const connection = http2.connect(origin, { minVersion: 'TLSv1.2' });
    let finished = false;
    const timeout = setTimeout(() => complete(new Error('APNs request timed out.')), 10000);
    function complete(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      connection.destroy();
      if (error) reject(error);
      else resolve();
    }

    connection.once('error', complete);
    connection.once('close', () => complete(new Error('APNs connection closed.')));
    try {
      const request = connection.request(headers);
      let status = 0;
      request.once('response', received => { status = Number(received[':status']); });
      request.once('error', complete);
      request.once('aborted', () => complete(new Error('APNs request was aborted.')));
      request.once('end', () => complete(status === 200 ? undefined : status === 410
        ? new PushTokenExpired() : new Error('APNs rejected the test or delivery.')));
      request.resume();
      request.end(JSON.stringify({ aps }));
    } catch {
      complete(new Error('APNs request failed.'));
    }
  });
}

export function prepareApnsProbe(values: Record<string, string>, credential: string, recipient: string, alert?: typeof notification, ttlSeconds?: number) {
  if (!/^[A-Z0-9]{10}$/.test(values.team_id) || !/^[A-Z0-9]{10}$/.test(values.key_id) ||
      !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(values.bundle_id) || values.bundle_id.length > 255 ||
      !['sandbox', 'production'].includes(values.environment) ||
      !/^(?:[0-9a-f]{2}){1,1024}$/i.test(recipient)) throw invalid();
  const key = privateKey(credential);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw invalid();
  const endpoint = values.environment === 'sandbox'
    ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  return () => sendApns(endpoint, {
    ':method': 'POST',
    ':path': '/3/device/' + recipient.toLowerCase(),
    'content-type': 'application/json',
    authorization: 'bearer ' + signedToken({ alg: 'ES256', kid: values.key_id },
      { iss: values.team_id, iat: nowSeconds() }, key),
    'apns-topic': values.bundle_id,
    'apns-push-type': 'alert',
    'apns-expiration': ttlSeconds === undefined ? '0' : String(nowSeconds() + ttlSeconds),
  }, alert ? { alert, sound: 'message.wav' } : { alert: notification });
}

export function prepareFcmProbe(values: Record<string, string>, credential: string, recipient: string, alert?: typeof notification, ttlSeconds?: number) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(values.project_id) ||
      !/^[\x21-\x7e]{1,4096}$/.test(recipient)) throw invalid();
  let account: unknown;
  try { account = JSON.parse(credential); } catch { throw invalid(); }
  if (!account || typeof account !== 'object') throw invalid();
  const { type, client_email, private_key, private_key_id } = account as Record<string, unknown>;
  if (type !== 'service_account' || typeof client_email !== 'string' ||
      !/^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/.test(client_email) || typeof private_key !== 'string') throw invalid();
  const key = privateKey(private_key);
  if (key.asymmetricKeyType !== 'rsa') throw invalid();
  return async () => {
    const issuedAt = nowSeconds();
    const assertion = signedToken({
      alg: 'RS256', typ: 'JWT',
      ...(typeof private_key_id === 'string' && private_key_id && { kid: private_key_id }),
    }, { iss: client_email, scope: messagingScope, aud: tokenEndpoint, iat: issuedAt, exp: issuedAt + 300 }, key);
    const token = await fetch(tokenEndpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    if (!token.ok) {
      await token.body?.cancel();
      throw new Error('Google rejected the credentials.');
    }
    const { access_token: access } = await token.json();
    if (typeof access !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(access)) throw new Error('Invalid OAuth response.');
    const android = alert || ttlSeconds !== undefined ? {
      ttl: ttlSeconds === undefined ? undefined : ttlSeconds + 's',
      notification: alert ? { sound: 'message' } : undefined,
    } : undefined;
    const response = await fetch('https://fcm.googleapis.com/v1/projects/' + values.project_id + '/messages:send', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access },
      body: JSON.stringify({ message: { token: recipient, notification: alert ?? notification, android } }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      if (response.status === 404 && Array.isArray(body?.error?.details) && body.error.details.some(
        (e: Record<string, unknown>) => e?.['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' &&
          e.errorCode === 'UNREGISTERED')) throw new PushTokenExpired();
      throw new Error('FCM rejected the delivery.');
    }
    await response.body?.cancel();
  };
}

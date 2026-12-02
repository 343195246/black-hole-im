import { randomInt, randomUUID } from 'node:crypto';
import { S3Client, DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import nodemailer from 'nodemailer';
import { fail, invalid } from './core.js';
import { prepareApnsProbe, prepareFcmProbe } from './push-probes.js';

export const serviceKinds = ['sms', 'smtp', 'minio', 'apns', 'fcm'] as const;
export type ServiceKind = typeof serviceKinds[number];
export type Settings = Record<string, string>;
export const settingNames: Record<ServiceKind, string[]> = {
  sms: ['account_sid', 'sender', 'template'],
  smtp: ['host', 'port', 'security', 'sender', 'username'],
  minio: ['endpoint', 'bucket', 'region', 'access_key_id'],
  apns: ['team_id', 'key_id', 'bundle_id', 'environment'],
  fcm: ['project_id'],
};

const phone = /^\+[1-9][0-9]{1,14}$/;
const email = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const hostPattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;
const testMessage = 'Black Hole IM service configuration test';

export function normalizeSettings(kind: ServiceKind, raw: unknown): Settings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const values = raw as Record<string, unknown>;
  const allowed = settingNames[kind];
  if (Object.keys(values).some(key => !allowed.includes(key))) throw invalid();
  return Object.fromEntries(allowed.map(key => {
    const value = values[key] ?? '';
    if (typeof value !== 'string' || value.length > 512 || /[\p{Cc}]/u.test(value)) throw invalid();
    return [key, value.trim()];
  }));
}

function destination(host: string, port: number) {
  const allowed = (process.env.IM_SERVICE_CONFIG_TEST_DESTINATIONS || '').toLowerCase().split(',').map(item => item.trim());
  if (!allowed.includes(host.toLowerCase() + ':' + port)) {
    throw fail(400, 'TEST_DESTINATION_UNAVAILABLE', 'The test destination is not configured.');
  }
}

export function prepareVerificationDelivery(kind: 'sms' | 'smtp', values: Settings, credential: string, recipient: string, code: string) {
  if (!credential) throw invalid();
  if (kind === 'sms') {
    if (!/^AC[0-9a-f]{32}$/i.test(values.account_sid) || !phone.test(values.sender) ||
        !phone.test(recipient) || !values.template.includes('{code}')) throw invalid();
    return async () => {
      const response = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + values.account_sid + '/Messages.json', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Basic ' + Buffer.from(values.account_sid + ':' + credential).toString('base64') },
        body: new URLSearchParams({ From: values.sender, To: recipient, Body: values.template.replaceAll('{code}', code) }),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Provider did not accept the message.');
    };
  }
  const port = Number(values.port);
  if (!hostPattern.test(values.host) || !/^[0-9]{1,5}$/.test(values.port) || port < 1 || port > 65535 ||
      !['tls', 'starttls'].includes(values.security) || !email.test(values.sender) || !values.username || !email.test(recipient)) throw invalid();
  destination(values.host, port);
  return async () => {
    const transport = nodemailer.createTransport({
      host: values.host, port, secure: values.security === 'tls', requireTLS: values.security === 'starttls',
      auth: { user: values.username, pass: credential }, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 7000,
    });
    try {
      const sent = await transport.sendMail({ from: values.sender, to: recipient,
        subject: code ? 'Black Hole IM verification' : testMessage,
        text: code ? 'Your Black Hole IM verification code is ' + code + '.' : testMessage });
      if (!sent.accepted.length) throw new Error('SMTP did not accept the message.');
    } finally { transport.close(); }
  };
}

export function prepareProbe(kind: ServiceKind, values: Settings, credential: string, recipient: string) {
  if (!credential) throw invalid();
  if (kind === 'apns') return prepareApnsProbe(values, credential, recipient);
  if (kind === 'fcm') return prepareFcmProbe(values, credential, recipient);
  if (kind === 'sms' || kind === 'smtp') {
    return prepareVerificationDelivery(kind, values, credential, recipient, kind === 'sms' ? String(randomInt(100000, 1000000)) : '');
  }
  let endpoint: URL;
  try { endpoint = new URL(values.endpoint); } catch { throw invalid(); }
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== '/' || !hostPattern.test(endpoint.hostname) ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(values.bucket) || !/^[a-z0-9-]{1,32}$/.test(values.region) ||
      !values.access_key_id || recipient) throw invalid();
  destination(endpoint.hostname, Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80)));
  return async () => {
    const s3 = new S3Client({
      endpoint: endpoint.origin, region: values.region, forcePathStyle: true, maxAttempts: 1,
      credentials: { accessKeyId: values.access_key_id, secretAccessKey: credential },
    });
    const Bucket = values.bucket;
    const Key = 'black-hole-im/config-test/' + randomUUID();
    const options = () => ({ abortSignal: AbortSignal.timeout(6000) });
    let VersionId;
    const body = Buffer.from(testMessage);
    try {
      const status = await s3.send(new GetBucketVersioningCommand({ Bucket }), options());
      if (status.Status !== 'Enabled') throw new Error('Bucket versioning is required.');
      ({ VersionId } = await s3.send(new PutObjectCommand({ Bucket, Key, Body: body }), options()));
      if (!VersionId || VersionId === 'null') throw new Error('An object version was not returned.');
      const object = await s3.send(new GetObjectCommand({ Bucket, Key, VersionId }), options());
      // The probe writes a short fixed string. Read a bounded response even if a server is misconfigured.
      let offset = 0;
      for await (const chunk of object.Body!.transformToWebStream()) {
        const data = Buffer.from(chunk);
        if (!body.subarray(offset, offset + data.length).equals(data)) throw new Error('Unexpected test object.');
        offset += data.length;
      }
      if (offset !== body.length) throw new Error('Incomplete test object.');
    } finally {
      try {
        if (VersionId && VersionId !== 'null') await s3.send(new DeleteObjectCommand({ Bucket, Key, VersionId }), options());
      } finally { s3.destroy(); }
    }
  };
}

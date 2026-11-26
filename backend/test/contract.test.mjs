import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { FixtureConfig, Tokens, contractFile } from '../dist/core.js';
import { DocsController } from '../dist/http.js';
import { signedDeviceNonce } from '../dist/device-proof.js';
import { canonicalDirect, sendInput } from '../dist/messages.js';
import { sealText, sealedTextKey } from '../dist/sealed-text.js';
import { Sync } from '../dist/sync.js';
import { decodeCommand, directFromWire } from '../dist/wire.js';

test('device proof verifies the shared vector and binds every context field', async () => {
  const fixture = JSON.parse(await readFile(contractFile('fixtures/device-proof.json'), 'utf8'));
  const identity = Buffer.from(fixture.identity, 'base64');
  const payload = Buffer.from(fixture.payload, 'base64');
  const nonce = Buffer.from(fixture.nonce, 'base64');
  assert.deepEqual(signedDeviceNonce(payload, identity, fixture.context), nonce);
  assert.equal(signedDeviceNonce(nonce, identity, fixture.context), undefined);
  for (const index of fixture.context.keys()) {
    const changed = [...fixture.context];
    changed[index] += '_changed';
    assert.equal(signedDeviceNonce(payload, identity, changed), undefined);
  }
  payload[payload.length - 1] ^= 1;
  assert.equal(signedDeviceNonce(payload, identity, fixture.context), undefined);
});

test('REST and Protobuf match the published direct-message fingerprint', async () => {
  const fixtures = JSON.parse(await readFile(contractFile('fixtures/send-message.json'), 'utf8'));
  const fixture = fixtures.cases.find(entry => entry.name === 'direct-send');
  assert.ok(fixture);
  const command = decodeCommand(Buffer.from(fixture.ws_client_frame_base64, 'base64'));
  assert.equal(command.payload, 'messageSend');
  for (const request of [sendInput(fixture.rest_body), directFromWire(command)]) {
    const { version, fingerprint } = canonicalDirect(request);
    assert.equal(version, 7n);
    assert.equal(fingerprint.toString('hex'), fixture.expected_sha256);
  }
});

test('signed cursors keep the legacy numeric format at the int64 limit', () => {
  const tokens = new Tokens({ signingKey: 'fixture signing key used by this isolated test' });
  const original = '{"App":"local","Device":"dev_1","Position":9223372036854775807}';
  const text = Buffer.from(original).toString('base64url');
  const legacy = text + '.' + tokens.digest('sync', text).toString('base64url');
  const claim = tokens.unseal('sync', legacy);
  assert.equal(claim.Position, 9223372036854775807n);
  assert.equal(tokens.seal('sync', claim), legacy);
});

test('sealed fixture text uses a unique nonce and authenticates its record context', () => {
  const key = sealedTextKey('fixture key used only by this isolated test', 'local', 'report-evidence');
  const context = 'rpt_example';
  const value = 'synthetic evidence';
  const sealed = sealText(key, value, context);
  const open = scope => {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(1, 13));
    decipher.setAAD(Buffer.from(scope));
    decipher.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([decipher.update(sealed.subarray(13, -16)), decipher.final()]).toString();
  };
  assert.equal(sealed[0], 1);
  assert.notDeepEqual(sealed, sealText(key, value, context));
  assert.equal(open(context), value);
  assert.throws(() => open('rpt_other'));
});

test('snapshot construction batches all conversations and offsets the other records', async () => {
  const count = 2125;
  const rows = Array.from({ length: count }, (_, index) => ({
    conversation_id: 'conv_' + String(index).padStart(4, '0'), type: 'DIRECT', unread_count: '0',
  }));
  const written = [];
  const db = { query: async (sql, params) => {
    if (sql.includes('SELECT c.id AS')) return {
      rows: rows.filter(row => row.conversation_id > params[2]).slice(0, params[3]),
    };
    if (sql.includes('jsonb_array_elements')) {
      assert.equal(params[2], written.length);
      written.push(...JSON.parse(params[3]));
    }
    if (sql.includes('AS snapshot_data')) assert.equal(params[3], count);
    return { rows: [] };
  } };
  const sync = new Sync(undefined, { app: 'local' });
  await sync.createSnapshot(db, { device_id: 'device', user_id: 'user' }, 'snapshot', 8n);
  assert.equal(written.length, count);
  assert.deepEqual(written.map(item => item.data.conversation_id), rows.map(row => row.conversation_id));
});

test('Swagger serves the local contract and assets', async () => {
  class DocsTestModule {}
  const openapi = contractFile('openapi/v1.json');
  Module({ controllers: [DocsController], providers: [{ provide: FixtureConfig, useValue: { openapi } }] })(DocsTestModule);
  const adapter = new ExpressAdapter();
  adapter.set('strict routing', true);
  const app = await NestFactory.create(DocsTestModule, adapter, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    for (const [path, type] of [
      ['/docs', 'text/html'],
      ['/docs/assets/swagger-ui.css', 'text/css'],
      ['/docs/assets/swagger-ui-bundle.js', 'text/javascript'],
      ['/docs/assets/init.js', 'text/javascript'],
      ['/openapi.json', 'application/json'],
    ]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-type').split(';')[0], type, path);
      if (path === '/openapi.json') assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(openapi));
      else await response.arrayBuffer();
    }
    const redirect = await fetch(base + '/docs/', { redirect: 'manual' });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), '/docs');
    await redirect.arrayBuffer();
  } finally {
    await app.close();
  }
});

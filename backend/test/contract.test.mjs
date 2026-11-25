import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { FixtureConfig, Tokens, contractFile } from '../dist/core.js';
import { DocsController } from '../dist/http.js';
import { canonicalDirect, sendInput } from '../dist/messages.js';
import { decodeCommand, directFromWire } from '../dist/wire.js';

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

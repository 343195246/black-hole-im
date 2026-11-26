import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaStore } from '../dist/media-store.js';

test('object storage uses the exact version for reading and only removes the matching key', async t => {
  const contents = Buffer.from('synthetic ciphertext');
  const key = 'black-hole-im/attachments/att_test';
  const objectPath = '/test-bucket/' + key;
  const calls = [];
  const removed = [];
  let uploaded;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    calls.push([req.method, url.pathname, url.searchParams.get('versionId')]);
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      uploaded = Buffer.concat(chunks);
      res.setHeader('x-amz-version-id', 'provider-version+1');
      res.end();
    } else if (url.searchParams.has('versions')) {
      res.setHeader('Content-Type', 'application/xml');
      res.end('<ListVersionsResult><IsTruncated>false</IsTruncated>' +
        '<Version><Key>' + key + '</Key><VersionId>provider-version+1</VersionId></Version>' +
        '<Version><Key>' + key + '-other</Key><VersionId>other</VersionId></Version></ListVersionsResult>');
    } else if (req.method === 'DELETE') {
      removed.push([url.pathname, url.searchParams.get('versionId')]);
      res.writeHead(204).end();
    } else if (url.searchParams.get('versionId') === 'provider-version+1') {
      res.writeHead(200, { 'Content-Length': contents.length, 'x-amz-version-id': 'provider-version+1' }).end(contents);
    } else {
      res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchVersion</Code></Error>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = '127.0.0.1:' + server.address().port;
  const previous = process.env.IM_SERVICE_CONFIG_TEST_DESTINATIONS;
  process.env.IM_SERVICE_CONFIG_TEST_DESTINATIONS = address;
  t.after(() => {
    if (previous === undefined) delete process.env.IM_SERVICE_CONFIG_TEST_DESTINATIONS;
    else process.env.IM_SERVICE_CONFIG_TEST_DESTINATIONS = previous;
  });
  const directory = await mkdtemp(join(tmpdir(), 'im-test-blob-'));
  const path = join(directory, 'ciphertext');
  t.after(async () => {
    await rm(path, { force: true });
    await rmdir(directory);
  });
  await writeFile(path, contents);
  const store = () => new MediaStore({
    endpoint: 'http://' + address, region: 'us-east-1', bucket: 'test-bucket', access_key_id: 'synthetic',
  }, 'synthetic');
  assert.equal(await store().upload(key, path, contents.length), 'provider-version+1');
  assert.deepEqual(uploaded, contents);
  assert.deepEqual(calls[0], ['PUT', objectPath, null]);
  const object = await store().read(key, 'provider-version+1');
  assert.equal(object.length, contents.length);
  assert.deepEqual(Buffer.concat(await object.body.toArray()), contents);
  await assert.rejects(store().read(key, 'missing-version'), { status: 404 });
  assert.equal(await store().removeUnbound(key), true);
  assert.deepEqual(removed, [[objectPath, 'provider-version+1']]);
});

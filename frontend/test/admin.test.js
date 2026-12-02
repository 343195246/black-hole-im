import test from 'node:test';
import assert from 'node:assert/strict';
import { liveApi, nodeAdminApi } from '../src/api.js';
import { createDemoApi } from '../src/demo.js';

test('demo review updates a report and isolates evidence by role and application', async () => {
  const api = createDemoApi();
  const id = 'BH-1048';
  const detail = await api.detail('personal', id);
  assert.equal(detail.has_evidence, true);
  assert.equal('evidence_text' in detail, false);
  assert.ok((await api.evidence('personal', id)).evidence_text);
  await assert.rejects(api.detail('sandbox', id), { status: 404 });
  await assert.rejects(api.evidence('sandbox', 'BH-1302'), { status: 403 });
  await assert.rejects(api.review('personal', id, { status: 'RESOLVED' }), { status: 409 });
  await api.review('personal', id, { status: 'IN_REVIEW', resolution_note: '开始核对' });
  await api.review('personal', id, { status: 'RESOLVED', resolution_note: '已核对' });
  assert.equal((await api.detail('personal', id)).resolution_note, '已核对');
  assert.equal((await api.reports('personal')).items.find(row => row.report_id === id).status, 'RESOLVED');
});

test('live review sends app scope and CSRF and keeps the session cookie same-origin', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/v1/admin/reports/BH-123?app_id=local');
    assert.equal(options.method, 'PATCH');
    assert.equal(options.headers['X-CSRF-Token'], 'test-csrf-token');
    assert.equal(options.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(options.body), { status: 'RESOLVED', resolution_note: '已核对' });
    return Response.json({ data: { report_id: 'BH-123', status: 'RESOLVED' } });
  });
  const data = await liveApi.review('local', 'BH-123', { status: 'RESOLVED', resolution_note: '已核对' }, 'test-csrf-token');
  assert.equal(data.report_id, 'BH-123');
});

test('node admin reads and writes use the local node and partial permission updates', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.credentials, 'same-origin');
    calls.push([url, options.method, options.headers['X-CSRF-Token'], options.body && JSON.parse(options.body)]);
    return Response.json({ data: { ok: true } });
  });
  await nodeAdminApi.users('test @', 'u_123');
  await nodeAdminApi.updateUser('u_123', { can_create_groups: false }, 'node-csrf');
  await nodeAdminApi.calls();
  await nodeAdminApi.updateCalls(false, 'node-csrf');
  assert.deepEqual(calls, [
    ['/v1/admin/node/users?limit=25&search=test+%40&after=u_123', 'GET', undefined, undefined],
    ['/v1/admin/node/users/u_123', 'PATCH', 'node-csrf', { can_create_groups: false }],
    ['/v1/admin/node/calls', 'GET', undefined, undefined],
    ['/v1/admin/node/calls', 'PUT', 'node-csrf', { calls_allowed: false }],
  ]);
});

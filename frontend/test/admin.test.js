import test from 'node:test';
import assert from 'node:assert/strict';
import { liveApi } from '../src/api.js';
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

import test from 'node:test';
import assert from 'node:assert/strict';
import { isDemoPreview, liveApi, nodeAdminApi } from '../src/api.js';
import { createDemoApi, demoNodeAdmin } from '../src/demo.js';

test('ordinary admin links always use the node and only an explicit development preview uses sample data', () => {
  for (const search of ['', '?section=users', '?section=groups', '?section=channels', '?mode=live', '?mode=typo', '?mode=']) {
    assert.equal(isDemoPreview(true, search), false);
    assert.equal(isDemoPreview(false, search), false);
  }
  assert.equal(isDemoPreview(true, '?section=channels&mode=demo'), true);
  assert.equal(isDemoPreview(false, '?section=channels&mode=demo'), false);
});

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
  await nodeAdminApi.users('sample', 'u_previous', undefined, 'archived');
  await nodeAdminApi.updateUser('u_123', { can_create_groups: false }, 'node-csrf');
  await nodeAdminApi.groups('@club', 'grp_2');
  await nodeAdminApi.updateGroup('grp_2', { banned: true }, 'node-csrf');
  await nodeAdminApi.channels('@news', 'grp_1');
  await nodeAdminApi.updateChannel('grp_1', { publishing_paused: true }, 'node-csrf');
  await nodeAdminApi.calls();
  await nodeAdminApi.updateCalls(false, 'node-csrf');
  assert.deepEqual(calls, [
    ['/v1/admin/node/users?limit=25&search=test+%40&after=u_123', 'GET', undefined, undefined],
    ['/v1/admin/node/users?limit=25&search=sample&after=u_previous&scope=archived', 'GET', undefined, undefined],
    ['/v1/admin/node/users/u_123', 'PATCH', 'node-csrf', { can_create_groups: false }],
    ['/v1/admin/node/groups?limit=25&search=%40club&after=grp_2', 'GET', undefined, undefined],
    ['/v1/admin/node/groups/grp_2', 'PATCH', 'node-csrf', { banned: true }],
    ['/v1/admin/node/channels?limit=25&search=%40news&after=grp_1', 'GET', undefined, undefined],
    ['/v1/admin/node/channels/grp_1', 'PATCH', 'node-csrf', { publishing_paused: true }],
    ['/v1/admin/node/calls', 'GET', undefined, undefined],
    ['/v1/admin/node/calls', 'PUT', 'node-csrf', { calls_allowed: false }],
  ]);
});

test('ordinary disabled accounts remain in current demo results and archived view is separate', async () => {
  const current = await demoNodeAdmin.users('harbor', null);
  assert.equal(current.items[0].account_enabled, false);
  const archived = await demoNodeAdmin.users('harbor', null, undefined, 'archived');
  assert.deepEqual(archived.items, []);
});

for (const [list, update, id, wrongId] of [
  ['groups', 'updateGroup', 'grp_garden', 'grp_announcements'],
  ['channels', 'updateChannel', 'grp_announcements', 'grp_garden'],
]) {
  test('demo ' + list + ' support two independent moderation settings', async () => {
    const save = (changes) => demoNodeAdmin[update](id, changes);
    assert.equal((await save({ publishing_paused: true })).banned, false);
    assert.equal((await save({ banned: true })).publishing_paused, true);
    await assert.rejects(save({ name: '改名' }), { status: 400 });
    await assert.rejects(save({ banned: 'false' }), { status: 400 });
    await assert.rejects(demoNodeAdmin[update](wrongId, { banned: true }), { status: 404 });
    await save({ banned: false });
    const [room] = (await demoNodeAdmin[list](id)).items;
    assert.equal(room.banned, false);
    assert.equal(room.publishing_paused, true);
    await save({ publishing_paused: false });
  });
}

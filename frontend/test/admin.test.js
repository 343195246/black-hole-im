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
  await nodeAdminApi.createGroup({ name: '新群组', owner_id: 'u_123' }, 'node-csrf');
  await nodeAdminApi.updateGroup('grp_2', { members_can_send: false }, 'node-csrf');
  await nodeAdminApi.channels('@news', 'grp_1');
  await nodeAdminApi.createChannel({ name: '新频道', owner_id: 'u_123' }, 'node-csrf');
  await nodeAdminApi.updateChannel('grp_1', { public_name: '', publishing_paused: true }, 'node-csrf');
  await nodeAdminApi.calls();
  await nodeAdminApi.updateCalls(false, 'node-csrf');
  assert.deepEqual(calls, [
    ['/v1/admin/node/users?limit=25&search=test+%40&after=u_123', 'GET', undefined, undefined],
    ['/v1/admin/node/users?limit=25&search=sample&after=u_previous&scope=archived', 'GET', undefined, undefined],
    ['/v1/admin/node/users/u_123', 'PATCH', 'node-csrf', { can_create_groups: false }],
    ['/v1/admin/node/groups?limit=25&search=%40club&after=grp_2', 'GET', undefined, undefined],
    ['/v1/admin/node/groups', 'POST', 'node-csrf', { name: '新群组', owner_id: 'u_123' }],
    ['/v1/admin/node/groups/grp_2', 'PATCH', 'node-csrf', { members_can_send: false }],
    ['/v1/admin/node/channels?limit=25&search=%40news&after=grp_1', 'GET', undefined, undefined],
    ['/v1/admin/node/channels', 'POST', 'node-csrf', { name: '新频道', owner_id: 'u_123' }],
    ['/v1/admin/node/channels/grp_1', 'PATCH', 'node-csrf', { public_name: '', publishing_paused: true }],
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

test('demo group management uses group creation permissions and scopes its writes to groups', async () => {
  await assert.rejects(demoNodeAdmin.createGroup({ name: '不可创建', owner_id: 'u_morning' }), { status: 403 });
  const group = await demoNodeAdmin.createGroup({ name: '讨论组', owner_id: 'u_bamboo' });
  assert.equal(group.crypto_protocol, 'MLS_1');
  assert.equal(group.members_can_send, true);
  await assert.rejects(demoNodeAdmin.updateGroup('grp_announcements', { members_can_send: false }), { status: 404 });
  await assert.rejects(demoNodeAdmin.updateGroup(group.group_id, { public_name: 'announcements' }), { status: 409 });
  await demoNodeAdmin.updateGroup(group.group_id, { members_can_send: false, join_approval: true, public_name: 'club' });
  const page = await demoNodeAdmin.groups('@club');
  assert.equal(page.items[0].group_id, group.group_id);
  assert.equal(page.items[0].members_can_send, false);
  assert.equal(page.items[0].join_approval, true);
  assert.deepEqual((await demoNodeAdmin.channels('@club')).items, []);
});

test('demo channels validate eligible owners and retain edits applied to one channel', async () => {
  await assert.rejects(demoNodeAdmin.createChannel({ name: 'new', owner_id: 'u_bamboo' }), { status: 403 });
  const created = await demoNodeAdmin.createChannel({ name: 'new', owner_id: 'u_aurora' });
  assert.equal(created.encryption_mode, 'E2EE');
  assert.equal(created.member_count, 1);
  await assert.rejects(demoNodeAdmin.updateChannel(created.group_id, { public_name: 'announcements' }), { status: 409 });
  await demoNodeAdmin.updateChannel(created.group_id, { name: '新刊', public_name: 'new_issue', join_approval: true, publishing_paused: true });
  const found = await demoNodeAdmin.channels('@new_issue');
  assert.equal(found.items[0].name, '新刊');
  assert.equal(found.items[0].publishing_paused, true);
  const reopened = await demoNodeAdmin.updateChannel(created.group_id, { public_name: '', publishing_paused: false });
  assert.equal(reopened.public_name, null);
  assert.equal(reopened.join_approval, true);
  assert.equal((await demoNodeAdmin.channels('@new_issue')).items.length, 0);
});

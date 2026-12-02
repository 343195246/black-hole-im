export function isDemoPreview(development, search) {
  return development && new URLSearchParams(search).get('mode') === 'demo';
}

export class ApiError extends Error {
  constructor(status, code) {
    super('审核接口响应异常');
    this.status = status;
    this.code = code;
  }
}

export function describeError(error) {
  switch (error.status) {
    case 401: return '运营会话已失效，请重新登录。';
    case 403: return '当前账号没有此操作的权限。';
    case 404: return '这条举报已不可访问，请刷新队列。';
    case 409: return '审核状态已改变，请刷新后重试。';
    case 429: return '请求过于频繁，请稍后再试。';
    case 501: return '后端尚未实现运营审核接口。';
    default: return '无法连接审核服务，请稍后重试。';
  }
}

async function request(path, { signal, method = 'GET', body, csrf } = {}) {
  const headers = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const response = await fetch(path, {
    method, signal, headers, credentials: 'same-origin', cache: 'no-store',
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new ApiError(response.status, result?.error?.code);
  }
  if (response.status === 204) return;
  const result = await response.json();
  return result.data;
}

const reportPath = (app, id, suffix = '') =>
  '/v1/admin/reports/' + encodeURIComponent(id) + suffix + '?' + new URLSearchParams({ app_id: app });

export const liveApi = {
  session: () => request('/v1/admin/session'),
  signOut: (csrf) => request('/v1/admin/session', { method: 'DELETE', csrf }),
  reports: (app, cursor, signal) => {
    const query = new URLSearchParams({ app_id: app, limit: '50' });
    if (cursor) query.set('page_token', cursor);
    return request('/v1/admin/reports?' + query, { signal });
  },
  detail: (app, id, signal) => request(reportPath(app, id), { signal }),
  evidence: (app, id, signal) => request(reportPath(app, id, '/evidence'), { signal }),
  review: (app, id, body, csrf) => request(reportPath(app, id), { method: 'PATCH', body, csrf }),
};

const configPath = '/v1/admin/service-configuration';
const nodePath = '/v1/admin/node';
function nodeList(resource, search, after, signal, scope) {
  const params = new URLSearchParams({ limit: '25' });
  if (search) params.set('search', search);
  if (after) params.set('after', after);
  if (scope === 'archived') params.set('scope', scope);
  return request(nodePath + '/' + resource + '?' + params, { signal });
}
export const nodeAdminApi = {
  users: (search, after, signal, scope) => nodeList('users', search, after, signal, scope),
  updateUser: (id, changes, csrf) => request(nodePath + '/users/' + encodeURIComponent(id), { method: 'PATCH', body: changes, csrf }),
  groups: (search, after, signal) => nodeList('groups', search, after, signal),
  createGroup: (body, csrf) => request(nodePath + '/groups', { method: 'POST', body, csrf }),
  updateGroup: (id, changes, csrf) => request(nodePath + '/groups/' + encodeURIComponent(id), { method: 'PATCH', body: changes, csrf }),
  channels: (search, after, signal) => nodeList('channels', search, after, signal),
  createChannel: (body, csrf) => request(nodePath + '/channels', { method: 'POST', body, csrf }),
  updateChannel: (id, changes, csrf) => request(nodePath + '/channels/' + encodeURIComponent(id), { method: 'PATCH', body: changes, csrf }),
  calls: signal => request(nodePath + '/calls', { signal }),
  updateCalls: (allowed, csrf) => request(nodePath + '/calls', { method: 'PUT', body: { calls_allowed: allowed }, csrf }),
};

export const serviceConfigApi = {
  session: () => request(configPath + '/session'),
  login: body => request(configPath + '/session', { method: 'POST', body }),
  logout: csrf => request(configPath + '/session', { method: 'DELETE', csrf }),
  list: () => request(configPath),
  save: (kind, body, csrf) => request(configPath + '/' + kind, { method: 'PUT', body, csrf }),
  test: (kind, body, csrf) => request(configPath + '/' + kind + '/test', { method: 'POST', body, csrf }),
  enable: (kind, body, csrf) => request(configPath + '/' + kind + '/enable', { method: 'POST', body, csrf }),
};

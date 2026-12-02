'use strict';

const element = id => document.getElementById(id);
const buttons = Array.from(document.querySelectorAll('.rail [data-section]'));
const titles = { conversations: '会话', groups: '群组和频道', contacts: '联系人', blocks: '黑名单', inbox: '好友申请', devices: '登录设备', settings: '设置' };
const sectionParents = { groups: 'conversations', inbox: 'contacts', blocks: 'settings', devices: 'settings' };
const directoryScroll = new Map();
const socialSections = {
  contacts: ['contacts'],
  inbox: ['inbox', 'outgoing'],
  blocks: ['blocks'],
};
const socialPages = new Map();
const socialActions = new Map();
const pendingFriendRequests = new Map();
const resolvedFriendRequests = new Set();
const blockedUsers = new Set();
let contactThreadReturn;
let requestDirection = 'inbox';
let directoryNavigation = 0;
let contactOpenVersion = 0;
let contactRevision = 0;
let settingsProfileRevision = 0;

function syncAppearanceControls() {
  const { skin, theme } = document.documentElement.dataset;
  element('skin-mode').value = skin || 'horizon';
  element('theme-mode').value = theme || 'system';
}
syncAppearanceControls();
window.addEventListener('storage', syncAppearanceControls);
for (const kind of ['theme', 'skin']) {
  const select = element(kind + '-mode');
  select.addEventListener('change', () => {
    try {
      clientAppearance.save(kind, select.value);
      feedback('appearance-feedback');
    } catch {
      feedback('appearance-feedback', '已切换外观，未能保存本机偏好。', true);
    }
  });
}

const errors = {
  MEDIA_SELECTION_INVALID: '每条消息可选择 1 至 9 张图片或视频。其他文件请单独发送。',
  MEDIA_DOWNLOAD_FORBIDDEN: '此消息的来源会话已关闭媒体下载。',
  MEDIA_SHARE_FORBIDDEN: '此消息的来源会话不允许转发到该会话。',
  INVALID_ENDPOINT: '请输入有效的 HTTPS 服务器地址。',
  INVALID_SERVER: '该地址未提供有效的服务器资料。',
  INSTANCE_CHANGED: '此地址的实例身份已变更。请核实服务器地址和身份后重新添加。',
  SERVER_REQUIRED: '请先打开服务器。',
  MLS_WORKER_UNAVAILABLE: '本机加密组件无法启动。请检查客户端安装。',
  MLS_TRUST_REQUIRED: '请在会话中核验参与设备的指纹。',
  INSTANCE_KEY_REQUIRED: '此服务器需要有效的实例访问密钥。',
  SECURE_STORAGE_UNAVAILABLE: '无法使用系统安全存储保存实例访问密钥。',
  WRONG_INVITE_SERVER: '此邀请属于另一个服务器，请切换到对应服务器后重试。',
  MLS_ADMIN_REQUIRED: '请先将该成员提升为管理员，在会话中核验设备并完成密钥更新后再转让。',
  MLS_PENDING: '正在等待获授权的设备更新会话密钥。',
  MLS_INVALID: '密文或成员证明无效，无法解密消息。',
  MLS_STORAGE: '无法读取或保存本机加密状态。',
  PROTOCOL_UNSUPPORTED: '当前服务器未启用此加密协议。',
  AUTH_REQUIRED: '请重新登录。',
  ACCOUNT_DISABLED: '账号已停用，请联系本节点管理员。',
  TOKEN_EXPIRED: '会话已过期，请重新登录。',
  DEVICE_REVOKED: '当前设备已被撤销，请退出并重新登录。',
  DEVICE_NOT_VERIFIED: '请先验证设备。',
  NETWORK_UNAVAILABLE: '无法连接服务器，请检查服务器地址和网络。',
  ROOM_BANNED: '此会话已被当前节点管理员封禁。',
  FIXTURE_SERVER_REQUIRED: '需要启用测试模式的本地服务器。',
  CRYPTO_NOT_CONFIGURED: '服务器与此客户端未协商到可用的加密协议。',
  REQUEST_INVALID: '请检查输入内容。',
  PHONE_INVALID: '请选择区号，并输入纯数字手机号。完整号码最多 15 位数字。',
  VERIFICATION_INVALID: '验证码不正确或已过期。',
  REGISTRATION_UNAVAILABLE: '此手机号或用户名无法注册。',
  INVITE_REQUIRED: '请输入有效的服务器邀请码，再获取短信验证码。',
  RATE_LIMITED: '操作过于频繁，请稍后重试。',
  CONTACT_REQUIRED: '成为好友后可以发起聊天。',
  RECALL_WINDOW_EXPIRED: '消息已超过撤回时限。',
  TEMPORARILY_UNAVAILABLE: '服务器暂时无法提供此功能，请检查服务配置。',
  KEY_PACKAGE_UNAVAILABLE: '对方暂无可接收消息的设备。',
  DEVICE_SET_STALE: '接收设备已变化，请重新发送。',
  RETRY_PREVIOUS_MESSAGE: '请先按原内容重试上一条待确认消息。',
  LOCAL_OUTBOX_UNAVAILABLE: '无法读取或保存本地待发记录。',
  SEND_IN_PROGRESS: '正在等待发送结果。',
  PAYLOAD_TOO_LARGE: '图片或文件不能超过 100 MB。',
  ATTACHMENT_NOT_READY: '附件校验失败或已不可用。',
  RESOURCE_NOT_FOUND: '附件或资源已不可用。',
  STATE_CONFLICT: '状态已变化，请刷新后重试。',
};
const state = {
  account: null, mode: { fixtures: false }, section: 'conversations', selected: null,
  contacts: new Map(), messages: new Map(), view: 0, historyView: 0, before: undefined,
  latestRead: null, verification: null, searchQuery: '', retryDraft: null,
  conversationPage: null, conversationFilter: 'all', drafts: new Map(),
};
let sendingAllowed = false;
let realtimeReady = false;
let pagingConversationSource;
const historyRequests = new Map();
let viewer;
let viewerVersion = 0;
const smsCooldowns = new Map();
let smsPending = false;
let smsTimer;

function node(tag, className, value) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (value !== undefined) result.textContent = value;
  return result;
}

function feedback(id, value = '', error = false) {
  const box = element(id);
  box.textContent = value;
  box.dataset.error = error;
}

let accountSuspensions = 0;
async function call(method, args) {
  if (!window.blackhole) throw new Error('NETWORK_UNAVAILABLE');
  const generation = accountSuspensions;
  const response = await window.blackhole[method](args);
  if (generation !== accountSuspensions && method !== 'mode') throw new Error('ACCOUNT_DISABLED');
  if (!response.ok) throw Object.assign(new Error(response.error), { retryAfter: response.retryAfter, instanceId: response.instanceId });
  return response.data;
}

async function action(button, errorBox, operation) {
  if (button.disabled) return;
  button.disabled = true;
  feedback(errorBox);
  try {
    await operation();
  } catch (error) {
    feedback(errorBox, errors[error.message] ?? '操作未完成，请刷新后重试。', true);
  } finally {
    button.disabled = false;
  }
}

function formFields(form) {
  return Object.fromEntries(new FormData(form));
}

const passwordToggles = Array.from(document.querySelectorAll('[data-password-toggle]'));

function showPassword(button, visible) {
  element(button.getAttribute('aria-controls')).type = visible ? 'text' : 'password';
  button.textContent = visible ? '隐藏密码' : '显示密码';
}

for (const button of passwordToggles) {
  button.addEventListener('click', () => {
    const input = element(button.getAttribute('aria-controls'));
    showPassword(button, input.type === 'password');
  });
  button.form.addEventListener('reset', () => showPassword(button, false));
}

// Calling codes from Google's libphonenumber CountryCodeToRegionCodeMap.
const callingCodes = [
  '86 1 7 20 27 30 31 32 33 34 36 39 40 41 43 44 45',
  '46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64',
  '65 66 81 82 84 90 91 92 93 94 95 98 211 212 213 216 218',
  '220 221 222 223 224 225 226 227 228 229 230 231 232 233 234 235 236',
  '237 238 239 240 241 242 243 244 245 246 247 248 249 250 251 252 253',
  '254 255 256 257 258 260 261 262 263 264 265 266 267 268 269 290 291',
  '297 298 299 350 351 352 353 354 355 356 357 358 359 370 371 372 373',
  '374 375 376 377 378 380 381 382 383 385 386 387 389 420 421 423 500',
  '501 502 503 504 505 506 507 508 509 590 591 592 593 594 595 596 597',
  '598 599 670 672 673 674 675 676 677 678 679 680 681 682 683 685 686',
  '687 688 689 690 691 692 800 808 850 852 853 855 856 870 878 880 881',
  '882 883 886 888 960 961 962 963 964 965 966 967 968 970 971 972 973',
  '974 975 976 977 979 992 993 994 995 996 998',
].join(' ').split(' ');

for (const select of document.querySelectorAll('[data-phone-prefix]')) {
  select.replaceChildren(...callingCodes.map(code => new Option('+' + code, '+' + code)));
}

function phoneAccount({ prefix, phone }) {
  const number = phone?.trim() ?? '';
  const full = prefix + number;
  if (!/^[0-9]+$/.test(number) || !/^\+[1-9][0-9]{1,14}$/.test(full)) throw new Error('PHONE_INVALID');
  return full;
}

function registrationPhone() {
  const fields = element('register-form').elements;
  return fields.prefix.value + fields.phone.value.trim();
}

function updateSmsButton() {
  clearTimeout(smsTimer);
  const now = Date.now();
  for (const [phone, until] of smsCooldowns) {
    if (until <= now) smsCooldowns.delete(phone);
  }
  const button = element('request-code');
  const seconds = Math.ceil(((smsCooldowns.get(registrationPhone()) ?? now) - now) / 1000);
  button.disabled = smsPending || seconds > 0;
  const duration = seconds > 60
    ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
    : seconds + ' 秒';
  button.textContent = smsPending ? '正在获取…' : seconds > 0 ? duration + '后重发' : '获取验证码';
  if (seconds > 0 && !element('register-form').hidden) smsTimer = setTimeout(updateSmsButton, 1000);
}

function submit(id, feedbackId, operation) {
  element(id).addEventListener('submit', event => {
    event.preventDefault();
    void action(event.submitter ?? event.currentTarget.querySelector('[type="submit"]'), feedbackId, () => operation(formFields(element(id))));
  });
}

function click(id, feedbackId, operation) {
  element(id).addEventListener('click', event => {
    void action(event.currentTarget, feedbackId, operation);
  });
}

function setAuth(view) {
  for (const button of passwordToggles) showPassword(button, false);
  element('auth').hidden = false;
  element('workspace').hidden = true;
  element('login-form').hidden = view !== 'login';
  element('register-form').hidden = view !== 'register';
  updateSmsButton();
  element('verify-panel').hidden = view !== 'verify';
  if (view !== 'verify') paintPendingDevice();
  element('toggle-auth').hidden = view === 'verify';
  element('auth-title').textContent = { login: '登录', register: '手机号注册', verify: '验证登录设备' }[view];
  element('toggle-auth').textContent = view === 'register' ? '返回登录' : '使用手机号注册';
  element('logout').hidden = !state.account;
  element('my-profile').hidden = true;
  element('manage-recovery').hidden = true;
  element('settings-cache').hidden = true;
  element('forgot-password').hidden = view !== 'login' || !(state.mode.fixtures || state.mode.signedDevices);
  feedback('auth-feedback');
}

function showAccount(result) {
  if (element('account-disabled-dialog').open) return;
  if (result.signed_devices) Object.assign(state.mode, { signedDevices: true, mls: result.mls });
  if (state.account !== result) peerAvatars.clear();
  state.account = result;
  window.dispatchEvent(new Event('blackhole:call-context'));
  if (result.device_status !== 'ACTIVE') {
    setAuth('verify');
    element('activate-device').disabled = !(state.mode.fixtures || state.mode.signedDevices);
    element('verification-label').textContent = !(state.mode.fixtures || state.mode.signedDevices) ? '此构建尚未接入正式设备证明。' :
      result.verification_id && state.mode.fixtureProfile !== 'development'
        ? '请在另一台已授权设备上审核，然后查看状态。' : '验证此设备后，即可查看会话。';
    paintPendingDevice(result);
    return;
  }
  paintPendingDevice();
  element('auth').hidden = true;
  element('verify-panel').hidden = true;
  element('workspace').hidden = false;
  element('logout').hidden = false;
  element('my-profile').hidden = false;
  element('manage-recovery').hidden = !(state.mode.fixtures || state.mode.signedDevices);
  element('settings-cache').hidden = !(state.mode.fixtures || state.mode.signedDevices);
  element('my-fingerprint').hidden = !state.mode.signedDevices;
  if (state.mode.mls) void call('replenishKeys').catch(error => {
    feedback('directory-feedback', operationError(error, '暂时无法发布本机加密公钥包。'), true);
  });
  void selectSection('conversations');
  if (window.blackhole?.startRealtime) void call('startRealtime').catch(() => {});
}

function makeButton(label, perform, errorBox = 'directory-feedback') {
  const button = node('button', '', label);
  button.type = 'button';
  button.addEventListener('click', () => { void action(button, errorBox, perform); });
  return button;
}

function confirmAction(title, { detail = '', label = '确认', destructive = false } = {}) {
  const dialog = element('confirm-dialog');
  if (dialog.open) return Promise.resolve(false);
  element('confirm-title').textContent = title;
  element('confirm-detail').textContent = detail;
  element('confirm-detail').hidden = !detail;
  element('confirm-action').textContent = label;
  element('confirm-action').classList.toggle('danger-fill', destructive);
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => {
    resolve(dialog.returnValue === 'confirm');
  }, { once: true }));
}

function closeActionMenus(except) {
  for (const menu of document.querySelectorAll('.action-menu[open], .message-menu[open]')) {
    if (menu !== except) menu.open = false;
  }
}

document.addEventListener('click', event => {
  const menu = event.target.closest('.action-menu, .message-menu');
  const selected = menu && event.target.closest('button');
  if (selected) menu.querySelector('summary').focus({ preventScroll: true });
  closeActionMenus(selected ? null : menu);
}, { capture: true });
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  const menu = document.querySelector('.action-menu[open], .message-menu[open]');
  if (menu) {
    event.preventDefault();
    closeActionMenus();
    menu.querySelector('summary').focus();
  }
});

function row(parent, title, detail, actions) {
  const item = node('div', 'row');
  const content = node('div', 'row-primary');
  content.append(node('p', 'row-title', title));
  if (detail) content.append(node('p', 'meta', detail));
  item.append(content);
  if (actions?.length) {
    const controls = node('div', 'row-actions');
    controls.append(...actions);
    item.append(controls);
  }
  parent.append(item);
  return item;
}

function contactLabel(id) {
  const contact = state.contacts.get(id);
  return contact?.display_name || contact?.username || id;
}

function rememberContacts(page) {
  if (!page.next_page_token) state.contacts.clear();
  for (const item of page.items ?? []) state.contacts.set(item.user_id, item);
}

function rememberFriendRequest(request, direction) {
  if (!request?.request_id) return;
  const { request_id: id, sender_id: sender, target_user_id: target, state: status } = request;
  if (status !== 'PENDING') {
    resolvedFriendRequests.add(id);
    if (resolvedFriendRequests.size > 128) resolvedFriendRequests.delete(resolvedFriendRequests.values().next().value);
    for (const peer of [sender, target]) {
      if (pendingFriendRequests.get(peer)?.id === id) pendingFriendRequests.delete(peer);
    }
    return;
  }
  if (!direction || resolvedFriendRequests.has(id)) return;
  const peer = direction === 'inbox' ? sender : target;
  if (peer) pendingFriendRequests.set(peer, { id, direction, expires: Date.parse(request.expires_at) });
}

function visibleSocialKinds() {
  if (state.section === 'inbox') return [requestDirection];
  return state.section === 'contacts' && state.searchQuery
    ? ['search', 'contacts'] : socialSections[state.section] ?? [];
}

function freshSocialPage(kind) {
  const page = {
    account: state.account, items: new Map(), changes: new Map(),
    next: null, loaded: false, pending: false, error: '',
  };
  if (kind === 'search') page.query = state.searchQuery;
  socialPages.set(kind, page);
  return page;
}

function reviseSocialItem(kind, id, value, existingOnly = false) {
  const page = socialPages.get(kind);
  if (!page) return;
  const existing = page.items.get(id);
  if (!value) page.items.delete(id);
  else if (existing || !existingOnly) page.items.set(id, { ...existing, ...value });
  if (page.pending) page.changes.set(id, { value, existingOnly });
}

async function refreshSocialDirectory(reuse) {
  const kinds = state.section === 'inbox' ? socialSections.inbox : visibleSocialKinds();
  const requests = kinds
    .filter(kind => !reuse || !socialPages.has(kind))
    .map(kind => [kind, freshSocialPage(kind)]);
  if (state.section === 'contacts' && !socialPages.has('blocks')) {
    requests.push(['blocks', freshSocialPage('blocks')]);
  }
  renderSocialDirectory();
  await Promise.all(requests.map(([kind, page]) => loadSocialPage(kind, page)));
}

async function loadSocialPage(kind, page, more = false, recheck = false) {
  if (page.pending || (more && !page.next)) return;
  const current = () => page.account === state.account && socialPages.get(kind) === page;
  page.pending = true;
  page.error = '';
  renderSocialDirectory();
  try {
    const result = kind === 'search'
      ? await call('search', page.query)
      : await call('list', more ? { kind, pageToken: page.next } : kind);
    if (!current()) return;
    const requests = kind === 'inbox' || kind === 'outgoing';
    const incoming = new Map((result.items ?? []).map(item => [requests ? item.request_id : item.user_id, item]));
    for (const [id, { value, existingOnly }] of page.changes) {
      if (!value) incoming.delete(id);
      else if (!existingOnly || incoming.has(id)) incoming.set(id, { ...incoming.get(id), ...value });
    }
    for (const [id, item] of incoming) page.items.set(id, item);
    if (!recheck || !page.loaded) page.next = kind === 'search' ? null : result.next_page_token;
    page.loaded = true;
    if (kind === 'contacts') {
      if (!more) rememberContacts({ items: page.items.values(), next_page_token: page.next });
      else for (const item of incoming.values()) state.contacts.set(item.user_id, item);
    } else if (kind === 'blocks') {
      if (!more && !page.next) blockedUsers.clear();
      for (const item of incoming.values()) blockedUsers.add(item.user_id);
    } else if (requests) {
      for (const item of incoming.values()) rememberFriendRequest(item, kind);
      if (!page.next) {
        for (const [peer, request] of pendingFriendRequests) {
          if (request.direction === kind && !page.items.has(request.id)) pendingFriendRequests.delete(peer);
        }
      }
    }
  } catch (error) {
    if (current()) {
      page.error = errors[error.message] ?? '加载未完成，请重试。';
      page.retry = { more, recheck };
    }
  } finally {
    if (current()) {
      page.pending = false;
      page.changes.clear();
      renderSocialDirectory();
    }
  }
}

const socialLabels = {
  contacts: ['联系人', '暂无联系人。输入完整用户名或用户 ID 搜索。', '加载更多联系人'],
  search: ['搜索结果', '没有匹配的用户。'],
  inbox: ['收到的申请', '暂无收到的申请。', '加载更多收到的申请'],
  outgoing: ['发出的待处理申请', '暂无发出的待处理申请。', '加载更多发出的申请'],
  blocks: ['黑名单', '暂无拉黑用户。', '加载更多拉黑用户'],
};

function renderSocialDirectory() {
  const kinds = visibleSocialKinds();
  if (!kinds.length) return;
  const list = element('directory-list');
  const active = document.activeElement;
  const focusKey = active?.dataset.socialFocus;
  const top = list.scrollTop;
  const panels = [];
  if (state.section === 'inbox') {
    const directions = node('div', 'conversation-filters social-request-filters');
    directions.setAttribute('role', 'group');
    directions.setAttribute('aria-label', '好友申请方向');
    for (const [kind, label] of [['inbox', '收到的申请'], ['outgoing', '发出的申请']]) {
      const control = node('button', '', label);
      control.type = 'button';
      control.dataset.socialFocus = 'direction:' + kind;
      control.setAttribute('aria-pressed', String(kind === requestDirection));
      control.addEventListener('click', () => {
        if (kind === requestDirection) return;
        directoryScroll.set('requests:' + requestDirection, list.scrollTop);
        requestDirection = kind;
        feedback('directory-feedback');
        renderSocialDirectory();
        list.scrollTop = directoryScroll.get('requests:' + kind) ?? 0;
      });
      directions.append(control);
    }
    panels.push(directions);
  }
  for (const kind of kinds) {
    const page = socialPages.get(kind);
    if (!page) continue;
    const [label, empty, more] = socialLabels[kind];
    const panel = node('section', 'social-panel');
    panel.dataset.kind = kind;
    panel.setAttribute('aria-label', label);
    if (kind !== 'blocks' && (kind !== 'contacts' || state.searchQuery)) {
      panel.append(node('h2', 'social-panel-title', label));
    }
    const content = node('div', 'social-content');
    for (const item of page.items.values()) paintSocialItem(kind, item, content);
    if (page.pending || page.error || (!page.items.size && page.loaded)) {
      const status = node('p', 'social-state', page.error || (page.pending ? '加载中…' : empty));
      status.dataset.error = String(Boolean(page.error));
      status.setAttribute('role', 'status');
      content.append(status);
    }
    if (page.next || page.error) {
      const pager = node('button', 'social-pager', page.error ? '重试加载' : more);
      pager.type = 'button';
      pager.dataset.socialFocus = 'pager:' + kind;
      pager.setAttribute('aria-disabled', String(page.pending));
      pager.addEventListener('click', () => void loadSocialPage(
        kind, page, page.error ? page.retry.more : true, page.error ? page.retry.recheck : false,
      ));
      content.append(pager);
    }
    panel.append(content);
    panels.push(panel);
  }
  list.replaceChildren(...panels);
  list.scrollTop = top;
  if (focusKey) restoreDirectoryFocus(focusKey);
}

function restoreDirectoryFocus(key) {
  const restored = key && element('directory-list').querySelector(`[data-social-focus="${CSS.escape(key)}"]:not(:disabled)`);
  if (restored?.getClientRects().length) {
    restored.focus({ preventScroll: true });
    return;
  }
  if (key?.startsWith('pager:')) {
    const kind = key.slice('pager:'.length);
    const controls = element('directory-list').querySelectorAll(`.social-panel[data-kind="${CSS.escape(kind)}"] .social-row [data-social-focus]:not(:disabled)`);
    const lastVisible = Array.from(controls).findLast(control => control.getClientRects().length);
    if (lastVisible) {
      lastVisible.focus();
      return;
    }
  }
  const fallback = state.section === 'contacts' ? element('search') : element('directory-title');
  fallback.focus({ preventScroll: true });
}

function socialButton(label, key, operation, current, primary = false) {
  const button = node('button', primary ? 'social-main-action primary' : '', label);
  button.type = 'button';
  button.dataset.socialFocus = key + ':' + label;
  button.dataset.socialLock = key;
  button.disabled = socialActions.has(key);
  button.addEventListener('click', async () => {
    if (!current() || socialActions.has(key)) return;
    const focused = document.activeElement === button;
    const lock = {};
    socialActions.set(key, lock);
    for (const control of document.querySelectorAll(`[data-social-lock="${CSS.escape(key)}"]`)) control.disabled = true;
    feedback('directory-feedback');
    try {
      await operation(current);
    } catch (error) {
      if (current()) feedback('directory-feedback', errors[error.message] ?? '操作未完成，请重试。', true);
    } finally {
      if (socialActions.get(key) === lock) {
        socialActions.delete(key);
        renderSocialDirectory();
        if (focused && current() && document.activeElement === document.body) {
          restoreDirectoryFocus(button.dataset.socialFocus);
        }
      }
    }
  });
  return button;
}

function paintSocialItem(kind, item, list) {
  const account = state.account;
  const section = state.section;
  const navigation = directoryNavigation;
  const source = socialPages.get(kind);
  const current = () => account === state.account && section === state.section && navigation === directoryNavigation &&
    (kind !== 'search' || source === socialPages.get('search')) &&
    (section !== 'inbox' || kind === requestDirection);
  const request = kind === 'inbox' || kind === 'outgoing';
  const user = request ? (kind === 'inbox' ? item.sender_id : item.target_user_id) : item.user_id;
  const key = request ? 'request:' + item.request_id : 'user:' + user;
  const button = (label, operation, primary) => socialButton(label, key, operation, current, primary);
  const name = item.display_name || (request ? (kind === 'inbox' ? item.sender_username : item.target_username) : item.username)
    || contactLabel(user) || '用户名暂不可用';
  const profile = node('div', 'row-primary');
  profile.append(node('p', 'row-title', name));
  const blocked = kind === 'blocks' || blockedUsers.has(user);
  const stateLabel = request ? ({
    PENDING: '待处理', ACCEPTED: '已接受', REJECTED: '已拒绝', CANCELED: '已取消', EXPIRED: '已过期',
  })[item.state] : blocked ? '已拉黑' : item.display_name && item.username ? '@' + item.username : '';
  if (stateLabel) profile.append(node('p', 'meta', stateLabel));
  const avatar = node('span', 'avatar');
  setAvatar(avatar, name, false, blocked ? null : user);
  const identity = node('div', 'social-identity');
  identity.append(avatar, profile);
  const entry = node('article', 'row social-row');
  if (request) entry.dataset.requestId = item.request_id;
  else entry.dataset.userId = user;
  entry.append(identity);
  const actions = node('div', 'social-actions');
  const unblock = async stillCurrent => {
    if (!await confirmAction('解除对 ' + name + ' 的拉黑？', {
      label: '解除拉黑', detail: '解除后，能否私聊取决于当前好友关系。',
    }) || !stillCurrent()) return;
    await call('unblockContact', user);
    if (state.account !== account) return;
    blockedUsers.delete(user);
    invalidatePeerAvatar(user);
    reviseSocialItem('blocks', user, null);
    if (stillCurrent()) feedback('directory-feedback', '已解除拉黑。');
  };
  if (request && item.state === 'PENDING') {
    const decide = decision => async stillCurrent => {
      if (decision === 'CANCEL' && !await confirmAction('取消好友申请？', {
        label: '取消申请', detail: '取消后，对方无法接受这条申请。', destructive: true,
      })) return;
      if (!stillCurrent()) return;
      const updated = await call('decide', { requestId: item.request_id, decision });
      if (state.account !== account) return;
      const status = { ACCEPT: 'ACCEPTED', REJECT: 'REJECTED', CANCEL: 'CANCELED' }[decision];
      rememberFriendRequest(updated || { ...item, state: status }, kind);
      reviseSocialItem(kind, item.request_id, kind === 'outgoing' ? null : { ...item, ...updated, state: status });
      if (decision === 'ACCEPT') {
        contactRevision++;
        state.contacts.set(user, { user_id: user, username: name });
        socialPages.delete('contacts');
      }
      if (stillCurrent()) feedback('directory-feedback', {
        ACCEPT: '已接受好友申请。', REJECT: '已拒绝好友申请。', CANCEL: '已取消好友申请。',
      }[decision]);
    };
    if (kind === 'outgoing') actions.append(button('取消申请', decide('CANCEL')));
    else actions.append(button('接受', decide('ACCEPT'), true), button('拒绝', decide('REJECT')));
  } else if (kind === 'blocks') {
    actions.append(button('解除拉黑', unblock));
  } else if (!request) {
    const known = kind === 'contacts' || state.contacts.has(user);
    const openContact = mode => async stillCurrent => {
      const version = ++contactOpenVersion;
      const conversation = await call('open', { userId: user, encryptionMode: mode });
      if (!stillCurrent() || version !== contactOpenVersion) return;
      contactThreadReturn = {
        top: element('directory-list').scrollTop,
        focus: key + (mode === 'CLOUD' ? ':云聊天' : ':更多操作'),
      };
      await openThread({ ...conversation, peer_user_id: user }, name);
    };
    if (blocked) actions.append(button('解除拉黑', unblock));
    else if (known) actions.append(state.mode.signedDevices ? button('加密聊天', openContact('E2EE'), true) :
      button('云聊天', openContact('CLOUD'), true));
    else {
      const pending = pendingFriendRequests.get(user);
      if (pending && !(pending.expires <= Date.now())) {
        actions.append(button(pending.direction === 'inbox' ? '查看收到的申请' : '查看发出的申请', async () => {
          requestDirection = pending.direction;
          await selectSection('inbox');
          element('directory-title').focus({ preventScroll: true });
        }));
      } else {
        actions.append(button('申请好友', async stillCurrent => {
          const result = await call('requestFriend', user);
          if (state.account !== account) return;
          const direction = result.sender_id === user ? 'inbox' : 'outgoing';
          rememberFriendRequest(result, direction);
          socialPages.delete(direction);
          if (stillCurrent()) feedback('directory-feedback', direction === 'inbox'
            ? '已收到对方的申请，请在好友申请中处理。' : '好友申请已发送。');
        }, true));
      }
    }
    const menu = node('details', 'action-menu social-menu');
    const summary = node('summary', '', '⋯');
    summary.title = '更多操作';
    summary.setAttribute('aria-label', '更多操作');
    summary.dataset.socialFocus = key + ':更多操作';
    const secondary = node('div', 'menu-items');
    if (!blocked) secondary.append(button('资料', () => openProfile(user, summary)));
    if (known && !blocked && state.mode.fixtures) secondary.append(button('秘密聊天（联调）', openContact('E2EE')));
    if (known) secondary.append(button('移除好友', async stillCurrent => {
      if (!await confirmAction('移除 ' + name + '？', {
        label: '移除', destructive: true, detail: '移除后将停止后续私聊发送。重新建立好友关系需要再次发送好友申请。',
      }) || !stillCurrent()) return;
      await call('removeContact', user);
      if (state.account !== account) return;
      contactRevision++;
      state.contacts.delete(user);
      reviseSocialItem('contacts', user, null);
      if (stillCurrent()) feedback('directory-feedback', '已移除好友。');
    }));
    if (!blocked) secondary.append(button('拉黑', async stillCurrent => {
      if (!await confirmAction('拉黑 ' + name + '？', {
        label: '拉黑', destructive: true, detail: '拉黑后，你们无法互发好友申请或私聊消息。',
      }) || !stillCurrent()) return;
      await call('blockContact', user);
      if (state.account !== account) return;
      blockedUsers.add(user);
      pendingFriendRequests.delete(user);
      invalidatePeerAvatar(user);
      for (const changed of ['blocks', 'inbox', 'outgoing']) socialPages.delete(changed);
      reviseSocialItem('search', user, null);
      if (stillCurrent()) feedback('directory-feedback', '已拉黑。');
    }));
    secondary.append(button('举报', async () => openReport('USER', user, name)));
    menu.append(summary, secondary);
    actions.append(menu);
  }
  if (actions.childElementCount) entry.append(actions);
  list.append(entry);
}

function updateSocialRelationship(event, data) {
  if (event === 'contact.updated' && data.user_id) {
    contactRevision++;
    if (data.active && data.profile) {
      state.contacts.set(data.user_id, data.profile);
      reviseSocialItem('contacts', data.user_id, data.profile);
      pendingFriendRequests.delete(data.user_id);
    } else if (data.active === false) {
      state.contacts.delete(data.user_id);
      reviseSocialItem('contacts', data.user_id, null);
    }
    updateProfileActions();
  } else if (event === 'block.updated' && data.user_id) {
    if (data.blocked) {
      blockedUsers.add(data.user_id);
      reviseSocialItem('blocks', data.user_id, { user_id: data.user_id });
      pendingFriendRequests.delete(data.user_id);
      reviseSocialItem('search', data.user_id, null);
    } else {
      blockedUsers.delete(data.user_id);
      reviseSocialItem('blocks', data.user_id, null);
    }
    invalidatePeerAvatar(data.user_id);
    updateProfileActions();
  } else if (event === 'friend_request.updated' && data.request) {
    const request = data.request;
    let known = false;
    for (const kind of socialSections.inbox) {
      const page = socialPages.get(kind);
      const existing = page?.items.get(request.request_id);
      if (existing || request.state !== 'PENDING') {
        reviseSocialItem(kind, request.request_id, kind === 'outgoing' && request.state !== 'PENDING' ? null : request, true);
      }
      if (existing) {
        known = true;
        rememberFriendRequest(request, kind);
      }
    }
    if (request.state !== 'PENDING') rememberFriendRequest(request);
    if (!known && request.state === 'PENDING') {
      for (const kind of socialSections.inbox) {
        const page = socialPages.get(kind);
        if (state.section === 'inbox' && page?.loaded) void loadSocialPage(kind, page, false, true);
        else if (state.section !== 'inbox') socialPages.delete(kind);
      }
    }
  }
}

const hiddenMessages = new Set();
const conversationSettings = new Map();

function updateThreadSettings() {
  const settings = { pinned: ['置顶', '取消置顶'], muted: ['免打扰', '取消免打扰'] };
  for (const [field, labels] of Object.entries(settings)) {
    const button = element('thread-' + field);
    const enabled = Boolean(state.selected?.[field]);
    button.hidden = !state.selected;
    button.textContent = labels[Number(enabled)];
    button.setAttribute('aria-pressed', String(enabled));
  }
}

async function selectSection(section) {
  if (!Object.hasOwn(titles, section)) return;
  pendingRoomEntry = undefined;
  const list = element('directory-list');
  const changed = section !== state.section;
  if (changed) {
    directoryNavigation++;
    const previousPanel = state.section === 'settings' ? element('settings-home') : list;
    directoryScroll.set(state.section, previousPanel.scrollTop);
    list.replaceChildren();
    contactThreadReturn = undefined;
  }
  state.section = section;
  element('conversation-tools').hidden = section !== 'conversations';
  element('search-form').hidden = section !== 'contacts';
  element('friend-requests').hidden = section !== 'contacts';
  element('settings-home').hidden = section !== 'settings';
  element('directory-back').hidden = !sectionParents[section];
  element('refresh-directory').hidden = section === 'settings';
  element('compose-menu').hidden = !['conversations', 'groups'].includes(section);
  element('directory-title').textContent = titles[section];
  element('workspace').dataset.thread = 'false';
  const panel = section === 'settings' ? element('settings-home') : list;
  if (changed && section === 'settings') panel.scrollTop = directoryScroll.get(section) ?? 0;
  buttons.forEach(button => {
    if (button.dataset.section === (sectionParents[section] ?? section)) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const refresh = refreshSection({ reuseSocial: changed });
  const view = state.view;
  await refresh;
  if (changed && state.view === view && section !== 'settings') panel.scrollTop = directoryScroll.get(section) ?? 0;
}

function paintSettingsProfile(profile) {
  const name = profile?.display_name || profile?.username;
  element('settings-name').textContent = name || '个人资料';
  element('settings-handle').hidden = !profile?.username;
  element('settings-handle').textContent = profile?.username ? '@' + profile.username : '';
  setAvatar(element('settings-avatar'), name || '', false, null, profile?.avatar_png);
}

async function refreshSection({ reuseSocial = false } = {}) {
  const current = ++state.view;
  const section = state.section;
  const list = element('directory-list');
  if (section === 'settings') {
    list.replaceChildren();
    list.hidden = true;
    feedback('directory-feedback');
    const account = state.account;
    const revision = settingsProfileRevision;
    const profile = await call('profile').catch(() => null);
    if (profile && current === state.view && account === state.account && revision === settingsProfileRevision) paintSettingsProfile(profile);
    return;
  }
  list.hidden = false;
  if (section === 'devices') {
    feedback('directory-feedback');
    await refreshDevices();
    return;
  }
  if (Object.hasOwn(socialSections, section)) {
    feedback('directory-feedback');
    await refreshSocialDirectory(reuseSocial);
    return;
  }
  if (section === 'groups') {
    feedback('directory-feedback');
    const revision = contactRevision;
    void call('list', 'contacts').then(contacts => {
      if (current === state.view && revision === contactRevision) rememberContacts(contacts);
    }).catch(() => {});
    await refreshGroupDirectory(current);
    return;
  }
  feedback('directory-feedback', '加载中…');
  try {
    if (section === 'conversations') {
      if (!state.conversationPage) {
        const cached = await call('cachedConversations').catch(() => null);
        if (current !== state.view) return;
        if (cached?.items?.length) state.conversationPage = cached;
      }
      if (state.conversationPage && !list.firstElementChild) {
        renderConversations();
        list.scrollTop = directoryScroll.get(section) ?? 0;
      }
      const revision = contactRevision;
      const [result, contacts] = await Promise.all([
        call('list', 'conversations'),
        call('list', 'contacts').catch(() => null),
      ]);
      if (current !== state.view) return;
      if (contacts && revision === contactRevision) rememberContacts(contacts);
      state.conversationPage = result;
      for (const item of result.items) applyConversationSettings(item);
      feedback('directory-feedback');
      renderConversations();
      return;
    }
  } catch (error) {
    if (current === state.view) feedback('directory-feedback', errors[error.message] ?? '加载未完成，请刷新后重试。', true);
  }
}

function conversationLabel(item) {
  return item.type === 'DIRECT'
    ? state.contacts.get(item.peer_user_id)?.display_name || state.contacts.get(item.peer_user_id)?.username || item.peer_username || '用户名暂不可用'
    : item.group_name || '群聊';
}

const peerAvatars = new Map();
const avatarRequests = new WeakMap();

function invalidatePeerAvatar(userId, photo) {
  peerAvatars.delete(userId);
  if (photo !== undefined) rememberPeerAvatar(userId, Promise.resolve(photo));
  for (const avatar of document.querySelectorAll('.avatar[data-user-id]')) {
    if (avatar.dataset.userId !== userId) continue;
    setAvatar(avatar, avatar.textContent, false, userId);
  }
}

function rememberPeerAvatar(userId, photo) {
  peerAvatars.set(userId, { photo, until: Date.now() + 60000 });
  if (peerAvatars.size > 128) peerAvatars.delete(peerAvatars.keys().next().value);
}

function peerAvatar(userId) {
  const cached = peerAvatars.get(userId);
  if (cached?.until > Date.now()) return cached.photo;
  const photo = call('profile', userId).then(profile => profile.avatar_png, () => null);
  peerAvatars.delete(userId);
  rememberPeerAvatar(userId, photo);
  return photo;
}

function setAvatar(avatar, label, group, userId, photo) {
  const initial = Array.from(label.trim())[0];
  avatar.textContent = initial?.toUpperCase() || (group ? '群' : '·');
  avatar.dataset.tone = String((initial?.codePointAt(0) || 0) % 4);
  avatar.dataset.group = group;
  avatar.setAttribute('aria-hidden', 'true');
  avatarRequests.delete(avatar);
  delete avatar.dataset.userId;
  const show = png => {
    if (!png) return;
    const image = node('img');
    image.alt = '';
    image.addEventListener('error', () => image.remove(), { once: true });
    avatar.append(image);
    image.src = 'data:image/png;base64,' + png;
  };
  if (!userId) {
    show(photo);
    return;
  }
  avatar.dataset.userId = userId;
  const account = state.account;
  const request = peerAvatar(userId);
  avatarRequests.set(avatar, request);
  void request.then(png => {
    if (state.account === account && avatarRequests.get(avatar) === request) show(png);
  });
}

function renderConversations({ resetScroll = false } = {}) {
  if (state.section !== 'conversations' || !state.conversationPage) return;
  const list = element('directory-list');
  const search = element('conversation-search');
  const focused = document.activeElement?.dataset.conversationId;
  const query = search.value.trim().toLowerCase().replace(/^@/, '');
  const source = state.conversationPage;
  const { items = [], next_page_token: next } = source;
  const filtered = items.filter(item => {
    if (query && !conversationLabel(item).toLowerCase().includes(query)) return false;
    switch (state.conversationFilter) {
      case 'unread': return item.unread_count > 0;
      case 'direct': return item.type === 'DIRECT';
      case 'group': return item.type === 'GROUP';
      case 'channel': return item.type === 'CHANNEL';
      default: return true;
    }
  }).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  const scrollTop = list.scrollTop;
  list.replaceChildren();
  if (!filtered.length) {
    const noMatch = Boolean(query || state.conversationFilter !== 'all');
    const empty = node('div', 'directory-empty');
    empty.append(node('p', 'empty', noMatch
      ? '当前列表没有匹配的会话。' : '暂无会话。可从联系人发起聊天。'));
    const nextAction = makeButton(noMatch ? '清除筛选' : '查看联系人', async () => {
      if (noMatch) {
        search.value = '';
        setConversationFilter('all');
        renderConversations({ resetScroll: true });
        search.focus();
      } else {
        await selectSection('contacts');
        if (state.section === 'contacts') element('search').focus();
      }
    });
    nextAction.className = 'quiet';
    empty.append(nextAction);
    list.append(empty);
  }
  for (const item of filtered) paintConversationRow(item, list);
  if (next) {
    const version = state.view;
    const paging = source === pagingConversationSource;
    const more = node('button', 'conversation-more', paging ? '正在加载…' : '加载更多会话');
    more.type = 'button';
    more.disabled = paging;
    more.addEventListener('click', () => {
      if (source !== state.conversationPage || source === pagingConversationSource) return;
      const focusedMore = document.activeElement === more;
      void action(more, 'directory-feedback', async () => {
        pagingConversationSource = source;
        more.textContent = '正在加载…';
        try {
          const page = await call('list', { kind: 'conversations', pageToken: next });
          if (version !== state.view || source !== state.conversationPage) return;
          const restoreFocus = focusedMore && [more, document.body].includes(document.activeElement);
          for (const item of page.items) applyConversationSettings(item);
          const merged = new Map([...items, ...page.items].map(item => [item.conversation_id, item]));
          state.conversationPage = { ...page, items: [...merged.values()] };
          renderConversations();
          if (restoreFocus) {
            const previousIds = new Set(items.map(item => item.conversation_id));
            const firstNew = Array.from(list.querySelectorAll('[data-conversation-id]'))
              .find(row => !previousIds.has(row.dataset.conversationId));
            (firstNew || list.querySelector('.conversation-more') || search).focus();
          }
        } finally {
          if (pagingConversationSource === source) {
            pagingConversationSource = undefined;
            const visiblePager = source === state.conversationPage && list.querySelector('.conversation-more');
            if (visiblePager) {
              visiblePager.disabled = false;
              visiblePager.textContent = '加载更多会话';
            }
          }
        }
      });
    });
    list.append(more);
  }
  list.scrollTop = resetScroll ? 0 : scrollTop;
  if (focused) {
    (list.querySelector(`[data-conversation-id="${CSS.escape(focused)}"]`) || search).focus({ preventScroll: true });
  }
}

function updateSelectedConversation() {
  for (const row of element('directory-list').querySelectorAll('[data-conversation-id]')) {
    if (row.dataset.conversationId === state.selected?.conversation_id) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
  }
}

function paintConversationRow(item, list) {
  const label = conversationLabel(item);
  const control = makeButton('', () => {
    if (roomIsBanned(item)) return showRoomBanned(item, true);
    return item.type === 'GROUP' && item.encryption_mode !== 'CLOUD' && item.crypto_protocol !== 'MLS_1'
      ? openGroup(item.group_id, control) : openThread(item, label);
  });
  control.className = 'row conversation-row';
  control.dataset.conversationId = item.conversation_id;
  control.dataset.unread = String(item.unread_count > 0);
  if (item.conversation_id === state.selected?.conversation_id) control.setAttribute('aria-current', 'true');
  const identity = node('div', 'row-primary');
  const mode = item.type === 'DIRECT' ? (item.encryption_mode === 'CLOUD' ? '云聊天' :
    item.crypto_protocol === 'MLS_1' ? '加密聊天' : '秘密聊天（联调）') : item.type === 'CHANNEL' ? '频道' : '群聊';
  const details = node('p', 'meta conversation-meta');
  details.append(node('span', 'conversation-type', mode));
  if (roomIsBanned(item)) details.append(node('span', 'conversation-state', '已封禁'));
  else if (item.publishing_paused) details.append(node('span', 'conversation-state', '已暂停发布'));
  if (item.pinned) details.append(node('span', 'conversation-state', '已置顶'));
  if (item.muted) details.append(node('span', 'conversation-state', '免打扰'));
  identity.append(node('p', 'row-title', label), details);
  const avatar = node('span', 'avatar');
  setAvatar(avatar, label, item.type === 'GROUP', item.peer_user_id);
  control.append(avatar, identity);
  if (item.unread_count > 0) {
    const count = node('span', 'count', item.unread_count > 99 ? '99+' : String(item.unread_count));
    count.dataset.muted = Boolean(item.muted);
    count.setAttribute('aria-hidden', 'true');
    control.append(count, node('span', 'visually-hidden', `${item.unread_count} 条未读`));
  }
  list.append(control);
}

const deviceNames = { ACTIVE: '已授权', PENDING_VERIFICATION: '待验证', REVOKED: '已撤销' };
const deviceDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
let devicePage;
let pendingDeviceOperation;
let pollingVerification = false;
let pendingDeviceTimer;
let deviceApproval;

function deviceTime(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? deviceDate.format(time) : '';
}

function paintPendingDevice(result) {
  clearTimeout(pendingDeviceTimer);
  const id = element('pending-device-verification-id');
  const info = element('pending-device-verification');
  const expiry = element('pending-device-verification-expiry');
  const verification = result?.verification_id;
  const expires = Date.parse(result?.expires_at);
  const expired = Number.isFinite(expires) && expires <= Date.now();
  const value = verification && !expired ? verification : '';
  info.hidden = !verification;
  id.value = value;
  const key = element('pending-device-fingerprint');
  key.hidden = !value || !result?.fingerprint;
  key.textContent = key.hidden ? '' : '设备指纹 ' + result.fingerprint;
  id.hidden = !value;
  info.querySelector('p.meta').hidden = expired;
  expiry.hidden = !verification || !Number.isFinite(expires);
  expiry.textContent = !verification || !Number.isFinite(expires) ? '' :
    expired ? '设备验证请求已过期，请重新验证设备。' : '有效至 ' + deviceTime(result.expires_at);
  if (verification && Number.isFinite(expires) && !expired) {
    pendingDeviceTimer = setTimeout(() => {
      if (state.account === result) paintPendingDevice(result);
    }, Math.min(expires - Date.now() + 10, 2_147_483_647));
  }
}

async function verifyPendingDevice(method) {
  const account = state.account;
  if (account?.device_status !== 'PENDING_VERIFICATION' || pendingDeviceOperation) return;
  const operation = {};
  pendingDeviceOperation = operation;
  const activate = element('activate-device');
  const check = element('check-device');
  activate.disabled = check.disabled = true;
  feedback('auth-feedback', method === 'activate' ? '正在验证设备…' : '正在查询设备状态…');
  const current = () => pendingDeviceOperation === operation && state.account === account;
  try {
    const result = await call(method);
    if (current()) showAccount(result);
  } catch (error) {
    if (current()) feedback('auth-feedback', operationError(error, '无法完成设备验证，请重试。'), true);
  } finally {
    if (pendingDeviceOperation === operation) {
      pendingDeviceOperation = undefined;
      activate.disabled = !(state.mode.fixtures || state.mode.signedDevices);
      check.disabled = false;
    }
  }
}

function devicePageCurrent(page) {
  return devicePage === page && page.account === state.account && state.section === 'devices';
}

function renderDevices(page) {
  if (!devicePageCurrent(page)) return;
  const list = element('directory-list');
  const active = document.activeElement;
  const restoreRow = active.closest('[data-device-id]')?.dataset.deviceId;
  const restorePager = active.id === 'load-more-devices';
  const top = list.scrollTop;
  list.replaceChildren();
  for (const item of page.items.values()) paintDeviceRow(list, page, item);

  const status = page.error || (page.loading ? '正在加载登录设备…' : page.loaded && !page.items.size ? '暂无设备记录。' : '');
  if (status) {
    const result = node('p', 'feedback device-list-status', status);
    result.id = 'device-list-status';
    result.setAttribute('role', 'status');
    result.dataset.error = String(Boolean(page.error));
    list.append(result);
  }
  let more;
  if (page.cursor || page.error || restorePager && page.loading) {
    more = node('button', 'device-pager', page.error ? '重试加载设备' : '加载更多设备');
    more.type = 'button';
    more.id = 'load-more-devices';
    more.setAttribute('aria-disabled', String(page.loading));
    more.onclick = () => {
      if (!page.loading) void loadDevices(page, page.error ? page.retryMore : true);
    };
    list.append(more);
  }
  list.scrollTop = top;
  if (restoreRow) {
    const restored = list.querySelector('[data-device-id="' + CSS.escape(restoreRow) + '"]');
    (restored?.querySelector('button') ?? restored ?? element('directory-title')).focus({ preventScroll: true });
  } else if (restorePager) {
    (more ?? list.querySelector('.device-row:last-of-type') ?? element('directory-title')).focus({ preventScroll: true });
  }
}

function paintDeviceRow(list, page, item) {
  const own = item.device_id === state.account?.device_id;
  const name = item.device_name || item.device_id;
  const actions = [];
  const approve = !own && item.status === 'PENDING_VERIFICATION' && (state.mode.fixtures || state.mode.signedDevices);
  const revoke = !own && item.status === 'ACTIVE';
  if (approve || revoke) {
    const button = node('button', revoke ? 'quiet danger' : '', approve ? '批准' : '撤销');
    button.type = 'button';
    button.setAttribute('aria-disabled', String(page.loading || page.pending.has(item.device_id)));
    button.onclick = () => void manageDevice(page, item, approve);
    actions.push(button);
  }
  const entry = row(list, name, '', actions);
  entry.classList.add('device-row');
  entry.dataset.deviceId = item.device_id;
  entry.tabIndex = -1;
  const details = entry.querySelector('.row-primary');
  const status = node('p', 'meta device-row-status', [own ? '当前设备' : '', deviceNames[item.status] || item.status].filter(Boolean).join(' · '));
  status.dataset.status = item.status;
  details.append(status);
  const meta = node('div', 'device-row-meta');
  const lastSeen = deviceTime(item.last_seen_at);
  if (lastSeen) meta.append(node('p', 'meta', '最近活动 ' + lastSeen));
  if (typeof item.fingerprint === 'string' && item.fingerprint) {
    const fingerprint = node('p', 'meta', '指纹 ' + item.fingerprint.slice(0, 12));
    fingerprint.title = item.fingerprint;
    meta.append(fingerprint);
  }
  if (meta.childElementCount) details.append(meta);
  const result = page.results.get(item.device_id);
  const busy = page.pending.has(item.device_id);
  if (result || busy) {
    const status = node('p', 'feedback device-row-feedback', result?.message || '正在处理设备…');
    status.setAttribute('role', 'status');
    status.dataset.error = String(Boolean(result?.error));
    details.append(status);
  }
}

async function refreshDevices() {
  if (!devicePage || devicePage.account !== state.account) {
    devicePage = { account: state.account, items: new Map(), pending: new Set(), results: new Map(), request: 0 };
  }
  await loadDevices(devicePage);
}

async function loadDevices(page, more = false) {
  if (!devicePageCurrent(page) || more && (page.loading || !page.cursor)) return;
  const request = ++page.request;
  const navigation = directoryNavigation;
  const current = () => devicePageCurrent(page) && navigation === directoryNavigation && request === page.request;
  const minimum = more ? 0 : Math.max(page.items.size, page.loading ? page.minimum : 0);
  page.minimum = more ? page.items.size + 1 : minimum;
  page.loading = true;
  page.error = '';
  renderDevices(page);
  try {
    const read = pageToken => call('list', pageToken ? { kind: 'devices', pageToken } : 'devices');
    const data = await readDirectoryPages(read, 'device_id', more ? new Map(page.items) : new Map(),
      more ? page.cursor : undefined, minimum, current);
    if (data && current()) Object.assign(page, data, { loaded: true });
  } catch (error) {
    if (current()) {
      page.error = operationError(error, '无法加载登录设备，请重试。');
      page.retryMore = more;
    }
  } finally {
    if (current()) {
      page.loading = false;
      renderDevices(page);
    }
  }
}

async function manageDevice(page, item, approve) {
  const id = item.device_id;
  if (!devicePageCurrent(page) || page.loading || page.pending.has(id) || id === state.account?.device_id) return;
  const navigation = directoryNavigation;
  const accountCurrent = () => devicePage === page && page.account === state.account;
  const visible = () => accountCurrent() && devicePageCurrent(page) && navigation === directoryNavigation;
  const expected = approve ? 'PENDING_VERIFICATION' : 'ACTIVE';
  const currentDevice = () => visible() && !page.loading && page.items.get(id)?.status === expected;
  if (!currentDevice()) return;
  const name = item.device_name || id;
  page.pending.add(id);
  page.results.delete(id);
  renderDevices(page);
  const perform = async (verificationId, fingerprint) => {
    if (!currentDevice()) throw new Error('STATE_CONFLICT');
    if (approve) await call('approve', { deviceId: id, verificationId, fingerprint });
    else await call('revoke', id);
    if (!accountCurrent()) return;
    page.items.set(id, { ...item, ...page.items.get(id), status: approve ? 'ACTIVE' : 'REVOKED' });
    if (visible()) page.results.set(id, { message: (approve ? '已批准' : '已撤销') + '「' + name + '」。' });
    if (devicePageCurrent(page)) void loadDevices(page);
  };
  try {
    if (approve) {
      await openDeviceApproval(item, perform);
    } else if (await confirmAction('撤销此设备？', {
      label: '撤销设备', detail: '「' + name + '」会退出登录，并失去访问此账号的权限。', destructive: true,
    }) && visible()) {
      await perform();
    }
  } catch (error) {
    if (visible()) page.results.set(id, { error: true, message: operationError(error, '无法撤销设备，请重试。') });
  } finally {
    page.pending.delete(id);
    if (devicePageCurrent(page)) {
      renderDevices(page);
      if (visible() && document.activeElement === document.body && !document.querySelector('dialog[open]')) {
        const row = element('directory-list').querySelector('[data-device-id="' + CSS.escape(id) + '"]');
        (row?.querySelector('button') ?? row)?.focus({ preventScroll: true });
      }
    }
  }
}

function openDeviceApproval(item, perform) {
  const dialog = element('device-approval-dialog');
  if (dialog.open) return;
  const form = element('device-approval-form');
  const input = element('device-approval-id');
  const fingerprint = element('device-approval-fingerprint');
  const session = { pending: false, perform };
  deviceApproval = session;
  element('device-approval-name').textContent = item.device_name || item.device_id;
  fingerprint.hidden = !item.fingerprint;
  fingerprint.textContent = item.fingerprint ? '设备指纹 ' + item.fingerprint : '';
  form.reset();
  element('device-fingerprint-field').hidden = !state.mode.signedDevices;
  element('device-fingerprint-input').required = Boolean(state.mode.signedDevices);
  feedback('device-approval-feedback');
  dialog.showModal();
  input.focus();
  return new Promise(resolve => dialog.addEventListener('close', () => {
    if (deviceApproval === session) {
      deviceApproval = undefined;
      form.reset();
      setDeviceApprovalBusy(false);
    }
    resolve();
  }, { once: true }));
}

function setDeviceApprovalBusy(busy) {
  const form = element('device-approval-form');
  element('device-approval-id').readOnly = busy;
  for (const button of form.querySelectorAll('button')) button.setAttribute('aria-disabled', String(busy));
}

function bindDeviceApproval() {
  const dialog = element('device-approval-dialog');
  const form = element('device-approval-form');
  element('device-approval-cancel').onclick = () => {
    if (!deviceApproval?.pending) dialog.close();
  };
  dialog.addEventListener('cancel', event => {
    if (deviceApproval?.pending) event.preventDefault();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const approval = deviceApproval;
    if (!approval || approval.pending) return;
    const input = element('device-approval-id');
    const verification = input.value.trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(verification)) {
      feedback('device-approval-feedback', '请输入待验证设备显示的验证 ID。', true);
      input.focus();
      return;
    }
    approval.pending = true;
    setDeviceApprovalBusy(true);
    feedback('device-approval-feedback', '正在批准设备…');
    try {
      await approval.perform(verification, element('device-fingerprint-input').value.trim().toLowerCase());
      if (deviceApproval === approval && dialog.open) dialog.close();
    } catch (error) {
      if (deviceApproval !== approval || !dialog.open) return;
      feedback('device-approval-feedback', operationError(error, '无法批准设备，请重试。'), true);
    } finally {
      if (deviceApproval === approval) {
        approval.pending = false;
        setDeviceApprovalBusy(false);
      }
    }
  });
}

bindDeviceApproval();

let groupDirectory;

const groupLists = {
  rooms: { title: '我的群聊', label: '群聊', id: 'conversation_id', read: pageToken => call('listGroups', { pageToken }) },
  invites: { title: '群邀请', label: '群邀请', id: 'invite_id', read: pageToken => call('groupInvites', pageToken) },
};

async function readDirectoryPages(read, id, items, cursor, minimum, current) {
  const visited = new Set();
  do {
    const page = await read(cursor);
    if (!current()) return;
    for (const item of page.items) items.set(item[id], item);
    visited.add(cursor);
    cursor = page.next_page_token;
  } while (cursor && !visited.has(cursor) && items.size < minimum);
  return { items, cursor: visited.has(cursor) ? undefined : cursor };
}

function groupStatus(container, message, error = false) {
  const status = node('p', error ? 'feedback room-section-state' : 'meta room-section-state', message);
  status.dataset.error = String(error);
  status.setAttribute('role', 'status');
  container.append(status);
  return status;
}

function renderGroupDirectoryPage(directory, kind) {
  const list = element('directory-list');
  const top = list.scrollTop;
  const page = directory[kind];
  const { label } = groupLists[kind];
  const focused = page.content.contains(document.activeElement);
  const focus = document.activeElement?.dataset.groupDirectoryFocus;
  const inviteFocus = document.activeElement?.closest('[data-invite-id]')?.dataset.inviteId;
  page.content.replaceChildren();
  if (kind === 'rooms') {
    for (const item of page.items.values()) {
      if (item.type === 'DIRECT') continue;
      paintConversationRow(item, page.content);
      page.content.lastElementChild.dataset.groupDirectoryFocus = item.conversation_id;
    }
  } else {
    const statuses = { PENDING: '待处理', ACCEPTED: '已接受', REJECTED: '已拒绝', EXPIRED: '已过期', CANCELED: '已取消' };
    for (const item of page.items.values()) {
      const decide = (decision, label) => {
        const button = node('button', '', label);
        button.type = 'button';
        button.dataset.groupDirectoryFocus = item.invite_id + decision;
        button.setAttribute('aria-disabled', String(directory.decisions.has(item.invite_id)));
        button.onclick = () => void decideDirectoryGroupInvite(directory, item, decision);
        return button;
      };
      const controls = item.state === 'PENDING' ? [decide('ACCEPT', '接受'), decide('REJECT', '拒绝')] : [];
      const invite = row(page.content, item.group_name || item.group_id, statuses[item.state] || item.state, controls);
      invite.dataset.inviteId = item.invite_id;
      invite.tabIndex = -1;
    }
  }
  if (page.loading) groupStatus(page.content, '正在加载' + label + '…');
  else if (page.error) groupStatus(page.content, page.error, true);
  else if (page.loaded && !page.cursor && !page.content.childElementCount) groupStatus(page.content, '暂无' + label + '。');
  let pager;
  if (page.cursor || page.error || focus === kind + ':more' && page.loading) {
    pager = node('button', '', page.error ? '重试加载' + label : '加载更多' + label);
    pager.type = 'button';
    pager.dataset.groupDirectoryFocus = kind + ':more';
    pager.setAttribute('aria-disabled', String(page.loading));
    pager.onclick = () => {
      if (!page.loading) void loadGroupDirectoryPage(directory, kind, page.error ? page.retryMore : true);
    };
    page.content.append(pager);
  }
  list.scrollTop = top;
  if (focused && focus) {
    const replacement = page.content.querySelector('[data-group-directory-focus="' + CSS.escape(focus) + '"]');
    const invite = inviteFocus && page.content.querySelector('[data-invite-id="' + CSS.escape(inviteFocus) + '"]');
    (replacement || invite || pager || page.content.lastElementChild)?.focus({ preventScroll: true });
  }
}

async function loadGroupDirectoryPage(directory, kind, more = false) {
  const page = directory[kind];
  if (more && (page.loading || !page.cursor)) return;
  const request = ++page.request;
  const navigation = directoryNavigation;
  const current = () => groupDirectory === directory && directory.account === state.account &&
    state.section === 'groups' && navigation === directoryNavigation && request === page.request;
  const { id, read, label } = groupLists[kind];
  page.loading = true;
  page.error = '';
  renderGroupDirectoryPage(directory, kind);
  try {
    const next = await readDirectoryPages(read, id, more ? new Map(page.items) : new Map(),
      more ? page.cursor : undefined, more ? 0 : page.items.size, current);
    if (next && current()) {
      Object.assign(page, next, { loaded: true });
      if (kind === 'rooms') for (const item of next.items.values()) applyConversationSettings(item);
    }
  } catch (error) {
    if (current()) {
      page.error = operationError(error, '无法加载' + label + '，请重试。');
      page.retryMore = more;
    }
  } finally {
    if (current()) {
      page.loading = false;
      renderGroupDirectoryPage(directory, kind);
    }
  }
}

async function refreshGroupDirectory(current) {
  const list = element('directory-list');
  const kinds = Object.keys(groupLists);
  if (groupDirectory?.account !== state.account || !groupDirectory) {
    const directory = { account: state.account, decisions: new Set() };
    for (const kind of kinds) {
      const panel = node('section', 'room-directory-section');
      const content = node('div', 'room-directory-content');
      panel.append(node('h2', 'group-list-title', groupLists[kind].title), content);
      directory[kind] = { panel, content, items: new Map(), request: 0 };
    }
    groupDirectory = directory;
  }
  const directory = groupDirectory;
  if (current !== state.view) return;
  if (directory.rooms.panel.parentElement !== list) list.replaceChildren(...kinds.map(kind => directory[kind].panel));
  await Promise.all(kinds.map(kind => loadGroupDirectoryPage(directory, kind)));
}

async function decideDirectoryGroupInvite(directory, invite, decision) {
  const id = invite.invite_id;
  if (directory.decisions.has(id) || directory.invites.items.get(id)?.state !== 'PENDING') return;
  directory.decisions.add(id);
  const current = () => groupDirectory === directory && directory.account === state.account;
  const navigation = directoryNavigation;
  const visible = () => current() && state.section === 'groups' && directoryNavigation === navigation;
  renderGroupDirectoryPage(directory, 'invites');
  feedback('directory-feedback');
  try {
    const item = await call('decideGroupInvite', { inviteId: id, decision });
    if (!current()) return;
    directory.invites.items.set(id, { ...invite, ...item });
    if (visible()) {
      await loadGroupDirectoryPage(directory, 'invites');
      if (visible()) {
        if (decision === 'ACCEPT') void loadGroupDirectoryPage(directory, 'rooms');
        feedback('directory-feedback', decision === 'ACCEPT' ? '已接受邀请。' : '已拒绝邀请。');
      }
    }
  } catch (error) {
    if (visible()) feedback('directory-feedback', operationError(error, '无法处理邀请，请重试。'), true);
  } finally {
    directory.decisions.delete(id);
    if (current() && state.section === 'groups') renderGroupDirectoryPage(directory, 'invites');
  }
}

const groupDialog = element('group-dialog');
element('group-state').setAttribute('role', 'status');
const groupRoles = { OWNER: '群主', ADMIN: '管理员', MEMBER: '成员' };
const groupSections = ['group-identity', 'group-chat-actions', 'group-invitations-section', 'group-settings-section',
  'group-topics-section', 'group-members-section', 'group-exit-actions'];
let groupView;
let roomThreadRevision = 0;
let pendingRoomEntry;

function operationError(error, fallback) {
  return error.message === 'NETWORK_UNAVAILABLE' ? '无法连接服务器，请检查网络后重试。'
    : errors[error.message] ?? fallback;
}

function groupManager(group) {
  return group?.role === 'OWNER' || group?.role === 'ADMIN';
}

function groupCanSend(group) {
  if (group?.banned || group?.publishing_paused) return false;
  return groupManager(group) || group?.role === 'MEMBER' && group.type === 'GROUP' && group.members_can_send === true;
}

function roomIsBanned(room) {
  return room.banned === true || conversationSettings.get(room.conversation_id)?.banned === true;
}

function showRoomAccessNotice(title, detail) {
  element('room-access-title').textContent = title;
  element('room-access-detail').textContent = detail;
  const dialog = element('room-access-dialog');
  if (!dialog.open && !element('account-disabled-dialog').open) dialog.showModal();
}

function roomAccessUnavailable() {
  showRoomAccessNotice('暂时无法进入会话', '无法连接当前节点以确认会话状态，请联网后重试。');
}

function showRoomBanned(room, entering = false) {
  const listed = state.conversationPage?.items.find(item => item.group_id === room.group_id)
    ?? Array.from(groupDirectory?.rooms.items.values() ?? []).find(item => item.group_id === room.group_id);
  const id = room.conversation_id ?? listed?.conversation_id;
  if (id) conversationSettings.set(id, { ...conversationSettings.get(id), banned: true });
  if (listed) listed.banned = true;
  entering ||= pendingRoomEntry?.group_id === room.group_id || pendingRoomEntry?.parent?.group_id === room.group_id;
  if (entering) pendingRoomEntry = undefined;
  if (groupCurrent(groupView) && groupView.id === room.group_id) {
    closeGroupPrompts();
    groupDialog.close();
  }
  if (state.selected && (entering || state.selected.group_id === room.group_id || state.selected.parent?.group_id === room.group_id)) {
    closeGroupPrompts();
    if (element('trust-dialog').open) element('trust-dialog').close();
    closeMediaViewer();
    releaseVoiceMessage();
    leaveRoomThread();
    updateSelectedConversation();
  }
  if (state.section === 'conversations') renderConversations();
  else if (state.section === 'groups' && groupDirectory) renderGroupDirectoryPage(groupDirectory, 'rooms');
  const kind = (room.type ?? listed?.type) === 'CHANNEL' ? '频道' : '群组';
  showRoomAccessNotice(kind + '已封禁', '此' + kind + '已被当前节点管理员封禁，暂时无法进入。');
}

function groupCurrent(view, revision = view?.revision) {
  return view && view === groupView && groupDialog.open && view.account === state.account && view.revision === revision;
}

function groupReady(view, revision) {
  return groupCurrent(view, revision) && view.ready;
}

function resetGroupControls() {
  for (const id of groupSections) element(id).hidden = true;
  for (const id of ['group-chat-actions', 'group-invite-actions', 'group-requests', 'room-actions', 'group-topics',
    'group-members', 'group-exit-actions']) element(id).replaceChildren();
  element('invite-group').hidden = true;
  element('group-report').hidden = true;
  element('retry-group').hidden = true;
}

function openGroup(groupId, opener = document.activeElement) {
  pendingRoomEntry = undefined;
  closeMediaViewer();
  const view = {
    id: groupId, account: state.account, navigation: directoryNavigation, opener, revision: 0,
    locks: new Set(), sections: new Map(), members: new Map(), scrollTop: 0,
  };
  groupView = view;
  element('invite-group').reset();
  const title = element('group-title');
  title.textContent = '群聊';
  title.removeAttribute('title');
  if (!groupDialog.open) groupDialog.showModal();
  groupDialog.scrollTop = 0;
  void loadGroupDetails(view);
}

async function loadGroupDetails(view) {
  if (!groupCurrent(view)) return;
  const revision = ++view.revision;
  if (view.ready) view.scrollTop = groupDialog.scrollTop;
  view.ready = false;
  resetGroupControls();
  element('group-state').textContent = view.detail ? '正在核对群资料与权限…' : '正在加载群资料…';
  feedback('group-feedback');
  try {
    const detail = await call('groupDetails', view.id);
    if (!groupCurrent(view, revision)) return;
    if (detail.banned) return showRoomBanned(detail);
    if (!Object.hasOwn(groupRoles, detail.role)) {
      element('group-state').textContent = '你的群成员资格已变更。';
      if (state.selected?.group_id === view.id) leaveRoomThread();
      return;
    }
    const previous = view.detail?.role;
    if (previous === 'OWNER' && detail.role !== 'OWNER' ||
        previous === 'ADMIN' && detail.role === 'MEMBER') closeGroupPrompts();
    view.detail = detail;
    view.ready = true;
    if (state.selected?.group_id === view.id && state.selected.roomPermissionsPending && !state.selected.roomPermissionsLoading) {
      void refreshRoomThread(view.id, true).catch(() => {});
    }
    paintGroupIdentity(detail);
    const manager = groupManager(detail);
    const channel = detail.type === 'CHANNEL';
    const cloud = detail.encryption_mode === 'CLOUD';
    const work = [];
    if (cloud || detail.crypto_protocol === 'MLS_1') {
      const chat = element('group-chat-actions');
      chat.hidden = false;
      chat.append(groupButton(view, channel ? '打开频道' : '打开聊天', 'chat', async () => {
        view.restoreFocus = false;
        groupDialog.close();
        await openThread({ ...detail, can_send: groupCanSend(detail) }, detail.name);
      }));
      if (manager) {
        renderGroupInviteActions(view);
        work.push(loadGroupRequests(view));
      }
      if (detail.role === 'OWNER') renderGroupSettings(view);
      if (!channel && cloud) work.push(loadGroupTopics(view));
    }
    if (manager) {
      element('group-invitations-section').hidden = false;
      element('invite-group').hidden = false;
      element('group-friends').replaceChildren(...Array.from(state.contacts.values())
        .filter(contact => !blockedUsers.has(contact.user_id))
        .map(contact => new Option(contact.display_name || contact.username, contact.user_id)));
    }
    if (detail.role !== 'OWNER' && detail.self_user_id) {
      const exit = element('group-exit-actions');
      exit.hidden = false;
      const label = channel ? '取消订阅' : '退出群聊';
      exit.append(groupButton(view, label, 'leave', async current => {
        if (!await confirmAction(channel ? '取消订阅此频道？' : '退出此群聊？', { label, destructive: true }) || !current()) return;
        await call('removeGroupMember', { groupId: view.id, userId: detail.self_user_id, leavingConversation: detail.conversation_id });
        if (state.account !== view.account) return;
        if (state.selected?.group_id === view.id) leaveRoomThread();
        if (groupCurrent(view)) groupDialog.close();
        if (['conversations', 'groups'].includes(state.section)) await refreshSection();
      }));
    }
    if (!channel || manager) {
      element('group-members-title').textContent = channel ? '订阅者' : '群成员';
      element('group-members-section').hidden = false;
      view.membersLoading = false;
      work.push(loadGroupMembers(view));
    } else {
      view.members.clear();
      view.memberCursor = undefined;
    }
    await Promise.all(work);
    if (groupReady(view, revision)) groupDialog.scrollTop = view.scrollTop;
  } catch (error) {
    if (!groupCurrent(view, revision)) return;
    if (error.message === 'ROOM_BANNED') return showRoomBanned(view.detail ?? { group_id: view.id });
    if (error.message === 'NETWORK_UNAVAILABLE' && !view.detail) {
      groupDialog.close();
      return roomAccessUnavailable();
    }
    const gone = error.message === 'RESOURCE_NOT_FOUND' && (view.detail || state.selected?.group_id === view.id);
    element('group-state').textContent = gone ? '你当前无法查看此群资料。' : '无法加载群资料。';
    feedback('group-feedback', operationError(error, '请重试。'), true);
    element('retry-group').hidden = false;
    if (gone && state.selected?.group_id === view.id) leaveRoomThread();
  }
}

function paintGroupIdentity(detail) {
  const title = element('group-title');
  title.textContent = title.title = detail.name || detail.group_id;
  element('group-description').textContent = detail.description || '暂无简介';
  setAvatar(element('group-avatar'), detail.name || '群', false, null, detail.avatar_png);
  element('group-identity').hidden = false;
  const channel = detail.type === 'CHANNEL';
  const kind = channel ? '频道' : detail.encryption_mode === 'CLOUD' ? '云群聊' : '秘密群聊';
  const role = channel && detail.role === 'MEMBER' ? '订阅者' : groupRoles[detail.role];
  const info = [kind, '你的身份：' + role];
  if (Number.isSafeInteger(detail.member_count)) info.push(detail.member_count + (channel ? ' 位订阅者' : ' 位成员'));
  if (detail.public_name) info.push('@' + detail.public_name);
  if (detail.encryption_mode !== 'CLOUD') info.push(detail.crypto_state === 'READY' ? '群密钥已就绪' : '等待群密钥更新');
  element('group-state').textContent = info.join(' · ');
  element('group-report').textContent = channel ? '举报频道' : '举报群聊';
  element('group-report').hidden = false;
}

function updateGroupLock(view, key) {
  for (const control of groupDialog.querySelectorAll('[data-group-lock="' + CSS.escape(key) + '"]')) {
    control.setAttribute('aria-disabled', String(view.locks.has(key)));
    if (control.type === 'checkbox') control.disabled = view.locks.has(key);
  }
}

async function groupAction(view, revision, key, perform, feedbackId) {
  const current = () => groupReady(view, revision);
  if (!current() || view.locks.has(key)) return;
  view.locks.add(key);
  updateGroupLock(view, key);
  feedback(feedbackId);
  try {
    await perform(current);
  } catch (error) {
    if (current()) feedback(feedbackId, operationError(error, '操作未完成，请重试。'), true);
  } finally {
    view.locks.delete(key);
    if (groupCurrent(view)) updateGroupLock(view, key);
  }
}

function groupButton(view, label, key, perform, feedbackId = 'group-feedback') {
  const revision = view.revision;
  const button = node('button', '', label);
  button.type = 'button';
  button.dataset.groupLock = key;
  button.setAttribute('aria-disabled', String(view.locks.has(key)));
  button.onclick = () => void groupAction(view, revision, key, perform, feedbackId);
  return button;
}

function renderGroupInviteActions(view) {
  element('group-invite-actions').append(
    groupButton(view, '生成邀请链接', 'links', async current => {
      const { token, url } = await call('room', { operation: 'link', target: view.id, body: { hours: 24 } });
      if (current()) await roomInput('邀请链接 · 24 小时有效', url ?? 'blackhole://invite/' + token, true);
    }),
    groupButton(view, '撤销邀请链接', 'links', async current => {
      if (!await confirmAction('撤销所有邀请链接？', { label: '撤销', destructive: true }) || !current()) return;
      await call('room', { operation: 'revoke', target: view.id });
      if (current()) feedback('group-feedback', '已撤销邀请链接。');
    }));
}

async function loadGroupSubsection(view, container, read, render, subject) {
  const revision = view.revision;
  const request = {};
  view.sections.set(container, request);
  const current = () => groupReady(view, revision) && view.sections.get(container) === request;
  container.replaceChildren();
  groupStatus(container, '正在加载' + subject + '…');
  try {
    const { items } = await read();
    if (!current()) return;
    container.replaceChildren();
    render(items);
  } catch (error) {
    if (!current()) return;
    container.replaceChildren();
    groupStatus(container, operationError(error, '无法加载' + subject + '。'), true);
    container.append(groupButton(view, '重试加载' + subject, subject, () => loadGroupSubsection(view, container, read, render, subject)));
  }
}

function loadGroupRequests(view) {
  const list = element('group-requests');
  return loadGroupSubsection(view, list, () => call('room', { operation: 'requests', target: view.id }), items => {
    if (!items.length) groupStatus(list, '暂无待审核的加入申请。');
    for (const applicant of items) {
      const decide = (decision, label) => groupButton(view, label, 'request:' + applicant.user_id, async current => {
        await call('room', { operation: 'decide', target: view.id, query: applicant.user_id, body: { decision } });
        if (!current()) return;
        if (decision === 'ACCEPT') await loadGroupDetails(view);
        else await loadGroupRequests(view);
      });
      row(list, applicant.username || applicant.user_id, '待审核', [decide('ACCEPT', '批准'), decide('REJECT', '拒绝')])
        .dataset.userId = applicant.user_id;
    }
  }, '加入申请');
}

function loadGroupTopics(view) {
  const section = element('group-topics-section');
  const list = element('group-topics');
  section.hidden = false;
  return loadGroupSubsection(view, list, () => call('room', { operation: 'topics', target: view.id }), items => {
    const detail = view.detail;
    for (const topic of items) list.append(groupButton(view, topic.name, 'topic:' + topic.topic_id, async () => {
      view.restoreFocus = false;
      groupDialog.close();
      const parent = { ...detail, label: detail.name, can_send: groupCanSend(detail) };
      await openThread({ ...parent, topic_id: topic.topic_id, parent }, detail.name + ' · ' + topic.name);
    }));
    if (!items.length) groupStatus(list, '暂无群话题。');
    if (groupManager(detail)) list.append(groupButton(view, '新建话题', 'new-topic', async current => {
      const name = await roomInput('话题名称', '');
      if (!name?.trim() || !current()) return;
      await call('room', { operation: 'topic', target: view.id, body: { name: name.trim() } });
      if (current()) await loadGroupTopics(view);
    }));
  }, '群话题');
}

function renderGroupSettings(view) {
  const detail = view.detail;
  const management = element('room-actions');
  const revision = view.revision;
  element('group-settings-section').hidden = false;
  const configure = async (body, current) => {
    if (!current()) return;
    await call('room', { operation: 'settings', target: view.id, body });
    if (current()) await loadGroupDetails(view);
  };
  const button = (label, perform) => groupButton(view, label, 'settings', perform);
  const policy = node('fieldset', 'media-policy');
  policy.append(node('legend', '', '媒体下载与转发'));
  const targets = detail.media_share_targets ?? Object.keys(mediaDestinations);
  function toggle(label, checked, save) {
    const line = node('label');
    const control = node('input');
    control.type = 'checkbox';
    control.dataset.groupLock = 'settings';
    control.checked = checked;
    control.onchange = () => {
      const next = control.checked;
      void groupAction(view, revision, 'settings', async current => {
        try { await configure(save(next), current); }
        catch (error) { control.checked = checked; throw error; }
      }, 'group-feedback');
    };
    line.append(control, document.createTextNode(label));
    policy.append(line);
  }
  toggle('允许下载到设备', detail.media_allow_download !== false, value => ({ media_allow_download: value }));
  for (const [type, name] of Object.entries(mediaDestinations)) {
    toggle('允许转发到' + name, targets.includes(type), allowed => ({
      media_share_targets: Object.keys(mediaDestinations).filter(kind => kind === type ? allowed : targets.includes(kind)),
    }));
  }
  management.append(policy);
  const avatar = node('input');
  avatar.type = 'file';
  avatar.accept = 'image/png';
  avatar.hidden = true;
  management.append(avatar, button('更换头像', () => avatar.click()));
  avatar.onchange = () => {
    const file = avatar.files[0];
    avatar.value = '';
    if (!file) return;
    void groupAction(view, revision, 'settings', async current => {
      if (file.size > 32768) { feedback('group-feedback', '请选择 32 KB 以内的 PNG。', true); return; }
      const bytes = new Uint8Array(await file.arrayBuffer());
      await configure({ avatar_png: btoa(String.fromCharCode(...bytes)) }, current);
    }, 'group-feedback');
  };
  management.append(
    button('设置公开名称', async current => {
      const value = await roomInput('公开名称（留空设为私有）', detail.public_name ?? '');
      if (value !== null) await configure({ public_name: value.trim() }, current);
    }),
    button(detail.join_approval ? '关闭加入审批' : '开启加入审批', current => configure({ join_approval: !detail.join_approval }, current)),
  );
  const cloud = detail.encryption_mode === 'CLOUD';
  if (detail.type === 'CHANNEL') {
    if (!cloud) return;
    management.append(button('绑定讨论群', async current => {
      const groups = await readDirectoryPages(pageToken => call('listGroups', { pageToken }), 'conversation_id', new Map(),
        undefined, Infinity, current);
      if (!groups || !current()) return;
      const choices = Array.from(groups.items.values()).filter(item => item.type === 'GROUP' && item.encryption_mode === 'CLOUD' && item.role === 'OWNER');
      const selected = detail.discussion_group_id || '';
      if (selected && !choices.some(group => group.group_id === selected)) {
        choices.unshift({ group_id: selected, group_name: '保留当前讨论群' });
      }
      choices.unshift({ group_id: '', group_name: '取消绑定' });
      const chosen = await roomInput('选择讨论群', selected, false, choices);
      if (chosen !== null && chosen !== selected) await configure({ discussion_group_id: chosen }, current);
    }));
  } else {
    management.append(button(detail.members_can_send ? '仅管理员可发言' : '允许成员发言', current => configure({ members_can_send: !detail.members_can_send }, current)));
    if (!cloud) return;
    management.append(
      button(detail.full_history ? '仅显示加入后的历史' : '允许新成员查看历史', current => configure({ full_history: !detail.full_history }, current)),
      button('设置慢速模式', async current => {
        const seconds = await roomInput('发言间隔秒数（0 为关闭）', String(detail.slow_seconds ?? 0));
        if (seconds !== null) await configure({ slow_seconds: Number(seconds) }, current);
      }),
    );
  }
}

async function loadGroupMembers(view, more = false) {
  const revision = view.revision;
  const detail = view.detail;
  if (!groupReady(view, revision) || detail.type === 'CHANNEL' && !groupManager(detail) ||
      view.membersLoading || more && !view.memberCursor) return;
  const list = element('group-members');
  const current = () => groupReady(view, revision);
  const memberLabel = detail.type === 'CHANNEL' ? '订阅者' : '成员';
  const top = groupDialog.scrollTop;
  const restorePager = list.contains(document.activeElement) && document.activeElement.classList.contains('group-members-more');
  view.membersLoading = true;
  if (!more) list.replaceChildren();
  const previous = list.querySelector('.group-members-more');
  if (previous) previous.setAttribute('aria-disabled', 'true');
  list.querySelector('.room-section-state')?.remove();
  const status = groupStatus(list, '正在加载' + memberLabel + '…');
  try {
    const page = await readDirectoryPages(pageToken => call('groupMembers', { groupId: view.id, pageToken }),
      'user_id', more ? new Map(view.members) : new Map(), more ? view.memberCursor : undefined,
      more ? 0 : view.members.size, current);
    if (!page || !current()) return;
    const before = view.members;
    view.members = page.items;
    view.memberCursor = page.cursor;
    if (!more) list.replaceChildren();
    status.remove();
    previous?.remove();
    for (const [id, member] of view.members) {
      if (!more || !before.has(id)) renderGroupMember(list, view, detail, member);
    }
    if (!view.members.size) groupStatus(list, '暂无' + memberLabel + '。');
    if (view.memberCursor) {
      const pager = groupButton(view, '加载更多' + memberLabel, 'members-page', () => loadGroupMembers(view, true));
      pager.className = 'group-members-more';
      list.append(pager);
    }
  } catch (error) {
    if (!current()) return;
    status.remove();
    previous?.remove();
    groupStatus(list, operationError(error, '无法加载' + memberLabel + '。'), true);
    const retry = groupButton(view, '重试加载' + memberLabel, 'members-page', () => loadGroupMembers(view, more));
    retry.className = 'group-members-more';
    list.append(retry);
  } finally {
    if (current()) {
      view.membersLoading = false;
      groupDialog.scrollTop = top;
      if (restorePager) (list.querySelector('.group-members-more') ?? list.lastElementChild)?.focus({ preventScroll: true });
    }
  }
}

function renderGroupMember(list, view, group, member) {
  const userId = member.user_id;
  const self = userId === group.self_user_id;
  const controls = [];
  const display = member.username || contactLabel(userId);
  const actionFor = (label, command, args = {}, confirmation = '') =>
    groupButton(view, label, 'member:' + userId, async current => {
      if (confirmation && !await confirmAction(confirmation, { label, destructive: true })) return;
      if (!current()) return;
      await call(command, { groupId: view.id, userId, ...args });
      if (current()) await loadGroupDetails(view);
    });
  if (!self && group.role === 'OWNER' && member.role !== 'OWNER') {
    const role = member.role === 'ADMIN' ? 'MEMBER' : 'ADMIN';
    controls.push(actionFor(role === 'ADMIN' ? '设为管理员' : '取消管理员', 'setGroupRole', { role }),
      actionFor('转让群主', 'transferGroup', {}, '确认将群主转让给 ' + display + '？'));
  }
  if (!self && member.role !== 'OWNER' &&
      (group.role === 'OWNER' || group.role === 'ADMIN' && member.role === 'MEMBER')) {
    controls.push(actionFor('移除成员', 'removeGroupMember', {}, '确认移除 ' + display + '？'));
  }
  const role = member.role === 'MEMBER' && group.type === 'CHANNEL' ? '订阅者' : groupRoles[member.role];
  const entry = row(list, display + (self ? '（我）' : ''), role, controls);
  entry.classList.add('room-member');
  entry.dataset.userId = userId;
  entry.tabIndex = -1;
}

async function checkRoomEntry(conversation) {
  const account = state.account;
  const entry = pendingRoomEntry = { ...conversation };
  const current = () => pendingRoomEntry === entry && state.account === account;
  const parent = conversation.parent;
  const rooms = parent?.group_id && parent.group_id !== conversation.group_id ? [parent, conversation] : [conversation];
  try {
    for (const room of rooms) {
      if (roomIsBanned(room)) return showRoomBanned(room, true);
      let detail;
      try {
        detail = await call('groupDetails', { groupId: room.group_id, conversationId: room.conversation_id });
      } catch (error) {
        if (!current()) return;
        if (error.message === 'ROOM_BANNED') return showRoomBanned(room, true);
        if (error.message === 'NETWORK_UNAVAILABLE') return roomAccessUnavailable();
        throw error;
      }
      if (!current()) return;
      if (detail.banned || roomIsBanned(room)) return showRoomBanned(room, true);
      if (!Object.hasOwn(groupRoles, detail.role)) throw new Error('RESOURCE_NOT_FOUND');
      if (room === conversation) return { ...conversation, ...detail, can_send: groupCanSend(detail) };
    }
  } finally {
    if (pendingRoomEntry === entry) pendingRoomEntry = undefined;
  }
}

async function openThread(conversation, label) {
  pendingRoomEntry = undefined;
  if (conversation.group_id) {
    conversation = await checkRoomEntry(conversation);
    if (!conversation) return;
  }
  closeMediaViewer();
  const workspace = element('workspace');
  element('back').setAttribute('aria-label', '返回' + titles[state.section]);
  workspace.dataset.thread = 'true';
  if (state.selected?.conversation_id === conversation.conversation_id &&
      state.selected.topic_id === conversation.topic_id && state.selected.reply_to === conversation.reply_to) {
    Object.assign(state.selected, conversation);
    updateThreadRoom();
    element('thread-title').focus({ preventScroll: true });
    return;
  }
  element('attachment-upload-progress').hidden = true;
  clearVoiceComposer();
  state.selected = { ...conversationSettings.get(conversation.conversation_id), ...conversation };
  setReply(null);
  updateSelectedConversation();
  updateThreadSettings();
  state.messages.clear();
  state.before = undefined;
  state.latestRead = null;
  state.retryDraft = null;
  const version = ++state.historyView;
  element('thread-title').textContent = label;
  element('thread-meta').textContent = conversation.crypto_protocol === 'MLS_1' ? '端到端加密' :
    conversation.type !== 'DIRECT' ? (conversation.type === 'CHANNEL' ? '频道' : '云群聊') :
    conversation.encryption_mode === 'CLOUD' ? '云聊天 · 历史按账号同步' : '秘密聊天（联调）';
  const avatar = element('thread-avatar');
  setAvatar(avatar, label, conversation.type === 'GROUP', conversation.peer_user_id);
  avatar.hidden = false;
  element('thread-title').focus({ preventScroll: true });
  resetTimeline('加载消息…');
  element('history-more').hidden = true;
  updateThreadRoom();
  feedback('thread-feedback');
  const history = refreshHistory();
  if (sendingAllowed) {
    const input = element('message');
    input.value = state.drafts.get(draftKey(conversation)) ?? '';
    input.readOnly = true;
    try {
      const pending = await call('pending', draftRoom(conversation));
      if (version === state.historyView && pending != null) {
        state.retryDraft = pending;
        input.value = pending;
      }
    } finally {
      if (version === state.historyView) {
        input.readOnly = false;
        syncComposeActions();
      }
    }
  }
  await history;
}

function updateThreadRoom() {
  const conversation = state.selected;
  window.dispatchEvent(new Event('blackhole:call-context'));
  element('thread-details').disabled = !(conversation?.group_id || conversation?.peer_user_id);
  element('thread-details').title = conversation?.group_id ? '查看群组资料' : conversation?.peer_user_id ? '查看用户资料' : '';
  element('thread-menu').hidden = !conversation;
  element('thread-parent').hidden = !conversation?.parent;
  element('thread-parent').textContent = conversation?.reply_to ? '返回频道' : '返回群聊';
  element('thread-origin').hidden = !conversation?.reply_to || !conversation.parent;
  element('thread-pin').hidden = !conversation?.pinned_message_id;
  element('mention-options').hidden = true;
  const encrypted = state.mode.mls && conversation?.crypto_protocol === 'MLS_1';
  element('verify-members').hidden = !encrypted;
  element('composer').hidden = !(encrypted || state.mode.fixtures || (state.mode.signedDevices && conversation?.encryption_mode === 'CLOUD')) || !conversation ||
    (conversation.type !== 'DIRECT' && (!encrypted && conversation.encryption_mode !== 'CLOUD' || !conversation.can_send ||
      conversation.publishing_paused || conversation.banned || conversation.roomPermissionsPending));
  sendingAllowed = !element('composer').hidden;
  const blocked = element('composer-blocked');
  blocked.hidden = !conversation || sendingAllowed;
  if (!blocked.hidden) {
    blocked.textContent = conversation.roomPermissionsPending ? '正在核对会话权限…' :
      conversation.publishing_paused ? (conversation.type === 'CHANNEL' ? '此频道已暂停发布。' : '此群组已暂停发布。') :
      !(state.mode.fixtures || state.mode.signedDevices) ? '此版本未启用消息发送。' :
      !state.mode.fixtures && !encrypted && conversation.encryption_mode === 'E2EE' ? '此设备尚未配置会话加密协议。' :
      conversation.type === 'CHANNEL' ? '你可以阅读此频道的消息。' : '当前无法在此会话发送消息。';
  }
  if (!sendingAllowed && !conversation?.roomPermissionsPending) clearVoiceComposer();
  element('send-message').textContent = conversation?.type === 'CHANNEL' ? '发布' : '发送';
  syncComposeActions();
}

function syncComposeActions() {
  const hasText = Boolean(element('message').value.trim());
  element('send-message').setAttribute('aria-disabled', String(!hasText));
  element('record-voice').hidden = hasText;
  element('pending-send').hidden = !state.retryDraft;
}

function draftRoom(room) {
  return { conversationId: room.conversation_id, scope: room.topic_id || room.reply_to };
}

function draftKey(room) {
  const { conversationId, scope } = draftRoom(room);
  return scope ? conversationId + '|' + scope : conversationId;
}

function setReply(message) {
  state.replyTo = message?.message_id;
  state.replyTopic = message?.topic_id;
  updateReplyPreview();
}

function messageSummary(entry) {
  if (!entry) return '原消息不可用';
  if (entry.content_state === 'RECALLED') return '消息已撤回';
  if (entry.fixture_attachment) return entry.fixture_attachment.name || '附件消息';
  if (entry.fixture_album) return entry.fixture_text || entry.fixture_album.length + ' 项媒体';
  return entry.fixture_text?.trim().replace(/\s+/g, ' ') || '消息内容不可用';
}

function updateReplyPreview() {
  const entry = state.messages.get(state.replyTo);
  element('reply-preview').hidden = !state.replyTo;
  element('reply-author').textContent = entry?.sender_username && entry.content_state !== 'RECALLED'
    ? `回复 ${entry.sender_username}` : '回复消息';
  element('reply-excerpt').textContent = state.replyTo ? messageSummary(entry) : '';
}

function roomInput(title, initial, readonly = false, choices = null) {
  const dialog = element('room-input');
  if (dialog.open) return Promise.resolve(null);
  const input = element('room-input-value');
  element('room-input-title').textContent = title;
  input.value = initial;
  input.readOnly = readonly;
  const select = node('select');
  if (choices) {
    select.setAttribute('aria-labelledby', 'room-input-title');
    select.append(...choices.map(item => new Option(item.group_name, item.group_id)));
    select.value = choices.some(item => item.group_id === initial) ? initial : '';
    input.after(select);
    input.hidden = true;
  }
  dialog.returnValue = 'cancel';
  dialog.showModal();
  if (choices) select.focus();
  else input.select();
  return new Promise(resolve => dialog.addEventListener('close', () => {
    const value = dialog.returnValue === 'save' ? (choices ? select.value : input.value) : null;
    input.value = '';
    input.hidden = false;
    select.remove();
    resolve(value);
  }, { once: true }));
}

function refreshHistory(older = false, background = false) {
  if (!state.selected || (older && !state.before)) return;
  const key = state.historyView + ':' + (older ? 'older' : 'latest');
  if (historyRequests.has(key)) return historyRequests.get(key);
  const request = loadHistory(older, background).finally(() => historyRequests.delete(key));
  historyRequests.set(key, request);
  return request;
}

async function loadHistory(older, background) {
  const generation = state.historyView;
  const conversationId = state.selected.conversation_id;
  const before = older ? state.before : null;
  try {
    if (!older && !state.messages.size && (state.selected.encryption_mode === 'CLOUD' || state.selected.crypto_protocol === 'MLS_1')) {
      const cached = await call('cachedHistory', { conversationId, topicId: state.selected.topic_id, replyTo: state.selected.reply_to })
        .catch(() => null);
      if (generation !== state.historyView) return;
      if (cached && !state.messages.size) {
        for (const item of cached.items) {
          if (!hiddenMessages.has(item.message_id)) state.messages.set(item.message_id, item);
        }
        paintHistory(true);
      }
    }
    const result = await call('history', { conversationId, before, topicId: state.selected.topic_id, replyTo: state.selected.reply_to });
    if (generation !== state.historyView || (older && before !== state.before)) return;
    if (!older && !result.items.length) state.messages.clear();
    const atBottom = !timelineRows.length || isAtLatest();
    if (!older && state.messages.size && result.items.length &&
        !result.items.some(item => state.messages.has(item.message_id))) {
      if (timelineRows.length && BigInt(result.items[0].seq) < BigInt(timelineRows.at(-1).seq)) return;
      if (!atBottom) return;
      state.messages.clear();
      rowHeights.clear();
      state.before = undefined;
    }
    // Live events or cache can paint before the first server cursor is known.
    // A null cursor already means the oldest page has been reached.
    if (older || state.before === undefined || !state.messages.size) {
      state.before = result.next_before_seq ?? null;
    }
    let changed = false;
    for (const item of result.items) {
      if (hiddenMessages.has(item.message_id)) continue;
      const previous = state.messages.get(item.message_id);
      if (previous?.content_state === 'RECALLED' && item.content_state !== 'RECALLED') continue;
      if (previous?.content_state !== item.content_state || previous?.fixture_text !== item.fixture_text ||
          previous?.fixture_attachment?.id !== item.fixture_attachment?.id ||
          previous?.fixture_album?.length !== item.fixture_album?.length ||
          previous?.media_allow_download !== item.media_allow_download ||
          previous?.media_share_targets?.join() !== item.media_share_targets?.join() || !previous) {
        state.messages.set(item.message_id, item);
        changed = true;
      }
    }
    if (state.retryDraft && !(await call('pending', draftRoom(state.selected))) && generation === state.historyView) {
      if (element('message').value.trim() === state.retryDraft) element('message').value = '';
      state.retryDraft = null;
      syncComposeActions();
      feedback('thread-feedback');
    }
    if (generation !== state.historyView) return;
    if (changed || !state.messages.size || !background) paintHistory(!older && atBottom);
    element('history-more').hidden = !state.before;
    if (document.hasFocus() && !older && isAtLatest() && result.items.length && !state.selected.topic_id && !state.selected.reply_to) {
      const seq = result.items[0].seq;
      if (seq !== state.latestRead) {
        await call('markRead', { conversationId, seq });
        if (generation === state.historyView) state.latestRead = seq;
      }
    }
  } catch (error) {
    if (generation !== state.historyView) return;
    if (error.message === 'ROOM_BANNED' && state.selected.group_id) return showRoomBanned(state.selected);
    if (['RESOURCE_NOT_FOUND', 'FORBIDDEN'].includes(error.message)) {
      state.messages.clear();
      state.before = null;
      element('history-more').hidden = true;
    }
    if (!state.messages.size) resetTimeline(errors[error.message] ?? '无法加载消息。');
    if (!background) feedback('thread-feedback', errors[error.message] ?? '无法加载消息。', true);
  }
}

function formatBytes(size) {
  if (size < 1000) return size + ' B';
  return size < 1000000 ? (size / 1000).toFixed(1) + ' KB' : (size / 1000000).toFixed(1) + ' MB';
}

function releaseViewer() {
  viewerVersion++;
  if (viewer?.requestId) void call('cancelMediaLoad', viewer.requestId).catch(() => {});
  const surface = element('viewer-media');
  const video = surface.querySelector('video');
  video?.pause();
  video?.removeAttribute('src');
  video?.load();
  surface.replaceChildren();
  surface.classList.remove('is-zoomed');
  const zoom = element('zoom-viewer-image');
  zoom.hidden = true;
  zoom.textContent = '放大图片';
  zoom.setAttribute('aria-pressed', 'false');
  element('viewer-progress').hidden = true;
  feedback('viewer-feedback');
  if (viewer?.url) releaseVideoUrl(viewer.url);
  viewer = undefined;
}

function closeMediaViewer() {
  const dialog = element('attachment-preview');
  if (dialog.open) dialog.close();
  releaseViewer();
  updateInlinePlayback();
}

const mediaDestinations = { DIRECT: '个人', GROUP: '群组', CHANNEL: '频道' };
const forwardRequests = new Map();

function downloadAllowed(row) {
  return state.selected?.media_allow_download !== false && row?.media_allow_download !== false;
}

function shareTargets(row) {
  return Object.keys(mediaDestinations).filter(type =>
    (!row.media_share_targets || row.media_share_targets.includes(type)) &&
    (!state.selected.media_share_targets || state.selected.media_share_targets.includes(type)));
}

async function forwardMessage(row) {
  const view = state.historyView;
  const current = () => view === state.historyView;
  const targetTypes = shareTargets(row);
  const pages = await readDirectoryPages(pageToken => call('listGroups', { pageToken }), 'conversation_id',
    new Map(), undefined, Infinity, current);
  if (!pages || !current()) return;
  const rooms = [...pages.items.values()].filter(room => targetTypes.includes(room.type) && !room.banned &&
    !room.publishing_paused && room.can_send !== false && room.conversation_id !== state.selected.conversation_id);
  if (!rooms.length) return feedback('thread-feedback', '暂无可接收这条媒体消息的会话。');
  const destination = await roomInput('转发到会话', rooms[0].conversation_id, false, rooms.map(room => ({
    group_id: room.conversation_id, group_name: mediaDestinations[room.type] + ' · ' + conversationLabel(room),
  })));
  if (!destination || !current()) return;
  const room = rooms.find(room => room.conversation_id === destination);
  const key = row.message_id + '|' + destination;
  const clientId = forwardRequests.get(key) ?? crypto.randomUUID();
  forwardRequests.set(key, clientId);
  await call('forwardMedia', { messageId: row.message_id, conversationId: destination, clientId, encryptionMode: room.encryption_mode });
  forwardRequests.delete(key);
  if (current()) feedback('thread-feedback', '已转发至' + conversationLabel(room) + '。');
}

function gallery() {
  return timelineRows.flatMap(row => row.content_state === 'RECALLED' ? [] :
    (row.fixture_album ?? (row.fixture_attachment ? [row.fixture_attachment] : []))
      .filter(item => item.preview && /^(image|video)\//.test(item.type)).map(item => ({ ...item, messageId: row.message_id })));
}

function moveViewer(delta) {
  const entries = gallery();
  const index = entries.findIndex(item => item.id === viewer?.id && item.messageId === viewer.messageId);
  if (index >= 0 && entries[index + delta]) void openMedia(entries[index + delta]);
}

function updateViewerNavigation(focused = document.activeElement) {
  const entries = gallery();
  const index = entries.findIndex(item => item.id === viewer?.id && item.messageId === viewer.messageId);
  if (index < 0) return closeMediaViewer();
  const previous = element('previous-media');
  const next = element('next-media');
  previous.disabled = index === 0;
  next.disabled = index === entries.length - 1;
  element('viewer-position').textContent = (index + 1) + ' / ' + entries.length;
  element('save-viewer-media').hidden = !downloadAllowed(state.messages.get(viewer.messageId));
  if (focused?.disabled || focused?.hidden || !element('attachment-preview').contains(document.activeElement)) {
    const target = !next.disabled ? next : !previous.disabled ? previous : element('close-attachment-preview');
    target.focus({ preventScroll: true });
  }
}

function releaseVideoUrl(url) {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  else void call('closeVideo', url).catch(() => {});
}

function videoBufferIndicator() {
  const indicator = node('span', 'media-buffer');
  indicator.setAttribute('role', 'status');
  indicator.append(node('span', 'visually-hidden', '正在缓冲视频'));
  return indicator;
}

function observeVideoBuffer(video, indicator) {
  for (const event of ['loadstart', 'waiting', 'seeking']) {
    video.addEventListener(event, () => { if (video.hasAttribute('src')) indicator.hidden = false; });
  }
  for (const event of ['playing', 'canplay', 'ended', 'error']) {
    video.addEventListener(event, () => { if (video.hasAttribute('src')) indicator.hidden = true; });
  }
}

async function openMedia(attachment, opener = viewer?.opener) {
  const focused = document.activeElement;
  releaseViewer();
  const version = viewerVersion;
  viewer = { id: attachment.id, messageId: attachment.messageId, opener };
  const dialog = element('attachment-preview');
  const surface = element('viewer-media');
  element('attachment-preview-title').textContent = attachment.name;
  const poster = posterUrl(attachment.thumbnail || attachment.poster || recentVideoPosters.get(attachment.id));
  if (poster) {
    const image = node('img');
    image.src = poster;
    image.alt = attachment.name;
    surface.replaceChildren(image);
  } else {
    surface.textContent = '正在加载媒体…';
  }
  const buffer = attachment.type.startsWith('video/') ? videoBufferIndicator() : null;
  if (buffer) surface.append(buffer);
  if (!dialog.open) dialog.showModal();
  updateInlinePlayback();
  updateViewerNavigation(focused);
  if (!viewer) return;
  function showFailure() {
    if (version !== viewerVersion || !dialog.open) return;
    const error = node('div', 'viewer-error');
    const retry = node('button', '', '重新加载');
    retry.type = 'button';
    retry.onclick = () => void openMedia(attachment);
    error.append(node('p', '', '此媒体加载失败。'), retry);
    const playerHadFocus = surface.contains(document.activeElement);
    surface.replaceChildren(error);
    if (playerHadFocus) retry.focus();
  }
  try {
    let blob;
    let url;
    if (attachment.streaming) url = await call('openVideo', attachment.id);
    else {
      const requestId = ++nextMediaRequestId;
      viewer.requestId = requestId;
      const preview = await call('previewAttachment', { id: attachment.id, requestId });
      if (version !== viewerVersion || !dialog.open) return;
      blob = new Blob([preview.bytes], { type: preview.type });
      url = URL.createObjectURL(blob);
    }
    if (version !== viewerVersion || !dialog.open) {
      releaseVideoUrl(url);
      return;
    }
    const video = Boolean(buffer);
    const player = node(video ? 'video' : 'img');
    viewer.url = url;
    player.addEventListener('error', showFailure, { once: true });
    if (video) {
      player.controls = true;
      player.playsInline = true;
      if (poster) player.poster = poster;
      player.setAttribute('aria-label', attachment.name);
      observeVideoBuffer(player, buffer);
    } else {
      player.alt = attachment.name;
      player.addEventListener('load', () => {
        if (version !== viewerVersion) return;
        element('zoom-viewer-image').hidden = false;
        const cover = timeline.querySelector(`.media-cover[data-thumbnail="${CSS.escape(attachment.id)}"]`);
        if (!attachment.inline && cover && !cover.dataset.thumbnailUrl && blob) showImageThumbnail(cover, blob);
      }, { once: true });
    }
    surface.replaceChildren(player);
    if (buffer) surface.append(buffer);
    player.src = url;
    if (video) void player.play().catch(() => {});
  } catch {
    showFailure();
  } finally {
    if (version === viewerVersion) {
      delete viewer.requestId;
      element('viewer-progress').hidden = true;
    }
  }
}

function toggleViewerZoom() {
  const surface = element('viewer-media');
  const photo = surface.querySelector('img');
  if (!photo?.naturalWidth) return;
  const zoom = element('zoom-viewer-image');
  if (surface.classList.contains('is-zoomed')) {
    surface.classList.remove('is-zoomed');
    photo.style.removeProperty('width');
    photo.style.removeProperty('height');
    zoom.textContent = '放大图片';
    zoom.setAttribute('aria-pressed', 'false');
    return;
  }
  const fit = Math.min(surface.clientWidth / photo.naturalWidth, surface.clientHeight / photo.naturalHeight);
  photo.style.width = Math.round(photo.naturalWidth * fit * 2) + 'px';
  photo.style.height = Math.round(photo.naturalHeight * fit * 2) + 'px';
  surface.classList.add('is-zoomed');
  surface.scrollLeft = (surface.scrollWidth - surface.clientWidth) / 2;
  surface.scrollTop = (surface.scrollHeight - surface.clientHeight) / 2;
  zoom.textContent = '还原大小';
  zoom.setAttribute('aria-pressed', 'true');
}

const visibleVideos = new Set();
const inlineVideos = new Map();
const inlinePositions = new Map();
const recentVideoPosters = new Map();
const pendingThumbnails = new Set();
let thumbnailRequests = 0;
let nextMediaRequestId = 0;

function posterUrl(poster) {
  return poster ? 'data:image/jpeg;base64,' + poster : '';
}

function captureMediaThumbnail(video) {
  const width = video.videoWidth || video.naturalWidth;
  const height = video.videoHeight || video.naturalHeight;
  if (!width || !height) return;
  const canvas = node('canvas');
  const context = canvas.getContext('2d');
  if (!context) return;
  try {
    for (const size of [160, 112, 80, 56]) {
      const scale = Math.min(1, size / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const jpeg = canvas.toDataURL('image/jpeg', 0.63).split(',')[1];
      if (jpeg?.length <= 2400) return jpeg;
    }
  } catch {
    // Some video formats cannot be captured by the current decoder.
  }
}

function extractPickedPoster(url) {
  if (!url) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const video = node('video');
    video.preload = 'auto';
    video.defaultMuted = true;
    const finish = poster => {
      clearTimeout(timeout);
      video.removeAttribute('src');
      video.load();
      resolve(poster);
    };
    const timeout = setTimeout(() => finish(), 3000);
    video.addEventListener('loadeddata', () => finish(captureMediaThumbnail(video)), { once: true });
    video.addEventListener('error', () => finish(), { once: true });
    video.src = url;
  });
}

function showVideoPoster(cover, poster) {
  if (!poster || cover.querySelector('.video-poster')) return;
  const image = node('img', 'media-thumbnail video-poster');
  image.alt = '';
  image.setAttribute('aria-hidden', 'true');
  image.addEventListener('load', () => {
    if (!cover.dataset.videoDimensions) sizeMediaCover(cover, image.naturalWidth, image.naturalHeight);
  }, { once: true });
  image.src = posterUrl(poster);
  cover.prepend(image);
}

function sizeMediaCover(cover, width, height) {
  if (!(width > 0 && height > 0)) return;
  // Give the controls room on unusually narrow media and contain its pixels.
  const ratio = Math.max(0.35, Math.min(4, width / height));
  cover.style.aspectRatio = String(ratio);
  cover.parentElement.style.setProperty('--media-width', Math.min(380, 320 * ratio) + 'px');
}

// Include a small positive threshold so a cover touching the edge is checked again when it becomes visible.
const thumbnailObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const cover = entry.target;
    if (!cover.isConnected) continue;
    if (cover.dataset.video === 'true') {
      if (entry.isIntersecting && entry.intersectionRatio > 0) visibleVideos.add(cover);
      else {
        delete cover.dataset.videoFailed;
        visibleVideos.delete(cover);
      }
    } else if (entry.isIntersecting && !cover.dataset.thumbnailUrl) {
      pendingThumbnails.add(cover);
    } else {
      pendingThumbnails.delete(cover);
    }
  }
  updateInlinePlayback();
  loadThumbnails();
}, { root: element('timeline'), threshold: [0, 0.000001] });

function loadThumbnails() {
  while (thumbnailRequests < 2 && pendingThumbnails.size) {
    const cover = pendingThumbnails.values().next().value;
    pendingThumbnails.delete(cover);
    thumbnailObserver.unobserve(cover);
    thumbnailRequests++;
    void loadThumbnail(cover).finally(() => {
      thumbnailRequests--;
      loadThumbnails();
    });
  }
}

async function loadThumbnail(cover) {
  try {
    const preview = await call('thumbnailAttachment', cover.dataset.thumbnail);
    if (!cover.isConnected) return;
    showImageThumbnail(cover, new Blob([preview.bytes], { type: preview.type }));
  } catch {
    // Keep the tap-to-open cover when a thumbnail cannot be loaded.
  }
}

function showImageThumbnail(cover, blob) {
  const thumbnail = node('img', 'media-thumbnail');
  thumbnail.alt = '';
  thumbnail.setAttribute('aria-hidden', 'true');
  const url = URL.createObjectURL(blob);
  cover.dataset.thumbnailUrl = url;
  thumbnail.addEventListener('load', () => {
    cover.querySelector('.album-placeholder')?.remove();
    sizeMediaCover(cover, thumbnail.naturalWidth, thumbnail.naturalHeight);
  }, { once: true });
  thumbnail.addEventListener('error', () => {
    thumbnail.remove();
    URL.revokeObjectURL(url);
    delete cover.dataset.thumbnailUrl;
  }, { once: true });
  thumbnail.src = url;
  cover.prepend(thumbnail);
}

function releaseInlineVideo(cover) {
  const player = inlineVideos.get(cover);
  if (!player) return;
  inlineVideos.delete(cover);
  cover.classList.remove('is-playing', 'has-video-frame');
  cover.querySelector('.media-buffer').hidden = true;
  const { video, url, id } = player;
  if (!video) {
    if (cover.dataset.streaming !== 'true') void call('cancelInlineVideo', id).catch(() => {});
    return;
  }
  video.pause();
  video.remove();
  if (video.currentTime) {
    const id = cover.dataset.thumbnail;
    inlinePositions.delete(id);
    inlinePositions.set(id, video.currentTime);
    if (inlinePositions.size > 16) inlinePositions.delete(inlinePositions.keys().next().value);
  }
  video.removeAttribute('src');
  video.load();
  releaseVideoUrl(url);
}

function updateInlinePlayback() {
  const enabled = !document.hidden && !element('attachment-preview').open;
  for (const cover of inlineVideos.keys()) {
    if (!enabled || !visibleVideos.has(cover) || !cover.isConnected) releaseInlineVideo(cover);
  }
  if (!enabled) return;
  for (const cover of visibleVideos) {
    if (!cover.isConnected || cover.dataset.videoFailed || inlineVideos.has(cover)) continue;
    const player = { cover, id: ++nextMediaRequestId };
    inlineVideos.set(cover, player);
    void loadInlineVideo(player);
  }
}

function playInline(player) {
  const { video, cover } = player;
  if (inlineVideos.get(cover) !== player || !video || !video.paused || video.ended || video.seeking ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      player.pendingPlay || player.blocked) return;
  let aborted = false;
  player.pendingPlay = video.play().catch(error => {
    aborted = error.name === 'AbortError';
    if (inlineVideos.get(cover) === player && !aborted) {
      player.blocked = true;
      console.warn('[媒体] 小窗视频自动播放失败', error.name);
    }
  }).finally(() => {
    player.pendingPlay = undefined;
    if (aborted && !player.retrying && inlineVideos.get(cover) === player) {
      player.retrying = true;
      playInline(player);
    } else {
      player.retrying = false;
    }
  });
}

async function loadInlineVideo(player) {
  const { cover, id } = player;
  const buffer = cover.querySelector('.media-buffer');
  buffer.hidden = false;
  try {
    const url = cover.dataset.streaming === 'true' ? await call('openVideo', cover.dataset.thumbnail) :
      await call('loadInlineVideo', { id: cover.dataset.thumbnail, requestId: id })
        .then(preview => URL.createObjectURL(new Blob([preview.bytes], { type: preview.type })));
    if (inlineVideos.get(cover) !== player || !cover.isConnected) {
      releaseVideoUrl(url);
      return;
    }
    const video = node('video', 'media-thumbnail inline-video');
    video.preload = 'auto';
    video.defaultMuted = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('aria-hidden', 'true');
    const existingPoster = cover.querySelector('.video-poster');
    if (existingPoster) video.poster = existingPoster.src;
    observeVideoBuffer(video, buffer);
    video.addEventListener('resize', () => {
      if (inlineVideos.get(cover) !== player || !video.videoWidth || !video.videoHeight) return;
      cover.dataset.videoDimensions = 'true';
      sizeMediaCover(cover, video.videoWidth, video.videoHeight);
    });
    video.addEventListener('playing', () => {
      if (inlineVideos.get(cover) === player) cover.classList.add('is-playing', 'has-video-frame');
    });
    for (const event of ['pause', 'ended']) {
      video.addEventListener(event, () => {
        if (inlineVideos.get(cover) === player) cover.classList.remove('is-playing');
      });
    }
    video.addEventListener('loadeddata', () => {
      if (inlineVideos.get(cover) !== player) return;
      const id = cover.dataset.thumbnail;
      if (!cover.querySelector('.video-poster')) {
        const poster = captureMediaThumbnail(video);
        if (poster) {
          recentVideoPosters.set(id, poster);
          if (recentVideoPosters.size > 16) recentVideoPosters.delete(recentVideoPosters.keys().next().value);
          showVideoPoster(cover, poster);
          video.poster = posterUrl(poster);
        }
      }
      const position = inlinePositions.get(id);
      if (position > 0 && position < video.duration) video.currentTime = position;
      playInline(player);
    }, { once: true });
    video.addEventListener('seeked', () => playInline(player));
    video.addEventListener('canplay', () => playInline(player));
    video.addEventListener('error', () => {
      if (inlineVideos.get(cover) !== player) return;
      cover.dataset.videoFailed = 'decode';
      console.warn('[媒体] 小窗视频解码失败', video.error?.code);
      releaseInlineVideo(cover);
    }, { once: true });
    player.video = video;
    player.url = url;
    video.src = url;
    cover.insertBefore(video, cover.querySelector('.media-play'));
  } catch {
    if (inlineVideos.get(cover) === player) {
      cover.dataset.videoFailed = 'download';
      releaseInlineVideo(cover);
    }
  }
}

new MutationObserver(records => {
  for (const record of records) {
    for (const removed of record.removedNodes) {
      if (removed.isConnected || !(removed instanceof Element)) continue;
      for (const cover of removed.querySelectorAll('[data-thumbnail]')) {
        thumbnailObserver.unobserve(cover);
        pendingThumbnails.delete(cover);
        visibleVideos.delete(cover);
        if (cover.dataset.thumbnailUrl) URL.revokeObjectURL(cover.dataset.thumbnailUrl);
      }
    }
  }
  updateInlinePlayback();
}).observe(element('timeline'), { childList: true });
document.addEventListener('visibilitychange', updateInlinePlayback);
document.addEventListener('pointerdown', () => {
  for (const player of inlineVideos.values()) {
    if (!player.blocked) continue;
    player.blocked = false;
    playInline(player);
  }
});

function showTransfer(box, { kind, direction, phase, percent }) {
  const type = kind === 'voice' ? '语音' : kind === 'video' ? '视频' : kind === 'image' ? '图片' : '文件';
  const action = direction === 'upload' ? '上传' : '下载';
  const message = phase === 'prepare' ? '准备' + action + type :
    phase === 'confirm' ? (direction === 'upload' ? '正在确认' + type : '正在解密' + type) :
    action + type + ' ' + percent + '%';
  box.hidden = false;
  box.dataset.kind = kind;
  box.firstElementChild.textContent = message;
  const meter = box.lastElementChild;
  meter.setAttribute('aria-label', message);
  if (percent === null) meter.removeAttribute('value');
  else meter.value = percent;
}

const attachmentDownloads = new Map();

function syncDownloadRow(id, row = timeline.querySelector(`[data-attachment-id="${CSS.escape(id)}"]`)) {
  if (!row) return;
  const download = attachmentDownloads.get(id);
  const button = row.querySelector('.attachment-actions button');
  if (!button) return;
  button.disabled = Boolean(download);
  const progress = row.querySelector('.transfer-progress');
  if (download?.progress) showTransfer(progress, download.progress);
  else progress.hidden = true;
}

async function downloadAttachment(id) {
  if (attachmentDownloads.has(id)) return false;
  attachmentDownloads.set(id, {});
  syncDownloadRow(id);
  try {
    return await call('saveAttachment', id);
  } finally {
    attachmentDownloads.delete(id);
    syncDownloadRow(id);
  }
}

window.blackhole?.onAttachmentProgress?.(event => {
  if (event.direction === 'upload') {
    if (event.id === state.selected?.conversation_id) showTransfer(element('attachment-upload-progress'), event);
  } else if (event.direction === 'preview') {
    if (event.requestId && event.requestId === viewer?.requestId && element('attachment-preview').open) showTransfer(element('viewer-progress'), event);
  } else {
    const download = attachmentDownloads.get(event.id);
    if (!download) return;
    download.progress = event;
    if (viewer?.saving === event.id && element('attachment-preview').open) showTransfer(element('viewer-progress'), event);
    else syncDownloadRow(event.id);
  }
});

function addAttachment(item, attachment, row) {
  if (attachment.voiceDuration) {
    addVoiceMessage(item, attachment);
    return;
  }
  const video = attachment.type?.startsWith('video/');
  const image = attachment.type?.startsWith('image/');
  const media = video || image;
  const extension = attachment.name.includes('.') ? attachment.name.split('.').at(-1).toUpperCase().slice(0, 6) : 'FILE';
  const card = node('div', 'attachment-card');
  card.dataset.kind = media ? 'media' : 'file';
  const detail = node('div', 'attachment-detail');
  const fileGlyph = ({
    PDF: '▤', ZIP: '▣', RAR: '▣', '7Z': '▣', TAR: '▣', XLS: '▦', XLSX: '▦', CSV: '▦',
    DOC: '≡', DOCX: '≡', TXT: '≡', MD: '≡', MP3: '≋', WAV: '≋', FLAC: '≋',
  })[extension] ?? '▱';
  const badge = node('span', 'attachment-format');
  badge.append(node('span', 'attachment-glyph', video ? '▶' : image ? '▧' : fileGlyph));
  if (!media) badge.append(node('span', '', extension));
  badge.setAttribute('aria-hidden', 'true');
  const caption = node('div', 'attachment-caption');
  caption.append(node('p', 'row-title', attachment.name),
    node('p', 'meta', (video ? '视频' : image ? '图片' : extension) + ' · ' + formatBytes(attachment.size)));
  detail.append(badge, caption);
  const controls = node('div', 'attachment-actions');
  const progress = node('div', 'transfer-progress');
  progress.hidden = true;
  const meter = node('progress');
  meter.max = 100;
  progress.append(node('span'), meter);
  item.dataset.attachmentId = attachment.id;
  if (media) {
    const cover = node('button', 'media-cover');
    cover.type = 'button';
    cover.addEventListener('click', () => void openMedia({ ...attachment, messageId: row.message_id }, cover));
    cover.disabled = !attachment.preview;
    const title = (video ? '播放视频' : '查看图片') + '：' + attachment.name;
    cover.setAttribute('aria-label', title);
    cover.title = title;
    cover.dataset.thumbnail = attachment.id;
    cover.append(node('span', 'media-play', video ? '▶' : '▧'),
      node('span', 'media-overlay-info', (video ? '视频' : '图片') + ' · ' + formatBytes(attachment.size)));
    if (video) {
      const buffer = videoBufferIndicator();
      buffer.hidden = true;
      cover.append(buffer);
      cover.dataset.streaming = String(Boolean(attachment.streaming));
      showVideoPoster(cover, attachment.poster || recentVideoPosters.get(attachment.id));
      if (row.fixture_album) cover.append(node('span', 'album-video-badge', '▶ 视频'));
    }
    card.prepend(cover);
    if (image && attachment.thumbnail) {
      const image = node('img', 'media-thumbnail album-placeholder');
      image.alt = '';
      image.src = posterUrl(attachment.thumbnail);
      cover.prepend(image);
    }
    if (attachment.inline && (!attachment.thumbnail || attachment.size <= 512000)) {
      cover.dataset.video = String(Boolean(video));
      thumbnailObserver.observe(cover);
    }
  }
  const label = media ? '下载媒体' : '下载文件';
  const download = makeButton('', async () => {
    if (await downloadAttachment(attachment.id)) feedback('thread-feedback', label + '完成。');
  }, 'thread-feedback');
  const icon = node('span', 'attachment-download-icon', media ? '⇩' : '↓');
  icon.setAttribute('aria-hidden', 'true');
  download.append(icon);
  if (media) {
    download.setAttribute('aria-label', label);
    download.title = label;
  } else {
    download.append(document.createTextNode(label));
  }
  controls.append(download);
  controls.hidden = !downloadAllowed(row);
  if (!media) card.append(detail);
  card.append(controls, progress);
  item.append(card);
  syncDownloadRow(attachment.id, item);
}

const timeline = element('timeline');
const messageTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const messageDateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full' });
const beforeRows = node('div', 'timeline-spacer');
const afterRows = node('div', 'timeline-spacer');
beforeRows.setAttribute('aria-hidden', 'true');
afterRows.setAttribute('aria-hidden', 'true');
const rowHeights = new Map();
let timelineRows = [];
let rowIndices = new Map();
let rowDates = new Map();
let rowOffsets = [16];
let timelineWidth = 0;
let timelineFrame = 0;
let refreshMeasurements = false;
let lastScrollTop = 0;
let followingLatest = true;

function resetTimeline(message) {
  updateReplyPreview();
  timelineRows = [];
  rowIndices.clear();
  rowHeights.clear();
  rowDates.clear();
  rowOffsets = [16];
  for (const row of timeline.querySelectorAll('.message-row')) rowMeasurements.unobserve(row);
  timeline.replaceChildren(node('p', 'empty thread-placeholder', message));
  element('jump-latest').hidden = true;
  lastScrollTop = 0;
  followingLatest = true;
}

function messageDate(entry) {
  if (typeof entry.committed_at !== 'string') return null;
  const date = new Date(entry.committed_at);
  return Number.isNaN(date.getTime()) ? null : date;
}

function rebuildDateSeparators() {
  const dates = new Map();
  let previousDay;
  for (const entry of timelineRows) {
    const date = messageDate(entry);
    if (!date) continue;
    const day = date.toDateString();
    if (day !== previousDay) dates.set(entry.message_id, messageDateFormat.format(date));
    previousDay = day;
  }
  for (const [id, date] of dates) {
    if (rowDates.get(id) !== date) rowHeights.delete(id);
  }
  for (const id of rowDates.keys()) {
    if (!dates.has(id)) rowHeights.delete(id);
  }
  rowDates = dates;
}

function rebuildOffsets() {
  rowOffsets = [16];
  for (const entry of timelineRows) {
    const attachment = entry.fixture_attachment;
    const media = attachment?.type?.startsWith('image/') || attachment?.type?.startsWith('video/');
    const estimated = media ? Math.min(380, Math.max(0, timelineWidth - 40)) * 10 / 16 + 41
      : attachment ? 140 : 62;
    const dateHeight = rowDates.has(entry.message_id) ? 36 : 0;
    const albumHeight = entry.fixture_album && Math.ceil(entry.fixture_album.length / (entry.fixture_album.length < 3 ? 2 : 3)) * 112 + 62;
    rowOffsets.push(rowOffsets.at(-1) + (rowHeights.get(entry.message_id) ?? ((albumHeight || estimated) + dateHeight)));
  }
}

function rowAt(offset) {
  let low = 0;
  let high = timelineRows.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rowOffsets[middle + 1] <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function messageContentTop(row) {
  const content = row.querySelector(':scope > :not(.message-date, .message-avatar)');
  return (content || row).getBoundingClientRect().top;
}

function timelineAnchor() {
  const viewport = timeline.getBoundingClientRect();
  for (const row of timeline.querySelectorAll('.message-row')) {
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
      return { id: row.dataset.messageId, offset: viewport.top - messageContentTop(row) };
    }
  }
  const index = rowAt(timeline.scrollTop);
  return { id: timelineRows[index]?.message_id, offset: timeline.scrollTop - rowOffsets[index] };
}

function anchorScrollTop(anchor) {
  const index = rowIndices.get(anchor.id);
  return index === undefined ? timeline.scrollTop : rowOffsets[index] + anchor.offset;
}

function isAtLatest() {
  return timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 20;
}

function saveTimelinePosition() {
  lastScrollTop = timeline.scrollTop;
  followingLatest = isAtLatest();
  element('jump-latest').hidden = !timelineRows.length ||
    timeline.scrollHeight - timeline.clientHeight - lastScrollTop < 240;
}

function renderTimeline(scrollTop, followLatest = false, anchor = null) {
  if (!timelineRows.length) return;
  const total = rowOffsets.at(-1) + 16;
  const top = Math.max(0, Math.min(scrollTop, total - timeline.clientHeight));
  const start = rowAt(top - 600);
  const end = rowAt(top + timeline.clientHeight + 600) + 1;
  beforeRows.style.height = rowOffsets[start] + 'px';
  afterRows.style.height = (total - rowOffsets[end]) + 'px';
  if (!beforeRows.isConnected) timeline.replaceChildren(beforeRows, afterRows);
  const existing = new Map(Array.from(timeline.querySelectorAll('.message-row')).map(item => [item.dataset.messageId, item]));
  let previous = null;
  let anchorRow = null;
  for (let index = start; index < end; index++) {
    const entry = timelineRows[index];
    const album = entry.content_state !== 'RECALLED' && entry.fixture_album;
    const attachment = entry.content_state !== 'RECALLED' && entry.fixture_attachment;
      const content = entry.content_state === 'RECALLED' ? '此消息已撤回。' :
        (entry.fixture_text ?? errors[entry.crypto_error] ?? '此设备无法读取消息内容。');
    const receipt = entry.content_state === 'RECALLED' ? '' :
      entry.read_by_peer ? '已读' : entry.delivered_at ? '已送达' : '';
    const dateLabel = rowDates.get(entry.message_id);
    const quote = entry.reply_message_id && state.messages.get(entry.reply_message_id);
    const quoteSummary = quote ? messageSummary(quote) : '';
    const presentation = JSON.stringify([content, attachment, album, downloadAllowed(entry), shareTargets(entry), receipt, entry.edited_at, entry.reply_message_id,
      entry.committed_at, entry.sender_username, entry.is_own, quoteSummary,
      state.selected.role, state.selected.discussion_group_id, state.selected.pinned_message_id,
      state.selected.roomPermissionsPending, sendingAllowed]);
    let item = existing.get(entry.message_id);
    const position = previous ? previous.nextElementSibling : beforeRows.nextElementSibling;
    if (item?.dataset.presentation !== presentation) {
      item = node('article', 'message-row');
      item.dataset.messageId = entry.message_id;
      item.dataset.presentation = presentation;
      const own = entry.is_own ?? (entry.sender_device_id === state.account?.device_id ||
        (state.selected.peer_user_id && entry.sender_user_id !== state.selected.peer_user_id));
      item.dataset.mine = state.selected.type !== 'CHANNEL' && own;
      if (state.selected.type === 'GROUP' && !own && entry.sender_user_id) {
        const avatar = node('span', 'avatar message-avatar');
        setAvatar(avatar, entry.sender_username || '', false, entry.sender_user_id);
        item.append(avatar);
        item.classList.add('has-message-avatar');
      }
      const meta = node('p', 'meta');
      const date = messageDate(entry);
      const time = date ? messageTimeFormat.format(date) : '';
      meta.textContent = [state.selected.type !== 'DIRECT' && entry.sender_username, time, entry.edited_at && '已编辑', receipt].filter(Boolean).join(' · ');
      if (entry.reply_message_id) {
        const button = makeButton('查看原消息', () => showMessage(entry.reply_message_id), 'thread-feedback');
        button.className = 'message-quote';
        if (quoteSummary) {
          const excerpt = node('span', 'message-quote-summary', quoteSummary);
          excerpt.id = 'quote-' + entry.message_id;
          button.setAttribute('aria-label', '查看原消息');
          button.setAttribute('aria-describedby', excerpt.id);
          button.append(excerpt);
        }
        item.append(button);
      }
      const voice = attachment?.voiceDuration && existing.get(entry.message_id)?.querySelector('.voice-message');
      if (voice && voice.dataset.attachmentId === attachment.id) item.append(voice);
      else if (attachment) addAttachment(item, attachment, entry);
      const albumBubble = album && node('div', 'message-album');
      if (albumBubble) {
        const grid = node('div', 'album-grid');
        grid.dataset.count = album.length;
        for (const media of album) {
          const tile = node('div', 'album-tile');
          addAttachment(tile, media, entry);
          grid.append(tile);
        }
        albumBubble.append(grid);
        if (entry.fixture_text) albumBubble.append(node('p', 'album-caption', entry.fixture_text));
        item.append(albumBubble);
      }
      const footer = node('div', 'message-footer');
      const menu = node('details', 'message-menu');
      const summary = node('summary', '', '···');
      summary.setAttribute('aria-label', '消息操作');
      menu.append(summary);
      footer.append(meta, menu);
      item.addEventListener('contextmenu', event => {
        if (getSelection()?.toString()) return;
        event.preventDefault();
        closeActionMenus(menu);
        menu.open = true;
        summary.focus({ preventScroll: true });
      });
      const actions = node('div', 'row-actions');
      const generation = state.historyView;
      const manager = !state.selected.roomPermissionsPending && groupManager(state.selected);
      if ((album || attachment) && shareTargets(entry).length) {
        actions.append(makeButton('转发媒体', () => forwardMessage(entry), 'thread-feedback'));
      }
      if ((own || manager) && entry.content_state !== 'RECALLED') {
        actions.append(makeButton('撤回', async () => {
          if (!await confirmAction('撤回该消息？', { label: '撤回', destructive: true })) return;
          await call('recallMessage', { messageId: entry.message_id, conversationId: entry.conversation_id });
          if (generation !== state.historyView) return;
          state.messages.set(entry.message_id, { ...entry, content_state: 'RECALLED', fixture_text: undefined, fixture_attachment: undefined, fixture_album: undefined });
          paintHistory(false);
        }, 'thread-feedback'));
      }
      if (entry.content_state !== 'RECALLED' && state.selected.group_id && state.selected.crypto_protocol !== 'MLS_1') {
        if (state.selected.type === 'GROUP' && sendingAllowed && !state.selected.reply_to) actions.append(makeButton('回复', () => {
          setReply(entry);
          element('message').focus();
        }, 'thread-feedback'));
        if (state.selected.type === 'CHANNEL' && state.selected.discussion_group_id) footer.prepend(makeButton('评论', async () => {
          const parent = { ...state.selected, label: element('thread-title').textContent };
          let room;
          try {
            room = await call('room', { operation: 'discussion', target: entry.message_id });
          } catch (error) {
            if (error.message !== 'ROOM_BANNED') throw error;
            if (generation === state.historyView) {
              await refreshRoomThread(parent.group_id);
              if (generation === state.historyView) showRoomBanned({ type: 'GROUP', group_id: parent.discussion_group_id }, true);
            }
            return;
          }
          if (state.historyView === generation) await openThread({ ...room, parent, reply_to: entry.message_id }, `${parent.label} · 评论`);
        }, 'thread-feedback'));
        const pinned = state.selected.pinned_message_id === entry.message_id;
        if (manager) actions.append(makeButton(pinned ? '取消置顶' : '置顶消息', async () => {
          const thread = state.selected;
          if (state.historyView !== generation || thread.roomPermissionsPending || !groupManager(thread)) return;
          await call('room', { operation: 'pin', target: thread.group_id, body: { message_id: pinned ? '' : entry.message_id } });
          if (state.selected === thread) await refreshRoomThread(thread.group_id);
        }, 'thread-feedback'));
        if (manager && sendingAllowed && state.selected.type === 'CHANNEL' && !attachment && !album) actions.append(makeButton('编辑帖子', async () => {
          const thread = state.selected;
          const value = await roomInput('编辑帖子', content);
          if (value?.trim() && state.historyView === generation && state.selected === thread &&
              !thread.roomPermissionsPending && sendingAllowed && groupManager(thread)) {
            await call('room', { operation: 'edit', target: entry.message_id, body: { content: value.trim() } });
          }
        }, 'thread-feedback'));
      }
      actions.append(makeButton('为自己删除', async () => {
        if (!await confirmAction('为自己删除这条消息？', { detail: '对方的消息记录仍会保留。', label: '删除', destructive: true })) return;
        await call('deleteMessageView', { messageId: entry.message_id, conversationId: entry.conversation_id });
        if (!state.account) return;
        hiddenMessages.add(entry.message_id);
        if (state.messages.delete(entry.message_id)) paintHistory(false);
      }, 'thread-feedback'));
      actions.append(makeButton('举报', async () => openReport('MESSAGE', entry.message_id, '消息 #' + entry.seq),
        'thread-feedback'));
      menu.append(actions);
      if (albumBubble) albumBubble.append(footer);
      else if (attachment) item.append(footer);
      else {
        const bubble = node('div', 'text-message');
        bubble.append(node('p', 'message-bubble', content), footer);
        item.append(bubble);
      }
      rowMeasurements.observe(item);
    }
    const separator = item.firstElementChild?.classList.contains('message-date') ? item.firstElementChild : null;
    if (dateLabel && !separator) {
      const day = node('time', 'message-date', dateLabel);
      day.dateTime = entry.committed_at;
      item.prepend(day);
    } else if (dateLabel && separator.textContent !== dateLabel) {
      separator.textContent = dateLabel;
    } else if (!dateLabel) {
      separator?.remove();
    }
    if (item !== position) timeline.insertBefore(item, position);
    if (existing.get(entry.message_id) === item) existing.delete(entry.message_id);
    if (entry.message_id === anchor?.id) anchorRow = item;
    previous = item;
  }
  for (const item of existing.values()) {
    rowMeasurements.unobserve(item);
    item.remove();
  }
  let destination = top;
  if (followLatest) destination = timeline.scrollHeight;
  else if (anchorRow) destination = timeline.scrollTop + messageContentTop(anchorRow)
    - timeline.getBoundingClientRect().top + anchor.offset;
  if (timeline.scrollTop !== destination) timeline.scrollTop = destination;
  saveTimelinePosition();
}

function paintHistory(followLatest) {
  updateReplyPreview();
  if (!state.messages.size) {
    closeMediaViewer();
    resetTimeline('还没有消息。');
    return;
  }
  const anchor = timelineAnchor();
  timelineRows = Array.from(state.messages.values()).sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
  rowIndices = new Map(timelineRows.map((entry, index) => [entry.message_id, index]));
  rebuildDateSeparators();
  rebuildOffsets();
  renderTimeline(followLatest ? rowOffsets.at(-1) + 16 : anchorScrollTop(anchor), followLatest, anchor);
  if (viewer) updateViewerNavigation();
}

window.blackhole?.onRealtime?.(({ snapshot, reset, events, error, ready }) => {
  if (error === 'ACCOUNT_DISABLED') {
    showAccountDisabled();
    return;
  }
  if (state.account?.device_status !== 'ACTIVE') return;
  if (typeof ready === 'boolean') realtimeReady = ready;
  if (error) {
    feedback('thread-feedback', errors[error] ?? '实时同步已断开。', true);
    void logoutAccount().catch(() => {});
    return;
  }
  if (snapshot) {
    if (reset) {
      socialPages.clear();
      state.contacts.clear();
      blockedUsers.clear();
      pendingFriendRequests.clear();
      resolvedFriendRequests.clear();
    }
    if (reset && state.section === 'conversations') {
      state.conversationPage = null;
      element('directory-list').replaceChildren();
    }
    for (const item of snapshot) {
      if (item.type === 'CONVERSATION') applyConversationSettings(item.data);
      else if (item.type === 'CONTACT') state.contacts.set(item.data.user_id, item.data);
      else if (item.type === 'BLOCK') blockedUsers.add(item.data.user_id);
      else if (item.type === 'FRIEND_REQUEST' && item.data.state !== 'PENDING') rememberFriendRequest(item.data);
    }
    if (reset && state.selected) {
      state.historyView++;
      state.messages.clear();
      state.before = undefined;
      state.latestRead = null;
      element('history-more').hidden = true;
      resetTimeline('正在重新同步消息…');
      void refreshHistory();
    }
    if (reset) {
      const rooms = new Set([state.selected?.group_id, state.selected?.parent?.group_id, groupView?.id]);
      for (const room of rooms) if (room) handleGroupUpdate(room, true);
    }
    void refreshSection({ reuseSocial: !reset });
  }
  if (!events) return;
  const atBottom = isAtLatest();
  let changed = false;
  let directoryChanged = false;
  let socialChanged = false;
  const roomsChanged = new Map();
  let read;
  for (const item of events) {
    const data = item.data;
    if (!data) continue;
    const selected = state.selected && data.conversation_id === state.selected.conversation_id;
    if (item.event === 'message.receive' || item.event === 'message.edited') {
      directoryChanged ||= state.section === 'conversations';
      if (selected && (!state.selected.topic_id || state.selected.topic_id === data.topic_id) &&
          (!state.selected.reply_to || state.selected.reply_to === data.reply_message_id) &&
          !hiddenMessages.has(data.message_id) && state.messages.get(data.message_id)?.content_state !== 'RECALLED') {
        state.messages.set(data.message_id, data);
        changed = true;
        if (!read || BigInt(data.seq) > BigInt(read)) read = data.seq;
      }
    } else if (item.event === 'message.view_deleted') {
      hiddenMessages.add(data.message_id);
      if (selected && state.messages.delete(data.message_id)) changed = true;
      directoryChanged ||= state.section === 'conversations';
    } else if (item.event === 'message.recall') {
      if (selected && state.selected.pinned_message_id === data.message_id) {
        state.selected.pinned_message_id = null;
        updateThreadRoom();
      }
      const row = selected && state.messages.get(data.message_id);
      if (row) {
        state.messages.set(data.message_id, { ...row, content_state: 'RECALLED', fixture_text: undefined, fixture_attachment: undefined, fixture_album: undefined });
        changed = true;
      }
    } else if (item.event === 'message.delivered') {
      const row = state.messages.get(data.message_id);
      if (row && row.content_state !== 'RECALLED' && !row.delivered_at) {
        state.messages.set(data.message_id, { ...row, delivered_at: data.delivered_at });
        changed = true;
      }
    } else if (item.event === 'message.read') {
      directoryChanged ||= state.section === 'conversations';
      if (selected && data.reader_user_id === state.selected.peer_user_id && data.read_through_seq) {
        const through = BigInt(data.read_through_seq);
        for (const [id, row] of state.messages) {
          if (row.is_own && !row.read_by_peer && BigInt(row.seq) <= through) {
            state.messages.set(id, { ...row, read_by_peer: true });
            changed = true;
          }
        }
      } else if (selected && data.reader_user_id && data.reader_user_id !== state.selected.peer_user_id &&
          (!state.latestRead || BigInt(data.read_through_seq) > BigInt(state.latestRead))) {
        state.latestRead = data.read_through_seq;
      }
    } else if (item.event === 'conversation.updated') {
      if (data.visible === false && selected) leaveRoomThread();
      applyConversationSettings(data.conversation ?? data);
      directoryChanged ||= ['conversations', 'groups'].includes(state.section);
    } else if (item.event === 'group.updated' || item.event === 'group_invite.updated') {
      directoryChanged ||= ['conversations', 'groups'].includes(state.section);
      if (item.event === 'group.updated') roomsChanged.set(data.group_id, data);
    } else if (['contact.updated', 'friend_request.updated', 'block.updated'].includes(item.event)) {
      updateSocialRelationship(item.event, data);
      socialChanged = true;
      directoryChanged ||= !Object.hasOwn(socialSections, state.section);
    } else if (item.event === 'device.updated') {
      directoryChanged ||= state.section === 'devices';
    }
  }
  for (const [id, data] of roomsChanged) handleGroupUpdate(id, data.visible !== false, data.banned);
  if (changed && state.selected) paintHistory(atBottom);
  if (read && state.selected && !state.selected.topic_id && !state.selected.reply_to && document.hasFocus() && atBottom &&
      (!state.latestRead || BigInt(read) > BigInt(state.latestRead))) {
    const conversationId = state.selected.conversation_id;
    void call('markRead', { conversationId, seq: read }).then(() => {
      if (state.selected?.conversation_id === conversationId &&
          (!state.latestRead || BigInt(read) > BigInt(state.latestRead))) state.latestRead = read;
    }).catch(() => {});
  }
  if (socialChanged) renderSocialDirectory();
  if (directoryChanged) void refreshSection({ reuseSocial: true });
});

function applyConversationSettings(data) {
  if (!data?.conversation_id) return;
  const settings = { ...conversationSettings.get(data.conversation_id) };
  for (const key of ['pinned', 'muted', 'banned', 'publishing_paused', 'can_send']) {
    if (typeof data[key] === 'boolean') settings[key] = data[key];
  }
  conversationSettings.set(data.conversation_id, settings);
  const listed = state.conversationPage?.items.find(item => item.conversation_id === data.conversation_id);
  const groupRow = groupDirectory?.rooms.items.get(data.conversation_id);
  if (listed) Object.assign(listed, settings);
  if (groupRow) Object.assign(groupRow, settings);
  if (data.banned && data.group_id && [state.selected, state.selected?.parent, pendingRoomEntry, pendingRoomEntry?.parent,
    groupCurrent(groupView) && { group_id: groupView.id }].some(room => room?.group_id === data.group_id)) {
    return showRoomBanned(data);
  }
  if (state.selected?.conversation_id === data.conversation_id) {
    Object.assign(state.selected, settings);
    updateThreadSettings();
    updateThreadRoom();
  }
}

function leaveRoomThread() {
  clearVoiceComposer();
  state.selected = null;
  state.historyView++;
  state.messages.clear();
  element('workspace').dataset.thread = 'false';
  element('thread-avatar').hidden = element('history-more').hidden = true;
  element('thread-title').textContent = '消息';
  element('thread-meta').textContent = '';
  updateThreadRoom();
  updateThreadSettings();
  resetTimeline('此会话已退出。');
}

function closeGroupPrompts() {
  for (const id of ['room-input', 'confirm-dialog']) if (element(id).open) element(id).close();
}

function handleGroupUpdate(groupId, visible, banned = false) {
  if (mentionCache?.group === groupId) mentionCache = undefined;
  const view = groupView;
  if (banned) {
    const room = [state.selected, state.selected?.parent, pendingRoomEntry, pendingRoomEntry?.parent,
      groupCurrent(view) && (view.detail ?? { group_id: view.id })].find(item => item?.group_id === groupId);
    if (room) showRoomBanned(room);
    return;
  }
  if (groupCurrent(view) && view.id === groupId) {
    if (visible) void loadGroupDetails(view);
    else {
      closeGroupPrompts();
      groupDialog.close();
    }
  }
  const selected = state.selected;
  if (selected?.parent?.group_id === groupId) {
    selected.parent = visible ? { ...selected.parent } : undefined;
    if (!visible && selected.group_id !== groupId) updateThreadRoom();
  }
  if (selected?.group_id !== groupId) return;
  if (visible) void refreshRoomThread(groupId, true).catch(() => {});
  else leaveRoomThread();
}

async function refreshRoomThread(groupId, revalidate = false) {
  const selected = state.selected;
  if (selected?.group_id !== groupId) return;
  const account = state.account;
  const version = ++roomThreadRevision;
  const current = () => state.selected === selected && state.account === account && version === roomThreadRevision;
  if (revalidate && !selected.roomPermissionsPending) {
    selected.roomPermissionsPending = true;
    updateThreadRoom();
    if (state.messages.size) paintHistory(false);
  }
  let detail;
  try {
    selected.roomPermissionsLoading = true;
    detail = await call('groupDetails', { groupId, conversationId: selected.conversation_id });
  } catch (error) {
    if (!current()) return;
    if (error.message === 'ROOM_BANNED') return showRoomBanned(selected);
    if (error.message === 'RESOURCE_NOT_FOUND') leaveRoomThread();
    else if (selected.roomPermissionsPending) {
      element('composer-blocked').textContent = '无法核对会话权限，请打开会话资料后重试。';
      feedback('thread-feedback', operationError(error, '无法核对会话权限。'), true);
    }
    throw error;
  } finally {
    if (current()) selected.roomPermissionsLoading = false;
  }
  if (!current()) return;
  if (detail.banned) return showRoomBanned(detail);
  if (!Object.hasOwn(groupRoles, detail.role)) {
    leaveRoomThread();
    return;
  }
  const permissions = { can_send: groupCanSend(detail), roomPermissionsPending: false };
  Object.assign(selected, detail, permissions);
  if (selected.parent?.group_id === groupId) Object.assign(selected.parent, detail, permissions);
  if (revalidate) feedback('thread-feedback');
  updateThreadRoom();
  if (state.messages.size) paintHistory(false);
  if (mentionToken()) void updateMentions();
}

async function showMessage(id) {
  const view = state.historyView;
  const entry = await call('room', { operation: 'message', target: id });
  if (view !== state.historyView) return;
  await roomInput('消息', entry.content_state === 'RECALLED' ? '消息已撤回' : entry.fixture_text ?? entry.fixture_attachment?.name ?? '消息内容不可用', true);
}

function scheduleTimeline(measure = false) {
  refreshMeasurements ||= measure;
  if (timelineFrame) return;
  timelineFrame = requestAnimationFrame(() => {
    timelineFrame = 0;
    if (!timelineRows.length) return;
    if (!refreshMeasurements) {
      renderTimeline(timeline.scrollTop, false, timelineAnchor());
      return;
    }
    refreshMeasurements = false;
    const anchor = timelineAnchor();
    const followLatest = followingLatest;
    rebuildOffsets();
    renderTimeline(followLatest ? rowOffsets.at(-1) + 16 : anchorScrollTop(anchor), followLatest, anchor);
  });
}

const rowMeasurements = new ResizeObserver(entries => {
  let changed = false;
  for (const { target, borderBoxSize } of entries) {
    if (!target.isConnected) continue;
    if (target === timeline) {
      if (timeline.clientWidth !== timelineWidth) {
        timelineWidth = timeline.clientWidth;
        rowHeights.clear();
        for (const row of timeline.querySelectorAll('.message-row')) {
          rowHeights.set(row.dataset.messageId, row.getBoundingClientRect().height);
        }
      }
      changed = true;
      continue;
    }
    const height = borderBoxSize[0].blockSize;
    const id = target.dataset.messageId;
    if (height > 0 && height !== rowHeights.get(id)) {
      rowHeights.set(id, height);
      changed = true;
    }
  }
  if (changed) scheduleTimeline(true);
});
rowMeasurements.observe(timeline);
timeline.addEventListener('scroll', () => {
  if (timeline.scrollTop < 160 && timeline.scrollTop < lastScrollTop) void refreshHistory(true);
  saveTimelinePosition();
  scheduleTimeline();
});
timeline.addEventListener('wheel', event => {
  if (event.deltaY < 0 && timeline.scrollTop < 160) void refreshHistory(true);
}, { passive: true });
click('jump-latest', 'thread-feedback', async () => {
  if (!timelineRows.length) return;
  renderTimeline(rowOffsets.at(-1) + 16, true);
  element('thread-title').focus({ preventScroll: true });
  await refreshHistory();
});

submit('login-form', 'auth-feedback', async fields => {
  const session = await call('login', { phone: phoneAccount(fields), password: fields.password });
  element('login-form').reset();
  if (session.fixture_profile === 'development') {
    state.mode.fixtures = true;
    state.mode.fixtureProfile = 'development';
  }
  showAccount(session);
  if (session.fixture_profile === 'development' && session.device_status === 'PENDING_VERIFICATION') {
    await verifyPendingDevice('activate');
  }
});
submit('register-form', 'auth-feedback', async fields => {
  const { username, code, password, confirmPassword } = fields;
  if (password !== confirmPassword) {
    feedback('auth-feedback', '两次输入的密码不一致。', true);
    element('confirm-password').focus();
    return;
  }
  const verification = state.verification;
  if (!verification || verification.phone !== phoneAccount(fields)) {
    feedback('auth-feedback', '请向当前手机号获取短信验证码。', true);
    return;
  }
  await call('register', { verificationId: verification.id, username, code, password });
  element('register-form').reset();
  state.verification = null;
  const login = element('login-form');
  login.elements.prefix.value = fields.prefix;
  login.elements.phone.value = fields.phone.trim();
  login.elements.password.value = '';
  setAuth('login');
  feedback('auth-feedback', '账号已创建，请登录。');
});
element('request-code').addEventListener('click', async event => {
  if (event.currentTarget.disabled) return;
  const form = element('register-form');
  let phone;
  feedback('auth-feedback');
  try {
    phone = phoneAccount(formFields(form));
    smsPending = true;
    updateSmsButton();
    const inviteCode = form.elements.invite.value.trim();
    const { verification_id: id, resend_after_seconds: wait } = await call('requestSms', inviteCode ? { phone, inviteCode } : phone);
    state.verification = { id, phone };
    const seconds = Number.isSafeInteger(wait) && wait >= 0 ? wait : 60;
    if (seconds > 0) smsCooldowns.set(phone, Date.now() + seconds * 1000);
    if (!form.hidden && registrationPhone() === phone) {
      form.elements.code.value = '';
      feedback('auth-feedback', '验证码请求已受理。');
    }
  } catch (error) {
    if (error.message === 'RATE_LIMITED') {
      smsCooldowns.set(phone, Date.now() + (error.retryAfter ?? 60) * 1000);
      if (!form.hidden && registrationPhone() === phone) {
        feedback('auth-feedback', '该手机号暂时无法获取验证码，请在倒计时结束后重试。', true);
      }
    } else if (!form.hidden && (!phone || registrationPhone() === phone)) {
      if (error.message === 'INVITE_REQUIRED') {
        element('server-invite').hidden = false;
        form.elements.invite.focus();
      }
      feedback('auth-feedback', errors[error.message] ?? '验证码获取失败，请重试。', true);
    }
  } finally {
    smsPending = false;
    updateSmsButton();
  }
});
for (const input of [element('register-form').elements.prefix, element('register-form').elements.phone]) {
  input.addEventListener('input', () => {
    feedback('auth-feedback');
    updateSmsButton();
  });
}
click('toggle-auth', 'auth-feedback', async () => {
  const registering = element('register-form').hidden;
  setAuth(registering ? 'register' : 'login');
  if (!registering) {
    element('register-form').elements.invite.value = '';
    return;
  }
  try {
    const instance = await call('instance');
    element('server-invite').hidden = instance.access_mode !== 'INVITE';
  } catch {
    // Older servers still support public registration.
  }
});
element('activate-device').onclick = () => void verifyPendingDevice('activate');
element('check-device').onclick = () => void verifyPendingDevice('verification');
function showAccountDisabled() {
  const dialog = element('account-disabled-dialog');
  if (dialog.open) return;
  accountSuspensions++;
  pendingDeviceOperation = undefined;
  state.account = null;
  state.view++;
  state.historyView++;
  realtimeReady = false;
  window.dispatchEvent(new Event('blackhole:call-context'));
  clearVoiceComposer();
  closeMediaViewer();
  if (element('recovery-dialog').open) closeRecovery(false);
  for (const previous of document.querySelectorAll('dialog[open]')) previous.close('cancel');
  element('workspace').hidden = true;
  element('auth').hidden = true;
  dialog.showModal();
}
element('account-disabled-dialog').addEventListener('cancel', event => event.preventDefault());
element('acknowledge-account-disabled').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await logoutAccount(); }
  finally {
    element('account-disabled-dialog').close();
    button.disabled = false;
    element('login-form').elements.phone.focus();
  }
};
async function logoutAccount() {
  pendingDeviceOperation = undefined;
  devicePage = undefined;
  element('check-device').disabled = false;
  closeMediaViewer();
  clearVoiceComposer();
  for (const id of ['room-flow-dialog', 'confirm-dialog', 'room-input', 'device-approval-dialog']) {
    if (element(id).open) element(id).close();
  }
  if (element('profile-dialog').open) element('profile-dialog').close();
  if (element('report-dialog').open) element('report-dialog').close();
  if (element('recovery-dialog').open) closeRecovery(false);
  if (element('group-dialog').open) element('group-dialog').close();
  try {
    await call('logout');
  } finally {
    state.account = state.selected = null;
    window.dispatchEvent(new Event('blackhole:call-context'));
    peerAvatars.clear();
    realtimeReady = false;
    state.view++;
    state.historyView++;
    state.contacts.clear();
    paintSettingsProfile(null);
    feedback('settings-storage-feedback');
    groupDirectory = undefined;
    state.messages.clear();
    state.drafts.clear();
    directoryScroll.clear();
    socialPages.clear();
    socialActions.clear();
    pendingFriendRequests.clear();
    resolvedFriendRequests.clear();
    blockedUsers.clear();
    contactThreadReturn = undefined;
    requestDirection = 'inbox';
    state.searchQuery = '';
    element('search').value = '';
    element('clear-contact-search').hidden = true;
    state.conversationPage = null;
    element('conversation-search').value = '';
    setConversationFilter('all');
    hiddenMessages.clear();
    conversationSettings.clear();
    updateThreadSettings();
    element('directory-list').replaceChildren();
    resetTimeline('选择会话查看消息');
    element('composer').hidden = true;
    updateThreadRoom();
    element('thread-title').textContent = '消息';
    element('thread-avatar').hidden = true;
    element('thread-meta').textContent = '';
    element('history-more').hidden = true;
    element('message').value = '';
    setAuth('login');
  }
}
click('logout', 'directory-feedback', async () => {
  if (await confirmAction('退出登录？', { detail: '退出后将清除此账号保存在本机的登录状态和离线会话缓存。', label: '退出', destructive: true })) {
    await logoutAccount();
  }
});
click('exit-verification', 'auth-feedback', logoutAccount);
document.querySelectorAll('[data-section]').forEach(button => {
  button.addEventListener('click', () => { void selectSection(button.dataset.section); });
});
click('directory-back', 'directory-feedback', async () => {
  const section = state.section;
  const parent = sectionParents[section];
  const load = selectSection(parent);
  if (state.section !== parent) return;
  const trigger = section === 'inbox' ? element('friend-requests') :
    section === 'devices' ? element('settings-devices') :
      section === 'blocks' ? element('settings-home').querySelector('[data-section="blocks"]') : null;
  (trigger || element('directory-title')).focus({ preventScroll: true });
  await load;
});
click('refresh-directory', 'directory-feedback', refreshSection);
const recoveryDialog = element('recovery-dialog');
const recoveryForms = {
  manage: {
    form: element('recovery-email'), request: element('request-recovery-email'),
    feedback: 'recovery-email-feedback', targetFields: ['email'], method: 'requestRecoveryEmail',
  },
  reset: {
    form: element('reset-password'), request: element('request-password-reset'),
    feedback: 'recovery-reset-feedback', targetFields: ['prefix', 'phone'], method: 'requestPasswordReset',
  },
};
let recoveryView;

function recoveryCurrent(view, revision = view?.revision) {
  return view && view === recoveryView && recoveryDialog.open && view.account === state.account && view.revision === revision;
}

function recoveryTarget(view) {
  const fields = view.controls.form.elements;
  return view.mode === 'manage' ? fields.email.value.trim().toLowerCase() : fields.prefix.value + fields.phone.value.trim();
}

function validateRecoveryTarget(view) {
  const form = view.controls.form;
  if (view.mode === 'reset') return phoneAccount(formFields(form));
  const email = form.elements.email;
  const target = recoveryTarget(view);
  if (email.validity.typeMismatch || !/^[^@\s]{1,64}@[^@\s]+\.[^@\s.]+$/.test(target)) {
    throw new Error('RECOVERY_EMAIL_INVALID');
  }
  return target;
}

function clearRecoveryInput() {
  for (const { form, feedback: id } of Object.values(recoveryForms)) {
    form.reset();
    for (const field of form.querySelectorAll('input[readonly], select:disabled')) {
      if (field.tagName === 'SELECT') field.disabled = false;
      else field.readOnly = false;
    }
    for (const button of form.querySelectorAll('button')) button.removeAttribute('aria-disabled');
    feedback(id);
  }
  element('issue-recovery-code').removeAttribute('aria-disabled');
  element('recovery-code-value').textContent = '';
  element('recovery-code-result').hidden = true;
  feedback('recovery-code-feedback');
  feedback('recovery-feedback');
}

function openRecovery(mode, opener) {
  if (!(state.mode.fixtures || state.mode.signedDevices) || recoveryDialog.open || mode === 'manage' && state.account?.device_status !== 'ACTIVE') return;
  clearRecoveryInput();
  recoveryDialog.querySelector('.recovery-fixture-note').hidden = !state.mode.fixtures;
  const controls = recoveryForms[mode];
  const view = { mode, opener, controls, account: state.account, revision: 0 };
  recoveryView = view;
  view.target = recoveryTarget(view);
  element('recovery-title').textContent = mode === 'manage' ? '账号恢复' : '重置密码';
  element('recover-account').hidden = mode !== 'manage';
  recoveryForms.reset.form.hidden = mode !== 'reset';
  recoveryDialog.showModal();
  controls.form.elements[mode === 'manage' ? 'email' : 'phone'].focus();
}

function updateRecoveryControls(view) {
  const { form, request } = view.controls;
  const mutating = Boolean(view.mutation);
  for (const input of form.querySelectorAll('input')) input.readOnly = mutating;
  for (const select of form.querySelectorAll('select')) select.disabled = mutating;
  const busy = mutating || Boolean(view.request);
  request.setAttribute('aria-disabled', String(busy));
  form.querySelector('[type="submit"]').setAttribute('aria-disabled', String(busy));
  if (view.mode === 'manage') element('issue-recovery-code').setAttribute('aria-disabled', String(busy));
}

function clearRecoveryProof(view) {
  view.verification = undefined;
  const fields = view.controls.form.elements;
  fields.code.value = '';
  if (view.mode === 'reset') fields.password.value = fields.confirmPassword.value = '';
}

function changeRecoveryTarget(view) {
  const target = recoveryTarget(view);
  if (target === view.target) return;
  view.target = target;
  view.revision++;
  view.request = undefined;
  clearRecoveryProof(view);
  feedback(view.controls.feedback);
  updateRecoveryControls(view);
}

function recoveryError(error, conflict, fallback) {
  if (error.message === 'RECOVERY_EMAIL_INVALID') return '请输入有效的恢复邮箱。';
  if (error.message === 'STATE_CONFLICT' && conflict) return conflict;
  return operationError(error, fallback);
}

async function requestRecoveryVerification(view) {
  if (!recoveryCurrent(view) || view.request || view.mutation) return;
  const { form, feedback: box, method, targetFields } = view.controls;
  let target;
  try {
    target = validateRecoveryTarget(view);
  } catch (error) {
    feedback(box, recoveryError(error, '', '请检查恢复信息。'), true);
    form.elements[targetFields.at(-1)].focus();
    return;
  }
  changeRecoveryTarget(view);
  clearRecoveryProof(view);
  const revision = view.revision;
  const request = {};
  view.request = request;
  const current = () => recoveryCurrent(view, revision) && view.request === request && recoveryTarget(view) === target;
  updateRecoveryControls(view);
  feedback(box, '正在获取邮件验证码…');
  try {
    const { verification_id, expires_at } = await call(method, target);
    if (!current()) return;
    view.verification = { target, id: verification_id, expires: Date.parse(expires_at) };
    feedback(box, view.mode === 'manage' ? '请输入发送到恢复邮箱的验证码。' : '如账号满足恢复条件，请输入恢复邮箱收到的验证码。');
    if (document.activeElement === view.controls.request) form.elements.code.focus();
  } catch (error) {
    if (current()) feedback(box, recoveryError(error, view.mode === 'manage'
      ? '恢复邮箱已绑定，可直接生成恢复码。' : '', '无法获取验证码，请重试。'), true);
  } finally {
    if (recoveryCurrent(view, revision) && view.request === request) {
      view.request = undefined;
      updateRecoveryControls(view);
    }
  }
}

async function submitRecovery(view) {
  if (!recoveryCurrent(view) || view.request || view.mutation) return;
  const { form, feedback: box, request } = view.controls;
  let target;
  try {
    target = validateRecoveryTarget(view);
  } catch (error) {
    feedback(box, recoveryError(error, '', '请检查恢复信息。'), true);
    return;
  }
  const verification = view.verification;
  if (!verification || verification.target !== target) {
    feedback(box, view.mode === 'manage' ? '请先为当前邮箱获取验证码。' : '请先为当前手机号获取验证码。', true);
    request.focus();
    return;
  }
  if (Number.isFinite(verification.expires) && verification.expires <= Date.now()) {
    clearRecoveryProof(view);
    feedback(box, '验证码已过期，请重新获取。', true);
    request.focus();
    return;
  }
  const fields = formFields(form);
  const code = fields.code.trim();
  if (!/^[0-9]{6}$/.test(code)) {
    feedback(box, '请输入 6 位邮件验证码。', true);
    form.elements.code.focus();
    return;
  }
  if (view.mode === 'reset') {
    if (Array.from(fields.password).length < 6 || new TextEncoder().encode(fields.password).length > 128) {
      feedback(box, '新密码至少需要 6 个字符，长度最多为 128 字节。', true);
      form.elements.password.focus();
      return;
    }
    if (fields.password !== fields.confirmPassword) {
      feedback(box, '两次输入的密码不一致。', true);
      form.elements.confirmPassword.focus();
      return;
    }
  }

  const revision = view.revision;
  const operation = {};
  view.mutation = operation;
  const current = () => recoveryCurrent(view, revision) && view.mutation === operation;
  updateRecoveryControls(view);
  feedback(box, view.mode === 'manage' ? '正在绑定恢复邮箱…' : '正在重置密码…');
  try {
    const credentials = { verificationId: verification.id, code };
    if (view.mode === 'manage') {
      await call('bindRecoveryEmail', credentials);
      if (!current()) return;
      form.reset();
      view.target = recoveryTarget(view);
      view.verification = undefined;
      feedback('recovery-code-feedback');
      feedback(box, '恢复邮箱已绑定。现在可生成恢复码。');
    } else {
      await call('confirmPasswordReset', { ...credentials, password: fields.password });
      if (!current()) return;
      closeRecovery(false);
      const login = element('login-form');
      login.elements.password.value = '';
      (login.elements.phone.value ? login.elements.password : login.elements.phone).focus();
      feedback('auth-feedback', '密码已重置，请使用新密码登录。');
    }
  } catch (error) {
    if (current()) feedback(box, recoveryError(error, view.mode === 'manage'
      ? '恢复邮箱已绑定，可直接生成恢复码。' : '', '操作未完成，请重试。'), true);
  } finally {
    if (current()) {
      view.mutation = undefined;
      updateRecoveryControls(view);
    }
  }
}

async function issueRecoveryCode() {
  const view = recoveryView;
  if (!recoveryCurrent(view) || view.mode !== 'manage' || view.request || view.mutation) return;
  const revision = view.revision;
  const operation = {};
  view.mutation = operation;
  const current = () => recoveryCurrent(view, revision) && view.mutation === operation;
  updateRecoveryControls(view);
  const box = 'recovery-code-feedback';
  feedback(box);
  try {
    if (!await confirmAction('生成新恢复码？', { detail: '旧恢复码将失效。', label: '生成' }) || !current()) return;
    element('recovery-code-value').textContent = '';
    element('recovery-code-result').hidden = true;
    feedback(box, '正在生成恢复码…');
    const result = await call('issueRecoveryCode');
    if (!current()) return;
    element('recovery-code-value').textContent = result.recovery_code;
    element('recovery-code-result').hidden = false;
    feedback(box, '恢复码已生成。');
  } catch (error) {
    if (current()) feedback(box, recoveryError(error, '请先绑定并验证恢复邮箱。', '无法生成恢复码，请重试。'), true);
  } finally {
    if (current()) {
      view.mutation = undefined;
      updateRecoveryControls(view);
    }
  }
}

function closeRecovery(restoreFocus = true) {
  const view = recoveryView;
  recoveryView = undefined;
  if (recoveryDialog.open) recoveryDialog.close();
  clearRecoveryInput();
  if (restoreFocus && view?.account === state.account) {
    const opener = view?.opener;
    if (opener?.getClientRects().length) opener.focus({ preventScroll: true });
  }
}

for (const [mode, controls] of Object.entries(recoveryForms)) {
  controls.form.noValidate = true;
  controls.request.onclick = () => { if (recoveryView?.mode === mode) void requestRecoveryVerification(recoveryView); };
  controls.form.addEventListener('submit', event => {
    event.preventDefault();
    if (recoveryView?.mode === mode) void submitRecovery(recoveryView);
  });
  for (const name of controls.targetFields) {
    const field = controls.form.elements[name];
    field.addEventListener(field.tagName === 'SELECT' ? 'change' : 'input', () => {
      const view = recoveryView;
      if (view?.mode === mode && recoveryCurrent(view) && !view.mutation) changeRecoveryTarget(view);
    });
  }
}
element('manage-recovery').onclick = event => openRecovery('manage', event.currentTarget);
element('forgot-password').onclick = event => openRecovery('reset', event.currentTarget);
element('issue-recovery-code').onclick = () => void issueRecoveryCode();
element('recovery-close').onclick = () => closeRecovery();
recoveryDialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeRecovery();
});
recoveryDialog.addEventListener('close', () => {
  if (!recoveryDialog.open && recoveryView) closeRecovery();
});

function openRoomFlow(kind) {
  const join = kind === 'join';
  const channel = kind === 'CHANNEL';
  const dialog = element('room-flow-dialog');
  element('room-flow-title').textContent = join ? '查找或加入' : channel ? '新建频道' : '新建群聊';
  element('create-room-label').textContent = channel ? '频道名称' : '群名称';
  const create = element('create-group');
  create.reset();
  create.elements.type.value = kind;
  create.hidden = join;
  element('join-room').reset();
  element('join-room').hidden = !join;
  feedback('room-flow-feedback');
  dialog.showModal();
  (join ? element('join-room').elements.query : create.elements.name).focus();
}
document.querySelectorAll('[data-room-flow]').forEach(button => {
  button.addEventListener('click', () => openRoomFlow(button.dataset.roomFlow));
});
document.querySelectorAll('[data-close-dialog]').forEach(button => {
  button.addEventListener('click', () => button.closest('dialog').close());
});
for (const drawer of document.querySelectorAll('dialog.detail-panel')) {
  drawer.addEventListener('click', event => {
    if (event.target !== drawer || (drawer.id === 'profile-dialog' && !element('profile-form').hidden)) return;
    const bounds = drawer.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) drawer.close();
  });
}

submit('create-group', 'room-flow-feedback', async fields => {
  const account = state.account;
  const group = await call('createGroup', { name: fields.name.trim(), description: fields.description.trim(), type: fields.type,
    encryptionMode: state.mode.signedDevices ? 'E2EE' : 'CLOUD' });
  if (state.account !== account || !element('room-flow-dialog').open) return;
  element('room-flow-dialog').close();
  if ((group.encryption_mode === 'CLOUD' || group.crypto_protocol === 'MLS_1') && group.conversation_id) {
    await selectSection('conversations');
    if (state.account === account) await openThread({
      ...group, group_name: fields.name.trim(), role: 'OWNER', can_send: true,
    }, fields.name.trim());
    return;
  }
  await refreshSection();
  if (state.account === account) await openGroup(group.group_id);
});
submit('join-room', 'room-flow-feedback', async fields => {
  const query = fields.query.trim();
  const token = query.includes('://') || /^[\w-]{32}$/.test(query) ? query : undefined;
  const room = token ? await call('room', { operation: 'preview', target: token }) :
    (await call('room', { operation: 'discover', query })).items[0];
  if (!element('room-flow-dialog').open) return;
  if (!room) { feedback('room-flow-feedback', '未找到公开会话。'); return; }
  const kind = room.type === 'CHANNEL' ? '订阅频道' : '加入群聊';
  if (!await confirmAction(`${kind}「${room.name}」？`, {
    label: kind, detail: [room.description, room.full_history ? '加入后可查看历史消息' : '加入后可查看新消息'].filter(Boolean).join('\n'),
  })) return;
  const result = await call('room', { operation: token ? 'joinLink' : 'join', target: token || room.group_id });
  if (!element('room-flow-dialog').open) return;
  if (result.pending) { feedback('room-flow-feedback', '申请已提交，等待管理员审批。'); return; }
  element('room-flow-dialog').close();
  await refreshSection();
  await openGroup(room.group_id);
});
click('thread-details', 'thread-feedback', async () => {
  if (state.selected?.group_id) openGroup(state.selected.group_id, element('thread-details'));
  else if (state.selected?.peer_user_id) await openProfile(state.selected.peer_user_id, element('thread-details'));
});
click('thread-parent', 'thread-feedback', async () => {
  const thread = state.selected;
  const parent = thread?.parent;
  if (!parent) return;
  const account = state.account;
  const current = () => state.account === account && state.selected === thread && thread.parent === parent;
  try {
    await openThread(parent, parent.label);
  } catch (error) {
    if (!current()) return;
    if (error.message === 'ROOM_BANNED') return showRoomBanned(parent, true);
    if (error.message !== 'RESOURCE_NOT_FOUND') throw error;
    thread.parent = undefined;
    updateThreadRoom();
    feedback('thread-feedback', '你当前无法返回此会话。', true);
  }
});
click('thread-pin', 'thread-feedback', async () => { if (state.selected?.pinned_message_id) await showMessage(state.selected.pinned_message_id); });
click('thread-origin', 'thread-feedback', async () => { if (state.selected?.reply_to) await showMessage(state.selected.reply_to); });
element('reply-target').addEventListener('click', () => {
  setReply(null);
  if (sendingAllowed) element('message').focus();
});
async function mentionMembers(groupId) {
  let pageToken;
  const usernames = [];
  do {
    const page = await call('groupMembers', { groupId, pageToken });
    for (const member of page.items) if (member.username) usernames.push(member.username);
    pageToken = page.next_page_token;
  } while (pageToken);
  return usernames.sort((a, b) => a.localeCompare(b));
}

let mentionCache;
let mentionVersion = 0;
let mentionIndex = -1;

function mentionToken() {
  const input = element('message');
  if (!sendingAllowed || state.selected?.type !== 'GROUP' || !state.selected.group_id ||
      document.activeElement !== input || input.readOnly || input.selectionStart !== input.selectionEnd) return;
  const caret = input.selectionStart;
  const match = /(?:^|[^a-z0-9_@])@([a-z0-9_]*)$/i.exec(input.value.slice(0, caret));
  if (!match) return;
  const tail = /^[a-z0-9_]*/i.exec(input.value.slice(caret))[0];
  return { start: caret - match[1].length - 1, end: caret + tail.length, query: match[1].toLowerCase() };
}

function chooseMention(username) {
  const token = mentionToken();
  if (!token) return;
  const input = element('message');
  const separator = /^\s/.test(input.value.slice(token.end));
  input.setRangeText(`@${username}${separator ? '' : ' '}`, token.start, token.end, 'end');
  if (separator) {
    const afterSpace = input.selectionEnd + 1;
    input.setSelectionRange(afterSpace, afterSpace);
  }
  input.dispatchEvent(new Event('input'));
}

async function updateMentions() {
  const version = ++mentionVersion;
  const panel = element('mention-options');
  const token = mentionToken();
  mentionIndex = -1;
  if (!token) { panel.hidden = true; return; }
  const { group_id: group, conversation_id: conversation } = state.selected;
  const account = state.account;
  if (mentionCache?.group !== group || mentionCache.account !== account) {
    const request = { group, account, names: mentionMembers(group) };
    mentionCache = request;
    void request.names.catch(() => { if (mentionCache === request) mentionCache = undefined; });
  }
  panel.hidden = false;
  panel.replaceChildren(node('p', 'meta', '正在加载成员…'));
  try {
    const names = await mentionCache.names;
    if (version !== mentionVersion || state.account !== account ||
        state.selected?.conversation_id !== conversation || !mentionToken()) return;
    const matches = names.filter(name => name.toLowerCase().startsWith(token.query));
    panel.replaceChildren(...matches.map(name => {
      const button = node('button', '', '@' + name);
      button.type = 'button';
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => chooseMention(name));
      return button;
    }));
    if (!matches.length) panel.append(node('p', 'meta', '没有匹配的成员'));
  } catch {
    if (version === mentionVersion) panel.replaceChildren(node('p', 'meta', '无法加载成员，请重新输入 @ 重试。'));
  }
}
const groupInviteForm = element('invite-group');
groupInviteForm.querySelector('[type="submit"]').dataset.groupLock = 'invite';
groupInviteForm.addEventListener('submit', event => {
  event.preventDefault();
  const view = groupView;
  if (!groupReady(view) || !groupManager(view.detail)) return;
  const user = groupInviteForm.elements.userId;
  const userId = user.value.trim();
  if (!userId) return;
  void groupAction(view, view.revision, 'invite', async current => {
    await call('inviteGroupMember', { groupId: view.id, userId });
    if (!current()) return;
    if (user.value.trim() === userId) groupInviteForm.reset();
    feedback('group-feedback', '群邀请已发送。');
  }, 'group-feedback');
});
element('retry-group').addEventListener('click', () => void loadGroupDetails(groupView));
element('group-close').addEventListener('click', () => groupDialog.close());
groupDialog.addEventListener('close', () => {
  if (groupDialog.open) return;
  const view = groupView;
  groupView = undefined;
  element('invite-group').reset();
  if (!view || view.restoreFocus === false || view.account !== state.account || view.navigation !== directoryNavigation ||
      document.querySelector('dialog[open]')) return;
  const opener = view.opener;
  const conversation = opener?.dataset.conversationId;
  const replacement = conversation && element('directory-list').querySelector('[data-conversation-id="' + CSS.escape(conversation) + '"]');
  for (const control of [opener, replacement, element('directory-title')]) {
    if (!control?.getClientRects().length || control.disabled) continue;
    control.focus({ preventScroll: true });
    break;
  }
});
let reportTarget;
let reportId;

function openReport(targetType, targetId, label) {
  const dialog = element('report-dialog');
  if (dialog.open) return;
  reportTarget = { targetType, targetId };
  reportId = undefined;
  const form = element('report-form');
  form.reset();
  form.hidden = false;
  updateReportConsent();
  element('report-target').textContent = label;
  element('report-result').textContent = '';
  element('report-result').hidden = true;
  element('report-refresh').hidden = true;
  feedback('report-feedback');
  dialog.showModal();
}

function updateReportConsent() {
  const fields = element('report-form').elements;
  const hasEvidence = Boolean(fields.evidence.value.trim());
  element('report-consent').hidden = !hasEvidence;
  fields.consent.required = hasEvidence;
  if (!hasEvidence) fields.consent.checked = false;
}

function showReportStatus(result) {
  const labels = { PENDING: '待处理', IN_REVIEW: '处理中', RESOLVED: '已处理', REJECTED: '已驳回' };
  const box = element('report-result');
  box.textContent = result.report_id + ' · ' + (labels[result.status] || result.status);
  box.hidden = false;
  element('report-refresh').hidden = false;
}

click('group-report', 'group-feedback', async () => {
  const view = groupView;
  if (groupReady(view)) openReport('GROUP', view.id, view.detail.name || view.id);
});
element('report-form').elements.evidence.addEventListener('input', updateReportConsent);
submit('report-form', 'report-feedback', async fields => {
  const target = reportTarget;
  if (!target) return;
  const evidence = fields.evidence.trim();
  const consent = element('report-form').elements.consent.checked;
  if (evidence && !consent) {
    feedback('report-feedback', '请确认同意提供填写的证据。', true);
    return;
  }
  const result = await call('report', { ...target, reason: fields.reason.trim(),
    ...(evidence ? { evidence, consent: true } : {}) });
  if (target !== reportTarget) return;
  reportId = result.report_id;
  element('report-form').reset();
  element('report-form').hidden = true;
  showReportStatus(result);
});
click('report-refresh', 'report-feedback', async () => {
  const id = reportId;
  if (!id) return;
  const result = await call('reportStatus', id);
  if (id === reportId) showReportStatus(result);
});
element('report-close').addEventListener('click', () => element('report-dialog').close());
element('report-dialog').addEventListener('close', () => {
  reportTarget = reportId = undefined;
  element('report-form').reset();
});
click('history-more', 'thread-feedback', async () => refreshHistory(true));
for (const field of ['pinned', 'muted']) {
  click('thread-' + field, 'thread-feedback', async () => {
    const conversation = state.selected;
    if (!conversation) return;
    const result = await call('conversationSettings', {
      conversationId: conversation.conversation_id, field, value: !conversation[field],
    });
    if (state.selected === conversation) {
      conversation[field] = result[field];
      updateThreadSettings();
    }
    const saved = conversationSettings.get(conversation.conversation_id);
    conversationSettings.set(conversation.conversation_id, { ...saved, [field]: result[field] });
    if (state.section === 'conversations') await refreshSection();
  });
}
click('back', 'thread-feedback', async () => {
  pendingRoomEntry = undefined;
  closeMediaViewer();
  clearVoiceComposer();
  releaseVoiceMessage();
  element('workspace').dataset.thread = 'false';
  if (state.section === 'contacts' && contactThreadReturn) {
    const { top, focus } = contactThreadReturn;
    element('directory-list').scrollTop = top;
    restoreDirectoryFocus(focus);
    contactThreadReturn = undefined;
    return;
  }
  const selected = element('directory-list').querySelector('[aria-current="true"]');
  (selected || element('directory-title')).focus({ preventScroll: true });
});

function setConversationFilter(filter) {
  state.conversationFilter = filter;
  for (const button of element('conversation-filters').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  }
}

const conversationSearch = element('conversation-search');
const isMac = navigator.platform.startsWith('Mac');
element('search-shortcut').textContent = isMac ? '⌘ K' : 'Ctrl K';
conversationSearch.addEventListener('input', () => renderConversations({ resetScroll: true }));
element('conversation-filters').addEventListener('click', event => {
  const button = event.target.closest('[data-filter]');
  if (!button) return;
  setConversationFilter(button.dataset.filter);
  renderConversations({ resetScroll: true });
});
document.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229 || element('workspace').hidden || document.querySelector('dialog[open]')) return;
  if ((isMac ? event.metaKey : event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    element('workspace').dataset.thread = 'false';
    if (state.section !== 'conversations') void selectSection('conversations');
    conversationSearch.focus();
    conversationSearch.select();
  }
});
for (const target of [conversationSearch, element('directory-list')]) {
  target.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || state.section !== 'conversations') return;
    const rows = Array.from(element('directory-list').querySelectorAll('[data-conversation-id]'));
    if (!rows.length) return;
    if (event.target === conversationSearch && event.key === 'Enter') {
      rows[0].click();
      event.preventDefault();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const index = rows.indexOf(event.target);
      if (index < 0 && event.target !== conversationSearch) return;
      const next = index < 0 ? 0 : index + (event.key === 'ArrowDown' ? 1 : -1);
      (rows[Math.min(next, rows.length - 1)] || conversationSearch).focus();
      event.preventDefault();
    }
  });
}

element('search-form').addEventListener('submit', event => {
  event.preventDefault();
  const query = element('search').value.trim();
  if (state.section !== 'contacts' || !query) return;
  if (query === state.searchQuery && socialPages.get('search')?.pending) return;
  state.searchQuery = query;
  feedback('directory-feedback');
  void loadSocialPage('search', freshSocialPage('search'));
});
function contactSearchChanged() {
  const input = element('search');
  element('clear-contact-search').hidden = !input.value;
  if (input.value.trim() !== state.searchQuery && state.searchQuery) {
    state.searchQuery = '';
    socialPages.delete('search');
    feedback('directory-feedback');
    renderSocialDirectory();
  }
}
element('search').addEventListener('input', contactSearchChanged);
element('clear-contact-search').addEventListener('click', () => {
  element('search').value = '';
  contactSearchChanged();
  element('search').focus();
});
element('message').addEventListener('input', event => {
  if (state.selected) state.drafts.set(draftKey(state.selected), event.currentTarget.value);
  syncComposeActions();
  if (!event.isComposing) void updateMentions();
});
element('message').addEventListener('compositionend', () => void updateMentions());
element('message').addEventListener('click', () => void updateMentions());
element('message').addEventListener('blur', () => {
  mentionVersion++;
  element('mention-options').hidden = true;
});
element('message').addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  const panel = element('mention-options');
  if (!panel.hidden) {
    if (event.key === 'Escape') {
      mentionVersion++;
      panel.hidden = true;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const options = [...panel.querySelectorAll('button')];
    if (options.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const step = event.key === 'ArrowUp' ? -1 : 1;
      mentionIndex = mentionIndex < 0 && step === -1 ? options.length - 1 : (mentionIndex + step + options.length) % options.length;
      options.forEach((option, index) => { option.dataset.current = String(index === mentionIndex); });
      options[mentionIndex].scrollIntoView({ block: 'nearest' });
      return;
    }
    if (mentionIndex >= 0 && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      options[mentionIndex]?.click();
      return;
    }
  }
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) setTimeout(updateMentions, 0);
  if (event.key !== 'Enter' || event.shiftKey) return;
  event.preventDefault();
  if (!element('send-message').disabled && !event.currentTarget.readOnly && event.currentTarget.value.trim()) {
    element('composer').requestSubmit(element('send-message'));
  }
});
submit('composer', 'thread-feedback', async () => {
  if (!state.selected || !sendingAllowed) return;
  const input = element('message');
  const message = input.value;
  if (input.readOnly || !message.trim()) return;
  const selected = state.selected;
  const room = draftRoom(selected);
  const key = draftKey(selected);
  try {
    await call('send', { ...room, message, encryptionMode: selected.encryption_mode,
      replyTo: selected.reply_to || state.replyTo, topicId: selected.topic_id || state.replyTopic });
  } catch (error) {
    if (state.selected !== selected) return;
    const pending = await call('pending', room).catch(() => null);
    if (state.selected !== selected) return;
    state.retryDraft = pending;
    syncComposeActions();
    throw error;
  }
  if (state.drafts.get(key) === message) state.drafts.delete(key);
  if (state.selected === selected) {
    state.retryDraft = null;
    setReply(null);
    if (input.value === message) input.value = '';
    syncComposeActions();
    await refreshHistory();
  }
});

function confirmPickedMedia(picked, initialCaption, send) {
  const dialog = element('album-compose');
  const grid = element('album-picked');
  const caption = element('album-caption');
  const cancel = element('album-cancel');
  const confirm = element('album-send');
  const files = [...picked.files];
  const previews = new Map();
  caption.value = initialCaption;
  feedback('album-feedback');
  grid.replaceChildren();
  let busy = false;
  let locked = false;
  const sync = () => {
    grid.dataset.count = files.length;
    element('album-count').textContent = files.length + ' / 9';
    confirm.disabled = busy || !files.length;
    cancel.disabled = busy;
    caption.readOnly = busy || locked;
    for (const button of grid.querySelectorAll('button')) button.disabled = busy || locked;
  };
  for (const file of files) {
    const tile = node('div', 'picked-tile');
    const video = file.type.startsWith('video/');
    const media = node(video ? 'video' : 'img');
    if (video) { media.preload = 'metadata'; media.muted = true; }
    else media.alt = file.name;
    media.src = file.url;
    previews.set(file.index, media);
    tile.append(media);
    if (video) tile.append(node('span', 'picked-video', '视频'));
    const remove = node('button', 'picked-remove', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', '移除 ' + file.name);
    remove.onclick = () => {
      files.splice(files.indexOf(file), 1);
      previews.delete(file.index);
      tile.remove();
      sync();
    };
    tile.append(remove);
    grid.append(tile);
  }
  sync();
  dialog.returnValue = 'cancel';
  dialog.showModal();
  const preventBusyClose = event => { if (busy) event.preventDefault(); };
  dialog.addEventListener('cancel', preventBusyClose);
  cancel.onclick = () => dialog.close('cancel');
  confirm.onclick = async () => {
    if (busy || !files.length) return;
    busy = true;
    sync();
    feedback('album-feedback', '正在发送媒体…');
    try {
      const items = [];
      for (const file of files) {
        const preview = previews.get(file.index);
        const poster = file.type.startsWith('video/') ? await extractPickedPoster(file.url) :
          (await preview.decode().then(() => captureMediaThumbnail(preview), () => undefined));
        items.push({ index: file.index, poster });
      }
      if (!dialog.open) return;
      await send(items, caption.value);
      dialog.close('sent');
    } catch (error) {
      locked = true;
      feedback('album-feedback', errors[error.message] ?? '发送未完成，请重试。', true);
    } finally { busy = false; sync(); }
  };
  return new Promise(resolve => dialog.addEventListener('close', () => {
    dialog.removeEventListener('cancel', preventBusyClose);
    cancel.onclick = confirm.onclick = null;
    grid.replaceChildren();
    resolve(dialog.returnValue === 'sent');
  }, { once: true }));
}

click('send-attachment', 'thread-feedback', async () => {
  if (!state.selected || !sendingAllowed) return;
  const selected = state.selected;
  const conversation = selected.conversation_id;
  const room = draftRoom(selected);
  const replyTo = selected.reply_to || state.replyTo;
  const topicId = selected.topic_id || state.replyTopic;
  const input = element('message');
  const original = input.value;
  let picked;
  try {
    picked = await call('pickAttachment', room);
    if (!picked || state.selected !== selected) return;
    const send = (items, caption) => {
      if (state.selected !== selected || !sendingAllowed) throw new Error('FORBIDDEN');
      return call('sendAttachment', { ...room, token: picked.token, items, caption, encryptionMode: selected.encryption_mode, replyTo, topicId });
    };
    const media = picked.files?.every(file => file.type);
    const sent = media ? await confirmPickedMedia(picked, original, send) :
      await send(picked.files?.map(file => ({ index: file.index })), '');
    if (sent && state.selected === selected) {
      if (media && original === input.value) {
        input.value = '';
        state.drafts.delete(draftKey(selected));
        syncComposeActions();
      }
      setReply(null);
      await refreshHistory();
    }
  } finally {
    if (picked?.token) void call('discardPickedAttachment', picked.token).catch(() => {});
    if (state.selected?.conversation_id === conversation) element('attachment-upload-progress').hidden = true;
  }
});
const profileDialog = element('profile-dialog');
const profileForm = element('profile-form');
let profileView;
let profileSave;

function profileCurrent(view) {
  return view && profileView === view && profileDialog.open && view.account === state.account;
}

function openProfile(userId, opener) {
  if (voiceDraft && !voiceDraft.bytes) clearVoiceComposer();
  voicePreview.pause();
  activeVoice?.player.pause();
  const view = { userId, opener, account: state.account, navigation: directoryNavigation };
  profileView = view;
  element('profile-title').textContent = userId ? '用户资料' : '我的个人资料';
  for (const id of ['profile-identity', 'profile-form', 'profile-about', 'profile-actions', 'retry-profile']) element(id).hidden = true;
  profileDialog.scrollTop = 0;
  if (!profileDialog.open) profileDialog.showModal();
  void loadProfile(view);
}

async function loadProfile(view) {
  if (!profileCurrent(view) || view.loading) return;
  const loading = element('profile-loading');
  const retry = element('retry-profile');
  const retried = document.activeElement === retry;
  view.loading = true;
  loading.hidden = false;
  retry.hidden = true;
  if (retried) element('profile-close').focus();
  feedback('profile-feedback');
  try {
    if (!view.userId && profileSave?.account === view.account) await profileSave.pending.catch(() => {});
    if (!profileCurrent(view)) return;
    const profile = await call('profile', view.userId);
    if (!profileCurrent(view)) return;
    showProfile(view, profile);
    if (retried && document.activeElement === element('profile-close')) element('profile-name').focus();
  } catch (error) {
    if (!profileCurrent(view)) return;
    const message = {
      RESOURCE_NOT_FOUND: '此用户的资料暂不可用。',
      NETWORK_UNAVAILABLE: '无法连接服务器，请检查网络后重试。',
    }[error.message] ?? errors[error.message] ?? '无法加载资料，请重试。';
    feedback('profile-feedback', message, true);
    retry.hidden = false;
    if (retried && document.activeElement === element('profile-close')) retry.focus();
  } finally {
    if (profileCurrent(view)) loading.hidden = true;
    view.loading = false;
  }
}

function updateProfileActions() {
  const view = profileView;
  if (!profileCurrent(view) || !view.profile) return;
  const canEdit = !view.userId && profileForm.hidden;
  const canChat = view.userId && !blockedUsers.has(view.userId) &&
    (state.selected?.peer_user_id === view.userId || state.contacts.has(view.userId));
  element('profile-actions').hidden = !(canEdit || canChat);
  element('edit-profile').hidden = !canEdit;
  element('profile-chat').hidden = !canChat;
  window.dispatchEvent(new Event('blackhole:call-profile'));
}

function showProfile(view, profile) {
  view.profile = profile;
  view.photo = profile.avatar_png || '';
  const name = profile.display_name || profile.username;
  const hasUsername = Boolean(profile.username);
  element('profile-name').textContent = name;
  element('profile-username').textContent = hasUsername ? '@' + profile.username : '';
  element('copy-profile-username').hidden = !hasUsername;
  element('profile-bio').textContent = profile.bio || '暂无个人简介';
  element('profile-about').hidden = false;
  element('profile-identity').hidden = false;
  showProfilePhoto(view.photo, name);
  profileForm.hidden = true;
  if (!view.userId) {
    profileForm.elements.display_name.value = name;
    profileForm.elements.bio.value = profile.bio || '';
    setProfileFormBusy(view);
  }
  updateProfileActions();
}

function showProfilePhoto(photo, name = element('profile-name').textContent) {
  const avatar = element('profile-avatar');
  setAvatar(avatar, name, false, null, photo);
  element('remove-profile-photo').hidden = !photo;
}

function setProfileFormBusy(view, task = '') {
  view.task = task;
  for (const button of profileForm.querySelectorAll('button')) button.setAttribute('aria-disabled', String(Boolean(task)));
  profileForm.elements.display_name.readOnly = profileForm.elements.bio.readOnly = Boolean(task);
  feedback('profile-edit-feedback', task);
}

element('my-profile').addEventListener('click', event => openProfile(undefined, event.currentTarget));
click('copy-profile-username', 'profile-feedback', async () => {
  const view = profileView;
  if (!profileCurrent(view) || !view.profile?.username) return;
  try {
    await call('copyUsername', view.profile.username);
    if (profileCurrent(view)) feedback('profile-feedback', '已复制用户名。');
  } catch {
    if (profileCurrent(view)) feedback('profile-feedback', '无法复制用户名，可以选中用户名后复制。', true);
  }
});
click('profile-chat', 'profile-feedback', async () => {
  const view = profileView;
  if (!profileCurrent(view) || !view.userId || element('profile-chat').hidden) return;
  if (state.selected?.peer_user_id === view.userId && element('workspace').dataset.thread === 'true') {
    const input = element('message');
    view.continuedToChat = !element('composer').hidden;
    profileDialog.close();
    if (view.continuedToChat) input.focus();
    return;
  }
  let opened;
  try {
    opened = await call('open', { userId: view.userId, encryptionMode: state.mode.signedDevices ? 'E2EE' : 'CLOUD' });
  } catch (error) {
    if (profileCurrent(view)) feedback('profile-feedback', errors[error.message] ?? '无法打开聊天，请重试。', true);
    return;
  }
  if (!profileCurrent(view) || element('profile-chat').hidden) return;
  view.continuedToChat = true;
  profileDialog.close();
  const directory = selectSection('conversations');
  const navigation = directoryNavigation;
  await directory;
  if (view.account !== state.account || navigation !== directoryNavigation) return;
  await openThread({ ...opened, peer_user_id: view.userId, type: 'DIRECT' },
    view.profile.display_name || view.profile.username);
  if (view.account === state.account && navigation === directoryNavigation &&
      state.selected?.conversation_id === opened.conversation_id && !element('composer').hidden) element('message').focus();
});
element('edit-profile').addEventListener('click', () => {
  const view = profileView;
  if (!profileCurrent(view) || view.userId || !view.profile) return;
  profileForm.hidden = false;
  element('profile-about').hidden = true;
  feedback('profile-feedback');
  updateProfileActions();
  profileForm.elements.display_name.focus();
});
element('cancel-profile-edit').addEventListener('click', () => {
  const view = profileView;
  if (!profileCurrent(view) || view.task || profileForm.hidden) return;
  showProfile(view, view.profile);
  feedback('profile-feedback');
  element('edit-profile').focus();
});
profileForm.elements.display_name.addEventListener('input', event => {
  const view = profileView;
  if (!profileCurrent(view) || profileForm.hidden) return;
  const name = event.target.value.trim() || view.profile.username;
  element('profile-name').textContent = name;
  if (!view.photo) showProfilePhoto('', name);
});
click('settings-cache', 'settings-storage-feedback', async () => {
  const account = state.account;
  const current = () => state.account === account;
  feedback('settings-storage-feedback', '正在清理媒体缓存…');
  try {
    await call('clearMediaCache');
    if (current()) feedback('settings-storage-feedback', '已清理媒体缓存。');
  } catch (error) {
    if (current()) feedback('settings-storage-feedback', operationError(error, '无法清理媒体缓存，请重试。'), true);
  }
});
element('retry-profile').addEventListener('click', () => void loadProfile(profileView));
element('profile-close').addEventListener('click', () => profileDialog.close());
profileDialog.addEventListener('close', () => {
  if (profileDialog.open) return;
  const view = profileView;
  profileView = undefined;
  if (!view || view.account !== state.account || view.navigation !== directoryNavigation) return;
  if (view.continuedToChat || document.querySelector('dialog[open]')) return;
  const opener = view.opener;
  if (opener?.getClientRects().length && !opener.disabled) opener.focus({ preventScroll: true });
  else if (opener?.dataset.socialFocus) restoreDirectoryFocus(opener.dataset.socialFocus);
});
element('choose-profile-photo').addEventListener('click', () => {
  if (profileCurrent(profileView) && !profileView.task && !profileForm.hidden) element('profile-photo').click();
});
element('remove-profile-photo').addEventListener('click', () => {
  const view = profileView;
  if (!profileCurrent(view) || view.task || profileForm.hidden) return;
  view.photo = '';
  showProfilePhoto('');
  feedback('profile-edit-feedback');
  element('choose-profile-photo').focus();
});
element('profile-photo').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  const view = profileView;
  if (!file || !profileCurrent(view) || view.task || profileForm.hidden) return;
  setProfileFormBusy(view, '正在处理头像…');
  let failed = false;
  try {
    if (file.size > 10_000_000) throw new Error();
    const image = await createImageBitmap(file);
    try {
      const canvas = document.createElement('canvas');
      const crop = Math.min(image.width, image.height);
      canvas.width = canvas.height = 96;
      canvas.getContext('2d').drawImage(image, (image.width - crop) / 2, (image.height - crop) / 2,
        crop, crop, 0, 0, 96, 96);
      let photo = canvas.toDataURL('image/png').split(',')[1];
      if (photo.length > 43692) {
        canvas.width = canvas.height = 64;
        canvas.getContext('2d').drawImage(image, (image.width - crop) / 2, (image.height - crop) / 2,
          crop, crop, 0, 0, 64, 64);
        photo = canvas.toDataURL('image/png').split(',')[1];
      }
      if (!profileCurrent(view)) return;
      view.photo = photo;
      showProfilePhoto(photo);
    } finally {
      image.close();
    }
  } catch {
    failed = true;
  } finally {
    if (profileCurrent(view)) {
      setProfileFormBusy(view);
      if (failed) feedback('profile-edit-feedback', '无法读取图片，请选择 10 MB 以内的 PNG、JPEG 或 WebP。', true);
    }
  }
});
profileForm.addEventListener('submit', async event => {
  event.preventDefault();
  const view = profileView;
  if (!profileCurrent(view) || view.userId || view.task || profileForm.hidden) return;
  const fields = formFields(profileForm);
  const patch = {};
  const name = fields.display_name.trim();
  const bio = fields.bio.trim();
  if (!name) {
    feedback('profile-edit-feedback', '请输入显示名称。', true);
    profileForm.elements.display_name.focus();
    return;
  }
  if (name !== (view.profile.display_name || view.profile.username)) patch.display_name = name;
  if (bio !== (view.profile.bio ?? '').trim()) patch.bio = bio;
  if (view.photo !== (view.profile.avatar_png || '')) patch.avatar_png = view.photo;
  if (!Object.keys(patch).length) {
    showProfile(view, view.profile);
    element('edit-profile').focus();
    return;
  }
  setProfileFormBusy(view, '正在保存资料…');
  const save = { account: view.account, pending: call('updateProfile', patch) };
  profileSave = save;
  try {
    const profile = await save.pending;
    if (view.account !== state.account) return;
    settingsProfileRevision++;
    paintSettingsProfile(profile);
    if (profile.user_id) invalidatePeerAvatar(profile.user_id, profile.avatar_png || null);
    if (!profileCurrent(view)) return;
    showProfile(view, profile);
    feedback('profile-feedback', '资料已保存。');
    element('edit-profile').focus();
  } catch (error) {
    if (!profileCurrent(view)) return;
    setProfileFormBusy(view);
    const message = error.message === 'NETWORK_UNAVAILABLE'
      ? '资料暂未保存，请检查网络后重试。'
      : errors[error.message] ?? '无法保存资料，请重试。';
    feedback('profile-edit-feedback', message, true);
  } finally {
    if (profileSave === save) profileSave = undefined;
  }
});

let voiceDraft;
let activeVoice;
const voicePreview = element('voice-preview');

function clearVoiceComposer() {
  const draft = voiceDraft;
  voiceDraft = undefined;
  clearInterval(draft?.timer);
  draft?.stream?.getTracks().forEach(track => track.stop());
  voicePreview.pause();
  voicePreview.removeAttribute('src');
  voicePreview.load();
  if (draft?.url) URL.revokeObjectURL(draft.url);
  element('compose-controls').hidden = element('compose-hint').hidden = false;
  element('voice-composer').hidden = true;
}

function releaseVoiceMessage() {
  if (!activeVoice) return;
  const { player, url, reset } = activeVoice;
  activeVoice = undefined;
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (url) URL.revokeObjectURL(url);
  reset();
}

function addVoiceMessage(item, attachment) {
  const row = node('div', 'voice-message');
  row.dataset.attachmentId = attachment.id;
  const track = node('div', 'voice-track');
  const waveform = node('div', 'voice-waveform');
  waveform.setAttribute('aria-hidden', 'true');
  const bars = Array.from({ length: 32 }, () => node('span'));
  waveform.append(...bars);
  const timer = node('span', 'meta');
  const seek = node('input', 'voice-seek');
  seek.type = 'range';
  seek.max = '1000';
  seek.setAttribute('aria-label', '语音播放进度');
  function shape(samples) {
    bars.forEach((bar, index) => { bar.style.height = (3 + (samples?.[index] ?? 0) * 0.7) + 'px'; });
  }
  function update(position = 0, duration = attachment.voiceDuration / 1000) {
    const remaining = Math.max(0, Math.ceil(duration - position));
    const progress = Math.min(1, position / duration);
    timer.textContent = voiceTime(remaining * 1000);
    seek.value = String(Math.round(progress * 1000));
    seek.setAttribute('aria-valuetext', '剩余 ' + timer.textContent);
    bars.forEach((bar, index) => { bar.dataset.played = progress >= (index + 0.5) / bars.length; });
  }
  function setPlaying(playing) {
    const label = playing ? '暂停语音' : '播放语音';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.dataset.playing = playing;
  }
  function reset() {
    setPlaying(false);
    seek.disabled = true;
    update();
  }
  const button = makeButton('', async () => {
    if (voiceDraft && !voiceDraft.bytes) return;
    voicePreview.pause();
    if (activeVoice?.button === button) {
      const player = activeVoice.player;
      if (player.paused) await player.play();
      else player.pause();
      return;
    }
    releaseVoiceMessage();
    const player = node('audio');
    const playback = { player, button, reset };
    activeVoice = playback;
    const sync = () => {
      if (activeVoice !== playback) return;
      const duration = player.duration > 0 && Number.isFinite(player.duration)
        ? player.duration : attachment.voiceDuration / 1000;
      seek.disabled = player.readyState < HTMLMediaElement.HAVE_METADATA;
      update(player.currentTime, duration);
      setPlaying(!player.paused && !player.ended);
    };
    for (const event of ['loadedmetadata', 'timeupdate', 'play', 'pause']) player.addEventListener(event, sync);
    player.addEventListener('ended', () => {
      if (activeVoice === playback) releaseVoiceMessage();
    });
    player.addEventListener('error', () => {
      if (activeVoice !== playback) return;
      releaseVoiceMessage();
      feedback('thread-feedback', '无法播放语音，请重试。', true);
    });
    try {
      timer.textContent = '加载中…';
      const file = await call('previewAttachment', attachment.id);
      if (activeVoice !== playback || !row.isConnected) return;
      if (file.waveform) shape(file.waveform);
      playback.url = URL.createObjectURL(new Blob([file.bytes], { type: 'audio/wav' }));
      player.src = playback.url;
      await player.play();
    } catch (error) {
      if (activeVoice !== playback) return;
      releaseVoiceMessage();
      throw error;
    }
  }, 'thread-feedback');
  seek.addEventListener('input', () => {
    if (activeVoice?.button !== button) return;
    const player = activeVoice.player;
    const duration = player.duration > 0 && Number.isFinite(player.duration)
      ? player.duration : attachment.voiceDuration / 1000;
    player.currentTime = Number(seek.value) * duration / 1000;
    update(player.currentTime, duration);
  });
  button.className = 'voice-toggle';
  button.append(node('span'));
  shape(attachment.waveform);
  reset();
  track.append(waveform, seek, timer);
  row.append(button, track);
  item.append(row);
}

new MutationObserver(() => {
  if (activeVoice && !activeVoice.button.isConnected) releaseVoiceMessage();
}).observe(timeline, { childList: true, subtree: true });

function endVoiceRecording() {
  const draft = voiceDraft;
  if (draft?.recorder?.state === 'recording') draft.recorder.stop();
  clearInterval(draft?.timer);
  element('stop-voice').hidden = true;
  element('recording-time').textContent = '正在准备试听…';
}

click('record-voice', 'thread-feedback', async () => {
  if (!sendingAllowed || voiceDraft || element('message').readOnly) return;
  releaseVoiceMessage();
  const draft = { conversation: state.selected };
  voiceDraft = draft;
  element('compose-controls').hidden = element('compose-hint').hidden = true;
  element('voice-composer').hidden = false;
  element('recording-time').textContent = '正在连接麦克风…';
  element('stop-voice').hidden = element('send-voice').hidden = voicePreview.hidden = true;
  element('cancel-voice').focus();
  try {
    draft.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    if (voiceDraft !== draft) {
      draft.stream.getTracks().forEach(track => track.stop());
      return;
    }
    const recorder = new MediaRecorder(draft.stream, { audioBitsPerSecond: 32000 });
    draft.recorder = recorder;
    const chunks = [];
    recorder.ondataavailable = event => chunks.push(event.data);
    recorder.onerror = () => {
      if (voiceDraft !== draft) return;
      clearVoiceComposer();
      feedback('thread-feedback', '录音中断，请重试。', true);
    };
    recorder.onstop = async () => {
      if (voiceDraft !== draft) return;
      clearInterval(draft.timer);
      draft.stream.getTracks().forEach(track => track.stop());
      try {
        const audio = await voiceWav(new Blob(chunks, { type: recorder.mimeType }));
        if (voiceDraft !== draft) return;
        Object.assign(draft, audio);
        draft.url = URL.createObjectURL(new Blob([audio.bytes], { type: 'audio/wav' }));
        voicePreview.src = draft.url;
        voicePreview.hidden = element('send-voice').hidden = false;
        element('recording-time').textContent = voiceTime(draft.duration);
        element('stop-voice').hidden = true;
        element('send-voice').focus();
      } catch (error) {
        if (voiceDraft !== draft) return;
        clearVoiceComposer();
        feedback('thread-feedback', error.message === 'VOICE_TOO_SHORT' ? '录音太短，请重试。' : '无法读取录音，请重试。', true);
      }
    };
    recorder.start(250);
    const started = performance.now();
    element('recording-time').textContent = '录音中 0:00';
    element('stop-voice').hidden = false;
    draft.timer = setInterval(() => {
      const elapsed = performance.now() - started;
      if (elapsed >= voiceLimitMs) endVoiceRecording();
      else element('recording-time').textContent = '录音中 ' + voiceTime(elapsed);
    }, 100);
  } catch {
    if (voiceDraft !== draft) return;
    clearVoiceComposer();
    feedback('thread-feedback', '无法启用麦克风，请检查系统权限和输入设备。', true);
  }
});
element('cancel-voice').addEventListener('click', () => {
  clearVoiceComposer();
  element('record-voice').focus();
});
element('stop-voice').addEventListener('click', endVoiceRecording);
voicePreview.addEventListener('play', releaseVoiceMessage);
click('send-voice', 'thread-feedback', async () => {
  const draft = voiceDraft;
  const selected = state.selected;
  if (!sendingAllowed || !draft?.bytes || draft.conversation !== selected) return;
  element('cancel-voice').disabled = true;
  voicePreview.pause();
  try {
    await call('sendVoice', { ...draftRoom(selected), bytes: draft.bytes, duration: draft.duration,
      encryptionMode: selected.encryption_mode, replyTo: selected.reply_to || state.replyTo,
      topicId: selected.topic_id || state.replyTopic });
    if (voiceDraft !== draft) return;
    clearVoiceComposer();
    setReply(null);
    await refreshHistory();
  } finally {
    element('cancel-voice').disabled = false;
    if (state.selected === selected) element('attachment-upload-progress').hidden = true;
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (voiceDraft && !voiceDraft.bytes) clearVoiceComposer();
  voicePreview.pause();
  activeVoice?.player.pause();
});

element('close-attachment-preview').addEventListener('click', () => element('attachment-preview').close());
element('zoom-viewer-image').addEventListener('click', toggleViewerZoom);
element('attachment-preview').addEventListener('close', event => {
  if (!event.currentTarget.open) {
    const opener = viewer?.opener;
    releaseViewer();
    updateInlinePlayback();
    if (opener && document.activeElement === document.body && !document.querySelector('dialog[open]')) {
      const replacement = timeline.querySelector('.media-cover[data-thumbnail="' + CSS.escape(opener.dataset.thumbnail) + '"]');
      (replacement ?? element('thread-details')).focus({ preventScroll: true });
    }
  }
});
for (const [id, delta] of [['previous-media', -1], ['next-media', 1]]) {
  element(id).addEventListener('click', () => moveViewer(delta));
}
element('attachment-preview').addEventListener('keydown', event => {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
  if (!delta) return;
  event.preventDefault();
  event.stopPropagation();
  moveViewer(delta);
}, true);
click('save-viewer-media', 'viewer-feedback', async () => {
  if (!viewer) return;
  const current = viewer;
  current.saving = current.id;
  try {
    if (await downloadAttachment(current.id) && current === viewer) feedback('viewer-feedback', '媒体已保存。');
  } finally {
    if (current === viewer) {
      delete current.saving;
      element('viewer-progress').hidden = true;
    }
  }
});

const serverDialog = element('server-dialog');
click('my-fingerprint', 'directory-feedback', async () => {
  await roomInput('本机设备指纹', await call('deviceFingerprint'), true);
});
let trustReview;
click('verify-members', 'thread-feedback', async () => {
  const selected = state.selected;
  const devices = await call('unverifiedDevices', selected.conversation_id);
  if (state.selected !== selected) return;
  trustReview = { selected, devices };
  const list = element('trust-devices');
  list.replaceChildren();
  for (const device of devices) {
    const label = node('label', 'trust-device');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.required = true;
    label.append(checkbox, node('span', '', [device.userId, device.deviceId, device.fingerprint].join(' · ')));
    list.append(label);
  }
  feedback('trust-feedback', devices.length ? '' : '所有已列出的设备均已核验。');
  element('trust-dialog').showModal();
});
element('trust-dialog').addEventListener('close', () => { trustReview = null; });
submit('trust-form', 'trust-feedback', async () => {
  const review = trustReview;
  if (!review || review.selected !== state.selected) return;
  await call('trustDevices', { conversationId: review.selected.conversation_id, reviewed: review.devices });
  if (review !== trustReview || review.selected !== state.selected) return;
  element('trust-dialog').close();
  await refreshHistory();
});
let serverCandidate;
let serverLookup = 0;
let keyServerId;
function requestServerKey(url, instanceId, invalid = false) {
  keyServerId = instanceId;
  serverCandidate = null;
  element('server-open').hidden = true;
  element('server-address').value = url;
  element('server-key-field').hidden = false;
  element('server-key').value = '';
  element('server-key').focus();
  feedback('server-feedback', invalid ? '密钥无效，请核对部署者提供的访问密钥。' : '请输入部署者提供的实例访问密钥。', invalid);
}
async function chooseServer(requireKey = false, servers) {
  const { current, saved } = servers ?? await call('servers');
  const list = element('saved-servers');
  list.replaceChildren();
  for (const server of saved) {
    const selected = current.url === server.url && current.instanceId === server.instanceId;
    const button = node('button', 'directory-link', server.name + ' · ' + server.url);
    button.type = 'button';
    button.disabled = selected && !server.requiresAccessKey;
    button.addEventListener('click', () => void action(button, 'server-feedback', async () => {
      if (selected) return requestServerKey(server.url, server.instanceId);
      try {
        await call('openServer', { url: server.url, instanceId: server.instanceId });
        serverDialog.close();
      } catch (error) {
        if (error.message !== 'INSTANCE_KEY_REQUIRED') throw error;
        requestServerKey(server.url, server.instanceId);
      }
    }));
    list.append(button);
  }
  keyServerId = undefined;
  element('server-key-field').hidden = true;
  element('server-key').value = '';
  element('server-address').value = current.instanceId ? '' : current.url;
  serverCandidate = null;
  element('server-open').hidden = true;
  feedback('server-feedback');
  // Prepare the dialog below the cover so the fade reveals the actual first screen.
  const cover = element('launch-cover');
  const covered = cover.open;
  if (covered) cover.close();
  if (!serverDialog.open) serverDialog.showModal();
  if (requireKey || current.keyChallenge) requestServerKey(current.url, current.instanceId ?? current.keyChallenge);
  else element('server-address').focus();
  if (covered) cover.showModal();
}
element('choose-server').onclick = () => void chooseServer();
element('server-close').onclick = () => serverDialog.close();
element('server-address').addEventListener('input', () => {
  keyServerId = undefined;
  element('server-key-field').hidden = true;
  element('server-key').value = '';
  serverLookup++;
  serverCandidate = null;
  element('server-open').hidden = true;
  feedback('server-feedback');
});
element('discover-server').addEventListener('submit', async event => {
  event.preventDefault();
  const lookup = ++serverLookup;
  serverCandidate = null;
  element('server-open').hidden = true;
  feedback('server-feedback', '正在读取服务器资料…');
  try {
    const url = element('server-address').value.trim();
    const accessKey = element('server-key-field').hidden ? undefined : element('server-key').value.trim();
    const server = await call('discoverServer', { url, instanceId: keyServerId, accessKey });
    if (lookup !== serverLookup || !serverDialog.open) return;
    serverCandidate = server;
    element('server-key').value = '';
    element('server-key-field').hidden = true;
    feedback('server-feedback', [server.name, server.url, server.accessMode === 'INVITE' ? '邀请注册' : '公开注册',
      server.instanceId].join(' · '));
    element('server-open').hidden = false;
  } catch (error) {
    if (lookup !== serverLookup || !serverDialog.open) return;
    if (error.message === 'INSTANCE_KEY_REQUIRED') requestServerKey(element('server-address').value.trim(), error.instanceId ?? keyServerId, !element('server-key-field').hidden);
    else feedback('server-feedback', operationError(error, '未找到服务器。'), true);
  }
});
click('server-open', 'server-feedback', async () => {
  if (serverCandidate) {
    await call('openServer', { url: serverCandidate.url, instanceId: serverCandidate.instanceId });
    serverDialog.close();
  }
});
serverDialog.addEventListener('close', () => {
  element('server-key').value = '';
  keyServerId = undefined;
  serverLookup++;
  element('choose-server').focus();
});
void call('servers').then(async servers => {
  const { current, checkingDefault } = servers;
  element('choose-server').textContent = current.instanceId ? current.name + ' · ' + new URL(current.url).host : '添加服务器';
  element('choose-server').title = current.url;
  if (!current.instanceId) {
    element('auth').hidden = true;
    await chooseServer(false, servers);
    if (checkingDefault) {
      const lookup = serverLookup;
      const [candidate] = await Promise.all([call('defaultServer'), launchFinished]);
      if (!serverDialog.open || lookup !== serverLookup) return;
      if (candidate?.keyChallenge) requestServerKey(current.url, candidate.keyChallenge);
      else if (candidate?.instanceId) await call('openServer', { ...candidate, useDefault: true });
    }
  }
}).catch(() => {});

void Promise.all([call('mode'), call('restoreSession').catch(error => {
  if (error.message === 'ACCOUNT_DISABLED') showAccountDisabled();
  return null;
})]).then(([mode, session]) => {

  state.mode = mode;
  element('fixture-banner').hidden = !mode.fixtures;
  element('forgot-password').hidden = !(mode.fixtures || mode.signedDevices) || element('login-form').hidden || element('auth').hidden;
  element('manage-recovery').hidden = !(mode.fixtures || mode.signedDevices) || state.account?.device_status !== 'ACTIVE';
  element('settings-cache').hidden = !(mode.fixtures || mode.signedDevices) || state.account?.device_status !== 'ACTIVE';
  element('connection').textContent = mode.connected ? '服务已连接' : '服务未连接';
  element('connection').dataset.connected = mode.connected;
  if (session && !state.account) showAccount(session);
  if (mode.accessKeyRequired) void chooseServer(true);
}).catch(() => { element('connection').textContent = '服务未连接'; });
setInterval(() => {
  if (state.account?.device_status === 'PENDING_VERIFICATION' && !pendingDeviceOperation && !pollingVerification) {
    const account = state.account;
    pollingVerification = true;
    void call('verification').then(result => {
      if (state.account === account && !pendingDeviceOperation && result.device_status === 'ACTIVE') showAccount(result);
    }).catch(() => {}).finally(() => { pollingVerification = false; });
  }
  if (!realtimeReady && state.account?.device_status === 'ACTIVE' && state.selected) void refreshHistory(false, true);
}, 4000);

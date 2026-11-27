'use strict';

const element = id => document.getElementById(id);
const buttons = Array.from(document.querySelectorAll('.rail [data-section]'));
const titles = { conversations: '会话', groups: '群组和频道', contacts: '联系人', blocks: '黑名单', inbox: '好友申请', devices: '登录设备', settings: '设置' };
const sectionParents = { groups: 'conversations', inbox: 'contacts', blocks: 'settings', devices: 'settings' };
const directoryScroll = new Map();
const errors = {
  AUTH_REQUIRED: '请重新登录。',
  TOKEN_EXPIRED: '会话已过期，请重新登录。',
  DEVICE_REVOKED: '当前设备已被撤销，请退出并重新登录。',
  DEVICE_NOT_VERIFIED: '请先验证设备。',
  NETWORK_UNAVAILABLE: '无法连接服务器，请检查联调服务。',
  FIXTURE_SERVER_REQUIRED: '需要启用测试模式的本地服务器。',
  CRYPTO_NOT_CONFIGURED: '设备加密适配器尚未接入。',
  REQUEST_INVALID: '请检查输入内容。',
  PHONE_INVALID: '请选择区号，并输入纯数字手机号。完整号码最多 15 位数字。',
  VERIFICATION_INVALID: '验证码不正确或已过期。',
  REGISTRATION_UNAVAILABLE: '此手机号或用户名无法注册。',
  RATE_LIMITED: '操作过于频繁，请稍后重试。',
  CONTACT_REQUIRED: '成为好友后可以发起聊天。',
  RECALL_WINDOW_EXPIRED: '消息已超过撤回时限。',
  TEMPORARILY_UNAVAILABLE: '当前联调服务未启用此能力，请检查服务配置。',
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
  contacts: new Map(), messages: new Map(), view: 0, historyView: 0, before: null,
  latestRead: null, verification: null, searchQuery: '', retryDraft: null,
  conversationPage: null, conversationFilter: 'all', drafts: new Map(),
};
let sendingAllowed = false;
let realtimeReady = false;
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

async function call(method, args) {
  if (!window.blackhole) throw new Error('NETWORK_UNAVAILABLE');
  const response = await window.blackhole[method](args);
  if (!response.ok) throw Object.assign(new Error(response.error), { retryAfter: response.retryAfter });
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
  element('toggle-auth').hidden = view === 'verify';
  element('auth-title').textContent = { login: '登录', register: '手机号注册', verify: '验证登录设备' }[view];
  element('toggle-auth').textContent = view === 'register' ? '返回登录' : '使用手机号注册';
  element('logout').hidden = !state.account;
  element('my-profile').hidden = true;
  element('manage-recovery').hidden = true;
  element('settings-cache').hidden = true;
  element('forgot-password').hidden = view !== 'login' || !state.mode.fixtures;
  feedback('auth-feedback');
}

function showAccount(result) {
  if (state.account !== result) peerAvatars.clear();
  state.account = result;
  window.dispatchEvent(new Event('blackhole:call-context'));
  if (result.device_status !== 'ACTIVE') {
    setAuth('verify');
    element('activate-device').disabled = !state.mode.fixtures;
    element('verification-label').textContent = !state.mode.fixtures ? '此构建尚未接入正式设备证明。' :
      result.verification_id && state.mode.fixtureProfile !== 'development'
        ? '请在另一台已授权设备上审核，然后查看状态。' : '验证此设备后，即可查看会话。';
    return;
  }
  element('auth').hidden = true;
  element('verify-panel').hidden = true;
  element('workspace').hidden = false;
  element('logout').hidden = false;
  element('my-profile').hidden = false;
  element('manage-recovery').hidden = !state.mode.fixtures;
  element('settings-cache').hidden = !state.mode.fixtures;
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
  const list = element('directory-list');
  if (section !== state.section) {
    directoryScroll.set(state.section, list.scrollTop);
    list.replaceChildren();
  }
  state.section = section;
  state.searchQuery = '';
  element('conversation-tools').hidden = section !== 'conversations';
  element('search-form').hidden = section !== 'contacts';
  element('friend-requests').hidden = section !== 'contacts';
  element('settings-home').hidden = section !== 'settings';
  element('directory-back').hidden = !sectionParents[section];
  element('refresh-directory').hidden = section === 'settings';
  element('compose-menu').hidden = !['conversations', 'groups'].includes(section);
  element('directory-title').textContent = titles[section];
  element('workspace').dataset.thread = 'false';
  buttons.forEach(button => {
    if (button.dataset.section === (sectionParents[section] ?? section)) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  await refreshSection();
  if (state.section === section) list.scrollTop = directoryScroll.get(section) ?? 0;
}

async function refreshSection() {
  const current = ++state.view;
  const section = state.section;
  const list = element('directory-list');
  if (section === 'settings') {
    list.replaceChildren();
    list.hidden = true;
    feedback('directory-feedback');
    const account = state.account;
    const profile = await call('profile').catch(() => null);
    if (current !== state.view || account !== state.account) return;
    const name = profile?.display_name || profile?.username;
    element('settings-name').textContent = name || '个人资料';
    element('settings-handle').hidden = !profile?.username;
    element('settings-handle').textContent = profile?.username ? '@' + profile.username : '';
    setAvatar(element('settings-avatar'), name || '', false, null, profile?.avatar_png);
    return;
  }
  list.hidden = false;
  feedback('directory-feedback', '加载中…');
  try {
    if (section === 'conversations' && !state.conversationPage) {
      const cached = await call('cachedConversations').catch(() => null);
      if (current !== state.view) return;
      if (cached?.items.length) {
        state.conversationPage = cached;
        renderConversations();
      }
    }
    if (['conversations', 'contacts', 'groups'].includes(section)) {
      const { items } = await call('list', 'contacts');
      state.contacts = new Map(items.map(item => [item.user_id, item]));
    }
    if (section === 'groups') {
      const [groups, invites] = await Promise.all([call('listGroups'), call('groupInvites')]);
      if (current !== state.view) return;
      feedback('directory-feedback');
      const groupList = node('section');
      const inviteList = node('section');
      groupList.append(node('h2', 'group-list-title', '我的群聊'));
      inviteList.append(node('h2', 'group-list-title', '群邀请'));
      list.replaceChildren(groupList, inviteList);
      renderGroupPage(groupList, '群聊', groups, current, true);
      renderGroupPage(inviteList, '群邀请', invites, current, false);
      return;
    }
    if (section === 'inbox') {
      const [incoming, outgoing] = await Promise.all([call('list', 'inbox'), call('list', 'outgoing')]);
      if (current !== state.view) return;
      feedback('directory-feedback');
      const incomingList = node('section');
      const outgoingList = node('section');
      incomingList.append(node('h2', 'group-list-title', '收到的申请'));
      outgoingList.append(node('h2', 'group-list-title', '发出的待处理申请'));
      list.replaceChildren(incomingList, outgoingList);
      for (const [kind, target, page] of [['inbox', incomingList, incoming], ['outgoing', outgoingList, outgoing]]) {
        if (!page.items.length) target.append(node('p', 'empty', '暂无申请。'));
        for (const item of page.items) paintDirectoryItem(kind, item, target);
        if (kind === 'outgoing') appendDirectoryPager(target, kind, page.next_page_token, current);
      }
      return;
    }
    const result = section === 'contacts' && state.searchQuery ?
      await call('search', state.searchQuery) : await call('list', section);
    if (current !== state.view) return;
    feedback('directory-feedback');
    if (section === 'conversations') {
      state.conversationPage = result;
      renderConversations();
      return;
    }
    list.replaceChildren();
    if (!result.items?.length) {
      const empty = {
        contacts: state.searchQuery ? '没有匹配的用户。' : '暂无联系人。输入完整用户名或用户 ID 搜索。',
        blocks: '暂无拉黑用户。',
        devices: '没有找到登录设备。',
      };
      list.append(node('p', 'empty', empty[section]));
    }
    for (const item of result.items ?? []) paintDirectoryItem(section, item, list);
    if (section === 'blocks') appendDirectoryPager(list, section, result.next_page_token, current);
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

function invalidatePeerAvatar(userId) {
  peerAvatars.delete(userId);
  for (const avatar of document.querySelectorAll('.avatar[data-user-id]')) {
    if (avatar.dataset.userId !== userId) continue;
    setAvatar(avatar, avatar.textContent, false, userId);
  }
}

function peerAvatar(userId) {
  const cached = peerAvatars.get(userId);
  if (cached?.until > Date.now()) return cached.photo;
  const photo = call('profile', userId).then(profile => profile.avatar_png, () => null);
  peerAvatars.delete(userId);
  peerAvatars.set(userId, { photo, until: Date.now() + 60000 });
  if (peerAvatars.size > 128) peerAvatars.delete(peerAvatars.keys().next().value);
  return photo;
}

function setAvatar(avatar, label, group, userId, photo) {
  avatar.textContent = group ? '群' : Array.from(label.trim())[0]?.toUpperCase() || '·';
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
  const { items = [], next_page_token: next } = state.conversationPage;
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
    list.append(node('p', 'empty', query || state.conversationFilter !== 'all'
      ? '当前列表没有匹配的会话。' : '暂无会话。可从联系人发起聊天。'));
  }
  for (const item of filtered) paintDirectoryItem('conversations', item, list);
  if (next) {
    const version = state.view;
    list.append(makeButton('加载更多会话', async () => {
      const page = await call('list', { kind: 'conversations', pageToken: next });
      if (version !== state.view) return;
      const merged = new Map([...items, ...page.items].map(item => [item.conversation_id, item]));
      state.conversationPage = { ...page, items: [...merged.values()] };
      renderConversations();
    }));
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

function appendDirectoryPager(list, kind, token, version) {
  if (!token) return;
  const more = makeButton('加载更多', async () => {
    const page = await call('list', { kind, pageToken: token });
    if (version !== state.view) return;
    more.remove();
    for (const item of page.items ?? []) paintDirectoryItem(kind, item, list);
    appendDirectoryPager(list, kind, page.next_page_token, version);
  });
  list.append(more);
}

function paintDirectoryItem(section, item, list) {
  if (section === 'conversations') {
    conversationSettings.set(item.conversation_id, { pinned: item.pinned, muted: item.muted });
    const label = conversationLabel(item);
    const control = makeButton('', () => item.type === 'GROUP' && item.encryption_mode !== 'CLOUD'
      ? openGroup(item.group_id) : openThread(item, label));
    control.className = 'row conversation-row';
    control.dataset.conversationId = item.conversation_id;
    if (item.conversation_id === state.selected?.conversation_id) control.setAttribute('aria-current', 'true');
    const identity = node('div', 'row-primary');
    const mode = item.type === 'DIRECT' ? (item.encryption_mode === 'CLOUD' ? '云聊天' : '秘密聊天（联调）') : item.type === 'CHANNEL' ? '频道' : '群聊';
    const details = [mode, item.pinned && '已置顶', item.muted && '免打扰'].filter(Boolean);
    identity.append(node('p', 'row-title', label), node('p', 'meta', details.join(' · ') || '会话'));
    const avatar = node('span', 'avatar');
    setAvatar(avatar, label, item.type === 'GROUP', item.peer_user_id);
    control.append(avatar, identity);
    if (item.unread_count > 0) {
      const count = node('span', 'count', item.unread_count > 99 ? '99+' : String(item.unread_count));
      count.dataset.muted = Boolean(item.muted);
      count.append(node('span', 'visually-hidden', `，${item.unread_count} 条未读`));
      control.append(count);
    }
    list.append(control);
  } else if (section === 'contacts') {
    const known = state.contacts.has(item.user_id);
    const openContact = async encryptionMode => {
      const conversation = await call('open', { userId: item.user_id, encryptionMode });
      await openThread({ ...conversation, peer_user_id: item.user_id }, item.username || '用户名暂不可用');
    };
    const button = known ? makeButton('云聊天', () => openContact('CLOUD')) : makeButton('申请', async () => {
      await call('requestFriend', item.user_id);
      feedback('directory-feedback', '好友申请已发送。');
    });
    const controls = [button];
    if (known) controls.push(makeButton('秘密聊天（联调）', () => openContact('E2EE')));
    if (known) controls.push(makeButton('移除', async () => {
      if (!await confirmAction('移除该联系人？', { label: '移除', destructive: true })) return;
      await call('removeContact', item.user_id);
      await refreshSection();
    }));
    controls.push(makeButton('拉黑', async () => {
      if (!await confirmAction('拉黑该用户？', { label: '拉黑', destructive: true })) return;
      await call('blockContact', item.user_id);
      invalidatePeerAvatar(item.user_id);
      await refreshSection();
    }));
    controls.push(makeButton('资料', () => openProfile(item.user_id)));
    controls.push(makeButton('举报', async () => openReport('USER', item.user_id, item.display_name || item.username)));
    const name = item.display_name || item.username;
    const avatar = node('span', 'avatar');
    setAvatar(avatar, name, false, item.user_id);
    row(list, name, item.display_name ? '@' + item.username : '', controls).prepend(avatar);
  } else if (section === 'blocks') {
    row(list, contactLabel(item.user_id), '', [makeButton('解除拉黑', async () => {
      await call('unblockContact', item.user_id);
      invalidatePeerAvatar(item.user_id);
      await refreshSection();
    })]);
  } else if (section === 'inbox' || section === 'outgoing') {
    const decide = decision => async () => {
      await call('decide', { requestId: item.request_id, decision });
      await refreshSection();
    };
    if (section === 'outgoing') {
      row(list, item.target_username || item.target_user_id, '待处理', [makeButton('取消申请', decide('CANCEL'))]);
      return;
    }
    const username = item.sender_username || state.contacts.get(item.sender_id)?.username || '用户名暂不可用';
    row(list, username, ({ PENDING: '待处理', ACCEPTED: '已接受', REJECTED: '已拒绝', CANCELED: '已取消', EXPIRED: '已过期' })[item.state] ?? item.state,
      item.state === 'PENDING' ? [makeButton('接受', decide('ACCEPT')), makeButton('拒绝', decide('REJECT'))] : []);
  } else {
    const active = item.status === 'ACTIVE';
    const own = item.device_id === state.account?.device_id;
    const controls = [];
    if (state.mode.fixtures && item.status === 'PENDING_VERIFICATION') controls.push(makeButton('批准', async () => {
      await call('approve', item.device_id);
      await refreshSection();
    }));
    if (active && !own) controls.push(makeButton('撤销', async () => {
      await call('revoke', item.device_id);
      await refreshSection();
    }));
    const status = ({ ACTIVE: '已授权', REVOKED: '已撤销', PENDING_VERIFICATION: '待验证' })[item.status] ?? item.status;
    row(list, item.device_name, (own ? '当前设备 · ' : '') + status + (item.fingerprint ? ' · ' + item.fingerprint.slice(0, 12) : ''), controls);
  }
}

function renderGroupPage(list, label, page, version, conversations) {
  const rows = conversations ? page.items.filter(item => item.type !== 'DIRECT') : page.items;
  const inviteStates = { PENDING: '待处理', ACCEPTED: '已接受', REJECTED: '已拒绝', EXPIRED: '已过期', CANCELED: '已取消' };
  for (const item of rows) {
    if (conversations) paintDirectoryItem('conversations', item, list);
    else {
      const decide = decision => async () => {
        await call('decideGroupInvite', { inviteId: item.invite_id, decision });
        await refreshSection();
      };
      row(list, item.group_name || item.group_id, inviteStates[item.state] || item.state,
        item.state === 'PENDING' ? [makeButton('接受', decide('ACCEPT')), makeButton('拒绝', decide('REJECT'))] : []);
    }
  }
  const token = page.next_page_token;
  if (!token && !list.querySelector('.row')) list.append(node('p', 'empty', '暂无' + label + '。'));
  if (!token) return;
  const more = makeButton('加载更多' + label, async () => {
    const next = conversations ? await call('listGroups', { pageToken: token }) : await call('groupInvites', token);
    if (state.view !== version) return;
    more.remove();
    renderGroupPage(list, label, next, version, conversations);
  });
  list.append(more);
}

let currentGroup;
let groupView = 0;

async function openGroup(groupId) {
  closeMediaViewer();
  const dialog = element('group-dialog');
  if (!dialog.open) dialog.showModal();
  const version = ++groupView;
  currentGroup = { group_id: groupId };
  feedback('group-feedback');
  element('group-title').textContent = '群聊';
  element('group-description').textContent = '';
  element('group-state').textContent = '加载群资料…';
  const list = element('group-members');
  const management = element('room-actions');
  management.replaceChildren();
  list.replaceChildren();
  element('invite-group').hidden = true;
  element('group-report').hidden = true;
  try {
    const [detail, members] = await Promise.all([call('groupDetails', groupId), call('groupMembers', { groupId })]);
    if (!dialog.open || version !== groupView) return;
    currentGroup = detail;
    element('group-title').textContent = detail.name || groupId;
    element('group-description').textContent = detail.description || '';
    if (detail.avatar_png) {
      const image = node('img', 'room-avatar');
      image.alt = '';
      image.src = 'data:image/png;base64,' + detail.avatar_png;
      element('group-description').prepend(image);
    }
    const stateText = detail.crypto_state === 'READY' ? '群密钥已就绪' : '等待群密钥更新';
    const channel = detail.type === 'CHANNEL';
    const cloud = detail.encryption_mode === 'CLOUD';
    const manager = ['OWNER', 'ADMIN'].includes(detail.role);
    element('group-state').textContent = (cloud ? (channel ? '频道' : '云群聊') : stateText) + ' · ' + detail.member_count + (channel ? ' 位订阅者' : ' 位成员') + (detail.public_name ? ' · @' + detail.public_name : '');
    if (cloud) {
      management.append(makeButton(channel ? '打开频道' : '打开聊天', async () => {
        dialog.close();
        await openThread({ ...detail, can_send: manager || !channel && detail.members_can_send }, detail.name);
      }, 'group-feedback'));
      if (manager) {
        management.append(makeButton('生成邀请链接', async () => {
          const { token } = await call('room', { operation: 'link', target: groupId, body: { hours: 24 } });
          await roomInput('邀请链接 · 24 小时有效', 'blackhole://invite/' + token, true);
        }, 'group-feedback'), makeButton('撤销邀请链接', async () => {
          if (!await confirmAction('撤销所有邀请链接？', { label: '撤销', destructive: true })) return;
          await call('room', { operation: 'revoke', target: groupId });
        }, 'group-feedback'));
        const requests = (await call('room', { operation: 'requests', target: groupId })).items;
        if (!dialog.open || version !== groupView) return;
        for (const applicant of requests) {
          const decide = decision => makeButton(decision === 'ACCEPT' ? '批准' : '拒绝', async () => {
            await call('room', { operation: 'decide', target: groupId, query: applicant.user_id, body: { decision } });
            await openGroup(groupId);
          }, 'group-feedback');
          row(list, applicant.username, '待审核', [decide('ACCEPT'), decide('REJECT')]);
        }
      }
      if (detail.role === 'OWNER') {
        const configure = async body => {
          await call('room', { operation: 'settings', target: groupId, body });
          if (dialog.open) await openGroup(groupId);
        };
        const avatar = node('input');
        avatar.type = 'file';
        avatar.accept = 'image/png';
        avatar.hidden = true;
        management.append(avatar, makeButton('更换头像', () => avatar.click(), 'group-feedback'));
        avatar.addEventListener('change', () => {
          const file = avatar.files[0];
          if (!file) return;
          if (file.size > 32768) { feedback('group-feedback', '请选择 32 KB 以内的 PNG。', true); return; }
          void file.arrayBuffer().then(bytes => configure({
            avatar_png: btoa(String.fromCharCode(...new Uint8Array(bytes))),
          })).catch(error => feedback('group-feedback', errors[error.message] ?? '无法更新头像。', true));
        });
        management.append(makeButton('设置公开名称', async () => {
          const value = await roomInput('公开名称（留空设为私有）', detail.public_name ?? '');
          if (value !== null) await configure({ public_name: value.trim() });
        }, 'group-feedback'));
        management.append(makeButton(detail.join_approval ? '关闭加入审批' : '开启加入审批',
          () => configure({ join_approval: !detail.join_approval }), 'group-feedback'));
        if (channel) management.append(makeButton('绑定讨论群', async () => {
          const groups = (await call('listGroups')).items.filter(item => item.type === 'GROUP' && item.encryption_mode === 'CLOUD' && item.role === 'OWNER');
          const chosen = await roomInput('选择讨论群', detail.discussion_group_id ?? '', false,
            [{ group_id: '', group_name: '取消绑定' }, ...groups]);
          if (chosen !== null) await configure({ discussion_group_id: chosen });
        }, 'group-feedback'));
        if (!channel) management.append(makeButton(detail.full_history ? '仅显示加入后的历史' : '允许新成员查看历史',
          () => configure({ full_history: !detail.full_history }), 'group-feedback'),
        makeButton(detail.members_can_send ? '仅管理员可发言' : '允许成员发言',
          () => configure({ members_can_send: !detail.members_can_send }), 'group-feedback'),
        makeButton('设置慢速模式', async () => {
          const seconds = await roomInput('发言间隔秒数（0 为关闭）', String(detail.slow_seconds ?? 0));
          if (seconds !== null) await configure({ slow_seconds: Number(seconds) });
        }, 'group-feedback'));
      }
      if (!channel) {
        const topics = (await call('room', { operation: 'topics', target: groupId })).items;
        if (!dialog.open || version !== groupView) return;
        for (const topic of topics) management.append(makeButton(topic.name, async () => {
          dialog.close();
          const parent = { ...detail, label: detail.name, can_send: manager || detail.members_can_send };
          await openThread({ ...parent, topic_id: topic.topic_id, parent }, `${detail.name} · ${topic.name}`);
        }, 'group-feedback'));
        if (manager) management.append(makeButton('新建话题', async () => {
          const name = await roomInput('话题名称', '');
          if (!name?.trim()) return;
          await call('room', { operation: 'topic', target: groupId, body: { name: name.trim() } });
          await openGroup(groupId);
        }, 'group-feedback'));
      }
    }
    element('invite-group').hidden = !['OWNER', 'ADMIN'].includes(detail.role);
    element('group-report').textContent = channel ? '举报频道' : '举报群聊';
    element('group-report').hidden = false;
    element('group-friends').replaceChildren(...Array.from(state.contacts.values(),
      contact => new Option(contact.display_name || contact.username, contact.user_id)));
    if (!channel || manager) list.append(node('h3', 'group-list-title', channel ? '订阅者' : '群成员'));
    if (detail.role !== 'OWNER' && detail.self_user_id) list.append(makeButton(channel ? '取消订阅' : '退出群聊', async () => {
      if (!await confirmAction(channel ? '取消订阅此频道？' : '退出此群聊？', { destructive: true })) return;
      await call('removeGroupMember', { groupId, userId: detail.self_user_id });
      if (currentGroup?.group_id === groupId) dialog.close();
      await refreshSection();
    }, 'group-feedback'));
    renderGroupMembers(list, detail, members, version);
  } catch (error) {
    if (dialog.open && version === groupView) {
      element('group-state').textContent = '无法读取群资料。';
      feedback('group-feedback', errors[error.message] ?? '请刷新后重试。', true);
    }
  }
}

function renderGroupMembers(list, group, page, version) {
  const roles = { OWNER: '群主', ADMIN: '管理员', MEMBER: '成员' };
  const groupId = group.group_id;
  for (const member of page.items) {
    const userId = member.user_id;
    const self = userId === group.self_user_id;
    const controls = [];
    const actionFor = (label, command, args = {}, confirmation = '') => makeButton(label, async () => {
      if (confirmation && !await confirmAction(confirmation, { label, destructive: true })) return;
      await call(command, { groupId, userId, ...args });
      if (currentGroup?.group_id === groupId && element('group-dialog').open) await openGroup(groupId);
    }, 'group-feedback');
    if (!self && group.role === 'OWNER' && member.role !== 'OWNER') {
      const role = member.role === 'ADMIN' ? 'MEMBER' : 'ADMIN';
      controls.push(actionFor(role === 'ADMIN' ? '设为管理员' : '取消管理员', 'setGroupRole', { role }));
      controls.push(actionFor('转让群主', 'transferGroup', {}, '确认转让群主？'));
    }
    if (!self && member.role !== 'OWNER' &&
        (group.role === 'OWNER' || (group.role === 'ADMIN' && member.role === 'MEMBER'))) {
      controls.push(actionFor('移除成员', 'removeGroupMember', {}, '确认移除此成员？'));
    }
    row(list, self ? '我' : member.username || contactLabel(userId), roles[member.role] || member.role, controls);
  }
  if (!page.next_page_token) return;
  const more = makeButton('加载更多成员', async () => {
    const next = await call('groupMembers', { groupId, pageToken: page.next_page_token });
    if (version !== groupView) return;
    more.remove();
    renderGroupMembers(list, group, next, version);
  }, 'group-feedback');
  list.append(more);
}

async function openThread(conversation, label) {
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
  state.before = state.latestRead = null;
  state.retryDraft = null;
  const version = ++state.historyView;
  element('thread-title').textContent = label;
  element('thread-meta').textContent = conversation.type !== 'DIRECT' ? (conversation.type === 'CHANNEL' ? '频道' : '云群聊') :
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
  element('thread-origin').hidden = !conversation?.reply_to;
  element('thread-pin').hidden = !conversation?.pinned_message_id;
  element('mention-options').hidden = true;
  element('composer').hidden = !state.mode.fixtures || !conversation ||
    (conversation.type !== 'DIRECT' && (conversation.encryption_mode !== 'CLOUD' || conversation.can_send === false));
  sendingAllowed = !element('composer').hidden;
  if (!sendingAllowed) clearVoiceComposer();
  element('send-message').textContent = conversation?.type === 'CHANNEL' ? '发布' : '发送';
  syncComposeActions();
}

function syncComposeActions() {
  const hasText = Boolean(element('message').value.trim());
  element('send-message').setAttribute('aria-disabled', String(!hasText));
  element('record-voice').hidden = hasText;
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
  const button = element('reply-target');
  button.hidden = !message;
  button.textContent = message ? `回复 ${message.sender_username || '消息'} · 取消` : '取消回复';
}

function roomInput(title, initial, readonly = false, choices = null) {
  const dialog = element('room-input');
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
  const timeline = element('timeline');
  try {
    if (!older && !state.messages.size && state.selected.encryption_mode === 'CLOUD') {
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
    const atBottom = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 20;
    if (!older && state.messages.size && result.items.length &&
        !result.items.some(item => state.messages.has(item.message_id))) {
      if (timelineRows.length && BigInt(result.items[0].seq) < BigInt(timelineRows.at(-1).seq)) return;
      if (background && !atBottom) return;
      state.messages.clear();
      rowHeights.clear();
    }
    if (older || !state.messages.size) state.before = result.next_before_seq;
    let changed = false;
    for (const item of result.items) {
      if (hiddenMessages.has(item.message_id)) continue;
      const previous = state.messages.get(item.message_id);
      if (previous?.content_state === 'RECALLED' && item.content_state !== 'RECALLED') continue;
      if (previous?.content_state !== item.content_state || previous?.fixture_text !== item.fixture_text ||
          previous?.fixture_attachment?.id !== item.fixture_attachment?.id || !previous) {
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
    if (changed || !state.messages.size || !background) paintHistory(!older && (atBottom || !background));
    element('history-more').hidden = !state.before;
    if (document.hasFocus() && !older && result.items.length && !state.selected.topic_id && !state.selected.reply_to) {
      const seq = result.items[0].seq;
      if (seq !== state.latestRead) {
        await call('markRead', { conversationId, seq });
        if (generation === state.historyView) state.latestRead = seq;
      }
    }
  } catch (error) {
    if (generation !== state.historyView) return;
    if (['RESOURCE_NOT_FOUND', 'FORBIDDEN'].includes(error.message)) state.messages.clear();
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

function gallery() {
  return timelineRows
    .filter(row => row.content_state !== 'RECALLED' && row.fixture_attachment?.preview)
    .map(row => row.fixture_attachment);
}

function galleryOffset(delta) {
  const entries = gallery();
  const index = entries.findIndex(entry => entry.id === viewer?.id);
  return index < 0 ? undefined : entries[index + delta];
}

function updateViewerNavigation() {
  const focused = document.activeElement;
  element('previous-media').disabled = !galleryOffset(-1);
  element('next-media').disabled = !galleryOffset(1);
  if (focused?.disabled) element('close-attachment-preview').focus();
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

async function openMedia(attachment) {
  releaseViewer();
  const version = viewerVersion;
  viewer = { id: attachment.id };
  const dialog = element('attachment-preview');
  const surface = element('viewer-media');
  element('attachment-preview-title').textContent = attachment.name;
  const poster = posterUrl(attachment.poster || recentVideoPosters.get(attachment.id));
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
  updateViewerNavigation();
  try {
    let blob;
    const url = attachment.streaming ? await call('openVideo', attachment.id) : await call('previewAttachment', attachment.id)
      .then(preview => {
        blob = new Blob([preview.bytes], { type: preview.type });
        return URL.createObjectURL(blob);
      });
    if (version !== viewerVersion || !dialog.open) {
      releaseVideoUrl(url);
      return;
    }
    const video = Boolean(buffer);
    const player = node(video ? 'video' : 'img');
    viewer.url = url;
    player.addEventListener('error', () => {
      if (version === viewerVersion) surface.textContent = '无法打开此媒体，可下载后查看。';
    }, { once: true });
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
    if (version === viewerVersion) surface.textContent = '媒体加载失败，请关闭后重试。';
  } finally {
    if (version === viewerVersion) element('viewer-progress').hidden = true;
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
let nextInlineRequestId = 0;

function posterUrl(poster) {
  return poster ? 'data:image/jpeg;base64,' + poster : '';
}

function captureVideoFrame(video) {
  if (!video.videoWidth || !video.videoHeight) return;
  const canvas = node('canvas');
  const context = canvas.getContext('2d');
  if (!context) return;
  try {
    for (const size of [160, 112, 80, 56]) {
      const scale = Math.min(1, size / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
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
    video.addEventListener('loadeddata', () => finish(captureVideoFrame(video)), { once: true });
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
    const player = { cover, id: ++nextInlineRequestId };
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
        const poster = captureVideoFrame(video);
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
  row.querySelector('.attachment-actions button').disabled = Boolean(download);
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
    if (event.id === viewer?.id && element('attachment-preview').open) showTransfer(element('viewer-progress'), event);
  } else {
    const download = attachmentDownloads.get(event.id);
    if (!download) return;
    download.progress = event;
    if (viewer?.saving === event.id && element('attachment-preview').open) showTransfer(element('viewer-progress'), event);
    else syncDownloadRow(event.id);
  }
});

function addAttachment(item, attachment) {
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
    cover.addEventListener('click', () => void openMedia(attachment));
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
    }
    card.prepend(cover);
    if (attachment.inline) {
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
  if (!media) card.append(detail);
  card.append(controls, progress);
  item.append(card);
  syncDownloadRow(attachment.id, item);
}

const timeline = element('timeline');
const messageTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const beforeRows = node('div', 'timeline-spacer');
const afterRows = node('div', 'timeline-spacer');
beforeRows.setAttribute('aria-hidden', 'true');
afterRows.setAttribute('aria-hidden', 'true');
const rowHeights = new Map();
let timelineRows = [];
let rowIndices = new Map();
let rowOffsets = [16];
let timelineWidth = 0;
let timelineFrame = 0;
let refreshMeasurements = false;
let lastScrollTop = 0;

function resetTimeline(message) {
  timelineRows = [];
  rowIndices.clear();
  rowHeights.clear();
  rowOffsets = [16];
  for (const row of timeline.querySelectorAll('.message-row')) rowMeasurements.unobserve(row);
  timeline.replaceChildren(node('p', 'empty thread-placeholder', message));
  lastScrollTop = 0;
}

function rebuildOffsets() {
  rowOffsets = [16];
  for (const entry of timelineRows) {
    const attachment = entry.fixture_attachment;
    const media = attachment?.type?.startsWith('image/') || attachment?.type?.startsWith('video/');
    const estimated = media ? Math.min(380, Math.max(0, timelineWidth - 40)) * 10 / 16 + 41
      : attachment ? 140 : 62;
    rowOffsets.push(rowOffsets.at(-1) + (rowHeights.get(entry.message_id) ?? estimated));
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

function timelineAnchor() {
  const viewport = timeline.getBoundingClientRect();
  for (const row of timeline.querySelectorAll('.message-row')) {
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
      return { id: row.dataset.messageId, offset: viewport.top - bounds.top };
    }
  }
  const index = rowAt(timeline.scrollTop);
  return { id: timelineRows[index]?.message_id, offset: timeline.scrollTop - rowOffsets[index] };
}

function anchorScrollTop(anchor) {
  const index = rowIndices.get(anchor.id);
  return index === undefined ? timeline.scrollTop : rowOffsets[index] + anchor.offset;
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
    const attachment = entry.fixture_attachment;
    const content = entry.content_state === 'RECALLED' ? '此消息已撤回。' : (entry.fixture_text ?? '此设备无法读取消息内容。');
    const receipt = entry.content_state === 'RECALLED' ? '' :
      entry.read_by_peer ? '已读' : entry.delivered_at ? '已送达' : '';
    const presentation = JSON.stringify([content, attachment, receipt, entry.edited_at, entry.reply_message_id,
      state.selected.role, state.selected.discussion_group_id, state.selected.pinned_message_id, sendingAllowed]);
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
      const date = new Date(entry.committed_at);
      const time = Number.isNaN(date.getTime()) ? '' : messageTimeFormat.format(date);
      meta.textContent = [state.selected.type !== 'DIRECT' && entry.sender_username, time, entry.edited_at && '已编辑', receipt].filter(Boolean).join(' · ');
      if (entry.reply_message_id) {
        item.append(makeButton('查看原消息', () => showMessage(entry.reply_message_id), 'thread-feedback'));
      }
      const voice = attachment?.voiceDuration && existing.get(entry.message_id)?.querySelector('.voice-message');
      if (voice && voice.dataset.attachmentId === attachment.id) item.append(voice);
      else if (attachment) addAttachment(item, attachment);
      else item.append(node('p', 'message-bubble', content));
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
      const manager = ['OWNER', 'ADMIN'].includes(state.selected.role);
      if ((own || manager) && entry.content_state !== 'RECALLED') {
        actions.append(makeButton('撤回', async () => {
          if (!await confirmAction('撤回该消息？', { label: '撤回', destructive: true })) return;
          await call('recallMessage', { messageId: entry.message_id, conversationId: entry.conversation_id });
          if (generation !== state.historyView) return;
          state.messages.set(entry.message_id, { ...entry, content_state: 'RECALLED', fixture_attachment: undefined });
          paintHistory(false);
        }, 'thread-feedback'));
      }
      if (entry.content_state !== 'RECALLED' && state.selected.group_id) {
        if (state.selected.type === 'GROUP' && sendingAllowed && !state.selected.reply_to) actions.append(makeButton('回复', () => {
          setReply(entry);
          element('message').focus();
        }, 'thread-feedback'));
        if (state.selected.type === 'CHANNEL' && state.selected.discussion_group_id) footer.prepend(makeButton('评论', async () => {
          const parent = { ...state.selected, label: element('thread-title').textContent };
          const room = await call('room', { operation: 'discussion', target: entry.message_id });
          if (state.historyView === generation) await openThread({ ...room, parent, reply_to: entry.message_id }, `${parent.label} · 评论`);
        }, 'thread-feedback'));
        const pinned = state.selected.pinned_message_id === entry.message_id;
        if (manager) actions.append(makeButton(pinned ? '取消置顶' : '置顶消息', async () => {
          await call('room', { operation: 'pin', target: state.selected.group_id, body: { message_id: pinned ? '' : entry.message_id } });
          await refreshRoomThread(state.selected.group_id);
        }, 'thread-feedback'));
        if (manager && state.selected.type === 'CHANNEL' && !attachment) actions.append(makeButton('编辑帖子', async () => {
          const value = await roomInput('编辑帖子', content);
          if (value?.trim()) await call('room', { operation: 'edit', target: entry.message_id, body: { content: value.trim() } });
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
      item.append(footer);
      rowMeasurements.observe(item);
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
  else if (anchorRow) destination = timeline.scrollTop + anchorRow.getBoundingClientRect().top
    - timeline.getBoundingClientRect().top + anchor.offset;
  if (timeline.scrollTop !== destination) timeline.scrollTop = destination;
  lastScrollTop = timeline.scrollTop;
}

function paintHistory(followLatest) {
  if (!state.messages.size) {
    closeMediaViewer();
    resetTimeline('还没有消息。');
    return;
  }
  const anchor = timelineAnchor();
  timelineRows = Array.from(state.messages.values()).sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
  rowIndices = new Map(timelineRows.map((entry, index) => [entry.message_id, index]));
  rebuildOffsets();
  renderTimeline(followLatest ? rowOffsets.at(-1) + 16 : anchorScrollTop(anchor), followLatest, anchor);
  if (viewer) {
    if (gallery().some(attachment => attachment.id === viewer.id)) updateViewerNavigation();
    else closeMediaViewer();
  }
}

window.blackhole?.onRealtime?.(({ snapshot, reset, events, error, ready }) => {
  if (state.account?.device_status !== 'ACTIVE') return;
  if (typeof ready === 'boolean') realtimeReady = ready;
  if (error) {
    feedback('thread-feedback', errors[error] ?? '实时同步已断开。', true);
    void logoutAccount().catch(() => {});
    return;
  }
  if (snapshot) {
    if (reset && state.section === 'conversations') {
      state.conversationPage = null;
      element('directory-list').replaceChildren();
    }
    for (const item of snapshot) {
      if (item.type === 'CONVERSATION') applyConversationSettings(item.data);
    }
    if (reset && state.selected) {
      state.historyView++;
      state.messages.clear();
      state.before = state.latestRead = null;
      resetTimeline('正在重新同步消息…');
      void refreshHistory();
    }
    void refreshSection();
  }
  if (!events) return;
  const atBottom = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 20;
  let changed = false;
  let directoryChanged = false;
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
        state.messages.set(data.message_id, { ...row, content_state: 'RECALLED', fixture_attachment: undefined });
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
      applyConversationSettings(data.conversation ?? data);
      directoryChanged ||= ['conversations', 'groups'].includes(state.section);
    } else if (item.event === 'group.updated' || item.event === 'group_invite.updated') {
      directoryChanged ||= ['conversations', 'groups'].includes(state.section);
      if (item.event === 'group.updated' && mentionCache?.group === data.group_id) mentionCache = undefined;
      if (item.event === 'group.updated' && currentGroup?.group_id === data.group_id && element('group-dialog').open) {
        if (data.visible === false) element('group-dialog').close();
        else void openGroup(data.group_id);
      }
      if (item.event === 'group.updated' && state.selected?.group_id === data.group_id) {
        if (data.visible === false) leaveRoomThread();
        else void refreshRoomThread(data.group_id).then(() => {
          if (mentionToken()) void updateMentions();
        }).catch(() => {});
      }
    } else if (item.event === 'contact.updated' || item.event === 'friend_request.updated' ||
        item.event === 'block.updated' || item.event === 'device.updated') {
      if (item.event === 'block.updated' && data.user_id) invalidatePeerAvatar(data.user_id);
      directoryChanged = true;
    }
  }
  if (changed) paintHistory(atBottom);
  if (read && state.selected && !state.selected.topic_id && !state.selected.reply_to && document.hasFocus() && atBottom &&
      (!state.latestRead || BigInt(read) > BigInt(state.latestRead))) {
    const conversationId = state.selected.conversation_id;
    void call('markRead', { conversationId, seq: read }).then(() => {
      if (state.selected?.conversation_id === conversationId &&
          (!state.latestRead || BigInt(read) > BigInt(state.latestRead))) state.latestRead = read;
    }).catch(() => {});
  }
  if (directoryChanged) void refreshSection();
});

function applyConversationSettings(data) {
  if (!data?.conversation_id) return;
  const settings = { ...conversationSettings.get(data.conversation_id) };
  for (const key of ['pinned', 'muted']) {
    if (typeof data[key] === 'boolean') settings[key] = data[key];
  }
  conversationSettings.set(data.conversation_id, settings);
  if (state.selected?.conversation_id === data.conversation_id) {
    Object.assign(state.selected, settings);
    updateThreadSettings();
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

async function refreshRoomThread(groupId) {
  const detail = await call('groupDetails', groupId);
  if (state.selected?.group_id !== groupId) return;
  Object.assign(state.selected, detail, { can_send: detail.role !== 'MEMBER' || detail.type === 'GROUP' && detail.members_can_send });
  updateThreadRoom();
  if (state.messages.size) paintHistory(false);
}

async function showMessage(id) {
  const entry = await call('room', { operation: 'message', target: id });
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
    const followLatest = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 20;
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
  lastScrollTop = timeline.scrollTop;
  scheduleTimeline();
});
timeline.addEventListener('wheel', event => {
  if (event.deltaY < 0 && timeline.scrollTop < 160) void refreshHistory(true);
}, { passive: true });

submit('login-form', 'auth-feedback', async fields => {
  const session = await call('login', { phone: phoneAccount(fields), password: fields.password });
  element('login-form').reset();
  if (session.fixture_profile === 'development') {
    state.mode.fixtures = true;
    state.mode.fixtureProfile = 'development';
  }
  showAccount(session);
  if (session.fixture_profile === 'development' && session.device_status === 'PENDING_VERIFICATION') {
    await action(element('activate-device'), 'auth-feedback', async () => showAccount(await call('activate')));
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
    const { verification_id: id, resend_after_seconds: wait } = await call('requestSms', phone);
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
click('toggle-auth', 'auth-feedback', async () => setAuth(element('register-form').hidden ? 'register' : 'login'));
click('activate-device', 'auth-feedback', async () => showAccount(await call('activate')));
click('check-device', 'auth-feedback', async () => showAccount(await call('verification')));
async function logoutAccount() {
  closeMediaViewer();
  clearVoiceComposer();
  for (const id of ['room-flow-dialog', 'confirm-dialog', 'room-input']) {
    if (element(id).open) element(id).close();
  }
  if (element('profile-dialog').open) element('profile-dialog').close();
  if (element('report-dialog').open) element('report-dialog').close();
  if (element('recovery-dialog').open) closeRecovery();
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
    state.messages.clear();
    state.drafts.clear();
    directoryScroll.clear();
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
  if (await confirmAction('退出登录？', { detail: '退出后将清除此设备保存的登录状态和云聊天缓存。', label: '退出', destructive: true })) {
    await logoutAccount();
  }
});
click('exit-verification', 'auth-feedback', logoutAccount);
document.querySelectorAll('[data-section]').forEach(button => {
  button.addEventListener('click', () => { void selectSection(button.dataset.section); });
});
click('directory-back', 'directory-feedback', () => selectSection(sectionParents[state.section]));
click('refresh-directory', 'directory-feedback', refreshSection);
let recoveryMode;
let recoveryView = 0;
let recoveryVerification;

function clearRecoveryInput() {
  recoveryVerification = undefined;
  element('recovery-email').reset();
  element('reset-password').reset();
  element('recovery-code-value').textContent = '';
  element('recovery-code-result').hidden = true;
}

function openRecovery(mode) {
  if (!state.mode.fixtures) return;
  const dialog = element('recovery-dialog');
  clearRecoveryInput();
  feedback('recovery-feedback');
  recoveryView++;
  recoveryMode = mode;
  element('recovery-title').textContent = mode === 'manage' ? '账号恢复' : '重置密码';
  element('recover-account').hidden = mode !== 'manage';
  element('reset-password').hidden = mode !== 'reset';
  dialog.showModal();
}

for (const [control, mode, form, method, value] of [
  ['request-recovery-email', 'manage', 'recovery-email', 'requestRecoveryEmail', fields => fields.email.trim()],
  ['request-password-reset', 'reset', 'reset-password', 'requestPasswordReset', phoneAccount],
]) {
  click(control, 'recovery-feedback', async () => {
    if (recoveryMode !== mode) return;
    const version = recoveryView;
    const target = value(formFields(element(form)));
    if (!target) throw new Error('REQUEST_INVALID');
    recoveryVerification = undefined;
    const { verification_id } = await call(method, target);
    if (version !== recoveryView || !element('recovery-dialog').open) return;
    recoveryVerification = { target, id: verification_id };
    feedback('recovery-feedback', '如符合验证条件，请输入邮件验证码。');
  });
}

click('manage-recovery', 'auth-feedback', async () => openRecovery('manage'));
click('forgot-password', 'auth-feedback', async () => openRecovery('reset'));
click('issue-recovery-code', 'recovery-feedback', async () => {
  if (recoveryMode !== 'manage' || !await confirmAction('生成新恢复码？', { detail: '旧恢复码将失效。', label: '生成' })) return;
  const version = recoveryView;
  element('recovery-code-value').textContent = '';
  element('recovery-code-result').hidden = true;
  const result = await call('issueRecoveryCode');
  if (version !== recoveryView || !element('recovery-dialog').open) return;
  element('recovery-code-value').textContent = result.recovery_code;
  element('recovery-code-result').hidden = false;
});
submit('recovery-email', 'recovery-feedback', async fields => {
  if (recoveryMode !== 'manage' || recoveryVerification?.target !== fields.email.trim()) {
    feedback('recovery-feedback', '请先为当前邮箱获取验证码。', true);
    return;
  }
  const version = recoveryView;
  await call('bindRecoveryEmail', { verificationId: recoveryVerification.id, code: fields.code });
  if (version !== recoveryView || !element('recovery-dialog').open) return;
  recoveryVerification = undefined;
  element('recovery-email').reset();
  feedback('recovery-feedback', '恢复邮箱已绑定。现在可生成恢复码。');
});
submit('reset-password', 'recovery-feedback', async fields => {
  if (recoveryMode !== 'reset' || recoveryVerification?.target !== phoneAccount(fields)) {
    feedback('recovery-feedback', '请先为当前手机号获取验证码。', true);
    return;
  }
  if (fields.password !== fields.confirmPassword) {
    feedback('recovery-feedback', '两次输入的密码不一致。', true);
    return;
  }
  const version = recoveryView;
  await call('confirmPasswordReset', { verificationId: recoveryVerification.id, code: fields.code, password: fields.password });
  if (version !== recoveryView || !element('recovery-dialog').open) return;
  closeRecovery();
  feedback('auth-feedback', '密码已重置，请使用新密码登录。');
});
function closeRecovery() {
  element('recovery-dialog').close();
  recoveryMode = undefined;
  recoveryView++;
  clearRecoveryInput();
}
element('recovery-close').addEventListener('click', closeRecovery);
element('recovery-dialog').addEventListener('cancel', event => {
  event.preventDefault();
  closeRecovery();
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
  const group = await call('createGroup', { name: fields.name.trim(), description: fields.description.trim(), type: fields.type, encryptionMode: 'CLOUD' });
  if (state.account !== account || !element('room-flow-dialog').open) return;
  element('room-flow-dialog').close();
  if (group.encryption_mode === 'CLOUD' && group.conversation_id) {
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
  const token = /^(?:blackhole:\/\/invite\/)?([\w-]{32})$/.exec(query)?.[1];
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
  if (state.selected?.group_id) await openGroup(state.selected.group_id);
  else if (state.selected?.peer_user_id) await openProfile(state.selected.peer_user_id);
});
click('thread-parent', 'thread-feedback', async () => {
  const parent = state.selected?.parent;
  if (parent) await openThread(parent, parent.label);
});
click('thread-pin', 'thread-feedback', async () => { if (state.selected?.pinned_message_id) await showMessage(state.selected.pinned_message_id); });
click('thread-origin', 'thread-feedback', async () => { if (state.selected?.reply_to) await showMessage(state.selected.reply_to); });
element('reply-target').addEventListener('click', () => setReply(null));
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
submit('invite-group', 'group-feedback', async fields => {
  const groupId = currentGroup?.group_id;
  const version = groupView;
  if (!groupId) return;
  await call('inviteGroupMember', { groupId, userId: fields.userId.trim() });
  if (groupView !== version) return;
  element('invite-group').reset();
  feedback('group-feedback', '群邀请已发送。');
});
element('group-close').addEventListener('click', () => element('group-dialog').close());
element('group-dialog').addEventListener('close', () => {
  currentGroup = undefined;
  groupView++;
  element('invite-group').reset();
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
  if (currentGroup) openReport('GROUP', currentGroup.group_id, currentGroup.name || currentGroup.group_id);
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
  closeMediaViewer();
  clearVoiceComposer();
  releaseVoiceMessage();
  element('workspace').dataset.thread = 'false';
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

submit('search-form', 'directory-feedback', async () => {
  state.searchQuery = element('search').value.trim();
  await refreshSection();
});
element('search').addEventListener('input', event => {
  if (!event.currentTarget.value && state.searchQuery) {
    state.searchQuery = '';
    void refreshSection();
  }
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
    if (state.selected === selected) state.retryDraft = await call('pending', room);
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

click('send-attachment', 'thread-feedback', async () => {
  if (!state.selected || !sendingAllowed) return;
  const selected = state.selected;
  const conversation = selected.conversation_id;
  const room = draftRoom(selected);
  const replyTo = selected.reply_to || state.replyTo;
  const topicId = selected.topic_id || state.replyTopic;
  try {
    const picked = await call('pickAttachment', room);
    if (!picked) return;
    const poster = await extractPickedPoster(picked.videoUrl);
    if (await call('sendAttachment', { ...room, token: picked.token, poster, encryptionMode: selected.encryption_mode, replyTo, topicId }) &&
        state.selected === selected) {
      setReply(null);
      await refreshHistory();
    }
  } finally {
    if (state.selected?.conversation_id === conversation) element('attachment-upload-progress').hidden = true;
  }
});
let profileView;

async function openProfile(userId) {
  if (voiceDraft && !voiceDraft.bytes) clearVoiceComposer();
  voicePreview.pause();
  activeVoice?.player.pause();
  const dialog = element('profile-dialog');
  const view = { userId, account: state.account };
  profileView = view;
  element('profile-title').textContent = userId ? '用户资料' : '我的个人资料';
  for (const id of ['profile-identity', 'profile-form', 'profile-bio', 'retry-profile', 'edit-profile', 'profile-chat', 'profile-calls']) element(id).hidden = true;
  if (!dialog.open) dialog.showModal();
  feedback('profile-feedback', '正在加载资料…');
  try {
    const profile = await call('profile', userId);
    if (profileView !== view || !dialog.open || view.account !== state.account) return;
    showProfile(view, profile);
    feedback('profile-feedback');
  } catch (error) {
    if (profileView !== view || !dialog.open) return;
    feedback('profile-feedback', errors[error.message] ?? '无法加载资料。', true);
    element('retry-profile').hidden = false;
  }
}

function showProfile(view, profile) {
  view.profile = profile;
  view.photo = profile.avatar_png || '';
  view.photoChanged = false;
  const name = profile.display_name || profile.username;
  element('profile-name').textContent = name;
  element('profile-username').textContent = '@' + profile.username;
  element('profile-bio').textContent = profile.bio || '暂无个人简介';
  element('profile-bio').hidden = false;
  element('profile-identity').hidden = false;
  showProfilePhoto(view.photo, name);
  element('profile-chat').hidden = !view.userId || !(state.selected?.peer_user_id === view.userId || state.contacts.has(view.userId));
  window.dispatchEvent(new Event('blackhole:call-profile'));
  if (!view.userId) {
    const form = element('profile-form');
    form.elements.display_name.value = name;
    form.elements.bio.value = profile.bio;
    form.hidden = true;
    element('edit-profile').hidden = false;
  }
}

function showProfilePhoto(photo, name = element('profile-name').textContent) {
  const avatar = element('profile-avatar');
  setAvatar(avatar, name, false, null, photo);
  element('remove-profile-photo').hidden = !photo;
}

click('my-profile', 'auth-feedback', () => openProfile());
click('profile-chat', 'profile-feedback', async () => {
  const view = profileView;
  if (!view?.userId) return;
  if (state.selected?.peer_user_id === view.userId) {
    element('profile-dialog').close();
    if (!element('composer').hidden) element('message').focus();
    return;
  }
  const opened = await call('open', { userId: view.userId, encryptionMode: 'CLOUD' });
  if (profileView !== view || !element('profile-dialog').open || state.account !== view.account) return;
  element('profile-dialog').close();
  await selectSection('conversations');
  await openThread({ ...opened, peer_user_id: view.userId, type: 'DIRECT', encryption_mode: 'CLOUD' },
    view.profile.display_name || view.profile.username);
});
element('edit-profile').addEventListener('click', () => {
  element('edit-profile').hidden = true;
  element('profile-form').hidden = false;
  element('profile-form').elements.display_name.focus();
});
element('cancel-profile-edit').addEventListener('click', () => {
  showProfile(profileView, profileView.profile);
  feedback('profile-feedback');
  element('edit-profile').focus();
});
click('settings-cache', 'directory-feedback', async () => {
  await call('clearMediaCache');
  feedback('directory-feedback', '已清理媒体缓存。');
});
click('retry-profile', 'profile-feedback', () => openProfile(profileView?.userId));
element('profile-close').addEventListener('click', () => element('profile-dialog').close());
element('choose-profile-photo').addEventListener('click', () => element('profile-photo').click());
element('remove-profile-photo').addEventListener('click', () => {
  profileView.photo = '';
  profileView.photoChanged = true;
  showProfilePhoto('');
});
element('profile-photo').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const view = profileView;
  const save = element('save-profile');
  save.disabled = true;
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
      if (profileView !== view || !element('profile-dialog').open) return;
      view.photo = photo;
      view.photoChanged = true;
      showProfilePhoto(photo);
      feedback('profile-feedback');
    } finally {
      image.close();
    }
  } catch {
    if (profileView === view) feedback('profile-feedback', '无法读取图片，请选择 10 MB 以内的 PNG、JPEG 或 WebP。', true);
  } finally {
    save.disabled = false;
  }
});
submit('profile-form', 'profile-feedback', async fields => {
  const view = profileView;
  if (!element('profile-dialog').open || view.userId) return;
  const patch = {};
  const name = fields.display_name.trim();
  const bio = fields.bio.trim();
  if (name !== (view.profile.display_name || view.profile.username)) patch.display_name = name;
  if (bio !== view.profile.bio) patch.bio = bio;
  if (view.photoChanged) patch.avatar_png = view.photo;
  if (!Object.keys(patch).length) return;
  const form = element('profile-form');
  form.inert = true;
  try {
    const profile = await call('updateProfile', patch);
    if (profileView !== view || !element('profile-dialog').open || view.account !== state.account) return;
    showProfile(view, profile);
    feedback('profile-feedback', '资料已保存。');
    element('edit-profile').focus();
    if (state.section === 'settings') void refreshSection();
  } finally {
    form.inert = false;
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
    releaseViewer();
    updateInlinePlayback();
  }
});
for (const [id, delta] of [['previous-media', -1], ['next-media', 1]]) {
  element(id).addEventListener('click', () => {
    const attachment = galleryOffset(delta);
    if (attachment) void openMedia(attachment);
  });
}
element('attachment-preview').addEventListener('keydown', event => {
  if (event.target.tagName === 'VIDEO') return;
  const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
  const attachment = delta && galleryOffset(delta);
  if (!attachment) return;
  event.preventDefault();
  void openMedia(attachment);
});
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

void Promise.all([call('mode'), call('restoreSession').catch(() => null)]).then(([mode, session]) => {
  if (session) mode.fixtures = true;
  state.mode = mode;
  element('fixture-banner').hidden = !mode.fixtures;
  element('forgot-password').hidden = !mode.fixtures || element('login-form').hidden || element('auth').hidden;
  element('manage-recovery').hidden = !mode.fixtures || state.account?.device_status !== 'ACTIVE';
  element('settings-cache').hidden = !mode.fixtures || state.account?.device_status !== 'ACTIVE';
  element('connection').textContent = mode.connected ? '服务已连接' : '服务未连接';
  element('connection').dataset.connected = mode.connected;
  if (session && !state.account) showAccount(session);
}).catch(() => { element('connection').textContent = '服务未连接'; });
setInterval(() => {
  if (!realtimeReady && state.account?.device_status === 'ACTIVE' && state.selected) void refreshHistory(false, true);
}, 4000);

'use strict';

const element = id => document.getElementById(id);
const buttons = Array.from(document.querySelectorAll('[data-section]'));
const titles = { conversations: '会话', contacts: '联系人', inbox: '好友申请', devices: '登录设备' };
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
  KEY_PACKAGE_UNAVAILABLE: '对方暂无可接收消息的设备。',
  DEVICE_SET_STALE: '接收设备已变化，请重新发送。',
  RETRY_PREVIOUS_MESSAGE: '请先按原内容重试上一条待确认消息。',
  SEND_IN_PROGRESS: '正在等待发送结果。',
  STATE_CONFLICT: '状态已变化，请刷新后重试。',
};
const state = {
  account: null, mode: { fixtures: false }, section: 'conversations', selected: null,
  contacts: new Map(), messages: new Map(), view: 0, historyView: 0, before: null,
  latestRead: null, verification: null, searchQuery: '', retryDraft: null,
};
let sendingAllowed = false;
let historyInFlight = false;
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
  feedback('auth-feedback');
}

function showAccount(result) {
  state.account = result;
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
  void selectSection('conversations');
}

function makeButton(label, perform, errorBox = 'directory-feedback') {
  const button = node('button', '', label);
  button.type = 'button';
  button.addEventListener('click', () => { void action(button, errorBox, perform); });
  return button;
}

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

async function selectSection(section) {
  state.section = section;
  state.searchQuery = '';
  element('search-form').hidden = section !== 'contacts';
  element('directory-title').textContent = titles[section];
  element('workspace').dataset.thread = 'false';
  buttons.forEach(button => {
    if (button.dataset.section === section) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  await refreshSection();
}

async function refreshSection() {
  const current = ++state.view;
  const section = state.section;
  const list = element('directory-list');
  feedback('directory-feedback', '加载中…');
  try {
    if (section === 'conversations' || section === 'contacts') {
      const { items } = await call('list', 'contacts');
      state.contacts = new Map(items.map(item => [item.user_id, item]));
    }
    const result = section === 'contacts' && state.searchQuery ?
      await call('search', state.searchQuery) : await call('list', section);
    if (current !== state.view) return;
    feedback('directory-feedback');
    list.replaceChildren();
    if (!result.items?.length) {
      const empty = {
        conversations: '暂无会话。添加联系人后即可发起聊天。',
        contacts: state.searchQuery ? '没有匹配的用户。' : '暂无联系人。输入完整用户名或用户 ID 搜索。',
        inbox: '没有收到好友申请。',
        devices: '没有找到登录设备。',
      };
      list.append(node('p', 'empty', empty[section]));
    }
    for (const item of result.items ?? []) paintDirectoryItem(section, item, list);
  } catch (error) {
    if (current === state.view) feedback('directory-feedback', errors[error.message] ?? '加载未完成，请刷新后重试。', true);
  }
}

function paintDirectoryItem(section, item, list) {
  if (section === 'conversations') {
    const label = item.type === 'DIRECT' ? contactLabel(item.peer_user_id) : item.group_id;
    const control = makeButton('', () => openThread(item, label));
    control.className = 'row';
    if (item.conversation_id === state.selected?.conversation_id) control.setAttribute('aria-current', 'true');
    const identity = node('div', 'row-primary');
    identity.append(node('p', 'row-title', label), node('p', 'meta', item.pinned ? '已置顶' : '会话'));
    control.append(identity);
    if (item.unread_count) control.append(node('span', 'count', String(item.unread_count) + ' 条未读'));
    list.append(control);
  } else if (section === 'contacts') {
    const known = state.contacts.has(item.user_id);
    const button = known ? makeButton('聊天', async () => {
      const conversation = await call('open', item.user_id);
      await openThread({ ...conversation, peer_user_id: item.user_id }, contactLabel(item.user_id));
    }) : makeButton('申请', async () => {
      await call('requestFriend', item.user_id);
      feedback('directory-feedback', '好友申请已发送。');
    });
    row(list, item.display_name || item.username, item.display_name ? '@' + item.username : '', [button]);
  } else if (section === 'inbox') {
    const decide = decision => async () => {
      await call('decide', { requestId: item.request_id, decision });
      await refreshSection();
    };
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

async function openThread(conversation, label) {
  state.selected = conversation;
  state.messages.clear();
  state.before = state.latestRead = null;
  state.retryDraft = null;
  state.historyView++;
  element('thread-title').textContent = label;
  element('thread-meta').textContent = conversation.type === 'DIRECT' ? '单聊' : '群聊';
  element('workspace').dataset.thread = 'true';
  element('timeline').replaceChildren(node('p', 'empty', '加载消息…'));
  element('history-more').hidden = true;
  element('composer').hidden = !state.mode.fixtures || conversation.type !== 'DIRECT';
  sendingAllowed = !element('composer').hidden;
  if (sendingAllowed) {
    state.retryDraft = await call('pending', conversation.conversation_id);
    element('message').value = state.retryDraft ?? '';
  }
  feedback('thread-feedback');
  await refreshHistory();
}

async function refreshHistory(older = false, background = false) {
  if (!state.selected || (background && historyInFlight)) return;
  const generation = state.historyView;
  const conversationId = state.selected.conversation_id;
  historyInFlight = true;
  const timeline = element('timeline');
  const oldHeight = timeline.scrollHeight;
  const atBottom = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 20;
  try {
    const result = await call('history', { conversationId, before: older ? state.before : null });
    if (generation !== state.historyView) return;
    if (older || !state.messages.size) state.before = result.next_before_seq;
    for (const item of result.items) state.messages.set(item.message_id, item);
    if (state.retryDraft && !(await call('pending', conversationId)) && generation === state.historyView) {
      if (element('message').value.trim() === state.retryDraft) element('message').value = '';
      state.retryDraft = null;
      feedback('thread-feedback');
    }
    if (generation !== state.historyView) return;
    paintHistory();
    element('history-more').hidden = !state.before;
    if (older) timeline.scrollTop += timeline.scrollHeight - oldHeight;
    else if (atBottom || !background) timeline.scrollTop = timeline.scrollHeight;
    if (document.hasFocus() && !older && result.items.length) {
      const seq = result.items[0].seq;
      if (seq !== state.latestRead) {
        await call('markRead', { conversationId, seq });
        if (generation === state.historyView) state.latestRead = seq;
      }
    }
  } catch (error) {
    if (generation !== state.historyView) return;
    if (!state.messages.size) timeline.replaceChildren(node('p', 'empty', errors[error.message] ?? '无法加载消息。'));
    if (!background) feedback('thread-feedback', errors[error.message] ?? '无法加载消息。', true);
  } finally {
    historyInFlight = false;
  }
}

function paintHistory() {
  const timeline = element('timeline');
  timeline.replaceChildren();
  if (!state.messages.size) {
    timeline.append(node('p', 'empty', '还没有消息。'));
    return;
  }
  const sorted = Array.from(state.messages.values()).sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
  for (const entry of sorted) {
    const item = node('article', 'message-row');
    item.dataset.mine = entry.sender_device_id === state.account?.device_id ||
      (state.selected.peer_user_id && entry.sender_user_id !== state.selected.peer_user_id);
    const content = entry.content_state === 'RECALLED' ? '此消息已撤回。' : (entry.fixture_text ?? '此设备无法读取消息内容。');
    const meta = node('p', 'meta');
    const date = new Date(entry.committed_at);
    const time = Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date);
    meta.append(document.createTextNode(time ? time + ' · ' : ''), node('span', 'seq', '#' + entry.seq));
    item.append(node('p', 'message-bubble', content), meta);
    timeline.append(item);
  }
}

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
click('logout', 'auth-feedback', async () => {
  try {
    await call('logout');
  } finally {
    state.account = state.selected = null;
    state.view++;
    state.historyView++;
    state.contacts.clear();
    state.messages.clear();
    element('directory-list').replaceChildren();
    element('timeline').replaceChildren(node('p', 'empty', '选择会话以查看消息，或从联系人发起聊天。'));
    element('composer').hidden = true;
    element('thread-title').textContent = '会话详情';
    element('thread-meta').textContent = '';
    element('history-more').hidden = true;
    element('message').value = '';
    setAuth('login');
  }
});
buttons.forEach(button => button.addEventListener('click', () => { void selectSection(button.dataset.section); }));
click('refresh-directory', 'directory-feedback', refreshSection);
click('history-more', 'thread-feedback', async () => refreshHistory(true));
click('back', 'thread-feedback', async () => {
  element('workspace').dataset.thread = 'false';
  element('directory-title').scrollIntoView({ block: 'nearest' });
});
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
submit('composer', 'thread-feedback', async () => {
  if (!state.selected || !sendingAllowed) return;
  const input = element('message');
  const conversationId = state.selected.conversation_id;
  try {
    await call('send', { conversationId, message: input.value });
  } catch (error) {
    if (state.selected?.conversation_id === conversationId) state.retryDraft = await call('pending', conversationId);
    throw error;
  }
  if (state.selected?.conversation_id === conversationId) {
    state.retryDraft = null;
    input.value = '';
    await refreshHistory();
  }
});

void call('mode').then(mode => {
  state.mode = mode;
  element('fixture-banner').hidden = !mode.fixtures;
  element('connection').textContent = mode.connected ? '服务已连接' : '服务未连接';
  element('connection').dataset.connected = mode.connected;
}).catch(() => { element('connection').textContent = '服务未连接'; });
setInterval(() => {
  if (state.account?.device_status === 'ACTIVE' && state.selected) void refreshHistory(false, true);
}, 4000);

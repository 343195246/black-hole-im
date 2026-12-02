import { ApiError } from './api.js';

export const appLabels = { personal: '个人通信', sandbox: '联调沙盒' };

const personal = [
  ['BH-1048', 'PENDING', 'MESSAGE', 'msg_82ef', '一条私聊消息冒充客服，要求在外部页面填写短信验证码。', '点开下面的链接，把收到的验证码发给我，我们就可以解锁你的账户。', '2026-11-25T06:42:00Z'],
  ['BH-1047', 'PENDING', 'GROUP', 'grp_4b27', '群内多次发布投资推广信息，邀请成员到站外联系。', null, '2026-11-25T06:19:00Z'],
  ['BH-1046', 'IN_REVIEW', 'USER', 'usr_901a', '对方在未获同意的情况下多次发送好友申请及骚扰消息。', '举报者提供了两条重复好友申请的文字记录。', '2026-11-25T05:56:00Z'],
  ['BH-1045', 'PENDING', 'MESSAGE', 'msg_170a', '收到包含人身攻击的私聊消息，请核实。', null, '2026-11-25T05:31:00Z'],
  ['BH-1044', 'RESOLVED', 'GROUP', 'grp_78c3', '群内发布大量重复的推广消息。', null, '2026-11-25T04:12:00Z', '已核对举报记录并通知群管理人员。'],
  ['BH-1043', 'IN_REVIEW', 'MESSAGE', 'msg_62da', '消息要求支付站外费用，并声称来自平台官方。', null, '2026-11-25T03:45:00Z'],
  ['BH-1042', 'REJECTED', 'USER', 'usr_b743', '该用户可能冒用他人身份。', null, '2026-11-25T02:19:00Z', '现有信息不足以确认冒用。'],
  ['BH-1041', 'RESOLVED', 'USER', 'usr_a983', '账号反复发送引流信息。', null, '2026-11-24T11:02:00Z', '已处理重复推广行为。'],
];
const sandbox = [
  ['BH-1302', 'PENDING', 'GROUP', 'grp_sb24', '测试群出现重复邀请。', '这是一条仅用于演示权限隔离的证据。', '2026-11-25T04:30:00Z'],
  ['BH-1301', 'RESOLVED', 'MESSAGE', 'msg_sb12', '测试用户提交了内容举报。', null, '2026-11-24T09:30:00Z', '演示处理已完成。'],
];
const grants = [
  { app_id: 'personal', permissions: ['REPORT_READ', 'REPORT_EVIDENCE_READ', 'REPORT_RESOLVE'] },
  { app_id: 'sandbox', permissions: ['REPORT_READ'] },
];

function fixtures(rows) {
  return rows.map(([report_id, status, target_type, target_id, reason, evidence_text, updated_at, resolution_note]) => ({
    report_id, status, target_type, target_id, reason, evidence_text, updated_at, resolution_note: resolution_note ?? null,
    has_evidence: Boolean(evidence_text), reporter_id: 'usr_' + report_id.slice(3),
  }));
}

export function createDemoApi() {
  const reports = { personal: fixtures(personal), sandbox: fixtures(sandbox) };
  function permitted(app, permission) {
    const grant = grants.find(item => item.app_id === app);
    if (!grant) throw new ApiError(404);
    if (!grant.permissions.includes(permission)) throw new ApiError(403);
  }
  function find(app, id) {
    permitted(app, 'REPORT_READ');
    const report = reports[app].find(item => item.report_id === id);
    if (!report) throw new ApiError(404);
    return report;
  }
  return {
    async session() {
      return { subject_id: 'demo_reviewer', grants, csrf_token: 'demo-only', expires_at: null };
    },
    async reports(app) {
      permitted(app, 'REPORT_READ');
      return {
        items: reports[app].map(({ report_id, status, updated_at, reason }) => ({ report_id, status, updated_at, reason })),
        next_page_token: null,
      };
    },
    async detail(app, id) {
      const { evidence_text, ...detail } = find(app, id);
      return detail;
    },
    async evidence(app, id) {
      permitted(app, 'REPORT_EVIDENCE_READ');
      const { report_id, evidence_text } = find(app, id);
      if (!evidence_text) throw new ApiError(404);
      return { report_id, evidence_text };
    },
    async review(app, id, body) {
      permitted(app, 'REPORT_RESOLVE');
      const report = find(app, id);
      const allowed = report.status === 'PENDING' ? ['IN_REVIEW'] :
        report.status === 'IN_REVIEW' ? ['RESOLVED', 'REJECTED'] : [];
      if (!allowed.includes(body.status)) throw new ApiError(409);
      Object.assign(report, body, { updated_at: new Date().toISOString() });
      return { report_id: id, status: report.status, updated_at: report.updated_at };
    },
  };
}
const nodeUsers = [
  ['u_aurora', 'aurora', '林遥', true, true, true],
  ['u_bamboo', 'bamboo', '竹青', true, true, false],
  ['u_harbor', 'harbor', '港湾', false, false, false],
  ['u_morning', 'morning', '早川', true, false, false],
].map(([user_id, username, display_name, account_enabled, can_create_groups, can_create_channels]) =>
  ({ user_id, username, display_name, account_enabled, can_create_groups, can_create_channels }));
let callsAllowed = true;
const nodeChannels = [
  ['grp_announcements', '节点公告', 'announcements', 'aurora', 36, false, 'E2EE'],
  ['grp_reading', '读书会通讯', null, 'bamboo', 12, false, 'E2EE'],
  ['grp_archive', '活动回顾', 'events', 'morning', 28, true, 'CLOUD'],
].map(([group_id, name, public_name, owner_username, member_count, publishing_paused, encryption_mode]) => ({
  group_id, conversation_id: 'conv_' + group_id, name, description: '', public_name, join_approval: false,
  publishing_paused, encryption_mode, owner_id: 'u_' + owner_username, owner_username, member_count,
}));
const nodeGroups = [
  { group_id: 'grp_garden', conversation_id: 'conv_garden', name: '花园交流', description: '', public_name: 'garden',
    join_approval: true, members_can_send: true, encryption_mode: 'E2EE', crypto_protocol: 'MLS_1',
    owner_id: 'u_bamboo', owner_username: 'bamboo', member_count: 8 },
];
let nextRoomId = 1;

function listRooms(rooms, search, after) {
  const query = search.trim().toLowerCase();
  const matches = rooms.filter(row => row.group_id > (after || '') && (!query || row.group_id === query ||
    row.name.toLowerCase().includes(query) || row.public_name?.includes(query.replace(/^@/, ''))))
    .sort((a, b) => a.group_id.localeCompare(b.group_id));
  return { items: matches.slice(0, 25).map(row => ({ ...row })), next_cursor: matches.length > 25 ? matches[24].group_id : null };
}

function createRoom(rooms, { name, description = '', owner_id }, permission, settings) {
  const owner = nodeUsers.find(user => user.user_id === owner_id);
  if (!owner) throw new ApiError(404);
  if (!owner.account_enabled || !owner[permission]) throw new ApiError(403);
  const id = 'demo' + nextRoomId++;
  const room = { group_id: 'grp_' + id, conversation_id: 'conv_' + id, name, description, public_name: null,
    join_approval: false, encryption_mode: 'E2EE', owner_id, owner_username: owner.username, member_count: 1, ...settings };
  rooms.push(room);
  return { ...room };
}

function updateRoom(rooms, id, changes) {
  const room = rooms.find(item => item.group_id === id);
  if (!room) throw new ApiError(404);
  if (changes.public_name && [...nodeGroups, ...nodeChannels].some(item => item !== room && item.public_name === changes.public_name)) {
    throw new ApiError(409);
  }
  Object.assign(room, changes);
  room.public_name ||= null;
  return { ...room };
}

export const demoNodeAdmin = {
  async users(search, after, signal, scope) {
    if (scope === 'archived') return { items: [], next_cursor: null };
    const query = search.toLowerCase();
    const matches = nodeUsers.filter(user => user.user_id > (after || '') && (user.user_id === search ||
      [user.username, user.display_name].some(value => value.toLowerCase().includes(query))));
    return { items: matches.map(user => ({ ...user })), next_cursor: null };
  },
  async updateUser(id, changes) {
    const user = nodeUsers.find(item => item.user_id === id);
    if (!user) throw new ApiError(404);
    Object.assign(user, changes);
    return { ...user };
  },
  async groups(search, after) { return listRooms(nodeGroups, search, after); },
  async createGroup(input) { return createRoom(nodeGroups, input, 'can_create_groups', { members_can_send: true, crypto_protocol: 'MLS_1' }); },
  async updateGroup(id, changes) { return updateRoom(nodeGroups, id, changes); },
  async channels(search, after) { return listRooms(nodeChannels, search, after); },
  async createChannel(input) { return createRoom(nodeChannels, input, 'can_create_channels', { publishing_paused: false }); },
  async updateChannel(id, changes) { return updateRoom(nodeChannels, id, changes); },
  async calls() { return { calls_allowed: callsAllowed, media_configured: true, enabled: callsAllowed }; },
  async updateCalls(allowed) { callsAllowed = allowed; return this.calls(); },
};

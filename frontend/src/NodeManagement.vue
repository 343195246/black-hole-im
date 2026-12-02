<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { nodeAdminApi } from './api.js';
import Icon from './Icon.vue';
import RoomEditor from './RoomEditor.vue';

const { page, demo, session, logout } = defineProps({ page: String, demo: Boolean, session: Object, logout: Function });
const emit = defineEmits(['expired']);
const host = location.host;
const usersPage = page === 'users';
const groupsPage = page === 'groups';
const roomsPage = groupsPage || page === 'channels';
const roomLabel = groupsPage ? '群组' : '频道';
const listLabel = roomsPage ? roomLabel : '账号';
const permissions = { account_enabled: '允许登录', can_create_groups: '创建群组', can_create_channels: '创建频道' };
const query = ref('');
const appliedQuery = ref('');
const accountScope = ref('current');
const archived = computed(() => accountScope.value === 'archived');
const archiveDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const rows = ref([]);
const cursor = ref(null);
const policy = ref(null);
const allowCalls = ref(false);
const busy = ref('');
const loaded = ref(false);
const error = ref('');
const notice = ref('');
const dialog = ref(null);
const editing = ref(null);
const editingRoom = ref(undefined);
const draft = ref({});
const changes = computed(() => Object.fromEntries(Object.keys(permissions)
  .filter(key => editing.value && draft.value[key] !== editing.value[key])
  .map(key => [key, draft.value[key]])));
const controller = new AbortController();
let api = nodeAdminApi;

function reportError(cause) {
  if (cause.status === 401) { emit('expired'); return; }
  if (cause.status === 403 && editingRoom.value === null) error.value = '创建被拒绝，请确认所选账号仍可登录并有创建' + roomLabel + '权限。';
  else if (cause.status === 403) error.value = '当前会话无权执行此操作，请刷新页面后重试。';
  else if (cause.code === 'PROTOCOL_UNSUPPORTED' && groupsPage) error.value = '此群组的加密协议不支持这项设置。';
  else if (cause.status === 409 && roomsPage) error.value = '公开名称已被占用，请更换后重试。';
  else if (cause.status === 404) error.value = '找不到这项记录或管理接口，请刷新并确认节点版本。';
  else if (cause.status === 501) error.value = '当前后端版本尚未提供此管理接口。请更新并重启目标节点。';
  else if (cause.status === 400) error.value = '提交的设置无效，请检查后重试。';
  else if (cause.status === 429) error.value = '操作过于频繁，请稍后重试。';
  else error.value = '请求未完成，请检查节点连接后重试。';
}

async function run(action, work) {
  if (busy.value) return;
  busy.value = action;
  error.value = notice.value = '';
  try { await work(); }
  catch (cause) { if (!controller.signal.aborted) reportError(cause); }
  finally { busy.value = ''; }
}

async function loadList(append = false, search = append ? appliedQuery.value : query.value.trim()) {
  if (!append && search !== appliedQuery.value) {
    rows.value = [];
    cursor.value = null;
    loaded.value = false;
  }
  const after = append ? cursor.value : null;
  const result = usersPage ? await api.users(search, after, controller.signal, accountScope.value)
    : await api[page](search, after, controller.signal);
  const combined = append ? [...rows.value, ...result.items] : result.items;
  rows.value = [...new Map(combined.map(row => [roomsPage ? row.group_id : row.user_id, row])).values()];
  cursor.value = result.next_cursor;
  appliedQuery.value = search;
  loaded.value = true;
}

function switchAccountScope(scope) {
  if (scope === accountScope.value || busy.value) return;
  accountScope.value = scope;
  rows.value = [];
  cursor.value = null;
  loaded.value = false;
  void run('scope', () => loadList());
}

async function load() {
  if (usersPage || roomsPage) return loadList();
  policy.value = await api.calls(controller.signal);
  allowCalls.value = policy.value.calls_allowed;
  loaded.value = true;
}

async function edit(user) {
  editing.value = user;
  draft.value = { ...user };
  error.value = notice.value = '';
  await nextTick();
  dialog.value?.showModal();
}

function closeEditor() { dialog.value?.close(); }
function editorClosed() { editing.value = null; error.value = ''; }

function saveUser() {
  if (!editing.value || !Object.keys(changes.value).length) return;
  void run('save', async () => {
    const updated = await api.updateUser(editing.value.user_id, changes.value, session.csrf_token);
    rows.value = rows.value.map(user => user.user_id === updated.user_id ? updated : user);
    notice.value = updated.username + ' 的权限已保存。';
    closeEditor();
  });
}

function openRoom(row) {
  error.value = notice.value = '';
  editingRoom.value = row;
}

function saveRoom(body) {
  void run('save', async () => {
    const previous = editingRoom.value;
    const room = previous ? await api[groupsPage ? 'updateGroup' : 'updateChannel'](previous.group_id, body, session.csrf_token)
      : await api[groupsPage ? 'createGroup' : 'createChannel'](body, session.csrf_token);
    editingRoom.value = undefined;
    notice.value = previous ? '已保存' + roomLabel + '「' + room.name + '」的设置。' : '已创建' + roomLabel + '「' + room.name + '」。';
    if (previous) rows.value = rows.value.map(row => row.group_id === room.group_id ? room : row);
    await loadList(false, appliedQuery.value);
  });
}

function saveCalls() {
  if (!policy.value || allowCalls.value === policy.value.calls_allowed) return;
  void run('save', async () => {
    policy.value = await api.updateCalls(allowCalls.value, session.csrf_token);
    allowCalls.value = policy.value.calls_allowed;
    notice.value = '本节点的通话设置已保存。';
  });
}

onMounted(() => run('load', async () => {
  if (import.meta.env.DEV && demo) api = (await import('./demo.js')).demoNodeAdmin;
  await load();
}));
onUnmounted(() => controller.abort());
</script>

<template>
  <section class="node-workspace" :aria-label="roomsPage ? '本节点' + roomLabel + '管理' : usersPage ? '本节点用户管理' : '本节点通话能力'">
    <div class="node-toolbar">
      <p v-if="demo">示例数据仅保存在当前页面</p>
      <p v-else>当前节点 <strong>{{ host }}</strong></p>
      <div class="node-actions">
        <button v-if="roomsPage" class="button primary" type="button" :disabled="!!busy" @click="openRoom(null)">创建{{ roomLabel }}</button>
        <button class="button" type="button" :disabled="!!busy" @click="run('load', load)"><Icon name="refresh" />刷新</button>
        <button v-if="!demo" class="button" type="button" :disabled="!!busy" @click="run('logout', logout)">退出配置后台</button>
      </div>
    </div>
    <p v-if="error && !editing && editingRoom === undefined" class="node-message error" role="alert">{{ error }}</p>
    <p v-if="notice" class="node-message" role="status">{{ notice }}</p>

    <section v-if="usersPage || roomsPage" class="panel node-panel" aria-labelledby="node-list-title">
      <div class="node-panel-head">
        <div><h2 id="node-list-title">{{ roomsPage ? '节点' + roomLabel : '注册账号' }}</h2><p v-if="usersPage && !archived">管理此节点用户的登录和会话创建权限。</p></div>
        <label v-if="usersPage" class="account-scope">账号范围
          <select :value="accountScope" :disabled="!!busy" @change="switchAccountScope($event.target.value)">
            <option value="current">当前账号</option>
            <option value="archived">已归档测试账号</option>
          </select>
        </label>
        <form class="node-search" role="search" @submit.prevent="run('search', () => loadList())">
          <label><span class="sr-only">搜索{{ roomsPage ? roomLabel : '用户' }}</span><input v-model="query" type="search" :placeholder="roomsPage ? roomLabel + '名、公开名称或' + roomLabel + ' ID' : '用户名、显示名或完整用户 ID'" maxlength="128" :disabled="!!busy"></label>
          <button class="button" type="submit" :disabled="!!busy">搜索</button>
        </form>
      </div>
      <p v-if="!loaded" class="node-placeholder" role="status">{{ busy ? '正在加载列表…' : '列表尚未加载。' }}</p>
      <template v-else>
        <p v-if="!rows.length" class="node-placeholder" role="status">{{ appliedQuery ? '未找到匹配的' + listLabel + '。' : '此节点暂无' + (archived ? '已归档测试账号' : usersPage ? '注册账号' : roomLabel) + '。' }}</p>
        <table v-else-if="roomsPage" class="node-table room-table" :aria-label="'节点' + roomLabel + '列表'">
          <thead><tr><th scope="col">{{ roomLabel }}</th><th scope="col">所有者</th><th scope="col">成员数</th><th scope="col">{{ groupsPage ? '成员发言' : '发布状态' }}</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
          <tbody><tr v-for="room in rows" :key="room.group_id">
            <th scope="row" class="user-identity"><strong>{{ room.name }}</strong><span>{{ room.public_name ? '@' + room.public_name : '无公开名称' }} · {{ room.encryption_mode === 'E2EE' ? '端到端加密' : '云' + roomLabel }}</span></th>
            <td class="room-owner"><span class="mobile-label">所有者 </span>@{{ room.owner_username }}</td>
            <td class="room-count">{{ room.member_count }}<span class="mobile-label"> 位成员</span></td>
            <td class="room-status" v-if="groupsPage">
              <span v-if="room.encryption_mode === 'E2EE' && room.crypto_protocol !== 'MLS_1'">旧版群组</span>
              <span v-else class="node-state" :data-active="room.members_can_send">{{ room.members_can_send ? '允许发言' : '普通成员禁言' }}</span>
            </td>
            <td class="room-status" v-else><span class="node-state" :data-active="!room.publishing_paused">{{ room.publishing_paused ? '已暂停发布' : '允许发布' }}</span></td>
            <td class="user-action"><button class="text-button" type="button" :aria-label="'管理' + roomLabel + ' ' + room.name" :disabled="!!busy" @click="openRoom(room)">管理{{ roomLabel }}</button></td>
          </tr></tbody>
        </table>
        <table v-else class="node-table" :aria-label="archived ? '节点已归档测试账号' : '节点注册账号'">
          <thead><tr><th scope="col">账号</th><th scope="col">登录状态</th><th scope="col">{{ archived ? '归档时间（北京时间）' : '可创建' }}</th><th v-if="!archived" scope="col"><span class="sr-only">操作</span></th></tr></thead>
          <tbody>
            <tr v-for="user in rows" :key="user.user_id">
              <th scope="row" class="user-identity">
                <strong>{{ user.display_name || user.username }}</strong>
                <span>{{ user.display_name ? '@' + user.username + ' · ' : '' }}{{ user.user_id }}</span>
              </th>
              <td class="user-login"><span class="node-state" :data-active="user.account_enabled">{{ user.account_enabled ? '已启用' : '已停用' }}</span></td>
              <td v-if="archived" class="archive-time"><span class="mobile-label">归档时间（北京时间） </span><time :datetime="user.test_archived_at">{{ archiveDate.format(new Date(user.test_archived_at)) }}</time></td>
              <template v-else>
                <td class="user-rights"><span class="mobile-label">可创建：</span>{{ [user.can_create_groups && '群组', user.can_create_channels && '频道'].filter(Boolean).join('、') || '无' }}</td>
                <td class="user-action"><button class="text-button" type="button" :aria-label="'编辑 ' + user.username + ' 的权限'" :disabled="!!busy" @click="edit(user)">编辑权限</button></td>
              </template>
            </tr>
          </tbody>
        </table>
        <footer v-if="rows.length" class="node-list-footer">
          <span>已加载 {{ rows.length }} 个{{ listLabel }}</span>
          <button v-if="cursor" type="button" class="button" :disabled="!!busy" @click="run('more', () => loadList(true))">{{ busy === 'more' ? '正在加载…' : '加载更多' }}</button>
        </footer>
      </template>
    </section>

    <section v-else class="panel node-panel node-calls" aria-labelledby="calls-title">
      <div class="node-panel-head">
        <div><h2 id="calls-title">通话能力</h2><p>控制本节点聊天用户的语音与视频通话。</p></div>
        <span v-if="policy" class="node-state" :data-active="policy.enabled">{{ policy.enabled ? '可用' : '不可用' }}</span>
      </div>
      <p v-if="!policy" class="node-placeholder" role="status">{{ busy ? '正在加载通话设置…' : '通话设置尚未加载。' }}</p>
      <form v-else @submit.prevent="saveCalls">
        <div class="node-call-body">
          <label class="call-switch">
            <span>允许音视频通话</span>
            <input v-model="allowCalls" type="checkbox" role="switch" :disabled="!!busy" aria-describedby="call-impact">
          </label>
          <p id="call-impact">关闭并保存后，本节点正在进行的通话将结束，用户也无法发起或加入通话。</p>
          <dl class="node-media"><dt>媒体服务（LiveKit）</dt><dd>{{ policy.media_configured ? '已配置' : '未配置' }}</dd></dl>
          <p v-if="!policy.media_configured">请在此节点配置 LiveKit 服务地址和凭据，重启服务后刷新。通话开关和媒体配置均就绪时，用户才可通话。</p>
        </div>
        <footer class="node-list-footer">
          <span>{{ allowCalls !== policy.calls_allowed ? '有待保存的更改' : '' }}</span>
          <button class="button primary" type="submit" :disabled="!!busy || allowCalls === policy.calls_allowed">{{ busy === 'save' ? '正在保存…' : '保存通话设置' }}</button>
        </footer>
      </form>
    </section>

    <RoomEditor v-if="editingRoom !== undefined" :room="editingRoom" :is-group="groupsPage" :search-users="api.users" :saving="busy === 'save'" :error="error"
      @save="saveRoom" @cancel="editingRoom = undefined; error = ''" @expired="emit('expired')" />
    <dialog ref="dialog" class="node-dialog" aria-labelledby="permission-title" @cancel="busy && $event.preventDefault()" @close="editorClosed">
      <form v-if="editing" @submit.prevent="saveUser">
        <h2 id="permission-title">编辑账号权限</h2>
        <p class="node-account-name">{{ editing.username }} · {{ editing.user_id }}</p>
        <fieldset :disabled="!!busy">
          <legend class="sr-only">本节点账号权限</legend>
          <label v-for="(label, key) in permissions" :key="key"><input v-model="draft[key]" type="checkbox"> {{ label }}</label>
        </fieldset>
        <p v-if="editing.account_enabled && !draft.account_enabled" class="node-warning">保存后，该账号在此节点的现有会话将失效，重新启用后可再次登录。</p>
        <p v-if="error" class="node-message error" role="alert">{{ error }}</p>
        <div class="node-dialog-actions">
          <button class="button" type="button" :disabled="!!busy" @click="closeEditor">取消</button>
          <button class="button primary" type="submit" :disabled="!!busy || !Object.keys(changes).length">{{ busy === 'save' ? '正在保存…' : '保存权限' }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.node-workspace { max-width: 1100px; }
.node-toolbar, .node-panel-head, .node-list-footer, .call-switch, .node-media, .node-dialog-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px 20px; }
.node-toolbar { margin-bottom: 16px; flex-wrap: wrap; color: var(--muted); }
.node-toolbar strong { margin-inline-start: 5px; color: var(--teal); overflow-wrap: anywhere; }
.node-actions, .node-search { display: flex; gap: 8px; align-items: center; }
.node-actions .button { gap: 6px; }
.node-panel { background: var(--surface); }
.node-panel-head { padding: 18px 20px; flex-wrap: wrap; }
.node-panel-head p, .node-call-body p, .node-account-name { margin-top: 4px; color: var(--muted); }
.node-search label { min-width: 0; flex: 1; }
.node-search { width: min(100%, 312px); }
.node-search input { width: 100%; min-height: 34px; border: 1px solid var(--control); border-radius: var(--radius); padding: 5px 9px; }
.account-scope { display: flex; align-items: center; gap: 8px; color: var(--muted); margin-inline-start: auto; }
.account-scope select { min-height: 34px; }
.node-table { width: 100%; border-collapse: collapse; text-align: start; }
.node-table th, .node-table td { padding: 12px 16px; }
.node-table thead th { color: var(--muted); font-size: 12px; font-weight: 500; background: var(--raised); border-block: 1px solid var(--border); text-align: start; }
.node-table th:first-child { padding-inline-start: 20px; }
.node-table tbody tr + tr { border-top: 1px solid var(--rule); }
.user-identity { max-width: 24rem; text-align: start; overflow-wrap: anywhere; }
.user-identity strong, .user-identity span { display: block; }
.user-identity span, .node-list-footer { font-size: 13px; color: var(--muted); font-weight: 400; }
.user-action { text-align: end; }
.room-owner { overflow-wrap: anywhere; }
.room-count { font-variant-numeric: tabular-nums; }
.user-action button { min-height: 36px; font-weight: 600; }
.node-state { display: inline-flex; align-items: center; gap: 6px; padding: 2px 7px; border-radius: 4px; font-size: 12px; color: #7f4532; background: #fbefea; white-space: nowrap; }
.node-state::before { content: ''; height: 6px; width: 6px; border-radius: 50%; background: currentColor; }
.node-state[data-active=true] { color: #256246; background: #e9f4ef; }
.node-list-footer { border-top: 1px solid var(--border); padding: 12px 20px; }
.node-placeholder { padding: 18px 20px; border-top: 1px solid var(--rule); color: var(--muted); }
.node-message { color: #245b46; background: #e5f3ec; border-radius: var(--radius); padding: 9px 12px; margin-bottom: 12px; }
.node-message.error { color: #842e27; background: #fbecea; }
.node-calls { max-width: 720px; }
.node-call-body { padding: 16px 20px; border-top: 1px solid var(--rule); }
.call-switch { font-size: 16px; font-weight: 600; cursor: pointer; min-height: 40px; }
.call-switch input { appearance: none; flex: none; margin: 0; position: relative; width: 42px; height: 24px; border: 1px solid var(--control); border-radius: 16px; background: #58696b; cursor: pointer; }
.call-switch input:checked { background: var(--primary); border-color: var(--primary); }
.call-switch input::before { content: ''; position: absolute; inset: 3px auto auto 3px; width: 16px; height: 16px; border-radius: 50%; background: white; }
.call-switch input:checked::before { transform: translateX(18px); }
.node-media { border-top: 1px solid var(--rule); padding-top: 14px; margin-top: 18px; }
.node-media dd { font-weight: 600; }
.node-dialog { width: min(420px, calc(100% - 32px)); max-height: 85dvh; border: 1px solid var(--border); border-radius: 10px; padding: 20px; color: inherit; box-shadow: 0 14px 42px #12282c33; }
.node-dialog::backdrop { background: #12282c70; }
.node-dialog fieldset { padding: 12px 0; margin: 12px 0; border: 0; border-block: 1px solid var(--rule); }
.node-dialog fieldset label { display: flex; align-items: center; gap: 9px; min-height: 40px; cursor: pointer; }
.node-dialog input { width: 17px; height: 17px; }
.node-warning { margin-bottom: 12px; color: #784d11; }
.node-dialog-actions { justify-content: end; gap: 8px; }
.node-account-name { overflow-wrap: anywhere; }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.mobile-label { display: none; }
@media (max-width: 760px) {
  .node-panel-head, .node-call-body, .node-list-footer { padding-inline: 14px; }
  .node-search { width: 100%; }
  .node-search input, .user-action button, .node-dialog fieldset label { min-height: 44px; }
  .node-table tbody, .node-table { display: block; }
  .node-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .node-table tr { display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 2px 10px; padding: 10px 14px; }
  .node-table tbody { border-top: 1px solid var(--border); }
  .node-table :is(th,td), .node-table th:first-child { padding: 0; }
  .user-login { text-align: end; }
  .user-rights { color: var(--muted); }
  .archive-time { grid-column: 1 / -1; color: var(--muted); }
  .account-scope { margin-inline-start: 0; }
  .account-scope select { min-height: 44px; }
  .mobile-label { display: inline; }
  .room-table .user-identity { grid-area: 1 / 1; }
  .room-table .room-status { grid-area: 1 / 2; text-align: end; }
  .room-table .room-owner { grid-area: 2 / 1; color: var(--muted); }
  .room-table .room-count { grid-area: 3 / 1; color: var(--muted); }
  .room-table .user-action { grid-area: 2 / 2 / span 2; }
}
</style>

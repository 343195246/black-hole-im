<script setup>
import { computed, nextTick, onMounted, ref, watchEffect } from 'vue';
import Icon from './Icon.vue';
import ServiceConfiguration from './ServiceConfiguration.vue';
import ServiceAdminSession from './ServiceAdminSession.vue';
import NodeManagement from './NodeManagement.vue';
import { describeError, isDemoPreview, liveApi } from './api.js';
import './review-workspace.css';

const statuses = [
  ['PENDING', '待处理'],
  ['IN_REVIEW', '处理中'],
  ['RESOLVED', '已处理'],
  ['REJECTED', '已驳回'],
];
const statusLabel = Object.fromEntries(statuses);
const typeLabel = { USER: '用户', GROUP: '群组', MESSAGE: '消息' };
const permissionLabel = { REPORT_READ: '查看举报', REPORT_EVIDENCE_READ: '查看证据', REPORT_RESOLVE: '处理举报' };
const dev = import.meta.env.DEV;
const demo = isDemoPreview(dev, location.search);
let api = liveApi;
let appLabels = {};
let queueRequest;
let detailRequest;
let evidenceRequest;
let listScroll = 0;
let reportsStarted = false;
const session = ref(null);
const appId = ref('');
const rows = ref([]);
const cursor = ref(null);
const status = ref('ALL');
const search = ref('');
const selected = ref('');
const detail = ref(null);
const evidence = ref(null);
const decision = ref('');
const note = ref('');
const nodePages = { users: '用户管理', groups: '群组管理', channels: '频道管理', calls: '音视频通话', services: '服务配置' };
const initialPage = new URLSearchParams(location.search).get('section');
const screen = ref(Object.hasOwn(nodePages, initialPage) ? initialPage : 'queue');
const nodePage = computed(() => Object.hasOwn(nodePages, screen.value));
const pageTitle = computed(() => ({ queue: '举报审核', permissions: '权限与会话', ...nodePages })[screen.value]);
watchEffect(() => { document.title = pageTitle.value + ' · Black Hole IM'; });
const modeHref = computed(() => '?' + new URLSearchParams({
  mode: demo ? 'live' : 'demo',
  ...(nodePage.value ? { section: screen.value } : {}),
}));
const smallDetail = ref(false);
const menu = ref(false);
const menuButton = ref(null);
const menuNav = ref(null);
const pageHeading = ref(null);
const queueRegion = ref(null);
const evidenceButton = ref(null);
const connecting = ref(true);
const queueBusy = ref(false);
const detailBusy = ref(false);
const evidenceBusy = ref(false);
const saving = ref(false);
const signingOut = ref(false);
const notice = ref('');
const connectionError = ref('');
const queueError = ref('');
const detailError = ref('');
const evidenceError = ref('');
const actionError = ref('');
const accountError = ref('');
const needsLogin = ref(false);
const detailHeading = ref(null);
const permissions = computed(() => session.value?.grants.find(grant => grant.app_id === appId.value)?.permissions ?? []);
const readable = computed(() => session.value?.grants.filter(grant => grant.permissions.includes('REPORT_READ')) ?? []);
const canEvidence = computed(() => permissions.value.includes('REPORT_EVIDENCE_READ'));
const canResolve = computed(() => permissions.value.includes('REPORT_RESOLVE'));
const activeApp = computed(() => appLabels[appId.value] || appId.value || '未选择应用');
const counts = computed(() => Object.fromEntries(statuses.map(([key]) => [key, rows.value.filter(row => row.status === key).length])));
const filtered = computed(() => {
  const query = search.value.trim().toLowerCase();
  return rows.value.filter(row => (status.value === 'ALL' || row.status === status.value)
    && (!query || row.report_id.toLowerCase().includes(query) || row.reason?.toLowerCase().includes(query)));
});
const isFiltered = computed(() => status.value !== 'ALL' || Boolean(search.value.trim()));
const decisions = computed(() => {
  if (!canResolve.value) return [];
  if (detail.value?.status === 'PENDING') return [['IN_REVIEW', '开始审核']];
  if (detail.value?.status === 'IN_REVIEW') return [['RESOLVED', '标记已处理'], ['REJECTED', '驳回举报']];
  return [];
});
const date = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai',
});
const stamp = (value) => value ? date.format(new Date(value)) : '—';

function clearEvidence() {
  evidenceRequest?.abort();
  evidence.value = null;
  evidenceBusy.value = false;
  evidenceError.value = '';
}

function clearDetail() {
  detailRequest?.abort();
  detail.value = null;
  clearEvidence();
  detailBusy.value = false;
  detailError.value = '';
  actionError.value = '';
  notice.value = '';
  note.value = '';
  decision.value = '';
}

function clearSession() {
  queueRequest?.abort();
  queueBusy.value = false;
  session.value = null;
  appId.value = '';
  selected.value = '';
  rows.value = [];
  cursor.value = null;
  smallDetail.value = false;
  clearDetail();
}

function fail(error, target) {
  if (error.status !== 401) {
    target.value = describeError(error);
    return;
  }
  clearSession();
  needsLogin.value = true;
  connectionError.value = '请登录运营后台以查看举报。';
}

async function connect() {
  connecting.value = true;
  connectionError.value = '';
  needsLogin.value = false;
  try {
    session.value = await api.session();
    appId.value = readable.value.find(grant => grant.app_id === appId.value)?.app_id || readable.value[0]?.app_id || '';
    await loadQueue();
  } catch (error) {
    fail(error, connectionError);
  } finally {
    connecting.value = false;
  }
}

async function loadQueue(append = false) {
  queueRequest?.abort();
  const controller = new AbortController();
  queueRequest = controller;
  queueError.value = '';
  if (!append) {
    listScroll = 0;
    selected.value = '';
    rows.value = [];
    cursor.value = null;
    smallDetail.value = false;
    clearDetail();
  }
  if (!appId.value) return;
  queueBusy.value = true;
  try {
    const page = await api.reports(appId.value, cursor.value, controller.signal);
    if (controller.signal.aborted) return;
    rows.value = [...new Map([...rows.value, ...page.items].map(row => [row.report_id, row])).values()];
    cursor.value = page.next_page_token;
    if (!selected.value && filtered.value.length) void openReport(filtered.value[0].report_id, false);
  } catch (error) {
    if (!controller.signal.aborted) fail(error, queueError);
  } finally {
    if (!controller.signal.aborted) queueBusy.value = false;
  }
}

function resetFilters() {
  status.value = 'ALL';
  search.value = '';
}

function changeApp() {
  resetFilters();
  void loadQueue();
}

const isNarrow = () => window.matchMedia('(max-width: 760px)').matches;

async function openReport(id, focus = true, keyboard = false) {
  const narrow = focus && isNarrow();
  if (narrow && !smallDetail.value) listScroll = window.scrollY;
  clearDetail();
  selected.value = id;
  if (focus) smallDetail.value = true;
  const controller = new AbortController();
  detailRequest = controller;
  detailBusy.value = true;
  if (narrow || keyboard) {
    await nextTick();
    if (controller.signal.aborted) return;
    if (narrow) window.scrollTo(0, 0);
    detailHeading.value?.focus({ preventScroll: true });
  }
  try {
    const result = await api.detail(appId.value, id, controller.signal);
    if (controller.signal.aborted) return;
    detail.value = result;
    note.value = result.status === 'IN_REVIEW' ? (result.resolution_note || '') : '';
    decision.value = decisions.value[0]?.[0] || '';
  } catch (error) {
    if (!controller.signal.aborted) fail(error, detailError);
  } finally {
    if (!controller.signal.aborted) detailBusy.value = false;
  }
}

async function backToQueue() {
  clearEvidence();
  smallDetail.value = false;
  await nextTick();
  const trigger = queueRegion.value?.querySelector('[aria-current="true"]');
  (trigger || queueRegion.value)?.focus({ preventScroll: true });
  window.scrollTo(0, listScroll);
}

function escapeDetail() {
  if (smallDetail.value && !menu.value && isNarrow()) void backToQueue();
}

async function readEvidence() {
  if (evidenceBusy.value || !canEvidence.value || !detail.value?.has_evidence) return;
  const controller = new AbortController();
  evidenceRequest = controller;
  evidenceBusy.value = true;
  evidenceError.value = '';
  try {
    const result = await api.evidence(appId.value, selected.value, controller.signal);
    if (!controller.signal.aborted) evidence.value = result.evidence_text;
  } catch (error) {
    if (!controller.signal.aborted) fail(error, evidenceError);
  } finally {
    if (!controller.signal.aborted) evidenceBusy.value = false;
  }
}

async function hideEvidence() {
  clearEvidence();
  await nextTick();
  evidenceButton.value?.focus();
}

async function save() {
  if (saving.value || signingOut.value || !decisions.value.some(([key]) => key === decision.value) || !note.value.trim()) return;
  const reviewSession = session.value;
  saving.value = true;
  actionError.value = '';
  try {
    const result = await api.review(appId.value, selected.value, {
      status: decision.value, resolution_note: note.value.trim(),
    }, reviewSession.csrf_token);
    if (session.value !== reviewSession) return;
    rows.value = rows.value.map(row => row.report_id === result.report_id ? { ...row, ...result } : row);
    await openReport(result.report_id, false);
    if (session.value !== reviewSession || detail.value?.report_id !== result.report_id) return;
    notice.value = demo ? '演示处理结果已保存。' : '处理结果已保存。';
    detailHeading.value?.focus();
  } catch (error) {
    fail(error, actionError);
  } finally {
    saving.value = false;
  }
}

async function signOut() {
  if (!session.value || signingOut.value || saving.value) return;
  accountError.value = '';
  signingOut.value = true;
  try {
    await api.signOut(session.value.csrf_token);
    clearSession();
    window.location.reload();
  } catch (error) {
    fail(error, accountError);
  } finally {
    signingOut.value = false;
  }
}

async function show(page) {
  const changed = page !== screen.value;
  if (changed && screen.value === 'queue') clearEvidence();
  if (changed && page === 'queue') smallDetail.value = false;
  screen.value = page;
  menu.value = false;
  const target = new URL(location.href);
  if (nodePage.value) target.searchParams.set('section', page);
  else target.searchParams.delete('section');
  history.replaceState(history.state, '', target);
  if (!nodePage.value) void initializeReports();
  await nextTick();
  if (changed) window.scrollTo(0, 0);
  pageHeading.value?.focus({ preventScroll: true });
}

function closeMenu(event) {
  if (!menu.value) return;
  event.stopPropagation();
  menu.value = false;
  menuButton.value?.focus();
}

async function toggleMenu() {
  menu.value = !menu.value;
  if (!menu.value) return;
  await nextTick();
  menuNav.value?.querySelector('[aria-current="page"]')?.focus();
}

async function initializeReports() {
  if (reportsStarted) return;
  reportsStarted = true;
  if (import.meta.env.DEV && demo) {
    const fixtures = await import('./demo.js');
    api = fixtures.createDemoApi();
    appLabels = fixtures.appLabels;
  }
  await connect();
}

onMounted(() => {
  if (!nodePage.value) void initializeReports();
});
</script>

<template>
  <div class="admin-shell" @keydown.esc="closeMenu">
    <aside class="admin-sidebar" :class="{ 'is-open': menu }">
      <a class="admin-brand" href="/" aria-label="Black Hole IM 管理后台" title="Black Hole IM 管理后台">
        <span class="admin-brand-mark" aria-hidden="true"><span></span></span>
        <strong>Black Hole IM</strong>
      </a>
      <nav id="admin-menu" ref="menuNav" class="admin-nav" aria-label="管理菜单">
        <button type="button" title="举报审核" :aria-current="screen === 'queue' ? 'page' : undefined" @click="show('queue')"><Icon name="queue" /><span>举报审核</span></button>
        <button type="button" title="权限与会话" :aria-current="screen === 'permissions' ? 'page' : undefined" @click="show('permissions')"><Icon name="shield" /><span>权限与会话</span></button>
        <button type="button" title="用户管理" :aria-current="screen === 'users' ? 'page' : undefined" @click="show('users')"><Icon name="users" /><span>用户管理</span></button>
        <button type="button" title="群组管理" :aria-current="screen === 'groups' ? 'page' : undefined" @click="show('groups')"><Icon name="groups" /><span>群组管理</span></button>
        <button type="button" title="频道管理" :aria-current="screen === 'channels' ? 'page' : undefined" @click="show('channels')"><Icon name="channel" /><span>频道管理</span></button>
        <button type="button" title="音视频通话" :aria-current="screen === 'calls' ? 'page' : undefined" @click="show('calls')"><Icon name="video" /><span>音视频通话</span></button>
        <button type="button" title="服务配置" :aria-current="screen === 'services' ? 'page' : undefined" @click="show('services')"><Icon name="settings" /><span>服务配置</span></button>
        <a href="/docs" title="接口文档" target="_blank" rel="noopener"><Icon name="book" /><span>接口文档</span><Icon class="admin-external" name="arrow" /></a>
      </nav>
      <div v-if="session && !nodePage" class="admin-identity">
        <span class="admin-avatar" aria-hidden="true">{{ demo ? '审' : session.subject_id.slice(0, 1).toUpperCase() }}</span>
        <span class="admin-identity-text"><strong>{{ demo ? '演示审核员' : session.subject_id }}</strong><small>{{ activeApp }}</small></span>
      </div>
    </aside>

    <header class="admin-topbar">
      <div class="admin-topbar-title">
        <button ref="menuButton" class="icon-button admin-menu-button" type="button" aria-label="导航菜单" aria-controls="admin-menu" :aria-expanded="menu" @click="toggleMenu"><Icon name="menu" /></button>
        <span>运营后台</span>
      </div>
      <div class="admin-top-actions">
        <span v-if="demo" class="admin-mode">演示数据</span>
        <a v-if="dev" class="admin-mode-link" :href="modeHref">{{ demo ? '返回节点后台' : '打开演示' }}<Icon name="arrow" /></a>
        <button v-if="!nodePage && session && !demo" class="button" type="button" :disabled="saving || signingOut" @click="signOut">{{ signingOut ? '正在退出…' : '退出' }}</button>
      </div>
    </header>

    <main class="admin-main" :data-review-detail="screen === 'queue' && smallDetail">
      <header class="admin-page-heading">
        <div>
          <h1 ref="pageHeading" tabindex="-1">{{ pageTitle }}</h1>
          <p v-if="screen === 'queue' && session && appId">
            已加载 <strong>{{ rows.length }}</strong> 条举报，<strong>{{ counts.PENDING }}</strong> 条待处理
          </p>
        </div>
        <div v-if="screen === 'queue' && session && readable.length" class="admin-page-actions">
          <label class="admin-app-select">
            <span>应用空间</span>
            <select v-model="appId" :disabled="saving || signingOut" @change="changeApp">
              <option v-for="grant in readable" :key="grant.app_id" :value="grant.app_id">{{ appLabels[grant.app_id] || grant.app_id }}</option>
            </select>
          </label>
          <button class="icon-button admin-refresh" type="button" aria-label="刷新队列" title="刷新队列" :disabled="queueBusy || saving || signingOut" @click="loadQueue()"><Icon name="refresh" /></button>
        </div>
      </header>

      <p v-if="accountError && !nodePage" class="inline-error admin-account-error" role="alert">{{ accountError }}</p>
      <ServiceAdminSession v-if="nodePage" v-slot="{ session: adminSession, logout, expire }" :demo="demo">
        <ServiceConfiguration v-if="screen === 'services'" :demo="demo" :session="adminSession" :logout="logout" @expired="expire" />
        <NodeManagement v-else :key="screen" :page="screen" :demo="demo" :session="adminSession" :logout="logout" @expired="expire" />
      </ServiceAdminSession>
      <section v-else-if="!session" class="panel admin-empty" aria-labelledby="connection-heading">
        <h2 id="connection-heading">运营会话</h2>
        <p v-if="connecting" role="status">正在连接审核服务…</p>
        <p v-else role="status">{{ connectionError }}</p>
        <a v-if="needsLogin" class="button primary" href="/admin/auth/login">使用运营账号登录</a>
        <button v-else class="button" type="button" :disabled="connecting" @click="connect">重新连接</button>
      </section>
      <div v-else-if="screen === 'permissions'" class="admin-permissions">
        <section class="panel admin-session" aria-labelledby="session-heading">
          <h2 id="session-heading">当前会话</h2>
          <dl class="review-metadata">
            <div><dt>运营身份</dt><dd class="identifier">{{ session.subject_id }}</dd></div>
            <div><dt>会话有效期</dt><dd>{{ session.expires_at ? stamp(session.expires_at) + '（北京时间）' : '演示会话' }}</dd></div>
          </dl>
        </section>
        <section class="panel admin-grants" aria-labelledby="permission-heading">
          <h2 id="permission-heading">应用权限</h2>
          <p v-if="!session.grants.length" class="review-placeholder">当前身份暂无应用授权。</p>
          <dl v-else class="admin-grant-list">
            <div v-for="grant in session.grants" :key="grant.app_id">
              <dt>{{ appLabels[grant.app_id] || grant.app_id }}</dt>
              <dd>
                <ul v-if="grant.permissions.length" class="admin-permission-list">
                  <li v-for="permission in grant.permissions" :key="permission">{{ permissionLabel[permission] || permission }}</li>
                </ul>
                <span v-else>暂无权限</span>
              </dd>
            </div>
          </dl>
        </section>
      </div>
      <section v-else-if="!appId" class="panel admin-empty" aria-labelledby="queue-empty-heading">
        <h2 id="queue-empty-heading">审核队列</h2>
        <p>当前账号没有可读取举报的应用授权。</p>
      </section>
      <div v-else class="review-workspace" :class="{ 'is-detail': smallDetail }">
        <section ref="queueRegion" class="review-queue panel" aria-labelledby="queue-heading" :aria-busy="queueBusy" tabindex="-1">
          <div class="review-queue-tools">
            <div class="review-queue-heading">
              <h2 id="queue-heading">审核队列</h2>
              <span v-if="isFiltered" class="review-count">{{ filtered.length }} 条匹配</span>
            </div>
            <label class="review-search">
              <Icon name="search" />
              <input v-model="search" type="search" aria-label="搜索已加载的举报" placeholder="搜索已加载的举报编号或原因">
            </label>
            <div class="review-filters" role="group" aria-label="筛选状态">
              <button type="button" :aria-pressed="status === 'ALL'" @click="status = 'ALL'">全部</button>
              <button v-for="[key, label] in statuses" :key="key" type="button" :aria-pressed="status === key" @click="status = key">{{ label }}<span>{{ counts[key] }}</span></button>
            </div>
          </div>
          <div v-if="queueError" class="review-list-state">
            <p class="inline-error" role="alert">{{ queueError }}</p>
            <button class="button" type="button" @click="loadQueue(rows.length > 0)">重试</button>
          </div>
          <p v-if="queueBusy && !rows.length" class="review-list-state" role="status">正在读取举报…</p>
          <div v-else-if="!filtered.length && !queueError" class="review-list-state">
            <p>{{ isFiltered ? '没有符合条件的已加载举报。' : '当前应用暂无举报。' }}</p>
            <button v-if="isFiltered" class="button" type="button" @click="resetFilters">清除筛选</button>
          </div>
          <ul v-else-if="filtered.length" class="review-report-list">
            <li v-for="row in filtered" :key="row.report_id">
              <button class="review-report-row" type="button" :aria-current="selected === row.report_id ? 'true' : undefined" :disabled="saving || signingOut" @click="openReport(row.report_id, true, $event.detail === 0)">
                <span class="review-row-summary">
                  <span class="identifier">{{ row.report_id }}</span>
                  <span class="status-label" :data-status="row.status">{{ statusLabel[row.status] || row.status }}</span>
                </span>
                <span class="review-row-reason">{{ row.reason || '查看举报详情' }}</span>
                <time :datetime="row.updated_at">{{ stamp(row.updated_at) }}</time>
              </button>
            </li>
          </ul>
          <footer v-if="cursor" class="review-queue-footer"><button class="button" type="button" :disabled="queueBusy || saving || signingOut" @click="loadQueue(true)">{{ queueBusy ? '加载中…' : '加载更多举报' }}</button></footer>
        </section>

        <section class="review-detail panel" aria-labelledby="detail-heading" @keydown.esc="escapeDetail">
          <button class="button review-back" type="button" @click="backToQueue"><Icon name="left" />返回队列</button>
          <header class="review-detail-heading">
            <div>
              <h2 id="detail-heading" ref="detailHeading" tabindex="-1">{{ detail ? (typeLabel[detail.target_type] || '内容') + '举报' : '举报详情' }}</h2>
              <span v-if="selected" class="identifier">{{ selected }}</span>
            </div>
            <span v-if="detail" class="status-label" :data-status="detail.status">{{ statusLabel[detail.status] || detail.status }}</span>
          </header>
          <div v-if="detailBusy" class="review-placeholder" role="status">正在读取举报详情…</div>
          <div v-else-if="detailError" class="review-placeholder">
            <p class="inline-error" role="alert">{{ detailError }}</p>
            <button class="button" type="button" @click="openReport(selected, false)">重试</button>
          </div>
          <p v-else-if="!detail" class="review-placeholder">请选择一条举报查看详情。</p>
          <template v-else>
            <dl class="review-metadata">
              <div><dt>举报对象</dt><dd class="identifier">{{ detail.target_id }}</dd></div>
              <div><dt>举报人</dt><dd class="identifier">{{ detail.reporter_id }}</dd></div>
              <div><dt>更新时间（北京）</dt><dd>{{ stamp(detail.updated_at) }}</dd></div>
            </dl>
            <section class="review-section" aria-labelledby="reason-heading">
              <h3 id="reason-heading">举报原因</h3>
              <p class="review-text">{{ detail.reason }}</p>
            </section>
            <section class="review-section review-evidence" aria-labelledby="evidence-heading">
              <div class="review-evidence-header">
                <h3 id="evidence-heading"><Icon name="lock" />提交证据</h3>
                <button v-if="detail.has_evidence && canEvidence" ref="evidenceButton" class="button" type="button" :aria-expanded="evidence !== null" aria-controls="evidence-body" :disabled="evidenceBusy || saving || signingOut" @click="evidence === null ? readEvidence() : hideEvidence()">{{ evidenceBusy ? '读取中…' : evidence === null ? '查看证据' : '隐藏证据' }}</button>
              </div>
              <div id="evidence-body">
                <pre v-if="evidence !== null" class="review-text">{{ evidence }}</pre>
                <p v-else>{{ detail.has_evidence ? (canEvidence ? '举报人已主动共享证据。' : '当前账号没有证据查看权限。') : '举报人未提交附加证据。' }}</p>
              </div>
              <p v-if="evidenceError" class="inline-error" role="alert">{{ evidenceError }}</p>
            </section>
            <form v-if="decisions.length" class="review-section review-resolution" aria-labelledby="resolution-heading" @submit.prevent="save">
              <h3 id="resolution-heading">审核处理</h3>
              <div class="review-form">
                <label>处理动作<select v-model="decision" :disabled="saving || signingOut"><option v-for="[value, text] in decisions" :key="value" :value="value">{{ text }}</option></select></label>
                <label>处理说明<textarea v-model="note" required maxlength="1000" rows="3" :disabled="saving || signingOut" placeholder="记录本次审核的依据"></textarea></label>
              </div>
              <footer><span class="review-count">{{ note.length }} / 1000</span><button class="button primary" type="submit" :disabled="saving || signingOut || !note.trim()">{{ saving ? '正在保存…' : '保存处理结果' }}</button></footer>
            </form>
            <section v-else class="review-section review-resolution" aria-labelledby="record-heading">
              <h3 id="record-heading">处理记录</h3>
              <p class="review-text">{{ detail.resolution_note || (canResolve ? '暂无处理说明。' : '当前账号没有审核处置权限。') }}</p>
            </section>
            <p v-if="notice" class="notice" role="status">{{ notice }}</p>
          </template>
          <p v-if="actionError" class="inline-error" role="alert">{{ actionError }}</p>
        </section>
      </div>
    </main>
  </div>
</template>

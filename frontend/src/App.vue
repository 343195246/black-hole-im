<script setup>
import { computed, nextTick, onMounted, ref } from 'vue';
import Icon from './Icon.vue';
import ServiceConfiguration from './ServiceConfiguration.vue';
import { describeError, liveApi } from './api.js';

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
const demo = dev && new URLSearchParams(location.search).get('mode') !== 'live';
let api = liveApi;
let appLabels = {};
let queueRequest;
let detailRequest;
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
const screen = ref(new URLSearchParams(location.search).get('section') === 'services' ? 'services' : 'queue');
const pageTitle = computed(() => ({ queue: '举报审核', permissions: '权限与会话', services: '服务配置' })[screen.value]);
const modeHref = computed(() => '?' + new URLSearchParams({
  mode: demo ? 'live' : 'demo',
  ...(screen.value === 'services' ? { section: 'services' } : {}),
}));
const smallDetail = ref(false);
const menu = ref(false);
const connecting = ref(true);
const queueBusy = ref(false);
const detailBusy = ref(false);
const evidenceBusy = ref(false);
const saving = ref(false);
const notice = ref('');
const connectionError = ref('');
const queueError = ref('');
const detailError = ref('');
const actionError = ref('');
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

function clearDetail() {
  detailRequest?.abort();
  detail.value = null;
  evidence.value = null;
  evidenceBusy.value = false;
  detailBusy.value = false;
  detailError.value = '';
  actionError.value = '';
  notice.value = '';
  note.value = '';
  decision.value = '';
}

function fail(error, target) {
  if (error.status !== 401) {
    target.value = describeError(error);
    return;
  }
  session.value = null;
  selected.value = '';
  rows.value = [];
  cursor.value = null;
  clearDetail();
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

async function openReport(id, focus = true) {
  const phone = focus && window.matchMedia('(max-width: 760px)').matches;
  if (phone && !smallDetail.value) listScroll = window.scrollY;
  clearDetail();
  selected.value = id;
  if (focus) smallDetail.value = true;
  const controller = new AbortController();
  detailRequest = controller;
  detailBusy.value = true;
  try {
    const result = await api.detail(appId.value, id, controller.signal);
    if (controller.signal.aborted) return;
    detail.value = result;
    note.value = result.status === 'IN_REVIEW' ? (result.resolution_note || '') : '';
    decision.value = decisions.value[0]?.[0] || '';
    if (phone) {
      await nextTick();
      detailHeading.value?.focus();
    }
  } catch (error) {
    if (!controller.signal.aborted) fail(error, detailError);
  } finally {
    if (!controller.signal.aborted) detailBusy.value = false;
  }
}

async function backToQueue() {
  smallDetail.value = false;
  await nextTick();
  document.querySelector('.report-row[aria-current="true"]')?.focus({ preventScroll: true });
  window.scrollTo(0, listScroll);
}

async function readEvidence() {
  evidenceBusy.value = true;
  actionError.value = '';
  const controller = detailRequest;
  try {
    const result = await api.evidence(appId.value, selected.value, controller.signal);
    if (!controller.signal.aborted) evidence.value = result.evidence_text;
  } catch (error) {
    if (!controller.signal.aborted) fail(error, actionError);
  } finally {
    if (!controller.signal.aborted) evidenceBusy.value = false;
  }
}

async function save() {
  if (!decisions.value.some(([key]) => key === decision.value) || !note.value.trim()) return;
  saving.value = true;
  actionError.value = '';
  try {
    const result = await api.review(appId.value, selected.value, {
      status: decision.value, resolution_note: note.value.trim(),
    }, session.value.csrf_token);
    rows.value = rows.value.map(row => row.report_id === result.report_id ? { ...row, ...result } : row);
    await openReport(result.report_id, smallDetail.value);
    notice.value = demo ? '演示处理结果已保存。' : '处理结果已保存。';
  } catch (error) {
    fail(error, actionError);
  } finally {
    saving.value = false;
  }
}

async function signOut() {
  actionError.value = '';
  try {
    await api.signOut(session.value.csrf_token);
    window.location.reload();
  } catch (error) {
    fail(error, actionError);
  }
}

function show(page) {
  screen.value = page;
  menu.value = false;
  const target = new URL(location.href);
  if (page === 'services') target.searchParams.set('section', 'services');
  else target.searchParams.delete('section');
  history.replaceState(history.state, '', target);
  if (page !== 'services') void initializeReports();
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
  if (screen.value !== 'services') void initializeReports();
});
</script>

<template>
  <div class="shell">
    <a class="brand" href="/" aria-label="Black Hole IM 管理后台">
      <span class="brand-mark" aria-hidden="true"><span></span></span>
      <span><strong>Black Hole IM</strong><small>管理后台</small></span>
    </a>

    <header class="topbar">
      <button class="icon-button menu-button" aria-label="导航菜单" :aria-expanded="menu" @click="menu = !menu"><Icon name="menu" /></button>
      <span class="crumb">工作台 <Icon name="chevron" /> <strong>{{ pageTitle }}</strong></span>
      <div class="top-actions">
        <span v-if="demo" class="mode"><span></span>演示数据</span>
        <a v-if="dev" class="quiet-link mode-link" :href="modeHref">{{ demo ? '查看接口模式' : '打开演示' }}<Icon name="arrow" /></a>
        <button v-if="screen !== 'services' && session && !demo" class="button" :disabled="saving" @click="signOut">退出</button>
      </div>
    </header>

    <aside class="sidebar" :class="{ open: menu }">
      <nav aria-label="管理菜单">
        <span class="nav-label">审核工作</span>
        <button :aria-current="screen === 'queue' ? 'page' : undefined" @click="show('queue')"><Icon name="queue" />举报审核</button>
        <button :aria-current="screen === 'permissions' ? 'page' : undefined" @click="show('permissions')"><Icon name="shield" />权限与会话</button>
        <button :aria-current="screen === 'services' ? 'page' : undefined" @click="show('services')"><Icon name="settings" />服务配置</button>
        <span class="nav-label tools-label">开发工具</span>
        <a href="/docs" target="_blank" rel="noopener"><Icon name="book" />接口文档<Icon class="external" name="arrow" /></a>
      </nav>
      <div v-if="session && screen !== 'services'" class="identity">
        <span class="avatar" aria-hidden="true">{{ demo ? '审' : session.subject_id.slice(0, 1).toUpperCase() }}</span>
        <span><strong>{{ demo ? '演示审核员' : session.subject_id }}</strong><small>{{ activeApp }}</small></span>
      </div>
    </aside>

    <main class="sheet">
      <header class="page-heading">
        <div>
          <h1>{{ pageTitle }}</h1>
          <p v-if="screen === 'queue' && session && appId">当前应用已加载 <strong>{{ counts.PENDING }}</strong> 条待处理举报。</p>
          <p v-else-if="screen === 'permissions' && session">查看运营身份和各应用的审核权限。</p>
        </div>
        <div v-if="screen !== 'services' && session && readable.length" class="page-actions">
          <label class="app-select"><span>应用空间</span><select v-model="appId" aria-label="应用空间" :disabled="saving" @change="status = 'ALL'; search = ''; loadQueue()">
            <option v-for="grant in readable" :key="grant.app_id" :value="grant.app_id">{{ appLabels[grant.app_id] || grant.app_id }}</option>
          </select></label>
          <button v-if="screen === 'queue'" class="icon-button refresh-button" aria-label="刷新队列" title="刷新队列" :disabled="queueBusy || saving" @click="loadQueue()"><Icon name="refresh" /></button>
        </div>
      </header>

      <ServiceConfiguration v-if="screen === 'services'" :demo="demo" />
      <section v-else-if="!session" class="panel empty" aria-labelledby="connection-heading">
        <h2 id="connection-heading">运营会话</h2>
        <p v-if="connecting" role="status">正在连接审核服务…</p>
        <p v-else role="status">{{ connectionError }}</p>
        <a v-if="needsLogin" class="button primary" href="/admin/auth/login">使用运营账号登录</a>
        <button v-else class="button" :disabled="connecting" @click="connect">重新连接</button>
      </section>
      <section v-else-if="screen === 'permissions'" class="panel permission-panel" aria-labelledby="permission-heading">
        <h2 id="permission-heading">应用权限</h2>
        <dl class="metadata"><div><dt>运营身份</dt><dd class="identifier">{{ session.subject_id }}</dd></div><div><dt>会话有效期</dt><dd>{{ session.expires_at ? stamp(session.expires_at) + '（北京时间）' : '演示会话' }}</dd></div></dl>
        <div v-if="!session.grants.length" class="empty">当前身份暂无应用授权。</div>
        <div v-for="grant in session.grants" :key="grant.app_id" class="grant">
          <strong>{{ appLabels[grant.app_id] || grant.app_id }}</strong>
          <span>{{ grant.permissions.map(permission => permissionLabel[permission] || permission).join('、') || '暂无权限' }}</span>
        </div>
      </section>
      <section v-else-if="!appId" class="panel empty" aria-labelledby="queue-empty-heading">
        <h2 id="queue-empty-heading">审核队列</h2><p>当前账号没有可读取举报的应用授权。</p>
      </section>
      <div v-else class="workspace" :class="{ 'show-detail': smallDetail }">
        <section class="queue panel" aria-labelledby="queue-heading">
          <div class="queue-heading"><h2 id="queue-heading">审核队列</h2><span>已加载 {{ rows.length }} 条</span></div>
          <div class="queue-tools">
            <label class="search"><Icon name="search" /><input v-model="search" aria-label="搜索已加载的举报" placeholder="搜索举报编号"></label>
            <div class="tabs" aria-label="筛选状态">
              <button :aria-pressed="status === 'ALL'" @click="status = 'ALL'">全部</button>
              <button v-for="[key, label] in statuses" :key="key" :aria-pressed="status === key" @click="status = key">{{ label }} <span>{{ counts[key] }}</span></button>
            </div>
          </div>
          <p v-if="queueError" class="inline-error" role="alert">{{ queueError }} <button class="text-button" @click="loadQueue()">重试</button></p>
          <p v-if="queueBusy && !rows.length" class="list-empty" role="status">正在读取举报…</p>
          <p v-else-if="!filtered.length && !queueError" class="list-empty">没有符合条件的已加载举报。</p>
          <ul v-else class="reports">
            <li v-for="row in filtered" :key="row.report_id">
              <button class="report-row" :class="{ selected: selected === row.report_id }" :aria-current="selected === row.report_id ? 'true' : undefined" :disabled="saving" @click="openReport(row.report_id)">
                <span class="row-top"><span class="identifier">{{ row.report_id }}</span><time :datetime="row.updated_at">{{ stamp(row.updated_at) }}</time></span>
                <span class="row-bottom"><span class="row-reason">{{ row.reason || '查看举报详情' }}</span><span class="status-label" :data-status="row.status">{{ statusLabel[row.status] || row.status }}</span></span>
              </button>
            </li>
          </ul>
          <footer v-if="cursor" class="queue-footer"><button class="text-button" :disabled="queueBusy" @click="loadQueue(true)">{{ queueBusy ? '加载中…' : '加载更多举报' }}</button></footer>
        </section>

        <section class="detail panel" aria-labelledby="detail-heading">
          <button class="text-button back-button" @click="backToQueue"><Icon name="left" />返回队列</button>
          <div class="detail-heading">
            <div><h2 id="detail-heading" ref="detailHeading" tabindex="-1">{{ detail ? (typeLabel[detail.target_type] || '举报') + '举报' : '举报详情' }}</h2><span v-if="selected" class="identifier detail-id">{{ selected }}</span></div>
            <span v-if="detail" class="status-label" :data-status="detail.status">{{ statusLabel[detail.status] }}</span>
          </div>
          <p v-if="detailBusy" class="inline-text" role="status">正在读取举报详情…</p>
          <p v-else-if="detailError" class="inline-error" role="alert">{{ detailError }} <button class="text-button" @click="openReport(selected, false)">重试</button></p>
          <p v-else-if="!detail" class="inline-text">选择队列中的举报查看详情。</p>
          <template v-else>
            <dl class="metadata">
              <div><dt>举报对象</dt><dd class="identifier">{{ detail.target_id }}</dd></div>
              <div><dt>举报人</dt><dd class="identifier">{{ detail.reporter_id }}</dd></div>
              <div><dt>更新时间（北京）</dt><dd>{{ stamp(detail.updated_at) }}</dd></div>
            </dl>
            <section class="detail-section" aria-label="举报原因"><h3>举报原因</h3><p class="report-reason">{{ detail.reason }}</p></section>
            <section class="detail-section evidence" aria-label="提交证据">
              <div class="evidence-heading"><Icon name="lock" /><h3>提交证据</h3></div>
              <pre v-if="evidence !== null" class="evidence-text">{{ evidence }}</pre>
              <template v-else>
                <p>{{ detail.has_evidence ? (canEvidence ? '举报人已主动共享证据。' : '当前账号没有证据查看权限。') : '举报人未提交附加证据。' }}</p>
                <button v-if="detail.has_evidence && canEvidence" class="button" :disabled="evidenceBusy" @click="readEvidence">{{ evidenceBusy ? '读取中…' : '查看证据' }}</button>
              </template>
            </section>
            <form v-if="decisions.length" class="detail-section resolution" @submit.prevent="save">
              <h3>审核处理</h3>
              <div class="decision-grid">
                <label>处理动作<select v-model="decision" :disabled="saving"><option v-for="[value, text] in decisions" :key="value" :value="value">{{ text }}</option></select></label>
                <label>处理说明<textarea v-model="note" maxlength="1000" rows="2" :disabled="saving" placeholder="记录本次审核的依据"></textarea></label>
              </div>
              <footer><span class="note-count">{{ note.length }} / 1000</span><button class="button primary" type="submit" :disabled="saving || !note.trim()">{{ saving ? '正在保存…' : '保存处理结果' }}</button></footer>
            </form>
            <section v-else class="detail-section" aria-label="处理记录"><h3>处理记录</h3><p class="report-reason">{{ detail.resolution_note || (canResolve ? '暂无处理说明。' : '当前账号没有审核处置权限。') }}</p></section>
            <p v-if="notice" class="notice" role="status">{{ notice }}</p>
          </template>
          <p v-if="actionError" class="inline-error" role="alert">{{ actionError }}</p>
        </section>
      </div>
    </main>
  </div>
</template>

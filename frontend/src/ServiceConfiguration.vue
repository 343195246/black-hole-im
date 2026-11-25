<script setup>
import { computed, onMounted, ref } from 'vue';
import { serviceConfigApi as api } from './api.js';

const { demo } = defineProps({ demo: Boolean });
const services = {
  sms: {
    title: '短信', provider: 'Twilio', credential: '账号令牌', recipient: '测试手机号',
    fields: [
      ['account_sid', '账户 SID'], ['sender', '发件号码', 'tel'],
      ['template', '短信模板', 'textarea'],
    ],
    defaults: { template: 'Black Hole IM 验证码为 {code}' },
  },
  smtp: {
    title: '恢复邮件', provider: 'SMTP', credential: 'SMTP 密码', recipient: '测试邮箱',
    fields: [
      ['host', 'SMTP 主机'], ['port', '端口', 'port'], ['security', '加密方式', 'security'],
      ['sender', '发件邮箱', 'email'], ['username', 'SMTP 用户名'],
    ],
    defaults: { port: '587', security: 'starttls' },
  },
  minio: {
    title: '附件存储', provider: 'MinIO', credential: '访问密钥',
    fields: [
      ['endpoint', '服务地址', 'url'], ['bucket', '存储桶'],
      ['region', '区域'], ['access_key_id', '访问密钥 ID'],
    ],
    defaults: { region: 'us-east-1' },
  },
  apns: {
    title: 'iOS APNs', provider: 'Apple Push Notification service',
    credential: 'APNs 私钥文件', recipient: '测试设备令牌', file: '.p8', maxBytes: 4096,
    fields: [
      ['team_id', 'Team ID'], ['key_id', 'Key ID'],
      ['bundle_id', 'Bundle ID'], ['environment', 'APNs 环境', 'environment'],
    ],
    defaults: { environment: 'sandbox' },
  },
  fcm: {
    title: 'Android FCM', provider: 'Firebase Cloud Messaging',
    credential: '服务账号 JSON 密钥', recipient: '测试设备令牌', file: '.json', maxBytes: 16384,
    fields: [['project_id', 'Firebase 目标项目 ID']],
    defaults: {},
  },
};
const kinds = Object.keys(services);
const pushKinds = ['apns', 'fcm'];
const sections = ['sms', 'smtp', 'minio', 'push'];
const kind = ref('sms');
const lastPush = ref('apns');
const rows = ref(kinds.map(kind => ({ kind, active: null, draft: null })));
const selected = computed(() => rows.value.find(row => row.kind === kind.value));
const current = computed(() => selected.value?.draft || selected.value?.active);
const service = computed(() => services[kind.value]);
const isPush = computed(() => pushKinds.includes(kind.value));
const section = computed(() => isPush.value ? 'push' : kind.value);
const values = ref({});
const credential = ref('');
const recipient = ref('');
const username = ref('');
const password = ref('');
const session = ref(demo ? { subject_id: '演示管理员' } : null);
const busy = ref('');
const notice = ref('');
const error = ref('');
const ready = ref(demo);
const loggedOut = ref(false);
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

function savedValues() {
  return Object.fromEntries(service.value.fields.map(([name]) => [name,
    current.value?.settings[name] ?? service.value.defaults[name] ?? '',
  ]));
}

const changed = computed(() => Boolean(credential.value) || service.value.fields.some(([name]) =>
  values.value[name]?.trim() !== savedValues()[name]));

const canTest = computed(() => Boolean(selected.value?.draft?.credential_set) && !changed.value);
const canEnable = computed(() => canTest.value && selected.value.draft.test_passed === true);

function stateLabel(row) {
  if (row.draft?.test_passed === false) return '测试未通过';
  if (row.draft?.test_passed) return '待启用';
  if (row.draft) return '待测试';
  return row.active ? '已启用' : '未配置';
}

function sectionState(id) {
  if (id !== 'push') return stateLabel(rows.value.find(row => row.kind === id));
  const lanes = rows.value.filter(row => pushKinds.includes(row.kind));
  const active = lanes.filter(row => row.active).length;
  if (active === 2) return '双端已启用';
  if (active === 1) return '单端已启用';
  return lanes.some(row => row.draft) ? '有待处理草稿' : '未配置';
}

function resetForm() {
  values.value = savedValues();
  credential.value = recipient.value = '';
}

function select(next) {
  kind.value = next === 'push' ? lastPush.value : next;
  if (isPush.value) lastPush.value = kind.value;
  error.value = notice.value = '';
  resetForm();
}

function importCredential(event) {
  const input = event.currentTarget;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  void run('credential', async () => {
    credential.value = '';
    if (!file.size || file.size > service.value.maxBytes) {
      error.value = '凭证文件为空或过大，请选择原始密钥文件。';
      return;
    }
    credential.value = (await file.text()).trim();
    if (!credential.value) error.value = '凭证文件为空。';
  });
}

function reportError(cause, signingIn = false) {
  if (cause.status === 401) {
    session.value = null;
    loggedOut.value = !signingIn;
    resetForm();
    error.value = signingIn ? '账号或密码不正确。' : '';
  } else if (cause.code === 'SERVICE_ADMIN_UNAVAILABLE') {
    error.value = '服务配置后台尚未设置管理员账号或配置密钥。';
  } else if (cause.code === 'TEST_DESTINATION_UNAVAILABLE') {
    error.value = '此测试地址未列入服务器允许的目标。';
  } else if (cause.code === 'CONFIG_TEST_REQUIRED') {
    error.value = '请先测试当前草稿。';
  } else if (cause.code === 'CONFIG_CREDENTIAL_UNAVAILABLE') {
    error.value = '已保存的凭证无法读取，请重新填写。';
  } else if (cause.status === 409) {
    error.value = '配置已在其他页面更新，请刷新后重试。';
  } else if (cause.status === 400) {
    error.value = '请检查配置字段、凭证和测试收件人。';
  } else if (cause.status === 429) {
    error.value = '操作过于频繁，请稍后重试。';
  } else {
    error.value = '操作失败，请稍后重试。';
  }
}

async function run(action, work) {
  if (busy.value) return;
  busy.value = action;
  notice.value = error.value = '';
  try { await work(); }
  catch (cause) { reportError(cause, action === 'login'); }
  finally { busy.value = ''; }
}

async function reload() {
  const currentRows = await api.list();
  rows.value = kinds.map(kind => currentRows.find(row => row.kind === kind) ?? {
    kind, active: null, draft: null, missing: true,
  });
  resetForm();
}

async function connect() {
  await run('connect', async () => {
    session.value = await api.session();
    await reload();
  });
  ready.value = true;
}

async function signIn() {
  await run('login', async () => {
    session.value = await api.login({ username: username.value.trim(), password: password.value });
    loggedOut.value = false;
    await reload();
  });
  password.value = '';
}

async function signOut() {
  await run('logout', async () => {
    await api.logout(session.value.csrf_token);
    session.value = null;
    loggedOut.value = true;
    resetForm();
  });
}

function save() {
  void run('save', async () => {
    const body = { revision: current.value?.revision ?? 0, settings: values.value, credential: credential.value };
    const saved = demo ? {
      revision: body.revision + 1, settings: { ...body.settings }, saved_at: new Date().toISOString(),
      credential_set: Boolean(body.credential || current.value?.credential_set),
    } : await api.save(kind.value, body, session.value.csrf_token);
    selected.value.draft = saved;
    resetForm();
    notice.value = '草稿已保存。';
  });
}

function testDraft() {
  const body = { revision: selected.value.draft.revision, recipient: recipient.value.trim() };
  void run('test', async () => {
    if (isPush.value) recipient.value = '';
    const result = demo ? { ...selected.value.draft, tested_at: new Date().toISOString(), test_passed: true }
      : await api.test(kind.value, body, session.value.csrf_token);
    selected.value.draft = result;
    if (!result.test_passed) {
      error.value = isPush.value
        ? '推送测试未通过。请核对设备令牌、密钥及项目或环境。'
        : '连接测试未通过。请核对地址、权限和凭证。';
    } else if (demo) {
      notice.value = '演示测试通过。';
    } else {
      notice.value = isPush.value ? '供应商已接受测试推送，请在设备上确认。' : '连接测试通过。';
    }
  });
}

function enable() {
  const body = { revision: selected.value.draft.revision };
  void run('enable', async () => {
    const enabled = demo ? { ...selected.value.draft, enabled_at: new Date().toISOString() }
      : await api.enable(kind.value, body, session.value.csrf_token);
    selected.value.active = enabled;
    selected.value.draft = null;
    resetForm();
    notice.value = '配置版本已启用。';
  });
}

onMounted(() => {
  resetForm();
  if (!demo) void connect();
});
</script>

<template>
  <section v-if="!ready" class="panel empty" role="status">正在连接服务配置后台…</section>
  <section v-else-if="!session" class="panel service-login" aria-labelledby="service-login-heading">
    <h2 id="service-login-heading">配置管理员登录</h2>
    <p v-if="loggedOut" class="service-muted">请登录后管理服务配置。</p>
    <form @submit.prevent="signIn">
      <label>管理员账号<input v-model="username" name="username" autocomplete="username" required maxlength="128"></label>
      <label>密码<input v-model="password" name="password" type="password" autocomplete="current-password" required maxlength="72"></label>
      <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
      <button class="button primary" :disabled="!!busy">{{ busy ? '正在登录…' : '登录' }}</button>
    </form>
  </section>
  <section v-else aria-label="服务配置">
    <div class="service-toolbar">
      <p class="service-muted">{{ demo ? '演示数据保存在当前页面。' : '启用的版本用于部署配置。联调服务继续使用本机夹具。' }}</p>
      <div v-if="!demo" class="service-toolbar-actions">
        <button class="button" type="button" :disabled="!!busy" @click="run('reload', reload)">刷新</button>
        <button class="button" type="button" :disabled="!!busy" @click="signOut">退出配置后台</button>
      </div>
    </div>
    <div class="service-layout">
      <div class="panel service-list" aria-label="连接服务">
        <button v-for="id in sections" :key="id" type="button" :disabled="!!busy" :aria-pressed="id === section" @click="select(id)">
          <span><strong>{{ id === 'push' ? '消息推送' : services[id].title }}</strong><small>{{ id === 'push' ? 'APNs / FCM' : services[id].provider }}</small></span>
          <span class="service-state" :data-active="sectionState(id).endsWith('已启用')">{{ sectionState(id) }}</span>
        </button>
      </div>
      <section class="panel service-editor" aria-labelledby="service-editor-heading">
        <header class="service-editor-head">
          <div><h2 id="service-editor-heading">{{ isPush ? '消息推送' : service.title }}</h2><p class="service-muted">{{ service.provider }}</p></div>
          <span class="service-state" :data-active="stateLabel(selected) === '已启用'">{{ stateLabel(selected) }}</span>
        </header>
        <div v-if="isPush" class="service-provider-options" role="group" aria-label="推送渠道">
          <button v-for="provider in pushKinds" :key="provider" class="button" type="button" :disabled="!!busy"
            :aria-pressed="provider === kind" @click="select(provider)">
            {{ services[provider].title }} <small>{{ stateLabel(rows.find(row => row.kind === provider)) }}</small>
          </button>
        </div>
        <p v-if="selected.missing" class="service-result service-muted">请更新后端后再配置此渠道。</p>
        <template v-else>
          <dl class="service-versions">
            <div><dt>已启用版本</dt><dd>{{ selected.active ? 'v' + selected.active.revision : '—' }}</dd></div>
            <div><dt>草稿版本</dt><dd>{{ selected.draft ? 'v' + selected.draft.revision : '—' }}</dd></div>
            <div><dt>最近测试</dt><dd>{{ current?.tested_at ? date.format(new Date(current.tested_at)) : '—' }}</dd></div>
          </dl>
          <form class="service-settings" @submit.prevent="save">
            <label v-for="[name, label, type] in service.fields" :key="name" :class="{ 'service-full': type === 'textarea' }">
              <span>{{ label }}</span>
              <select v-if="type === 'security'" v-model="values[name]" :disabled="!!busy">
                <option value="starttls">STARTTLS</option><option value="tls">TLS</option>
              </select>
              <select v-else-if="type === 'environment'" v-model="values[name]" :disabled="!!busy">
                <option value="sandbox">沙盒</option><option value="production">生产</option>
              </select>
              <textarea v-else-if="type === 'textarea'" v-model="values[name]" rows="2" maxlength="512" :disabled="!!busy"></textarea>
              <input v-else v-model="values[name]" :type="type === 'port' ? 'text' : (type || 'text')" :inputmode="type === 'port' ? 'numeric' : undefined" maxlength="512" :disabled="!!busy">
              <small v-if="name === 'template'">用 <code>{code}</code> 表示验证码位置。</small>
            </label>
            <label :key="kind" class="service-full">
              <span>{{ service.credential }}</span>
              <input v-if="service.file" type="file" :accept="service.file" :disabled="!!busy" @change="importCredential">
              <input v-else v-model="credential" type="password" autocomplete="new-password" maxlength="4096" :disabled="!!busy"
                :placeholder="current?.credential_set ? '已设置，留空沿用' : '填写访问凭证'">
              <small v-if="service.file">{{ credential ? '已选择凭证文件，保存草稿后生效。'
                : current?.credential_set ? '已设置凭证，选择新文件可替换。' : '请选择 ' + service.file + ' 密钥文件。' }}</small>
            </label>
            <div class="service-form-actions"><button class="button primary" :disabled="!!busy || !changed">{{ busy === 'save' ? '保存中…' : '保存草稿' }}</button></div>
          </form>
          <form class="service-test" @submit.prevent="testDraft">
            <label v-if="service.recipient"><span>{{ service.recipient }}</span>
              <input v-model="recipient" :type="isPush ? 'password' : kind === 'sms' ? 'tel' : 'email'"
                autocomplete="off" required :disabled="!!busy" :placeholder="isPush ? '填写当前渠道的设备令牌' : kind === 'sms' ? '+8613800000000' : 'team@example.org'">
            </label>
            <div v-else class="service-muted">通过版本化桶写入并清理测试对象。</div>
            <div class="service-form-actions">
              <button class="button" :disabled="!!busy || !canTest">{{ busy === 'test' ? '测试中…' : isPush ? '发送测试推送' : '测试连接' }}</button>
              <button class="button" type="button" :disabled="!!busy || !canEnable" @click="enable">{{ busy === 'enable' ? '启用中…' : '启用版本' }}</button>
            </div>
          </form>
          <p v-if="notice" class="service-result" role="status">{{ notice }}</p>
          <p v-if="error" class="service-result inline-error" role="alert">{{ error }}</p>
        </template>
      </section>
    </div>
  </section>
</template>

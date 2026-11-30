<script setup>
import { computed, onMounted, ref } from 'vue';
import { serviceConfigApi as api } from './api.js';
import Icon from './Icon.vue';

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
const feedbackSteps = { save: 'draft', credential: 'draft', test: 'test', enable: 'enable' };
const kind = ref('sms');
const lastPush = ref('apns');
const emptyRows = () => kinds.map(kind => ({ kind, active: null, draft: null }));
const rows = ref(emptyRows());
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
const feedbackStep = ref('');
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
const feedback = computed(() => ({
  text: error.value || notice.value,
  tone: error.value ? 'error' : 'active',
  role: error.value ? 'alert' : 'status',
}));
const testHint = computed(() => {
  if (changed.value || !selected.value?.draft) return '保存草稿后可测试连接。';
  if (!selected.value.draft.credential_set) return '填写凭证并保存草稿后可测试。';
  return '';
});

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

function stateTone(label) {
  if (label.endsWith('已启用')) return 'active';
  if (label === '测试未通过') return 'error';
  return label === '未配置' ? 'empty' : 'draft';
}

function resetForm() {
  values.value = savedValues();
  credential.value = recipient.value = '';
}

function clearSession() {
  session.value = null;
  rows.value = emptyRows();
  resetForm();
}

function select(next) {
  const nextKind = next === 'push' ? lastPush.value : next;
  if (nextKind === kind.value) return;
  kind.value = nextKind;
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
    clearSession();
    loggedOut.value = !signingIn;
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
  feedbackStep.value = feedbackSteps[action] ?? '';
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
    clearSession();
    loggedOut.value = true;
  });
}

function save() {
  if (!changed.value) return;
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
  if (!canTest.value) return;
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
  if (!canEnable.value) return;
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
  <section v-if="!ready" class="configuration-connect" role="status">正在连接服务配置后台…</section>
  <section v-else-if="!session" class="configuration-login" aria-labelledby="service-login-heading">
    <header>
      <Icon name="lock" />
      <h2 id="service-login-heading">配置管理员登录</h2>
      <p>{{ loggedOut ? '会话已结束，请重新登录。' : '使用配置管理员账号登录。' }}</p>
    </header>
    <form class="configuration-fields" @submit.prevent="signIn">
      <label>管理员账号<input v-model="username" name="username" autocomplete="username" required maxlength="128" :disabled="!!busy"></label>
      <label>密码<input v-model="password" name="password" type="password" autocomplete="current-password" required maxlength="72" :disabled="!!busy"></label>
      <p v-if="error" class="configuration-feedback" data-tone="error" role="alert">{{ error }}</p>
      <button class="button primary" type="submit" :disabled="!!busy">{{ busy ? '正在登录…' : '登录' }}</button>
    </form>
  </section>
  <section v-else class="configuration" aria-label="服务配置">
    <header class="configuration-toolbar">
      <p>{{ demo ? '演示配置仅保存在当前页面。' : '启用的版本用于部署配置。联调服务继续使用本机夹具。' }}</p>
      <div v-if="!demo" class="configuration-actions">
        <button class="button" type="button" :disabled="!!busy" @click="run('reload', reload)">
          <Icon name="refresh" />{{ busy === 'reload' ? '正在刷新…' : '刷新配置' }}
        </button>
        <button class="button" type="button" :disabled="!!busy" @click="signOut">{{ busy === 'logout' ? '正在退出…' : '退出配置后台' }}</button>
      </div>
    </header>

    <div class="configuration-workspace">
      <section class="configuration-catalog" aria-labelledby="service-catalog-heading">
        <h2 id="service-catalog-heading">连接服务</h2>
        <div class="configuration-services" role="group" aria-labelledby="service-catalog-heading">
          <button v-for="id in sections" :key="id" type="button" :disabled="!!busy"
            :aria-pressed="id === section" aria-controls="service-editor" @click="select(id)">
            <span class="configuration-service-name">
              <strong>{{ id === 'push' ? '消息推送' : services[id].title }}</strong>
              <small>{{ id === 'push' ? 'APNs / FCM' : services[id].provider }}</small>
            </span>
            <span class="configuration-state" :data-tone="stateTone(sectionState(id))">{{ sectionState(id) }}</span>
          </button>
        </div>
      </section>

      <section id="service-editor" class="configuration-editor" aria-labelledby="service-editor-heading" :aria-busy="!!busy">
        <header class="configuration-editor-head">
          <div>
            <h2 id="service-editor-heading">{{ isPush ? '消息推送' : service.title }}</h2>
            <p>{{ service.provider }}</p>
          </div>
          <span class="configuration-state" :data-tone="stateTone(stateLabel(selected))">{{ stateLabel(selected) }}</span>
        </header>
        <div v-if="isPush" class="configuration-providers" role="group" aria-label="推送渠道">
          <button v-for="provider in pushKinds" :key="provider" type="button" :disabled="!!busy"
            :aria-pressed="provider === kind" @click="select(provider)">
            <strong>{{ services[provider].title }}</strong>
            <small>{{ stateLabel(rows.find(row => row.kind === provider)) }}</small>
          </button>
        </div>
        <p v-if="selected.missing" class="configuration-unavailable">请更新后端后再配置此渠道。</p>
        <template v-else>
          <dl class="configuration-versions">
            <div><dt>已启用版本</dt><dd>{{ selected.active ? 'v' + selected.active.revision : '未启用' }}</dd></div>
            <div><dt>草稿版本</dt><dd>{{ selected.draft ? 'v' + selected.draft.revision : '无草稿' }}</dd></div>
            <div>
              <dt>当前版本的测试时间</dt>
              <dd><time v-if="current?.tested_at" :datetime="current.tested_at">{{ date.format(new Date(current.tested_at)) }}</time><span v-else>未测试</span></dd>
            </div>
          </dl>

          <ol class="configuration-steps" role="list">
            <li class="configuration-step">
              <h3 id="service-draft-heading">配置草稿</h3>
              <form aria-labelledby="service-draft-heading" @submit.prevent="save">
                <div class="configuration-fields configuration-field-grid">
                  <label v-for="[name, label, type] in service.fields" :key="name" :class="{ 'configuration-full': type === 'textarea' }">
                    <span :id="type === 'textarea' ? 'service-template-label' : undefined">{{ label }}</span>
                    <select v-if="type === 'security'" v-model="values[name]" :disabled="!!busy">
                      <option value="starttls">STARTTLS</option><option value="tls">TLS</option>
                    </select>
                    <select v-else-if="type === 'environment'" v-model="values[name]" :disabled="!!busy">
                      <option value="sandbox">沙盒</option><option value="production">生产</option>
                    </select>
                    <textarea v-else-if="type === 'textarea'" v-model="values[name]" rows="2" maxlength="512" :disabled="!!busy"
                      aria-labelledby="service-template-label" aria-describedby="service-template-hint"></textarea>
                    <input v-else v-model="values[name]" :type="type === 'port' ? 'text' : (type || 'text')"
                      :inputmode="type === 'port' ? 'numeric' : undefined" maxlength="512" :disabled="!!busy">
                    <small v-if="name === 'template'" id="service-template-hint">用 <code>{code}</code> 表示验证码位置。</small>
                  </label>
                  <label :key="kind" class="configuration-full">
                    <span id="service-credential-label">{{ service.credential }}</span>
                    <input v-if="service.file" type="file" :accept="service.file" :disabled="!!busy"
                      aria-labelledby="service-credential-label" aria-describedby="service-credential-hint" @change="importCredential">
                    <input v-else v-model="credential" type="password" autocomplete="new-password" maxlength="4096" :disabled="!!busy"
                      aria-labelledby="service-credential-label" :aria-describedby="current?.credential_set ? 'service-credential-hint' : undefined">
                    <small v-if="service.file" id="service-credential-hint">{{ credential ? '已选择凭证文件，保存草稿后生效。'
                      : current?.credential_set ? '已设置凭证，选择新文件可替换。' : '请选择 ' + service.file + ' 密钥文件。' }}</small>
                    <small v-else-if="current?.credential_set" id="service-credential-hint">已设置凭证，留空沿用。</small>
                  </label>
                </div>
                <button class="button" :class="{ primary: changed }" type="submit" :disabled="!!busy || !changed">
                  {{ busy === 'save' ? '保存中…' : '保存草稿' }}
                </button>
                <p v-if="feedback.text && feedbackStep === 'draft'" class="configuration-feedback" :data-tone="feedback.tone" :role="feedback.role">{{ feedback.text }}</p>
              </form>
            </li>
            <li class="configuration-step">
              <h3 id="service-test-heading">验证连接</h3>
              <p v-if="testHint" class="configuration-hint">{{ testHint }}</p>
              <form class="configuration-test" aria-labelledby="service-test-heading" @submit.prevent="testDraft">
                <label v-if="service.recipient" class="configuration-field">
                  <span>{{ service.recipient }}</span>
                  <input v-model="recipient" :type="isPush ? 'password' : kind === 'sms' ? 'tel' : 'email'"
                    autocomplete="off" required :disabled="!!busy"
                    :placeholder="isPush ? '填写当前渠道的设备令牌' : kind === 'sms' ? '+8613800000000' : 'team@example.org'">
                </label>
                <p v-else class="configuration-hint">通过版本化桶写入并清理测试对象。</p>
                <button class="button" :class="{ primary: canTest && !canEnable }" type="submit" :disabled="!!busy || !canTest">
                  {{ busy === 'test' ? '测试中…' : isPush ? '发送测试推送' : '测试连接' }}
                </button>
              </form>
              <p v-if="feedback.text && feedbackStep === 'test'" class="configuration-feedback" :data-tone="feedback.tone" :role="feedback.role">{{ feedback.text }}</p>
            </li>
            <li class="configuration-step">
              <h3>启用版本</h3>
              <div class="configuration-release">
                <p class="configuration-hint">
                  {{ canEnable ? '草稿 v' + selected.draft.revision + ' 已通过测试，可以启用。' : '当前草稿通过测试后可启用。' }}
                </p>
                <button class="button" :class="{ primary: canEnable }" type="button" :disabled="!!busy || !canEnable" @click="enable">
                  {{ busy === 'enable' ? '启用中…' : '启用版本' }}
                </button>
              </div>
              <p v-if="feedback.text && feedbackStep === 'enable'" class="configuration-feedback" :data-tone="feedback.tone" :role="feedback.role">{{ feedback.text }}</p>
            </li>
          </ol>
        </template>
        <div v-if="feedback.text && !feedbackStep" class="configuration-results">
          <p class="configuration-feedback" :data-tone="feedback.tone" :role="feedback.role">{{ feedback.text }}</p>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
.configuration-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px 20px;
  flex-wrap: wrap;
  margin-bottom: 18px;
  color: var(--muted);
}

.configuration-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.configuration-workspace {
  display: grid;
  grid-template-columns: minmax(208px, 240px) minmax(0, 1fr);
  gap: 18px;
  align-items: start;
}

.configuration-catalog {
  padding: 13px 10px 10px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--raised);
}

.configuration-catalog h2 {
  padding: 0 8px;
  margin-bottom: 9px;
  font-size: 14px;
  font-weight: 600;
}

.configuration-services {
  display: grid;
  gap: 4px;
}

.configuration-services button {
  display: flex;
  justify-content: space-between;
  align-items: center;
  min-height: 56px;
  gap: 8px;
  padding: 7px 8px;
  text-align: start;
}

.configuration-services button,
.configuration-providers button {
  min-width: 0;
  border: 1px solid transparent;
  border-radius: var(--radius);
  background: transparent;
}

.configuration-services button:hover:not(:disabled),
.configuration-providers button:hover:not(:disabled) {
  background: var(--raised);
}

.configuration-services button[aria-pressed='true'],
.configuration-providers button[aria-pressed='true'] {
  border-color: var(--teal);
  background: var(--selected);
}

.configuration-service-name {
  display: grid;
  gap: 1px;
}

.configuration-service-name small,
.configuration-providers small,
.configuration-versions dt,
.configuration-hint {
  color: var(--muted);
}

.configuration-state {
  align-self: center;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--raised);
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.configuration-state[data-tone='active'],
.configuration-feedback[data-tone='active'] {
  background: #e5f3ec;
  color: #245b46;
}

.configuration-state[data-tone='draft'] {
  background: #fcf0d6;
  color: #714d0b;
}

.configuration-state[data-tone='error'],
.configuration-feedback[data-tone='error'] {
  background: #fbecea;
  color: #942f28;
}

.configuration-editor,
.configuration-login,
.configuration-connect {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
}

.configuration-editor-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 20px 22px;
}

.configuration-editor-head h2,
.configuration-login h2 {
  font-size: 20px;
  font-weight: 600;
  line-height: 1.25;
}

.configuration-editor-head p,
.configuration-login p {
  margin-top: 4px;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.configuration-providers {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 0 22px 14px;
}

.configuration-providers button {
  display: grid;
  gap: 2px;
  min-height: 44px;
  padding: 5px 12px;
  border-color: var(--border);
  text-align: start;
}

.configuration-versions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr)) minmax(0, 1.35fr);
  gap: 10px;
  padding: 12px 22px;
  border-block: 1px solid var(--rule);
  background: var(--raised);
}

.configuration-versions dt { font-size: 12px; }
.configuration-versions dd { margin-top: 3px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }

.configuration-steps {
  margin: 0;
  padding: 0 22px 4px;
  list-style: none;
  counter-reset: configuration-step;
}

.configuration-step {
  position: relative;
  padding: 16px 0 16px 34px;
  counter-increment: configuration-step;
}

.configuration-step + .configuration-step { border-top: 1px solid var(--rule); }

.configuration-step::before {
  content: counter(configuration-step);
  position: absolute;
  inset: 16px auto auto 0;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--raised);
  color: var(--muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}

.configuration-step h3 {
  margin-bottom: 10px;
  font-size: 15px;
  font-weight: 600;
  line-height: 24px;
}

.configuration-fields {
  display: grid;
  gap: 12px;
}

.configuration-field-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  margin-bottom: 12px;
}

.configuration-fields label,
.configuration-field {
  display: grid;
  align-content: start;
  gap: 5px;
  min-width: 0;
}

.configuration-fields small { color: var(--muted); font-size: 12px; }
.configuration-full { grid-column: 1 / -1; }

.configuration-fields input,
.configuration-fields textarea,
.configuration-fields select,
.configuration-field input {
  min-width: 0;
  width: 100%;
  min-height: 38px;
  padding: 7px 9px;
  border: 1px solid var(--control);
  border-radius: var(--radius);
  background: var(--surface);
}

.configuration-fields input:disabled,
.configuration-fields textarea:disabled,
.configuration-fields select:disabled,
.configuration-field input:disabled {
  background: var(--raised);
}

.configuration-fields input[type='file'] {
  font-size: 13px;
}

.configuration-test,
.configuration-release {
  display: flex;
  align-items: end;
  flex-wrap: wrap;
  gap: 10px 14px;
}

.configuration-release { justify-content: space-between; }
.configuration-step .configuration-feedback { margin-top: 10px; }
.configuration-test .configuration-field { flex: 1 1 210px; max-width: 320px; }
.configuration-step > .configuration-hint { margin-bottom: 10px; }
.configuration-hint { overflow-wrap: anywhere; }
.configuration-results { padding: 0 22px 16px; }
.configuration-feedback { padding: 9px 11px; border-radius: var(--radius); }
.configuration-unavailable { margin: 0; padding: 0 22px 20px; color: var(--muted); }

.configuration-login,
.configuration-connect {
  max-width: 440px;
  padding: 20px;
}

.configuration-login header { margin-bottom: 16px; }
.configuration-login header svg { margin-bottom: 8px; color: var(--teal); }
.configuration-login .button { justify-self: start; }

@media (max-width: 900px) {
  .configuration-workspace { grid-template-columns: minmax(0, 1fr); gap: 14px; }
  .configuration-services { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .configuration-services button { align-items: flex-start; flex-direction: column; gap: 4px; }
  .configuration-services .configuration-state { align-self: flex-start; }
}

@media (max-width: 540px) {
  .configuration-services { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .configuration-catalog { padding: 10px 8px 8px; }
  .configuration-editor-head, .configuration-versions { padding-inline: 14px; }
  .configuration-providers, .configuration-unavailable, .configuration-results, .configuration-steps { padding-inline: 14px; }
  .configuration .button, .configuration-login .button { min-height: 44px; }
  .configuration-step { padding-left: 29px; }
  .configuration-step::before { width: 21px; height: 21px; }
  .configuration-field-grid { grid-template-columns: minmax(0, 1fr); }
  .configuration-fields input, .configuration-fields select, .configuration-fields textarea, .configuration-field input { min-height: 44px; }
}
</style>

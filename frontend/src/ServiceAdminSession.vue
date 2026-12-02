<script setup>
import { onMounted, ref } from 'vue';
import { serviceConfigApi as api } from './api.js';
import Icon from './Icon.vue';

const { demo } = defineProps({ demo: Boolean });
const session = ref(demo ? { subject_id: '演示管理员' } : null);
const ready = ref(demo);
const busy = ref(false);
const ended = ref(false);
const error = ref('');
const username = ref('');
const password = ref('');

function expire() {
  session.value = null;
  password.value = error.value = '';
  ended.value = true;
}

async function authenticate(login) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    session.value = login ? await api.login({ username: username.value.trim(), password: password.value }) : await api.session();
    ended.value = false;
  } catch (cause) {
    if (cause.status === 401) error.value = login ? '账号或密码不正确。' : '';
    else if (cause.code === 'SERVICE_ADMIN_UNAVAILABLE') error.value = '此节点尚未配置管理员账号或配置密钥。';
    else if (cause.status === 429) error.value = '尝试次数过多，请稍后重试。';
    else error.value = '无法连接配置管理服务，请检查节点地址并重试。';
  } finally {
    password.value = '';
    busy.value = false;
    ready.value = true;
  }
}

async function logout() {
  await api.logout(session.value.csrf_token);
  expire();
}

onMounted(() => { if (!demo) void authenticate(false); });
</script>

<template>
  <p v-if="!ready" class="panel login-panel" role="status">正在连接本节点的管理后台…</p>
  <section v-else-if="!session" class="panel login-panel" aria-labelledby="service-login-heading">
    <Icon name="lock" />
    <h2 id="service-login-heading">配置管理员登录</h2>
    <p>{{ ended ? '会话已结束，请重新登录。' : '使用本节点部署时设置的管理员账号登录。' }}</p>
    <form @submit.prevent="authenticate(true)">
      <label>管理员账号<input v-model="username" name="username" autocomplete="username" required maxlength="128" :disabled="busy"></label>
      <label>密码<input v-model="password" name="password" type="password" autocomplete="current-password" required maxlength="72" :disabled="busy"></label>
      <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
      <button class="button primary" type="submit" :disabled="busy">{{ busy ? '正在登录…' : '登录' }}</button>
    </form>
  </section>
  <slot v-else :session="session" :logout="logout" :expire="expire" />
</template>

<style scoped>
.login-panel { max-width: 440px; padding: 20px; background: var(--surface); }
.login-panel > svg { color: var(--teal); margin-bottom: 8px; }
.login-panel h2 { font-size: 20px; }
.login-panel > p { margin-top: 4px; color: var(--muted); }
.login-panel form, .login-panel label { display: grid; gap: 6px; }
.login-panel form { gap: 12px; margin-top: 16px; }
.login-panel input { min-width: 0; min-height: 38px; padding: 7px 9px; border: 1px solid var(--control); border-radius: var(--radius); }
.login-panel .button { justify-self: start; }
@media (max-width: 760px) { .login-panel input { min-height: 44px; } }
</style>

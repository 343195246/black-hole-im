<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

const { channel, searchUsers, saving, error } = defineProps({
  channel: Object, searchUsers: Function, saving: Boolean, error: String,
});
const emit = defineEmits(['save', 'cancel', 'expired']);
const dialog = ref(null);
const initial = {
  name: channel?.name ?? '', description: channel?.description ?? '', public_name: channel?.public_name ?? '',
  join_approval: channel?.join_approval ?? false, publishing_paused: channel?.publishing_paused ?? false,
};
const draft = ref({ ...initial });
const ownerQuery = ref('');
const candidates = ref([]);
const ownerId = ref('');
const nextCursor = ref(null);
const searched = ref(false);
const finding = ref(false);
const lookupError = ref('');
const controller = new AbortController();
const changes = computed(() => {
  const values = { ...draft.value, name: draft.value.name.trim(), public_name: draft.value.public_name.trim().toLowerCase() };
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== initial[key]));
});
const canSave = computed(() => draft.value.name.trim() && !finding.value && !saving &&
  (channel ? Object.keys(changes.value).length > 0 : ownerId.value));

function resetOwners() {
  candidates.value = [];
  ownerId.value = '';
  nextCursor.value = null;
  searched.value = false;
  lookupError.value = '';
}

async function findOwners(more = false) {
  if (finding.value || saving) return;
  if (!more) resetOwners();
  finding.value = true;
  lookupError.value = '';
  try {
    const result = await searchUsers(ownerQuery.value.trim(), more ? nextCursor.value : null, controller.signal);
    const eligible = result.items.filter(user => user.account_enabled && user.can_create_channels);
    candidates.value.push(...eligible);
    nextCursor.value = result.next_cursor;
    searched.value = true;
  } catch (cause) {
    if (cause.status === 401) emit('expired');
    else if (!controller.signal.aborted) lookupError.value = '账号查询失败，请重试。';
  } finally { finding.value = false; }
}

function submit() {
  if (!canSave.value) return;
  emit('save', channel ? changes.value : { name: draft.value.name.trim(), description: draft.value.description, owner_id: ownerId.value });
}

onMounted(() => dialog.value.showModal());
onBeforeUnmount(() => { controller.abort(); dialog.value?.close(); });
</script>

<template>
  <dialog ref="dialog" class="channel-dialog" aria-labelledby="channel-editor-title" @cancel.prevent="!saving && emit('cancel')">
    <form @submit.prevent="submit">
      <h2 id="channel-editor-title">{{ channel ? '编辑频道' : '创建频道' }}</h2>
      <p v-if="channel" class="channel-id">频道 ID <span>{{ channel.group_id }}</span></p>
      <fieldset :disabled="saving" class="channel-fields">
        <label>频道名称<input v-model="draft.name" autofocus required maxlength="80" autocomplete="off"></label>
        <label>简介（选填）<textarea v-model="draft.description" rows="2" maxlength="500"></textarea></label>
        <template v-if="channel">
          <label>公开名称（选填）<input v-model="draft.public_name" pattern="[A-Za-z][A-Za-z0-9_]{2,31}" maxlength="32"
            aria-describedby="public-name-help" title="3–32 位，以英文字母开头，可包含字母、数字或下划线。" autocomplete="off"></label>
          <p id="public-name-help" class="field-help">3–32 位，以英文字母开头，可包含字母、数字或下划线。清空可取消公开名称。</p>
          <label class="choice"><input v-model="draft.join_approval" type="checkbox">加入频道需要审批</label>
          <label class="choice"><input v-model="draft.publishing_paused" type="checkbox" aria-describedby="pause-help">暂停发布</label>
          <p id="pause-help" class="field-help">暂停后，所有者和管理员也无法发布新消息，成员仍可阅读已有内容。</p>
        </template>
        <fieldset v-else class="owner-fields">
          <legend>频道所有者</legend>
          <p class="field-help">选择可登录且有创建频道权限的本节点账号。</p>
          <div class="owner-search">
            <input v-model="ownerQuery" type="search" aria-label="查找所有者" placeholder="用户名、显示名或用户 ID"
              maxlength="128" :disabled="finding" @input="resetOwners" @keydown.enter.stop.prevent="findOwners()">
            <button class="button" type="button" :disabled="finding" @click="findOwners()">{{ finding ? '查找中…' : '查找账号' }}</button>
          </div>
          <label v-if="candidates.length">候选账号<select v-model="ownerId" required>
            <option disabled value="">请选择所有者</option>
            <option v-for="user in candidates" :key="user.user_id" :value="user.user_id">{{ user.display_name || user.username }} · @{{ user.username }} · {{ user.user_id }}</option>
          </select></label>
          <p v-else-if="searched" role="status" class="field-help">{{ nextCursor ? '本页没有可选账号。' : '未找到有创建频道权限的账号。' }}</p>
          <button v-if="nextCursor" type="button" class="text-button" :disabled="finding" @click="findOwners(true)">加载更多账号</button>
          <p v-if="lookupError" role="alert" class="inline-error">{{ lookupError }}</p>
        </fieldset>
      </fieldset>
      <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
      <footer>
        <button type="button" class="button" :disabled="saving" @click="emit('cancel')">取消</button>
        <button type="submit" class="button primary" :disabled="!canSave">{{ saving ? '正在保存…' : channel ? '保存频道设置' : '创建频道' }}</button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.channel-dialog { width: min(480px, calc(100% - 24px)); max-height: 88dvh; padding: 20px; color: inherit; border: 1px solid var(--border); border-radius: 10px; box-shadow: 0 14px 42px #12282c33; }
.channel-dialog::backdrop { background: #12282c70; }
.channel-id, .field-help { color: var(--muted); font-size: 13px; }
.channel-id { margin-top: 4px; overflow-wrap: anywhere; }
.channel-id span { font-family: "IBM Plex Mono", monospace; }
.channel-fields, .owner-fields { display: grid; gap: 12px; min-width: 0; padding: 0; border: 0; margin: 0; }
.channel-fields { margin: 16px 0; }
.channel-dialog label { display: grid; gap: 4px; }
.channel-dialog input:not([type=checkbox]) { padding: 6px 9px; border: 1px solid var(--control); border-radius: var(--radius); }
.channel-dialog :is(input:not([type=checkbox]), select) { min-height: 38px; min-width: 0; width: 100%; }
.channel-dialog .choice, .owner-search, .channel-dialog footer { display: flex; align-items: center; gap: 8px; }
.choice input { width: 17px; height: 17px; margin: 0; }
.choice { min-height: 32px; cursor: pointer; }
.field-help { margin-top: -6px; }
.owner-fields { padding-top: 6px; }
.owner-fields legend { padding: 0; }
.owner-search :first-child { flex: 1; }
.owner-fields > .text-button { justify-self: start; }
.channel-dialog footer { justify-content: flex-end; border-top: 1px solid var(--rule); padding-top: 14px; }
@media (max-width: 760px) {
  .channel-dialog { padding: 16px; }
  .channel-dialog :is(input:not([type=checkbox]), select, .choice) { min-height: 44px; }
}
</style>

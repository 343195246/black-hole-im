<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

const { room, isGroup, searchUsers, saving, error } = defineProps({
  room: Object, isGroup: Boolean, searchUsers: Function, saving: Boolean, error: String,
});
const roomLabel = isGroup ? '群组' : '频道';
const ownerPermission = isGroup ? 'can_create_groups' : 'can_create_channels';
const legacyGroup = isGroup && room?.encryption_mode === 'E2EE' && room.crypto_protocol !== 'MLS_1';
const emit = defineEmits(['save', 'cancel', 'expired']);
const dialog = ref(null);
const initial = {
  name: room?.name ?? '', description: room?.description ?? '', public_name: room?.public_name ?? '',
  join_approval: room?.join_approval ?? false,
  ...(isGroup ? { members_can_send: room?.members_can_send ?? true } : { publishing_paused: room?.publishing_paused ?? false }),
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
  (room ? Object.keys(changes.value).length > 0 : ownerId.value));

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
    const eligible = result.items.filter(user => user.account_enabled && user[ownerPermission]);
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
  emit('save', room ? changes.value : { name: draft.value.name.trim(), description: draft.value.description, owner_id: ownerId.value });
}

onMounted(() => dialog.value.showModal());
onBeforeUnmount(() => { controller.abort(); dialog.value?.close(); });
</script>

<template>
  <dialog ref="dialog" class="room-dialog" aria-labelledby="room-editor-title" @cancel.prevent="!saving && emit('cancel')">
    <form @submit.prevent="submit">
      <h2 id="room-editor-title">{{ room ? '编辑' : '创建' }}{{ roomLabel }}</h2>
      <p v-if="room" class="room-id">{{ roomLabel }} ID <span>{{ room.group_id }}</span></p>
      <fieldset :disabled="saving" class="room-fields">
        <label>{{ roomLabel }}名称<input v-model="draft.name" autofocus required maxlength="80" autocomplete="off"></label>
        <label>简介（选填）<textarea v-model="draft.description" rows="2" maxlength="500"></textarea></label>
        <p v-if="legacyGroup" class="field-help">此群组使用旧版加密协议，可编辑名称和简介。</p>
        <template v-else-if="room">
          <label>公开名称（选填）<input v-model="draft.public_name" pattern="[A-Za-z][A-Za-z0-9_]{2,31}" maxlength="32"
            aria-describedby="public-name-help" title="3–32 位，以英文字母开头，可包含字母、数字或下划线。" autocomplete="off"></label>
          <p id="public-name-help" class="field-help">3–32 位，以英文字母开头，可包含字母、数字或下划线。清空可取消公开名称。</p>
          <label class="choice"><input v-model="draft.join_approval" type="checkbox">加入{{ roomLabel }}需要审批</label>
          <label v-if="isGroup" class="choice"><input v-model="draft.members_can_send" type="checkbox">允许普通成员发言</label>
          <template v-else>
            <label class="choice"><input v-model="draft.publishing_paused" type="checkbox" aria-describedby="pause-help">暂停发布</label>
            <p id="pause-help" class="field-help">暂停后，所有者和管理员也无法发布新消息，成员仍可阅读已有内容。</p>
          </template>
        </template>
        <fieldset v-else class="owner-fields">
          <legend>{{ roomLabel }}所有者</legend>
          <p class="field-help">选择可登录且有创建{{ roomLabel }}权限的本节点账号。</p>
          <div class="owner-search">
            <input v-model="ownerQuery" type="search" aria-label="查找所有者" placeholder="用户名、显示名或用户 ID"
              maxlength="128" :disabled="finding" @input="resetOwners" @keydown.enter.stop.prevent="findOwners()">
            <button class="button" type="button" :disabled="finding" @click="findOwners()">{{ finding ? '查找中…' : '查找账号' }}</button>
          </div>
          <label v-if="candidates.length">候选账号<select v-model="ownerId" required>
            <option disabled value="">请选择所有者</option>
            <option v-for="user in candidates" :key="user.user_id" :value="user.user_id">{{ user.display_name || user.username }} · @{{ user.username }} · {{ user.user_id }}</option>
          </select></label>
          <p v-else-if="searched" role="status" class="field-help">{{ nextCursor ? '本页没有可选账号。' : '未找到有创建' + roomLabel + '权限的账号。' }}</p>
          <button v-if="nextCursor" type="button" class="text-button" :disabled="finding" @click="findOwners(true)">加载更多账号</button>
          <p v-if="lookupError" role="alert" class="inline-error">{{ lookupError }}</p>
        </fieldset>
      </fieldset>
      <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
      <footer>
        <button type="button" class="button" :disabled="saving" @click="emit('cancel')">取消</button>
        <button type="submit" class="button primary" :disabled="!canSave">{{ saving ? '正在保存…' : room ? '保存' + roomLabel + '设置' : '创建' + roomLabel }}</button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.room-dialog { width: min(480px, calc(100% - 24px)); max-height: 88dvh; padding: 20px; color: inherit; border: 1px solid var(--border); border-radius: 10px; box-shadow: 0 14px 42px #12282c33; }
.room-dialog::backdrop { background: #12282c70; }
.room-id, .field-help { color: var(--muted); font-size: 13px; }
.room-id { margin-top: 4px; overflow-wrap: anywhere; }
.room-id span { font-family: "IBM Plex Mono", monospace; }
.room-fields, .owner-fields { display: grid; gap: 12px; min-width: 0; padding: 0; border: 0; margin: 0; }
.room-fields { margin: 16px 0; }
.room-dialog label { display: grid; gap: 4px; }
.room-dialog input:not([type=checkbox]) { padding: 6px 9px; border: 1px solid var(--control); border-radius: var(--radius); }
.room-dialog :is(input:not([type=checkbox]), select) { min-height: 38px; min-width: 0; width: 100%; }
.room-dialog .choice, .owner-search, .room-dialog footer { display: flex; align-items: center; gap: 8px; }
.choice input { width: 17px; height: 17px; margin: 0; }
.choice { min-height: 32px; cursor: pointer; }
.field-help { margin-top: -6px; }
.owner-fields { padding-top: 6px; }
.owner-fields legend { padding: 0; }
.owner-search :first-child { flex: 1; }
.owner-fields > .text-button { justify-self: start; }
.room-dialog footer { justify-content: flex-end; border-top: 1px solid var(--rule); padding-top: 14px; }
@media (max-width: 760px) {
  .room-dialog { padding: 16px; }
  .room-dialog :is(input:not([type=checkbox]), select, .choice) { min-height: 44px; }
}
</style>

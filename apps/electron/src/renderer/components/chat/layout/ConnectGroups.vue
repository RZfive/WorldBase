<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import type { Directory, Member } from '../../../../shared/connect.js'
import type { OnlineGroup, OnlineGroupAttachmentData, OnlineGroupFileInput, OnlineGroupSendResult, OnlineGroupState } from '../../../../shared/online-group-types.js'

const props = defineProps<{ directory: Directory, revision: number }>()
const emit = defineEmits<{ error: [unknown], refresh: [], invite: [groupId: string, accountId: string] }>()
const { t } = useI18n()
const api = window.electronAPI!
const spaceId = props.directory.spaceId
const busy = ref(false)
const state = shallowRef<OnlineGroupState>()
const notice = ref('')
const selected = ref('')
const opening = ref('')
const name = ref('')
const target = ref('')
const draft = reactive<Record<string, string>>({})
const file = shallowRef<OnlineGroupFileInput>()
const pullOnDemand = ref(false)
const fileInput = ref<HTMLInputElement>()
const chat = ref<HTMLDivElement>()
const limit = ref(60)
const self = props.directory.device.id
const list = computed(() => state.value?.groups.filter(g => props.directory.members.some(m => m.groupId === g.id && m.peerId === self)) ?? [])
const inbox = computed(() => state.value?.inbox.filter(item => item.direction === 'incoming' && item.type === 'invitation' && item.status === 'pending' && props.directory.members.some(m => m.groupId === item.groupId && m.peerId === self)) ?? [])
const current = computed(() => list.value.find(g => g.id === selected.value))
const owner = computed(() => current.value?.ownerPeerId === self)
const members = computed(() => {
  const byUser = new Map<string, Member[]>()
  for (const member of props.directory.members.filter(m => m.groupId === selected.value)) {
    const account = byUser.get(member.accountId) ?? []
    account.push(member)
    byUser.set(member.accountId, account)
  }
  return [...byUser.values()]
})
const deviceCount = computed(() => members.value.reduce((n, user) => n + user.length, 0))
const messages = computed(() => current.value?.messages.slice(-limit.value) ?? [])
const last = computed(() => messages.value.at(-1)?.id)
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
let active = true

async function call<T> (action: string, ...args: unknown[]) {
  return await api.connect({ op: 'groups', spaceId, action, args }) as T
}
async function load () {
  const snapshot = ++generation
  try {
    const next = await call<OnlineGroupState>('state')
    if (snapshot !== generation || !active) return
    state.value = next
  } catch (e) { if (active) emit('error', e) }
}
async function run (task: () => Promise<void>, refresh = true) {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  try {
    await task()
    if (refresh && active) emit('refresh')
    await load()
  } catch (e) { emit('error', e) } finally { busy.value = false }
}
function join (action: 'create' | 'acceptInvitation', input: string | {name: string}) {
  void run(async () => {
    const group = await call<OnlineGroup>(action, input)
    // The account directory and the local group store refresh separately.
    // Never fall back to the old chat in the middle of opening a new one.
    opening.value = selected.value = group.id
    if (action === 'create') name.value = ''
  })
}
function memberAction (op: 'invite' | 'removeMember', member: Member) {
  void run(async () => {
    const result = await api.connect({ op, spaceId, groupId: member.groupId, peerId: member.peerId })
    if ('invited' in result && !result.invited) notice.value = t('connect.retryLater')
  })
}
async function attach () {
  const source = fileInput.value?.files?.[0]
  if (!source || !fileInput.value) return
  fileInput.value.value = ''
  if (source.size > 6 * 1024 * 1024) return emit('error', new Error(t('connect.tooLarge')))
  const groupId = selected.value
  const reader = new FileReader()
  reader.onload = () => {
    if (groupId === selected.value && active && typeof reader.result === 'string') {
      pullOnDemand.value = source.size > 64 * 1024
      file.value = { name: source.name, mimeType: source.type || 'application/octet-stream', dataBase64: reader.result.split(',')[1] }
    }
  }
  reader.onerror = () => emit('error', reader.error)
  reader.readAsDataURL(source)
}
async function download (groupId: string, id: string) {
  try {
    const data = await call<OnlineGroupAttachmentData>('readAttachment', groupId, id)
    if (!active || groupId !== selected.value) return
    const bytes = Uint8Array.from(atob(data.dataBase64), ch => ch.charCodeAt(0))
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
    a.download = data.name.replace(/[/\\]/g, '_')
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30000)
  } catch (e) { emit('error', e) }
}
function send () {
  const id = selected.value
  const text = draft[id]?.trim() || ''
  if (!id || !current.value || (!text && !file.value)) return
  const files = file.value ? [file.value] : []
  void run(async () => {
    const result = await call<OnlineGroupSendResult>('sendMessage', id, text, files, { messageId: crypto.randomUUID() })
    if (selected.value === id) {
      draft[id] = ''
      file.value = undefined
      if (result.deliveryErrors?.length) notice.value = t('connect.delivery')
    }
  }, false)
}
function markVisible () {
  const box = chat.value
  if (!box || document.hidden || !document.hasFocus() || !current.value) return
  const bounds = box.getBoundingClientRect()
  const ids = Array.from(box.querySelectorAll<HTMLElement>('[data-incoming]'))
    .filter(node => { const r = node.getBoundingClientRect(); return r.bottom > bounds.top && r.top < bounds.bottom })
    .map(node => node.dataset.incoming).filter(Boolean)
  if (ids.length) void call('markMessagesRead', selected.value, ids).catch(() => {})
}
watch(() => props.revision, () => {
  if (!state.value) { void load(); return }
  clearTimeout(timer)
  timer = setTimeout(load, 150)
}, { immediate: true })
watch(list, available => {
  if (opening.value) {
    if (!available.some(g => g.id === opening.value)) return
    selected.value = opening.value
    opening.value = ''
  }
  if (!current.value) selected.value = available[0]?.id ?? ''
})
watch(selected, id => {
  if (id !== opening.value) opening.value = ''
  limit.value = 60
  target.value = ''
  file.value = undefined
  void call('setViewedGroup', id || null).catch(() => {})
})
watch([selected, last], async () => {
  const box = chat.value
  const atEnd = !box || box.scrollHeight - box.clientHeight - box.scrollTop < 72 || messages.value.at(-1)?.senderPeerId === self
  await nextTick()
  if (chat.value && atEnd) chat.value.scrollTop = chat.value.scrollHeight
  markVisible()
})
onBeforeUnmount(() => {
  active = false
  clearTimeout(timer)
  void call('setViewedGroup', null).catch(() => {})
})
</script>

<template>
  <section v-if="inbox.length" class="card">
    <h3>{{ t('connect.invitations') }}</h3>
    <div v-for="item in inbox" :key="item.id" class="line row">
      <div class="grow"><strong>{{ item.groupName }}</strong><p>{{ item.fromName }} · {{ item.fromSafetyCode }}</p></div>
      <UiButton variant="secondary" size="sm" :disabled="busy" @click="run(async () => { await call('declineInvitation', item.id) })">{{ t('connect.deny') }}</UiButton>
      <UiButton size="sm" :disabled="busy" @click="join('acceptInvitation', item.id)">{{ t('connect.accept') }}</UiButton>
    </div>
  </section>
  <div class="card">
    <form class="line" @submit.prevent="join('create', { name: name.trim() })">
      <UiNativeSelect v-if="list.length" v-model="selected" :aria-label="t('connect.groups')" :disabled="busy">
        <option v-for="group in list" :key="group.id" :value="group.id">{{ group.name }} · {{ group.id.slice(-5) }}</option>
      </UiNativeSelect>
      <UiInput v-model="name" required class="grow" :placeholder="t('connect.groupName')" :aria-label="t('connect.groupName')" maxlength="60" />
      <UiButton variant="secondary" size="sm" type="submit" :disabled="busy || !name.trim()">{{ t('connect.create') }}</UiButton>
    </form>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="!current">{{ t('connect.noGroups') }}</p>
    <template v-else>
      <details :key="current.id">
        <summary>{{ t('connect.details') }} · {{ t('connect.people', { people: members.length, devices: deviceCount }) }}</summary>
        <div class="stack row">
          <p>{{ t('connect.inviteHint') }}</p>
          <form v-if="owner" class="line" @submit.prevent="emit('invite', selected, target.trim())">
            <UiInput v-model="target" class="grow" :placeholder="t('connect.target')" :aria-label="t('connect.target')" maxlength="36" required />
            <UiButton variant="secondary" type="submit" size="sm" :disabled="busy || !target.trim()">{{ t('connect.invite') }}</UiButton>
          </form>
          <div v-for="person in members" :key="person[0].accountId">
            <strong>{{ person[0].accountName }} · {{ person[0].accountId.slice(-6) }}</strong>
            <div v-for="member in person" :key="member.peerId" class="line">
              <p class="grow">{{ member.name }} · {{ member.safetyCode }}</p>
              <template v-if="owner && member.peerId !== self">
                <UiButton v-if="!current.members.some(m => m.peerId === member.peerId)" size="sm" variant="ghost" :disabled="busy" @click="memberAction('invite', member)">{{ t('connect.retry') }}</UiButton>
                <UiButton size="sm" variant="ghost" class="warn" :disabled="busy" @click="memberAction('removeMember', member)">{{ t('connect.removeMember') }}</UiButton>
              </template>
            </div>
          </div>
          <div class="line">
            <UiButton size="sm" variant="secondary" :disabled="busy" @click="run(async () => { await call('sync', selected) }, false)">{{ t('connect.sync') }}</UiButton>
            <UiButton size="sm" variant="ghost" class="warn" :disabled="busy" @click="run(async () => { await call(owner ? 'delete' : 'leave', selected) })">{{ t(owner ? 'connect.delete' : 'connect.leave') }}</UiButton>
          </div>
        </div>
      </details>
      <div :key="selected" ref="chat" class="messages stack" role="log" @scrollend="markVisible" @focusin="markVisible">
        <UiButton v-if="current.messages.length > limit" size="sm" variant="ghost" @click="limit += 60">{{ t('connect.showOlder') }}</UiButton>
        <p v-if="!messages.length">{{ t('connect.emptyChat') }}</p>
        <article v-for="m in messages" :key="m.id" :class="{ mine: m.senderPeerId === self }" :data-incoming="m.senderPeerId === self ? undefined : m.id">
          <small>{{ m.senderName }} · {{ new Date(m.createdAt).toLocaleString() }}</small>
          <div v-if="m.content" class="bubble">{{ m.content }}</div>
          <UiButton v-for="a in m.attachments" :key="a.id" size="sm" variant="secondary" @click="download(selected, a.id)">{{ a.name }}</UiButton>
          <small v-if="m.attachments?.some(a => a.size > 64 * 1024)">{{ t('connect.downloadHint') }}</small>
          <small v-if="m.senderPeerId === self && m.receipts?.length">{{ t('connect.read', { n: m.receipts.filter(r => r.status === 'read').length }) }}</small>
        </article>
      </div>
      <UiTextarea as-child><textarea v-model="draft[selected]" :placeholder="t('connect.compose')" :aria-label="t('connect.compose')" rows="2" :disabled="busy" @keydown.enter.exact="e => { if (!e.isComposing) { e.preventDefault(); send() } }" /></UiTextarea>
      <div class="line">
        <UiInput as-child><input ref="fileInput" hidden type="file" :aria-label="t('connect.attach')" @change="attach" /></UiInput>
        <small v-if="file && pullOnDemand">{{ t('connect.uploadHint') }}</small>
        <UiButton v-if="!file" size="sm" variant="ghost" :disabled="busy" @click="fileInput?.click()">{{ t('connect.attach') }}</UiButton>
        <UiButton v-else size="sm" variant="secondary" :disabled="busy" @click="file = undefined">{{ file.name }} ×</UiButton>
        <div class="grow" />
        <UiButton size="sm" :disabled="busy || (!draft[selected]?.trim() && !file)" @click="send">{{ t('connect.send') }}</UiButton>
      </div>
    </template>
  </div>
</template>

<style scoped>
summary { cursor:pointer; color:var(--ui-muted); }
.messages { height:clamp(190px, 30vh, 380px); overflow:auto; overscroll-behavior:contain; padding:14px; border-radius:var(--ui-radius-card); background:var(--ui-canvas); }
article { display:flex; flex-direction:column; align-items:flex-start; gap:4px; }
article.mine { align-items:flex-end; }
.bubble { border-radius:var(--ui-radius-card); padding:8px 12px; max-width:86%; white-space:pre-wrap; background:var(--ui-surface); }
.mine .bubble { background:color-mix(in srgb, var(--app-accent-strong) 12%, var(--ui-surface)); }
</style>

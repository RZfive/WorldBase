<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import type { Directory } from '../../../../shared/connect.js'
import { groupRoster, parseGroupCode, quotaFull } from '../../../../shared/official-groups'
import { groupCodeFromImage } from './group-qr'
import type { GroupEntry } from './sidebar-groups'
import { markNotificationTarget } from './sidebar-notification-focus'
import OfficialGroupInvites from './OfficialGroupInvites.vue'
import type { OnlineGroup, OnlineGroupAttachmentData, OnlineGroupFileInput, OnlineGroupSendResult, OnlineGroupState } from '../../../../shared/online-group-types.js'

const props = defineProps<{ directory: Directory, revision: number, now: number, entry?: GroupEntry }>()
const emit = defineEmits<{ error: [unknown], refresh: [] }>()
const { t } = useI18n()
const api = window.electronAPI!
const spaceId = props.directory.spaceId
const busy = ref(false)
const state = shallowRef<OnlineGroupState>()
const notice = ref('')
const target = props.entry?.action === 'open-online' || props.entry?.action === 'invite-online' ? props.entry.groupId : undefined
const selected = ref('')
const opening = ref(target || '')
const name = ref('')
const panel = ref<'create' | 'join' | ''>(props.entry?.action === 'create-online' ? 'create' : props.entry?.action === 'join-online' ? 'join' : '')
const inviting = ref(props.entry?.action === 'invite-online' && target ? target : '')
const input = ref('')
const code = computed(() => parseGroupCode(input.value))
const scanFile = ref<HTMLInputElement>()
const full = computed(() => quotaFull(props.directory))
const draft = reactive<Record<string, string>>({})
const file = shallowRef<OnlineGroupFileInput>()
const pullOnDemand = ref(false)
const fileInput = ref<HTMLInputElement>()
const chat = ref<HTMLDivElement>()
const invitations = ref<HTMLElement>()
const limit = ref(60)
const self = props.directory.device.id
const list = computed(() => state.value?.groups.filter(g => props.directory.officialGroups
  ? props.directory.officialGroups.some(group => group.groupId === g.id)
  : props.directory.members.some(m => m.groupId === g.id && m.peerId === self)) ?? [])
const inbox = computed(() => state.value?.inbox.filter(item => item.direction === 'incoming' && item.type === 'invitation' && item.status === 'pending' && props.directory.members.some(m => m.groupId === item.groupId && m.peerId === self)) ?? [])
const current = computed(() => list.value.find(g => g.id === selected.value))
const owner = computed(() => props.directory.officialGroups
  ? props.directory.officialGroups.some(group => group.groupId === selected.value && group.role === 'owner')
  : current.value?.ownerPeerId === self)
const members = computed(() => groupRoster(props.directory, selected.value))
const deviceCount = computed(() => members.value.reduce((n, user) => n + user.devices.length, 0))
const messages = computed(() => current.value?.messages.slice(-limit.value) ?? [])
const last = computed(() => messages.value.at(-1)?.id)
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
let active = true
let located = false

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
  if (action === 'create' && full.value) return
  void run(async () => {
    const group = await call<OnlineGroup & { refreshRequired?: boolean }>(action, input)
    // The account directory and the local group store refresh separately.
    // Never fall back to the old chat in the middle of opening a new one.
    opening.value = selected.value = group.id
    if (action === 'create') {
      inviting.value = group.id
      notice.value = t(group.refreshRequired ? 'connect.createdRefresh' : 'connect.createdGroup')
      name.value = ''
      panel.value = ''
    }
  })
}
function claim () {
  const value = code.value
  if (!value) return
  void run(async () => {
    const result = await api.connect({ op: 'claim', purpose: 'group', spaceId, code: value })
    input.value = panel.value = ''
    notice.value = t(result.pending ? 'connect.pendingGroup' : result.alreadyMember ? 'connect.alreadyJoined' : 'connect.joinedGroup')
    if (!result.pending && result.groupId) opening.value = selected.value = result.groupId
  })
}
async function scan (source?: File) {
  if (!source || busy.value) return
  busy.value = true
  if (scanFile.value) scanFile.value.value = ''
  try {
    input.value = ''
    const value = await groupCodeFromImage(source)
    if (!value) throw new Error()
    if (active) input.value = value
  } catch {
    if (active) notice.value = t('connect.scanError')
  } finally { busy.value = false }
}
function onPaste (event: ClipboardEvent) {
  const image = event.clipboardData?.files[0]
  if (image) {
    event.preventDefault()
    void scan(image)
  }
}
function memberAction (op: 'invite' | 'removeMember', target: { accountId: string } | { peerId: string }) {
  void run(async () => {
    const result = await api.connect({ op, spaceId, groupId: selected.value, ...target })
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
watch([() => props.revision, () => props.directory], () => {
  if (!state.value) { void load(); return }
  clearTimeout(timer)
  timer = setTimeout(load, 150)
}, { immediate: true })
watch(list, available => {
  if (opening.value) {
    if (!available.some(g => g.id === opening.value)) {
      if (state.value && target === opening.value) notice.value = t('connect.roomUnavailable')
      return
    }
    selected.value = opening.value
    opening.value = ''
  }
  if (!current.value && !panel.value && props.entry?.action !== 'inbox-online') {
    if (selected.value === target && target) {
      notice.value = t('connect.roomUnavailable')
      inviting.value = ''
      return
    }
    selected.value = available[0]?.id ?? ''
  }
})
watch(selected, id => {
  if (id !== opening.value) opening.value = ''
  limit.value = 60
  if (inviting.value !== id) inviting.value = ''
  file.value = undefined
  void call('setViewedGroup', id || null).catch(() => {})
}, { flush: 'sync' })
watch([() => current.value?.id, last], async () => {
  const box = chat.value
  const atEnd = !box || box.scrollHeight - box.clientHeight - box.scrollTop < 72 || messages.value.at(-1)?.senderPeerId === self
  const focus = !located && props.entry?.action === 'open-online' && props.entry.groupId === current.value?.id && props.entry.itemId
  if (focus && current.value) {
    await nextTick()
    if (!active || !current.value || current.value.id !== props.entry?.groupId) return
    const at = current.value.messages.findIndex(m => m.id === focus)
    if (at >= 0) limit.value = Math.max(60, current.value.messages.length - at)
  }
  await nextTick()
  if (focus && chat.value && props.entry?.groupId === selected.value) {
    if (typeof requestAnimationFrame === 'function') await new Promise(requestAnimationFrame)
    if (!active || !chat.value || selected.value !== props.entry.groupId) return
    const row = Array.from(chat.value.querySelectorAll<HTMLElement>('[data-incoming]')).find(el => el.dataset.incoming === focus)
    located = true
    if (markNotificationTarget(row)) { markVisible(); return }
    notice.value = t('connect.entryExpired')
  }
  if (chat.value && atEnd) chat.value.scrollTop = chat.value.scrollHeight
  markVisible()
})
watch(state, async snapshot => {
  const entry = props.entry
  if (located || !snapshot || entry?.action !== 'inbox-online' || !entry.itemId || !entry.groupId) return
  if (props.directory.requests.some(r => r.id === entry.itemId && r.groupId === entry.groupId)) return
  await nextTick()
  if (typeof requestAnimationFrame === 'function') await new Promise(requestAnimationFrame)
  if (!active) return
  const el = Array.from(invitations.value?.querySelectorAll<HTMLElement>('[data-invite]') ?? [])
    .find(el => el.dataset.invite === entry.itemId && el.dataset.groupId === entry.groupId)
  located = true
  if (!markNotificationTarget(el)) notice.value = t('connect.entryExpired')
})
onBeforeUnmount(() => {
  active = false
  clearTimeout(timer)
  void call('setViewedGroup', null).catch(() => {})
})
</script>

<template>
  <section v-if="inbox.length" ref="invitations" class="card">
    <h3>{{ t('connect.invitations') }}</h3>
    <div v-for="item in inbox" :key="item.id" class="line row" tabindex="-1" :data-invite="item.id" :data-group-id="item.groupId">
      <div class="grow"><strong>{{ item.groupName }}</strong><p>{{ item.fromName }} · {{ item.fromSafetyCode }}</p></div>
      <UiButton variant="secondary" size="sm" :disabled="busy" @click="run(async () => { await call('declineInvitation', item.id) })">{{ t('connect.deny') }}</UiButton>
      <UiButton size="sm" :disabled="busy" @click="join('acceptInvitation', item.id)">{{ t('connect.accept') }}</UiButton>
    </div>
  </section>
  <div class="card">
    <div class="line">
      <div class="grow">
        <h3>{{ t('connect.groups') }}</h3>
        <p v-if="directory.groupQuota">{{ t('connect.groupQuota', directory.groupQuota) }}</p>
      </div>
      <UiButton variant="secondary" size="sm" :disabled="busy || full" :aria-expanded="panel === 'create'" @click="panel = panel === 'create' ? '' : 'create'">{{ t('connect.create') }}</UiButton>
      <UiButton size="sm" :disabled="busy" :aria-expanded="panel === 'join'" @click="panel = panel === 'join' ? '' : 'join'">{{ t('connect.accept') }}</UiButton>
    </div>
    <p :class="{ warn: full }">{{ t(full ? 'connect.groupQuotaFull' : 'connect.groupQuotaHint') }}</p>
    <p v-for="group in directory.groupWaitlist" :key="group.groupId">{{ t('connect.groupWaiting', { name: group.name || group.groupId.slice(-6) }) }}</p>
    <form v-if="panel === 'create' && !full" class="line" @submit.prevent="join('create', { name: name.trim() })">
      <UiInput v-model="name" required class="grow" :disabled="busy" :placeholder="t('connect.groupName')" :aria-label="t('connect.groupName')" maxlength="80" />
      <UiButton size="sm" type="submit" :disabled="busy || !name.trim()">{{ t('connect.createAndInvite') }}</UiButton>
    </form>
    <form v-if="panel === 'join'" class="stack row" @paste="onPaste" @submit.prevent="claim">
      <div class="line">
        <UiInput v-model="input" autocomplete="off" class="grow" required :disabled="busy" :placeholder="t('connect.groupLink')" :aria-label="t('connect.groupLink')" maxlength="128" />
        <UiInput as-child><input ref="scanFile" hidden type="file" accept="image/png,image/jpeg,image/webp" :aria-label="t('connect.scanFile')" @change="scan(scanFile?.files?.[0])" /></UiInput>
        <UiButton size="sm" type="button" variant="secondary" :disabled="busy" @click="scanFile?.click()">{{ t('connect.scanFile') }}</UiButton>
        <UiButton size="sm" type="submit" :disabled="busy || !code">{{ t('connect.accept') }}</UiButton>
      </div>
      <p v-if="input && !code" class="warn">{{ t('connect.invalidGroupLink') }}</p>
      <p>{{ t('connect.inviteHint') }}</p>
    </form>
    <p v-if="notice" role="status">{{ notice }}</p>
    <UiNativeSelect v-if="!current && list.length && !panel" v-model="selected" :aria-label="t('connect.groups')" :disabled="busy">
      <option value="" disabled>{{ t('connect.selectRoom') }}</option>
      <option v-for="group in list" :key="group.id" :value="group.id">{{ group.name }} · {{ group.id.slice(-5) }}</option>
    </UiNativeSelect>
    <p v-else-if="!current">{{ t(opening ? 'connect.openingGroup' : 'connect.noGroups') }}</p>
    <template v-else>
      <div class="line row">
      <UiNativeSelect v-model="selected" :aria-label="t('connect.groups')" :disabled="busy">
        <option v-for="group in list" :key="group.id" :value="group.id">{{ group.name }} · {{ group.id.slice(-5) }}</option>
      </UiNativeSelect>
        <span class="grow">{{ t(owner ? 'connect.groupOwner' : 'connect.groupMember') }}</span>
        <UiButton v-if="owner" size="sm" variant="secondary" :disabled="busy" :aria-expanded="inviting === selected" @click="inviting = inviting === selected ? '' : selected">{{ t('connect.invite') }}</UiButton>
      </div>
      <OfficialGroupInvites v-if="owner && inviting === selected" :key="selected" :directory="directory" :group-id="selected" :now="now" @error="emit('error', $event)" @refresh="emit('refresh')" @close="inviting = ''" />
      <details :key="current.id">
        <summary>{{ t('connect.details') }} · {{ t('connect.people', { people: members.length, devices: deviceCount }) }}</summary>
        <div class="stack row">
          <p>{{ t('connect.groupHistory') }}</p>
          <div v-for="person in members" :key="person.accountId">
            <div class="line">
              <strong class="grow">{{ person.accountName }} · {{ person.accountId.slice(-6) }} · {{ t(person.role === 'owner' ? 'connect.groupOwner' : 'connect.groupMember') }}</strong>
              <UiButton v-if="directory.officialGroups && owner && person.role !== 'owner' && person.accountId !== directory.account.id" size="sm" variant="ghost" class="warn" :disabled="busy" @click="memberAction('removeMember', { accountId: person.accountId })">{{ t('connect.removeMember') }}</UiButton>
            </div>
            <p v-if="!person.devices.length">{{ t('connect.noBoundDevices') }}</p>
            <div v-for="member in person.devices" :key="member.peerId" class="line">
              <p class="grow">{{ member.name }} · {{ member.safetyCode }}</p>
              <template v-if="!directory.officialGroups && owner && member.peerId !== self">
                <UiButton v-if="!current.members.some(m => m.peerId === member.peerId)" size="sm" variant="ghost" :disabled="busy" @click="memberAction('invite', { peerId: member.peerId })">{{ t('connect.retry') }}</UiButton>
                <UiButton size="sm" variant="ghost" class="warn" :disabled="busy" @click="memberAction('removeMember', { peerId: member.peerId })">{{ t('connect.removeMember') }}</UiButton>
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
        <article v-for="m in messages" :key="m.id" tabindex="-1" :class="{ mine: m.senderPeerId === self }" :data-incoming="m.senderPeerId === self ? undefined : m.id">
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
@reference '../../../../tailwind.css';
summary { @apply cursor-pointer text-(--ui-muted); }
.messages { height:clamp(190px, 30vh, 380px); overflow:auto; overscroll-behavior:contain; padding:14px; border-radius:var(--ui-radius-card); background:var(--ui-canvas); }
article { @apply flex flex-col items-start gap-1; }
article.mine { @apply items-end; }
.bubble { border-radius:var(--ui-radius-card); padding:8px 12px; max-width:86%; white-space:pre-wrap; background:var(--ui-surface); }
.mine .bubble { background:color-mix(in srgb, var(--app-accent-strong) 12%, var(--ui-surface)); }
</style>

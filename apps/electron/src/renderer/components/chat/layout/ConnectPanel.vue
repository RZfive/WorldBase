<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useSidebarAccountGroups, type GroupEntry } from './sidebar-groups'
import { markNotificationTarget } from './sidebar-notification-focus'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import ConnectLogin from './ConnectLogin.vue'
import ConnectGroups from './ConnectGroups.vue'
import ConnectVault from './ConnectVault.vue'
import ConnectPreferences from './ConnectPreferences.vue'
import ConnectModels from './ConnectModels.vue'
import { ChevronDown, Copy, KeyRound, Laptop, LogOut, MessageSquare, MonitorSmartphone, Pencil, RefreshCw, Settings2, SlidersHorizontal, Smartphone, Users } from '@lucide/vue'
import { useConnectAccount } from '../../../utils/connect-account'
import { isAccountName, showAccountModels, type Directory, type Device, type Link, type LinkRequest, type Project, type Purpose, type WebControl } from '../../../../shared/connect'

const api = window.electronAPI!
const { t } = useI18n()
const props = defineProps<{ standalone?: boolean, entry?: GroupEntry }>()
const body = ref<HTMLElement>()
const { binding, ready, failed, load: loadAccount, updateAccount } = useConnectAccount()
const { directory, refresh: readDirectory, problem: loadError } = useSidebarAccountGroups()
const projects = shallowRef<Project[]>([])
const busy = ref(false)
const nameInput = ref<HTMLInputElement>()
const nameEdit = ref<{ name: string, previousName: string, failed?: boolean }>()
const nameError = computed(() => {
  const edit = nameEdit.value
  if (!edit) return ''
  if (edit.previousName !== binding.value?.account.name) return t('connect.accountNameChanged')
  return isAccountName(edit.name.trim()) ? '' : t('connect.accountNameInvalid')
})
const showDetails = ref(false)
const sharingOpen = ref(false)
function onSharingToggle (event: Event) {
  sharingOpen.value = (event.currentTarget as HTMLDetailsElement).open
}
const problem = ref('')
const notice = ref('')
const tabs = ['devices', 'groups', 'models', 'preferences', 'vault'] as const
const visibleTabs = tabs.filter(tab => showAccountModels || tab !== 'models')
const icons = { devices: MonitorSmartphone, groups: MessageSquare, models: SlidersHorizontal, preferences: Settings2, vault: KeyRound }
const tab = defineModel<typeof tabs[number]>('tab', { default: 'devices' })
watch(tab, () => { showDetails.value = sharingOpen.value = false })
const link = shallowRef<Link>()
const visibleLink = computed(() => {
  if (tab.value === 'devices' && sharingOpen.value && link.value?.purpose === 'host') return link.value
})
const code = ref('')
const audience = ref('')
const project = ref('')
const shareChats = ref(true)
const now = ref(Math.floor(Date.now() / 1000))
const devices = computed(() => (directory.value?.devices || []).filter(d => d.id !== binding.value?.device.id))
function displayName (peer: Device) {
  const duplicate = directory.value?.devices.some(d => d.id !== peer.id && d.name === peer.name)
  return duplicate ? `${peer.name} · ${peer.id.slice(-6)}` : peer.name
}
const other = computed(() => directory.value?.activeGrant)
const groupRefresh = ref(0)
const settingsRefresh = ref(0)
const time = (at: number) => new Date(at * 1000).toLocaleTimeString()
let mounted = true
let revision = 0
let tick: ReturnType<typeof setInterval> | undefined
let nextControlCheck = 0
let remove: (() => void) | undefined

function report (error: unknown) {
  const reason = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
  problem.value = !reason || /中继|relay|https?:\/\/|connect\.worldbase\.world/i.test(reason) ? t('connect.error') : reason
}
async function run (fn: () => Promise<void>) {
  if (busy.value) return
  problem.value = notice.value = ''
  busy.value = true
  try { await fn() } catch (e) { report(e) } finally { busy.value = false }
}
async function refresh (manual = false, reuse = false) {
  if (!binding.value) return
  const which = ++revision
  const spaceId = binding.value.spaceId
  if (manual) { problem.value = ''; notice.value = ''; groupRefresh.value++; settingsRefresh.value++ }
  try {
    if (!reuse || !directory.value || !directory.value.connected) await readDirectory(!reuse)
    if (which !== revision || !mounted || directory.value?.spaceId !== binding.value?.spaceId) return
    if (manual || projects.value.length === 0 && devices.value.some(d => d.kind === 'mobile')) {
      const list = await api.connect({ op: 'projects', spaceId })
      if (which === revision && mounted) projects.value = list
    }
  } catch (e) {
    if (which === revision && mounted) report(e)
  }
}
watch(() => binding.value?.spaceId, (id, previous) => {
  revision++
  nameEdit.value = undefined
  link.value = undefined
  showDetails.value = sharingOpen.value = false
  code.value = project.value = audience.value = ''
  shareChats.value = true
  projects.value = []
  problem.value = notice.value = ''
  if (previous) tab.value = 'devices'
  if (id) void refresh(false, true)
}, { immediate: true })
watch(loadError, error => { if (error) report(error) }, { immediate: true })
let focused: GroupEntry | undefined
watch([() => props.entry, directory], async ([entry, data]) => {
  if (entry?.action !== 'inbox-online' || !entry.itemId || !data || focused === entry) return
  await nextTick()
  if (typeof requestAnimationFrame === 'function') await new Promise(requestAnimationFrame)
  if (!mounted || entry !== props.entry || data !== directory.value) return
  const node = Array.from(body.value?.querySelectorAll<HTMLElement>('[data-request]') ?? [])
    .find(el => el.dataset.request === entry.itemId && (!entry.groupId || entry.groupId === el.dataset.groupId))
  if (node && markNotificationTarget(node)) focused = entry
  else if (!entry.groupId) notice.value = t('connect.entryExpired')
}, { immediate: true })
async function load () {
  problem.value = notice.value = ''
  const previous = binding.value?.spaceId
  await loadAccount()
  if (mounted && previous && previous === binding.value?.spaceId) await refresh(true)
}
async function editName () {
  if (!binding.value || busy.value) return
  const { name } = binding.value.account
  nameEdit.value = { name, previousName: name }
  await nextTick()
  nameInput.value?.select()
}
function saveName () {
  const current = binding.value
  const edit = nameEdit.value
  if (!current || !edit || nameError.value || edit.name.trim() === edit.previousName) return
  void run(async () => {
    const { spaceId } = current
    const name = edit.name.trim()
    edit.failed = false
    try {
      const account = await api.connect({ op: 'renameAccount', spaceId, name, previousName: edit.previousName })
      if (account.id !== current.account.id || account.name !== name) throw new Error()
      updateAccount(spaceId, account)
      if (nameEdit.value === edit) {
        nameEdit.value = undefined
        notice.value = t('connect.accountNameSaved')
      }
    } catch {
      edit.failed = true
    }
    // Refresh the group roster and check for a concurrent edit before retrying.
    if (binding.value?.spaceId === spaceId) await readDirectory(true)
  })
}
function newCode (purpose: Extract<Purpose, 'host'>) {
  void run(async () => {
    const result = await api.connect({ op: 'link', spaceId: binding.value!.spaceId, purpose,
      audience: audience.value.trim() })
    link.value = result
    audience.value = ''
  })
}
const webControls = computed(() => (directory.value?.webControls || []).filter(r => r.expiresAt > now.value))
function decideWeb (item: WebControl, approved: boolean) {
  void run(async () => {
    await api.connect({ op: 'webControl', spaceId: binding.value!.spaceId, requestId: item.id, safetyCode: item.safetyCode, approved })
    notice.value = t(approved ? 'connect.controlStarted' : 'connect.controlEnded')
    await refresh()
  })
}
function signOutWeb () {
  void run(async () => {
    await api.connect({ op: 'signOutWeb', spaceId: binding.value!.spaceId })
    notice.value = t('connect.webSignedOut')
    await refresh()
  })
}
function decide (item: LinkRequest, approved: boolean) {
  void run(async () => {
    const result = await api.connect({ op: 'decide', spaceId: binding.value!.spaceId, linkId: item.id, safetyCode: item.safetyCode, approved })
    if (link.value?.id === item.id) link.value = undefined
    if (approved) notice.value = t(item.purpose === 'web' ? 'connect.webApproved' : result.accountMembership ? 'connect.memberAdded' : result.delivery ? result.delivery.invited ? 'connect.group' : 'connect.retryLater' : 'connect.approved')
    groupRefresh.value++
    await refresh()
  })
}
function accessSummary (peer: Directory['devices'][number]) {
  const active = peer.grant && peer.grant.expiresAt > now.value &&
    (peer.grant.trustVersion === peer.trust?.version && (peer.trust || other.value?.version === peer.grant.version))
  const scope = peer.trust || (active ? peer.grant : null)
  if (!scope) return t('connect.noAccess')
  const projectName = projects.value.find(p => p.project === scope.project)?.title
  return [
    peer.trust && t('connect.trusted'),
    scope.shareChats
      ? t(scope.shareTeam ? 'connect.phoneTeam' : scope.control ? 'connect.phoneSend' : 'connect.phoneRead')
      : t(scope.shareTeam ? 'onlineGroups.teamControl' : scope.control ? 'onlineGroups.taskControl' : 'onlineGroups.taskRead'),
    projectName || (scope.project ? scope.project.slice(-6) : t('connect.allTasks')),
    scope.shareRooms && t('connect.trustedRooms'),
    active && peer.grant && t('connect.expires', { time: time(peer.grant.expiresAt) })
  ].filter(Boolean).join(' · ')
}
function manage (op: 'grant' | 'trustPhone' | 'revoke' | 'unshare', device: Device) {
  void run(async () => {
    await api.connect({ op, spaceId: binding.value!.spaceId, peerId: device.id, safetyCode: device.safetyCode,
      project: project.value || null, ...((op === 'grant' || op === 'trustPhone') ? { shareChats: shareChats.value } : {}) })
    await refresh()
  })
}
function claim () {
  void run(async () => {
    const result = await api.connect({ op: 'claim', spaceId: binding.value!.spaceId, code: code.value.trim() })
    code.value = ''
    notice.value = t(result.groupId && !result.pending ? 'connect.joinedGroup' : 'connect.claimed')
    await refresh()
  })
}
function logout (localOnly = false) {
  void run(async () => {
    const spaceId = binding.value!.spaceId
    const result = await api.connect({ op: 'logout', spaceId, localOnly })
    if (result.ok && binding.value?.spaceId === spaceId) binding.value = undefined
  })
}
function copy (value: string) {
  void run(async () => { await navigator.clipboard.writeText(value); notice.value = t('connect.copied') })
}

onMounted(() => {
  remove = api.onConnectChanged?.(event => {
    if (event.spaceId !== binding.value?.spaceId) return
    if (!event.directory) groupRefresh.value++
  })
  tick = setInterval(() => {
    now.value = Math.floor(Date.now() / 1000)
    if (link.value && link.value.expiresAt <= now.value) link.value = undefined
    // Renewal updates the lease without broadcasting a directory change.
    // Keep the local End control action available as the deadline moves.
    if (!busy.value && now.value >= nextControlCheck && directory.value?.webControls?.some(
      item => item.approved && item.renewable && item.expiresAt - now.value <= 60
    )) {
      nextControlCheck = now.value + 30
      void refresh()
    }
  }, 1000)
  if (failed.value) void load()
})
onBeforeUnmount(() => { mounted = false; revision++; clearInterval(tick); remove?.() })
</script>

<template>
  <div ref="body" class="wb-connect" :class="{ standalone }">
    <h2 v-if="standalone" class="user-title">{{ t('connect.userSettings') }}</h2>
    <div v-if="problem || notice || failed" class="line feedback" role="status">
      <span class="grow" :class="{ warn: !!problem || failed }">{{ problem || notice || t('connect.error') }}</span>
      <UiButton v-if="problem || failed" variant="ghost" size="sm" @click="load">{{ t('connect.refresh') }}</UiButton>
      <UiButton v-if="!failed" variant="ghost" size="sm" @click="problem = notice = ''">{{ t('common.close') }}</UiButton>
    </div>
    <p v-if="!ready">{{ failed ? '' : t('common.loading') }}</p>
    <div v-else-if="!binding" class="login-wrap">
      <ConnectLogin :now="now" @reset="problem = notice = ''" @error="report" />
    </div>
    <div v-else class="workspace">
      <section class="card identity">
        <div class="line identity-header">
          <span class="profile-avatar" aria-hidden="true">{{ Array.from(binding.account.name.trim())[0]?.toLocaleUpperCase() }}</span>
          <div class="grow">
            <div class="line">
              <h3>{{ binding.account.name }}</h3>
              <UiButton v-if="!nameEdit" size="icon-xs" variant="ghost" :disabled="busy" :aria-label="t('connect.editAccountName')" :title="t('connect.editAccountName')" @click="editName">
                <Pencil aria-hidden="true" />
              </UiButton>
            </div>
            <div class="line device-state"><span class="status" :class="{ live: directory?.connected }" />
              {{ displayName(binding.device) }}
              · {{ t(directory ? directory.connected ? 'connect.online' : 'connect.offline' : 'connect.signedIn') }}
            </div>
          </div>
          <div class="line user-actions">
            <UiButton size="sm" variant="ghost" :disabled="busy" @click="refresh(true)"><RefreshCw aria-hidden="true" />{{ t('connect.refresh') }}</UiButton>
            <UiButton size="sm" variant="ghost" class="details-toggle" :aria-expanded="showDetails" @click="showDetails = !showDetails">{{ t('connect.accountDetails') }}<ChevronDown aria-hidden="true" /></UiButton>
          </div>
        </div>
        <form v-if="nameEdit" class="line row" @submit.prevent="saveName" @keydown.esc.stop="!busy && !$event.isComposing && (nameEdit = undefined)">
          <label class="line grow">
            {{ t('connect.accountName') }}
            <UiInput as-child class="grow">
              <input ref="nameInput" v-model="nameEdit.name" autocomplete="nickname" maxlength="60" required :disabled="busy" :aria-invalid="!!nameError" @input="nameEdit.failed = false" />
            </UiInput>
          </label>
          <div class="line self-end pb-0.5">
            <UiButton type="button" size="sm" variant="ghost" :disabled="busy" @click="nameEdit = undefined">{{ t('common.cancel') }}</UiButton>
            <UiButton type="submit" size="sm" :disabled="busy || !!nameError || nameEdit.name.trim() === nameEdit.previousName">{{ t('common.save') }}</UiButton>
          </div>
          <p v-if="nameError || nameEdit.failed" class="warn w-full" role="alert">{{ nameError || t('connect.accountNameFailed') }}</p>
        </form>
        <div v-if="showDetails" class="stack row account-details">
          <div class="line detail-pair">
            <p>{{ t('connect.accountId') }}</p>
            <code class="grow">{{ binding.account.id }}</code>
            <UiButton variant="ghost" size="sm" :title="binding.account.id" @click="copy(binding.account.id)"><Copy aria-hidden="true" />{{ t('connect.copyId') }}</UiButton>
          </div>
          <div class="line detail-pair">
            <p>{{ t('connect.security') }}</p>
            <code>{{ binding.device.safetyCode }}</code>
          </div>
          <div v-for="peer in devices" :key="peer.id" class="line detail-pair">
            <p>{{ displayName(peer) }}</p>
            <code class="grow">{{ peer.safetyCode }}</code>
            <UiButton v-if="peer.accountId === binding.account.id" size="sm" variant="ghost" class="warn" :disabled="busy" @click="manage('revoke', peer)">{{ t('connect.revoke') }}</UiButton>
            <small v-else>{{ t('connect.guest') }} · {{ peer.accountId }}</small>
          </div>
          <div class="line detail-actions">
            <UiButton v-if="directory?.webSessions" size="sm" variant="ghost" :disabled="busy" @click="signOutWeb">{{ t('connect.signOutWeb') }} ({{ directory.webSessions }})</UiButton>
            <UiButton size="sm" variant="ghost" class="warn" :disabled="busy" @click="logout()"><LogOut aria-hidden="true" />{{ t('connect.logout') }}</UiButton>
            <UiButton v-if="!directory && problem" variant="ghost" size="sm" :disabled="busy" @click="logout(true)">{{ t('connect.purge') }}</UiButton>
          </div>
        </div>
      </section>
      <nav class="line" :aria-label="t('connect.userSettings')">
        <UiButton v-for="key in visibleTabs" :key="key" size="sm" :variant="tab === key ? 'secondary' : 'ghost'" :aria-pressed="tab === key" @click="tab = key">
          <component :is="icons[key]" aria-hidden="true" />{{ t('connect.' + key) }}
        </UiButton>
      </nav>
      <div class="stack content">
        <p v-if="!directory && !problem">{{ t('common.loading') }}</p>
        <p v-else-if="!directory?.connected" class="warn">{{ t('connect.offlineInfo') }}</p>
        <section v-if="webControls.length" class="card">
          <h3>{{ t('connect.browserControl') }}</h3>
          <p>{{ t(webControls.some(c => c.renewable) ? 'connect.controlDetails' : 'connect.controlFixed') }}</p>
          <div v-for="item in webControls" :key="item.id" class="line row" tabindex="-1" :data-request="item.id">
            <div class="grow">
              <strong>{{ t(item.approved ? 'connect.controlLive' : 'connect.controlPending') }}</strong>
              <p><code>{{ item.safetyCode }}</code> · {{ item.approved && item.renewable ? t('connect.controlConnected') : t('connect.expires', { time: time(item.expiresAt) }) }}</p>
            </div>
            <UiButton size="sm" variant="secondary" :disabled="busy" @click="decideWeb(item, false)">{{ t(item.approved ? 'connect.endControl' : 'connect.deny') }}</UiButton>
            <UiButton v-if="!item.approved" size="sm" :disabled="busy || !directory?.connected || webControls.some(c => c.approved)" @click="decideWeb(item, true)">{{ t('connect.allowControl') }}</UiButton>
          </div>
        </section>
        <section v-if="directory?.requests.length" class="card">
          <h3>{{ t('connect.pending') }}</h3>
          <div v-for="item in directory.requests" :key="item.id" class="line row" tabindex="-1" :data-request="item.id" :data-group-id="item.groupId">
            <div class="grow">
              <strong>{{ item.purpose === 'group' ? t('connect.approveGroupRequest', { group: item.groupName || item.groupId }) : t('connect.' + item.purpose) }} · {{ item.name }}</strong>
              <p v-if="item.purpose === 'web'">{{ t('connect.webDetail') }}</p>
              <p v-else>{{ item.accountName }} {{ item.accountId }} · {{ time(item.expiresAt) }}</p>
              <code>{{ item.safetyCode }}</code>
            </div>
            <UiButton size="sm" variant="secondary" :disabled="busy || item.expiresAt <= now" @click="decide(item, false)">{{ t('connect.deny') }}</UiButton>
            <UiButton size="sm" :disabled="busy || item.expiresAt <= now" @click="decide(item, true)">{{ t('connect.approve') }}</UiButton>
          </div>
        </section>
        <template v-if="tab === 'devices' && directory">
          <section class="card device-list">
            <div class="line device-heading">
              <h3>{{ t('connect.devices') }}</h3>
              <label v-if="devices.some(d => d.kind === 'mobile')" class="line access-scope">
                <UiCheckbox as-child><input v-model="shareChats" type="checkbox" /></UiCheckbox>
                {{ t('connect.shareChats') }}
              </label>
              <label v-if="devices.some(d => d.kind === 'mobile')" class="line access-scope">{{ t('connect.scopeLabel') }}
                <UiNativeSelect v-model="project">
                  <option value="">{{ t('connect.allTasks') }}</option>
                  <option v-for="p in projects" :key="p.project" :value="p.project">{{ p.title }} · {{ p.project.slice(-6) }}</option>
                </UiNativeSelect>
              </label>
            </div>
            <p>{{ t(devices.length ? 'connect.hostHint' : 'connect.emptyDevices') }}</p>
            <div v-for="peer in devices" :key="peer.id" class="line row device-row">
              <span class="device-icon" role="img" :aria-label="t(peer.kind === 'mobile' ? 'connect.phone' : 'connect.desktop')"><component :is="peer.kind === 'mobile' ? Smartphone : Laptop" :size="20" aria-hidden="true" /></span>
              <div class="grow">
                <div class="line device-name"><strong>{{ displayName(peer) }}</strong>
                  <small class="line"><span class="status" :class="{ live: peer.online }" />{{ t(peer.online ? 'connect.online' : 'connect.offline') }}</small>
                </div>
                <p v-if="peer.accountId !== binding.account.id">{{ t('connect.guest') }}</p>
                <p v-if="peer.kind === 'mobile'">{{ accessSummary(peer) }}</p>
              </div>
              <UiButton v-if="peer.kind === 'mobile' && peer.accountId === binding.account.id" size="sm" variant="secondary" :disabled="busy || !peer.online" @click="manage('trustPhone', peer)">{{ t(peer.trust ? 'connect.editTrust' : 'connect.trustPhone') }}</UiButton>
              <UiButton v-if="peer.kind === 'mobile' && !peer.trust" size="sm" variant="secondary" :disabled="busy || !peer.online" @click="manage('grant', peer)">{{ t(peer.grant && other?.peerId === peer.id ? 'connect.renew' : 'connect.grant') }}</UiButton>
              <UiButton v-if="peer.trust || peer.grant || peer.accountId !== binding.account.id" size="sm" variant="secondary" :disabled="busy" @click="manage('unshare', peer)">{{ t(peer.trust ? 'connect.forgetPhone' : 'connect.unshare') }}</UiButton>
            </div>
          </section>
        </template>
        <details v-if="tab === 'devices' && directory" :key="tab" class="sharing" @toggle="onSharingToggle">
          <summary><Users :size="16" aria-hidden="true" /><span class="grow">{{ t(tab === 'devices' ? 'connect.otherAccounts' : 'connect.join') }}</span><ChevronDown :size="16" aria-hidden="true" /></summary>
          <div class="stack row">
            <form v-if="tab === 'devices'" class="stack" @submit.prevent="newCode('host')">
              <h3>{{ t('connect.shareHost') }}</h3>
              <div class="line">
                <UiInput v-model="audience" required class="grow" :placeholder="t('connect.target')" :aria-label="t('connect.target')" maxlength="36" />
                <UiButton size="sm" variant="secondary" type="submit" :disabled="busy || !audience.trim()">{{ t('connect.generate') }}</UiButton>
              </div>
            </form>
            <form class="line" @submit.prevent="claim">
              <UiInput v-model="code" class="grow" :placeholder="t('connect.inviteCode')" :aria-label="t('connect.inviteCode')" maxlength="50" autocomplete="off" required />
              <UiButton size="sm" variant="secondary" type="submit" :disabled="busy || !code.trim()">{{ t('connect.join') }}</UiButton>
            </form>
          </div>
        </details>
        <div v-if="visibleLink" class="card line issued-link">
          <div class="stack grow">
            <strong>{{ t('connect.' + visibleLink.purpose) }} · {{ t('connect.expires', { time: time(visibleLink.expiresAt) }) }}</strong>
            <code>{{ visibleLink.code }}</code>
            <p>{{ t('connect.codeHint') }}</p>
            <div class="line">
              <UiButton size="sm" variant="secondary" @click="copy(visibleLink.code)">{{ t('connect.copy') }}</UiButton>
              <UiButton size="sm" variant="ghost" @click="link = undefined">{{ t('common.close') }}</UiButton>
            </div>
          </div>
        </div>
        <ConnectGroups v-if="tab === 'groups' && directory?.connected" :key="binding.spaceId" :entry="entry" :directory="directory" :revision="groupRefresh" :now="now" @refresh="refresh()" @error="report" />
        <ConnectVault v-if="tab === 'vault' && directory" :key="binding.spaceId" :binding="binding" :revision="settingsRefresh" />
        <ConnectPreferences v-if="tab === 'preferences'" :key="binding.spaceId" :space-id="binding.spaceId" :revision="settingsRefresh" />
        <ConnectModels v-if="showAccountModels && tab === 'models' && directory" :key="binding.spaceId" :directory="directory" :revision="settingsRefresh" @error="report" />
      </div>
    </div>
  </div>
</template>

<style>
@import './connect.css';
@reference '../../../../tailwind.css';
.wb-connect [data-request] { @apply scroll-my-4; }
</style>

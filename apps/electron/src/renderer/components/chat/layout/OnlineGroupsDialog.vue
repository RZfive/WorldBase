<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import ServerInviteJoin from './ServerInviteJoin.vue'
import ConnectPanel from './ConnectPanel.vue'
import UiIconPicker from '../../ui/icon/UiIconPicker.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiIconText from '../../ui/icon/UiIconText.vue'
import { plainUiText, normalizeUiIcon } from '../../../lib/ui-icons'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiFloatingSurface from '../../ui/popover/FloatingSurface.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiButtonGroup from '../../ui/button-group/ButtonGroup.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { computed, nextTick, onBeforeUnmount, reactive, ref, toRaw, watch } from 'vue'
import type { GroupEntry } from './sidebar-groups'
import { markNotificationTarget } from './sidebar-notification-focus'
import { useI18n } from 'vue-i18n'
import type {
  LanDiscoveredPeer,
  OnlineGroup,
  OnlineGroupBackground,
  OnlineGroupIdentity,
  OnlineGroupInboxItem,
  OnlineGroupJoinPolicy,
  OnlineGroupState
} from '../../../../shared/online-group-types.js'
import OnlineIdentityCard from './OnlineIdentityCard.vue'
import OnlineIdentityFields from './OnlineIdentityFields.vue'
import OnlineGroupTrustMark from './OnlineGroupTrustMark.vue'
import { describeDiscoveryFailure } from './online-group-discovery'
import { bannerAfterRead, describeTrustOutcome, forwarderLabel } from './online-group-trust'
import {
  ONLINE_GROUP_JOIN_POLICY_OPTIONS,
  onlineGroupJoinAction,
  onlineGroupJoinPolicyOption
} from './online-group-join'
import type { OnlineIdentityDraft } from './online-group-profile'

const props = defineProps<{ open: boolean, entry?: GroupEntry }>()
const dialog = ref<HTMLElement>()
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'openGroup', groupId: string, warning: string, snapshot: OnlineGroupState | null): void
}>()

const { t } = useI18n()
const api = window.electronAPI!
const sharing = ref<import('../../../../shared/task-sharing.js').TaskSharing | null>(null)
let sharingRevision = 0

async function manageTasks (op: 'grant' | 'status' | 'revoke', peer?: LanDiscoveredPeer) {
  if (!api.manageTaskSharing || busy.value) return
  const revision = ++sharingRevision
  if (op !== 'status') busy.value = true
  try {
    const grant = await api.manageTaskSharing(op === 'grant'
      ? { op, peerId: peer!.instanceId, safetyCode: peer!.safetyCode! }
      : { op })
    if (revision === sharingRevision) sharing.value = grant
  } catch {
    if (op !== 'status') error.value = t('onlineGroups.taskAccessError')
  } finally {
    if (op !== 'status') busy.value = false
  }
}
type TabKey = 'discover' | 'groups' | 'inbox' | 'connect'

const state = ref<OnlineGroupState | null>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const activeTab = ref<TabKey>('discover')
const selectedPeerIds = ref<string[]>([])
const inviteTargetGroupId = ref('')
const identityEditorOpen = ref(false)
const createDialogOpen = ref(false)

const identityForm = reactive({
  displayName: '',
  avatar: '',
  background: 'aurora' as OnlineGroupBackground,
  tags: [] as string[],
  discoveryEnabled: false,
  advertiseGroups: true
})

const createForm = reactive({
  name: '',
  icon: 'svg:globe',
  description: '',
  joinPolicy: 'approval' as OnlineGroupJoinPolicy
})
const createJoinPolicyHint = computed(() => t(onlineGroupJoinPolicyOption(createForm.joinPolicy).hint))

let pollTimer: ReturnType<typeof setInterval> | null = null
let changeCleanup: (() => void) | null = null

const identity = computed<OnlineGroupIdentity | null>(() => state.value?.identity || null)
const peers = computed(() => (state.value?.discovery.peers || []).filter(peer => peer.instanceId !== identity.value?.instanceId && !peer.capabilities?.includes('hosted-groups-v1')))
const groups = computed(() => state.value?.groups || [])
const manageableGroups = computed(() => groups.value.filter(canManageGroup))
const pendingInvitations = computed(() => (state.value?.inbox || []).filter(item => (
  item.type === 'invitation' && item.direction === 'incoming' && item.status === 'pending'
)))
const pendingJoinRequests = computed(() => (state.value?.inbox || []).filter(item => (
  item.type === 'join-request' && item.direction === 'incoming' && item.status === 'pending'
)))
/**
 * The member who passed a request on, by the name their group lists for them,
 * or by their instance id once no row of it does. '' for a request that came
 * straight from the requester: then the code on the card is one this device
 * saw itself, and the card is not to speak of anyone else's word.
 */
function forwarderName (item: OnlineGroupInboxItem): string {
  return forwarderLabel(item.forwardedBy, groups.value.find(group => group.id === item.groupId)?.members)
}
const outgoingJoinRequests = computed(() => (state.value?.inbox || []).filter(item => (
  item.type === 'join-request' && item.direction === 'outgoing' && item.status === 'pending'
)))
const inboxCount = computed(() => pendingInvitations.value.length + pendingJoinRequests.value.length)
const inviteTargetGroup = computed(() => groups.value.find(group => group.id === inviteTargetGroupId.value) || null)
/**
 * What the control beside each discovered group does here, by group id:
 * joining outright, asking, nothing (invite only), or already settled.
 */
const peerGroupActions = computed(() => new Map<string, ReturnType<typeof onlineGroupJoinAction>>(
  peers.value.flatMap(peer => peer.groups.map(group => [
    group.id,
    onlineGroupJoinAction(group, groups.value.map(member => member.id), outgoingJoinRequests.value.map(item => item.groupId))
  ]))
))
/** Why discovery is failing, in words the user can act on; '' when it is not. */
const discoveryFailure = computed<string>(() => describeDiscoveryFailure(
  state.value?.discovery,
  (key, args) => (args ? t(key, args) : t(key)),
  navigator.platform
))
const discoveryLive = computed(() => Boolean(state.value?.discovery.running) && !discoveryFailure.value)
const discoveryStatusLabel = computed(() => {
  if (discoveryFailure.value) return t('onlineGroups.statusFailing')
  return state.value?.discovery.running ? t('onlineGroups.statusDiscovering') : t('onlineGroups.statusIdle')
})
/** This machine's own safety code, for the other person to compare theirs with; '' until the channel has a certificate. */
const localSafetyCode = computed<string>(() => state.value?.discovery.local?.safetyCode || '')

function setNotice (value: string): void {
  notice.value = value
  window.setTimeout(() => {
    if (notice.value === value) notice.value = ''
  }, 4500)
}

function errorMessage (value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function syncIdentity (): void {
  if (!state.value || identityEditorOpen.value) return
  identityForm.displayName = state.value.identity.displayName
  identityForm.avatar = state.value.identity.avatar || ''
  identityForm.background = state.value.identity.background || 'aurora'
  identityForm.tags = [...(state.value.identity.tags || [])]
  identityForm.discoveryEnabled = state.value.identity.discoveryEnabled
  identityForm.advertiseGroups = state.value.identity.advertiseGroups
}

async function loadState (quiet = false): Promise<void> {
  if (!props.open) return
  if (!quiet) loading.value = true
  // Taken before the state is replaced: a banner that is explaining a failing discovery follows that failure.
  const failureBefore = discoveryFailure.value
  try {
    state.value = await api.getOnlineGroupState()
    if (!quiet || sharing.value) void manageTasks('status')
    syncIdentity()
    error.value = bannerAfterRead(error.value, { quiet, failureBefore, failureAfter: discoveryFailure.value })
    const target = inviteTargetGroupId.value
    const available = manageableGroups.value.some(group => group.id === target)
    if (target && !available && props.entry?.action === 'invite-lan') {
      // A removed group or changed role must never default to a different room.
      inviteTargetGroupId.value = ''
      error.value = t('connect.roomUnavailable')
    } else if (!available && props.entry?.action !== 'invite-lan') {
      inviteTargetGroupId.value = manageableGroups.value[0]?.id || ''
    }
  } catch (caught) {
    if (!quiet) error.value = errorMessage(caught)
  } finally {
    if (!quiet) loading.value = false
  }
}

async function saveIdentity (): Promise<void> {
  if (busy.value) return
  if (!identityForm.displayName.trim()) {
    error.value = t('onlineGroups.nameRequired')
    return
  }
  busy.value = true
  error.value = ''
  try {
    state.value = await api.saveOnlineGroupIdentity({
      displayName: identityForm.displayName,
      avatar: identityForm.avatar,
      background: identityForm.background,
      tags: [...identityForm.tags],
      discoveryEnabled: identityForm.discoveryEnabled,
      advertiseGroups: identityForm.advertiseGroups
    })
    syncIdentity()
    const failure = discoveryFailure.value
    if (failure) {
      // The identity was saved, but discovery is not reaching the LAN. Say
      // that instead of announcing a discovery that is not working.
      error.value = failure
      return
    }
    setNotice(identityForm.discoveryEnabled ? t('onlineGroups.discoveryStarted') : t('onlineGroups.identitySaved'))
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

function openIdentityEditor (): void {
  if (!identity.value) return
  identityForm.displayName = identity.value.displayName
  identityForm.avatar = identity.value.avatar || ''
  identityForm.background = identity.value.background || 'aurora'
  identityForm.tags = [...(identity.value.tags || [])]
  identityEditorOpen.value = true
}

/** Takes the four card fields from the shared editor; the discovery switches below are not its business. */
function patchIdentity (value: OnlineIdentityDraft): void {
  identityForm.displayName = value.displayName
  identityForm.avatar = value.avatar
  identityForm.background = value.background
  identityForm.tags = value.tags
}

async function saveIdentityEditor (): Promise<void> {
  await saveIdentity()
  if (!error.value) identityEditorOpen.value = false
}

function cancelIdentityEditor (): void {
  identityEditorOpen.value = false
  syncIdentity()
}

async function startDiscovery (): Promise<void> {
  identityForm.discoveryEnabled = true
  await saveIdentity()
}

async function stopDiscovery (): Promise<void> {
  identityForm.discoveryEnabled = false
  await saveIdentity()
}

async function refresh (): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    state.value = await api.refreshOnlineGroups()
    syncIdentity()
    setNotice(t('onlineGroups.refreshed'))
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

/**
 * What to say of a peer this instance cannot talk to; '' when it can. Nothing
 * is sent to the others, so they are not offered for invitations either.
 */
function peerProblem (peer: LanDiscoveredPeer): string {
  if (peer.link === 'outdated') return t('onlineGroups.peerOutdated')
  if (peer.link === 'invalid') return t('onlineGroups.peerInvalid')
  if (peer.link === 'untrusted') return t('onlineGroups.peerUntrusted')
  return ''
}

/**
 * Drops the ticks of the devices this instance cannot talk to. Nothing is sent
 * to them, so a tick on one would only look as if it would be invited.
 */
function pruneSelection (): void {
  if (selectedPeerIds.value.length === 0) return
  selectedPeerIds.value = selectedPeerIds.value.filter(id => {
    const peer = peers.value.find(item => item.instanceId === id)
    return !peer || !peerProblem(peer)
  })
}

// On every state: a device can turn untrusted between two readings, by what it announces.
watch(state, pruneSelection, { flush: 'sync' })

/**
 * Takes a peer's changed certificate as the one to know it by from now on, and
 * says what that did. Only a replacement made at the address this instance
 * already had recorded for the device is a clean success: one made at any other
 * address, a member row's or the announcement's, cannot be told from an impostor's.
 */
async function trustPeer (peer: LanDiscoveredPeer): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const next = await api.trustOnlineGroupPeer(peer.instanceId)
    state.value = next
    const report = describeTrustOutcome(next, peer, t)
    if (report.banner) {
      // A warning and a note that something went well do not belong on one
      // screen: whatever note is up goes, rather than standing beside it.
      notice.value = ''
      error.value = report.message
    } else setNotice(report.message)
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

/** Says this device is known. Its marker goes, here and on every card that carried it. */
async function acknowledgePeer (peer: LanDiscoveredPeer): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    state.value = await api.acknowledgeOnlineGroupPeer(peer.instanceId)
    setNotice(t('onlineGroups.peerAcknowledged', { name: peer.displayName }))
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

function togglePeer (peerId: string): void {
  selectedPeerIds.value = selectedPeerIds.value.includes(peerId)
    ? selectedPeerIds.value.filter(id => id !== peerId)
    : [...selectedPeerIds.value, peerId]
}

function openGroup (group: OnlineGroup, warning = ''): void {
  emit('openGroup', group.id, warning, toRaw(state.value))
  emit('close')
}

function openGroupById (groupId: string): void {
  const group = groups.value.find(item => item.id === groupId)
  if (group) openGroup(group)
}

async function createGroup (): Promise<void> {
  if (busy.value) return
  error.value = ''
  if (!createForm.name.trim()) {
    error.value = t('onlineGroups.nameRequired')
    return
  }
  busy.value = true
  try {
    const group = await api.createOnlineGroup({
      name: createForm.name.trim(),
      icon: createForm.icon.trim() || 'svg:globe',
      description: createForm.description.trim(),
      joinPolicy: createForm.joinPolicy
    })
    const invitedPeers = [...selectedPeerIds.value]
    if (invitedPeers.length > 0) {
      const result = await api.inviteOnlineGroupPeers(group.id, invitedPeers)
      if (result.errors.length > 0) error.value = result.errors.join('\n')
    }
    createDialogOpen.value = false
    createForm.name = ''
    createForm.description = ''
    createForm.joinPolicy = 'approval'
    selectedPeerIds.value = []
    await loadState(true)
    openGroup(group)
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

async function inviteSelectedToGroup (): Promise<void> {
  const group = inviteTargetGroup.value
  if (!group || selectedPeerIds.value.length === 0 || busy.value) return
  busy.value = true
  error.value = ''
  try {
    // A reactive array is a Proxy; the Electron bridge structured-clones its
    // arguments and rejects it ("An object could not be cloned").
    const result = await api.inviteOnlineGroupPeers(group.id, [...selectedPeerIds.value])
    if (result.errors.length > 0) error.value = result.errors.join('\n')
    else setNotice(t('onlineGroups.inviteSent', { count: result.invited }))
    selectedPeerIds.value = []
    await loadState(true)
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

/**
 * Asks to join a group someone else has. A group that needs no approval takes
 * this instance in on the spot and the chat opens; otherwise the request
 * waits for the owner or an admin, whose approval does the same without a
 * second acceptance here.
 */
async function requestJoin (peer: LanDiscoveredPeer, groupId: string): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await api.requestJoinOnlineGroup(peer.instanceId, groupId)
    await loadState(true)
    if (result.group) {
      const missed = result.deliveryErrors?.length || 0
      const warning = missed > 0
        ? t('onlineGroups.memberSyncPartial', {
            name: result.group.name,
            count: missed
          })
        : ''
      if (!warning) {
        setNotice(t('onlineGroups.joined', { name: result.group.name }))
      }
      openGroup(result.group, warning)
      return
    }
    setNotice(t('onlineGroups.joinRequested'))
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

async function acceptInvitation (item: OnlineGroupInboxItem): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const group = await api.acceptOnlineGroupInvitation(item.id)
    await loadState(true)
    const missed = group.deliveryErrors?.length || 0
    const warning = missed > 0
      ? t('onlineGroups.memberSyncPartial', {
          name: group.name,
          count: missed
        })
      : ''
    openGroup(group, warning)
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

async function declineInvitation (item: OnlineGroupInboxItem): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    state.value = await api.declineOnlineGroupInvitation(item.id)
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

async function decideJoinRequest (item: OnlineGroupInboxItem, approved: boolean): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await api.decideOnlineGroupJoinRequest(item.id, approved)
    state.value = result
    const missed = result.deliveryErrors?.length || 0
    // A requester on this version is in the moment the request is approved.
    // One on an older version still has an invitation to accept.
    if (!approved) setNotice(t('onlineGroups.joinRejected'))
    else if (missed > 0) {
      error.value = t('onlineGroups.deliveryPartial', { count: missed })
    } else {
      setNotice(item.directJoin ? t('onlineGroups.joinApprovedDirect') : t('onlineGroups.joinApproved'))
    }
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    busy.value = false
  }
}

function canManageGroup (group: OnlineGroup): boolean {
  return group.ownerPeerId === identity.value?.instanceId || group.accessRole === 'admin'
}

function humanCount (group: OnlineGroup): number {
  return group.members.filter(member => member.kind === 'human').length
}

function agentCount (group: OnlineGroup): number {
  return group.members.filter(member => member.kind === 'agent').length
}

function groupJoinPolicyLabel (group: OnlineGroup): string {
  return t(onlineGroupJoinPolicyOption(group.joinPolicy).label)
}

function groupOwnerProfile (group: OnlineGroup): {
  displayName: string
  avatar?: string
  background?: OnlineGroupBackground
  tags?: string[]
} {
  const owner = group.members.find(member => member.kind === 'human' && member.peerId === group.ownerPeerId)
  return {
    displayName: group.ownerName || owner?.peerName || '',
    avatar: owner?.avatar,
    background: owner?.background,
    tags: owner?.tags
  }
}

async function enter (entry?: GroupEntry) {
  if (entry) {
    const online = entry.action.endsWith('-online')
    activeTab.value = online ? 'connect' : entry.action === 'inbox-lan' ? 'inbox' : 'discover'
    createDialogOpen.value = entry.action === 'create-lan'
    selectedPeerIds.value = []
    inviteTargetGroupId.value = entry.action === 'invite-lan' ? entry.groupId || '' : ''
    error.value = notice.value = ''
  }
  if (activeTab.value === 'connect') return
  await loadState()
  if (!entry?.itemId && entry?.action !== 'invite-lan') return
  await nextTick()
  if (typeof requestAnimationFrame === 'function') await new Promise(requestAnimationFrame)
  if (!props.open || props.entry !== entry) return
  if (entry?.action === 'inbox-lan' && entry.itemId) {
    const node = Array.from(dialog.value?.querySelectorAll<HTMLElement>('[data-inbox]') ?? [])
      .find(el => el.dataset.inbox === entry.itemId && (!entry.groupId || entry.groupId === el.dataset.groupId))
    if (!markNotificationTarget(node)) setNotice(t('connect.entryExpired'))
  }
  if (entry?.action === 'invite-lan' && inviteTargetGroupId.value) {
    markNotificationTarget(dialog.value?.querySelector<HTMLElement>('.online-invite-existing'))
  }
}
watch(
  () => props.open,
  (open) => {
    if (open) {
      void enter(props.entry)
      pollTimer = setInterval(() => { if (activeTab.value !== 'connect') void loadState(true) }, 4000)
      changeCleanup?.()
      changeCleanup = api.onOnlineGroupsChanged?.(() => { void loadState(true) }) || null
    } else {
      activeTab.value = 'discover'
      selectedPeerIds.value = []
      identityEditorOpen.value = false
      createDialogOpen.value = false
      if (pollTimer) clearInterval(pollTimer)
      pollTimer = null
      changeCleanup?.()
      changeCleanup = null
    }
  },
  { immediate: true }
)
watch(() => props.entry, (value, prior) => {
  if (props.open && prior && value) void enter(value)
})
watch(activeTab, (tab, previous) => {
  if (props.open && tab !== 'connect' && previous === 'connect') void loadState()
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
  changeCleanup?.()
})
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame :escape-dismiss="false" :open="Boolean(props.open)" @close="emit('close')"><template #title v-if="props.open">{{ $t('onlineGroups.title') }}</template><div v-if="props.open" class="online-groups-backdrop" @click.self="emit('close')">
      <UiDialogSurface><section ref="dialog" class="online-groups-dialog" role="dialog" :aria-label="$t('onlineGroups.title')">
        <header class="online-groups-header">
          <div class="online-groups-heading">
            <span class="online-groups-logo" aria-hidden="true">◎</span>
            <h2>{{ $t('onlineGroups.title') }}</h2>
          </div>
          <UiButton variant="ghost" size="icon-sm" class="online-groups-close" type="button" :aria-label="$t('common.close')" @click="emit('close')">
            <span aria-hidden="true">✕</span>
          </UiButton>
        </header>

        <div v-if="activeTab !== 'connect'" class="online-profile-strip">
          <OnlineIdentityCard tone="plain"
            :profile="{
              displayName: identityForm.displayName || $t('onlineGroups.displayName'),
              avatar: identityForm.avatar,
              background: identityForm.background,
              tags: identityForm.tags
            }"
            editable
            @edit="openIdentityEditor"
          />
          <div class="online-profile-controls">
            <label class="online-checkbox">
              <UiCheckbox as-child><input v-model="identityForm.advertiseGroups" type="checkbox" @change="saveIdentity" /></UiCheckbox>
              <span>{{ $t('onlineGroups.advertiseGroups') }}</span>
            </label>
            <div class="online-identity-actions">
              <UiButton variant="secondary" size="sm" v-if="!identity?.discoveryEnabled" class="online-btn accent" type="button" :disabled="busy" @click="startDiscovery">
                {{ $t('onlineGroups.startDiscovery') }}
              </UiButton>
              <UiButton variant="secondary" size="sm" v-else class="online-btn" type="button" :disabled="busy" @click="stopDiscovery">
                {{ $t('onlineGroups.stopDiscovery') }}
              </UiButton>
            </div>
          </div>
        </div>

        <div v-if="identityEditorOpen" class="online-identity-editor-backdrop" @click.self="cancelIdentityEditor">
          <section class="online-identity-editor" role="dialog" :aria-label="$t('onlineGroups.editIdentity')">
            <header>
              <strong>{{ $t('onlineGroups.editIdentity') }}</strong>
              <UiButton variant="secondary" size="sm" type="button" :aria-label="$t('common.close')" @click="cancelIdentityEditor">✕</UiButton>
            </header>
            <!-- The card as other worlds will see it, following every edit. -->
            <OnlineIdentityCard :profile="identityForm" />
            <OnlineIdentityFields :model-value="identityForm" :disabled="busy" @update:model-value="patchIdentity" />
            <footer>
              <UiButton variant="secondary" size="sm" class="online-btn" type="button" @click="cancelIdentityEditor">{{ $t('common.cancel') }}</UiButton>
              <UiButton variant="default" size="sm" class="online-btn primary" type="button" :disabled="busy" @click="saveIdentityEditor">{{ $t('common.save') }}</UiButton>
            </footer>
          </section>
        </div>

        <div v-if="error && activeTab !== 'connect'" class="online-banner error">
          <span>{{ error }}</span>
          <UiButton variant="secondary" size="sm" type="button" @click="error = ''">✕</UiButton>
        </div>
        <div v-else-if="notice && activeTab !== 'connect'" class="online-banner notice">{{ notice }}</div>

        <UiButtonGroup variant="segmented" class="online-tabs" :aria-label="$t('onlineGroups.title')">
          <UiButton v-if="api.connect" variant="secondary" size="sm" type="button" :class="{ active: activeTab === 'connect' }" :aria-pressed="activeTab === 'connect'" @click="activeTab = 'connect'">
            {{ $t('connect.groups') }}
          </UiButton>
          <UiButton variant="secondary" size="sm" type="button" :class="{ active: activeTab === 'discover' }" :aria-pressed="activeTab === 'discover'" @click="activeTab = 'discover'">
            {{ $t('connect.lanDiscover') }}<span class="online-tab-count">{{ peers.length }}</span>
          </UiButton>
          <UiButton variant="secondary" size="sm" type="button" :class="{ active: activeTab === 'groups' }" :aria-pressed="activeTab === 'groups'" @click="activeTab = 'groups'">
            {{ $t('connect.lanGroups') }}<span class="online-tab-count">{{ groups.length }}</span>
          </UiButton>
          <UiButton variant="secondary" size="sm" type="button" :class="{ active: activeTab === 'inbox' }" :aria-pressed="activeTab === 'inbox'" @click="activeTab = 'inbox'">
            {{ $t('onlineGroups.tabInbox') }}<span v-if="inboxCount" class="online-tab-badge">{{ inboxCount }}</span>
          </UiButton>
        </UiButtonGroup>

            <div v-if="!loading && activeTab === 'discover'" class="online-status-card">
              <div class="online-status-copy">
                <span class="online-status-dot" :class="{ live: discoveryLive }" />
                <strong>{{ discoveryStatusLabel }}</strong>
                <small>
                  {{ $t('onlineGroups.statusDetail', {
                    count: peers.length,
                    address: state?.localAddresses?.[0] || $t('onlineGroups.noLanAddress'),
                    port: state?.serverPort || 19529
                  }) }}
                </small>
              </div>
              <!-- This machine's own code, which the other person compares theirs with: where the eye lands first. -->
              <OnlineGroupTrustMark v-if="localSafetyCode" class="online-status-code" own :safety-code="localSafetyCode" />
              <div class="online-status-meta">
                <span>{{ $t('onlineGroups.multicast', { address: state?.discovery.multicastAddress || '239.255.76.87' }) }}</span>
                <ServerInviteJoin @joined="group => { void loadState(true); openGroup(group) }" />
                <UiButton variant="default" size="sm" class="online-create-trigger" type="button" :disabled="busy" @click="createDialogOpen = true"><UiIcon name="message-plus" />{{ $t('connect.lanCreate') }}</UiButton>
                <UiButton variant="secondary" size="sm" class="online-btn small" type="button" :disabled="busy" @click="refresh">{{ $t('onlineGroups.refresh') }}</UiButton>
              </div>
            </div>
            <p v-if="!loading && activeTab === 'discover' && discoveryFailure" class="online-status-error">
              <span>{{ discoveryFailure }}</span>
              <small v-if="state?.discovery.error">{{ state.discovery.error }}</small>
            </p>

        <ConnectPanel v-if="activeTab === 'connect'" tab="groups" :entry="entry" />
        <div v-else-if="loading" class="online-loading">{{ $t('onlineGroups.loading') }}</div>

        <main v-else class="online-content">
          <section v-if="activeTab === 'discover'" class="online-discover">
            <div class="online-discover-grid">
              <section class="online-panel">
                <div class="online-panel-title-row">
                  <h3>{{ $t('onlineGroups.peersTitle') }}</h3>
                  <span class="online-panel-count">{{ peers.length }}</span>
                </div>
                <div v-if="selectedPeerIds.length > 0" class="online-selection-actions">
                  <div class="online-selected-peers">
                    <span>{{ $t('onlineGroups.selectedPeers', { count: selectedPeerIds.length }) }}</span>
                    <UiButton variant="ghost" size="sm" type="button" @click="selectedPeerIds = []">{{ $t('onlineGroups.clearSelection') }}</UiButton>
                  </div>
                <div v-if="manageableGroups.length > 0" class="online-invite-existing">
                  <h4>{{ $t('onlineGroups.inviteToExisting') }}</h4>
                  <UiNativeSelect as-child><select v-model="inviteTargetGroupId">
                    <option v-for="group in manageableGroups" :key="group.id" :value="group.id">
                      {{ group.icon || 'svg:globe' }} {{ group.name }}
                    </option>
                  </select></UiNativeSelect>
                  <UiButton variant="secondary" size="sm"
                    class="online-btn wide"
                    type="button"
                    :disabled="busy || !inviteTargetGroup || !canManageGroup(inviteTargetGroup) || selectedPeerIds.length === 0"
                    @click="inviteSelectedToGroup"
                  >
                    {{ $t('onlineGroups.inviteSelected', { count: selectedPeerIds.length }) }}
                  </UiButton>
                </div>
                </div>
                <div v-if="sharing" class="online-peer-group-row">
                  <span>{{ $t('onlineGroups.taskSharing', {
                    name: sharing.name || sharing.safetyCode,
                    access: $t(sharing.shareTeam ? 'onlineGroups.teamControl' : sharing.control ? 'onlineGroups.taskControl' : 'onlineGroups.taskRead'),
                    minutes: Math.ceil(sharing.remainingSeconds / 60)
                  }) }}<template v-if="sharing.shareRooms"> · {{ $t('onlineGroups.sharingLocalRooms') }}</template></span>
                  <UiButton variant="ghost" size="sm" type="button" :disabled="busy" @click="manageTasks('revoke')">
                    {{ $t('onlineGroups.taskRevoke') }}
                  </UiButton>
                </div>
                <div v-if="peers.length === 0" class="online-empty">
                  <span>◎</span>
                  <strong>{{ $t('onlineGroups.noPeers') }}</strong>
                  <p>{{ discoveryFailure || $t('onlineGroups.noPeersHint') }}</p>
                  <UiButton variant="secondary" size="sm" v-if="!identity?.discoveryEnabled" class="online-btn accent" type="button" :disabled="busy" @click="startDiscovery">
                    {{ $t('onlineGroups.startDiscovery') }}
                  </UiButton>
                </div>
                <div v-else class="online-peer-list">
                  <article v-for="peer in peers" :key="peer.instanceId" class="online-peer-card" :class="{ selected: selectedPeerIds.includes(peer.instanceId) }">
                    <UiButton variant="ghost" size="row"
                      class="online-peer-select"
                      :aria-pressed="selectedPeerIds.includes(peer.instanceId)"
                      type="button"
                      :disabled="Boolean(peerProblem(peer))"
                      @click="togglePeer(peer.instanceId)"
                    >
                      <OnlineIdentityCard
                        compact
                        :profile="{
                          displayName: peer.displayName,
                          avatar: peer.avatar,
                          background: peer.background,
                          tags: peer.tags
                        }"
                      />
                      <span class="online-peer-check" aria-hidden="true">{{ selectedPeerIds.includes(peer.instanceId) ? '✓' : '' }}</span>
                    </UiButton>
                    <div class="online-peer-meta">{{ peer.address }} · v{{ peer.appVersion || '?' }}</div>
                    <!-- How well this device is known, and the code to compare it by. The marker stays until the person says they know it. -->
                    <div v-if="peer.freshness || peer.safetyCode" class="online-peer-trust">
                      <OnlineGroupTrustMark :freshness="peer.freshness" :safety-code="peer.safetyCode" />
                      <UiButton variant="ghost" size="sm" v-if="peer.freshness" class="online-link" type="button" :disabled="busy" @click="acknowledgePeer(peer)">
                        {{ $t('onlineGroups.acknowledgePeer') }}
                      </UiButton>
                    </div>
                    <div v-if="peer.link === 'secure' && peer.safetyCode && peer.hostname === 'WorldBase Mobile' && api.manageTaskSharing"
                      class="online-peer-group-row">
                      <UiButton variant="ghost" size="sm" class="online-link" type="button" :disabled="busy" @click="manageTasks('grant', peer)">
                        {{ $t('onlineGroups.shareTasks') }}
                      </UiButton>
                    </div>
                    <!-- A peer that cannot be reached in private says why here, and what can be done about it. -->
                    <div v-if="peerProblem(peer)" class="online-peer-note">
                      <span>{{ peerProblem(peer) }}</span>
                      <UiButton variant="ghost" size="sm" v-if="peer.link === 'untrusted'" class="online-link" type="button" :disabled="busy" @click="trustPeer(peer)">
                        {{ $t('onlineGroups.trustPeer') }}
                      </UiButton>
                    </div>
                    <div v-else-if="peer.profileError" class="online-peer-note">{{ $t('onlineGroups.peerProfileError', { error: peer.profileError }) }}</div>
                    <div v-if="peer.groups.length > 0" class="online-peer-groups">
                      <div v-for="group in peer.groups" :key="group.id" class="online-peer-group-row">
                        <span><UiIconText :text="group.icon || 'svg:globe'" /> {{ group.name }}</span>
                        <small>{{ $t('onlineGroups.memberCount', { count: group.memberCount }) }}</small>
                        <!-- One control, and what it does follows the group's own rule for joining. -->
                        <UiButton variant="ghost" size="sm"
                          v-if="peerGroupActions.get(group.id) === 'joined'"
                          class="online-link"
                          type="button"
                          @click="openGroupById(group.id)"
                        >
                          {{ $t('onlineGroups.openChat') }}
                        </UiButton>
                        <span v-else-if="peerGroupActions.get(group.id) === 'invite-only'" class="online-peer-group-state">
                          {{ $t('onlineGroups.joinPolicyInviteOnly') }}
                        </span>
                        <span v-else-if="peerGroupActions.get(group.id) === 'pending'" class="online-peer-group-state">
                          {{ $t('onlineGroups.requestPending') }}
                        </span>
                        <UiButton variant="ghost" size="sm" v-else class="online-link" type="button" :disabled="busy" @click="requestJoin(peer, group.id)">
                          {{ peerGroupActions.get(group.id) === 'open' ? $t('onlineGroups.join') : $t('onlineGroups.requestJoin') }}
                        </UiButton>
                      </div>
                    </div>
                  </article>
                </div>
              </section>
            </div>
          </section>

          <section v-else-if="activeTab === 'groups'" class="online-groups-tab">
            <div v-if="groups.length === 0" class="online-empty">
              <span><UiIcon name="globe" /></span>
              <strong>{{ $t('onlineGroups.noGroups') }}</strong>
              <p>{{ $t('onlineGroups.noGroupsHint') }}</p>
              <UiButton variant="secondary" size="sm" class="online-btn accent" type="button" @click="activeTab = 'discover'">{{ $t('onlineGroups.findPeers') }}</UiButton>
            </div>
            <div v-else class="online-group-card-grid">
              <article v-for="group in groups" :key="group.id" class="online-group-card">
                <header>
                  <span class="online-group-icon"><UiIconText :text="group.icon || 'svg:globe'" /></span>
                  <div>
                    <strong>{{ group.name }}</strong>
                  </div>
                </header>
                <OnlineIdentityCard compact :profile="groupOwnerProfile(group)" />
                <p>{{ group.description || $t('onlineGroups.noDescription') }}</p>
                <div class="online-group-stats">
                  <span>{{ $t('onlineGroups.humanCount', { count: humanCount(group) }) }}</span>
                  <span>{{ $t('onlineGroups.agentCount', { count: agentCount(group) }) }}</span>
                  <span>{{ groupJoinPolicyLabel(group) }}</span>
                  <span v-if="canManageGroup(group) && group.ownerPeerId !== identity?.instanceId" class="admin">
                    {{ $t('onlineGroups.youAreAdmin') }}
                  </span>
                </div>
                <footer>
                  <UiButton variant="default" size="sm" class="online-btn primary" type="button" @click="openGroup(group)">{{ $t('onlineGroups.openChat') }}</UiButton>
                  <UiButton variant="secondary" size="sm"
                    v-if="canManageGroup(group)"
                    class="online-btn"
                    type="button"
                    @click="inviteTargetGroupId = group.id; activeTab = 'discover'"
                  >
                    {{ $t('onlineGroups.inviteMembers') }}
                  </UiButton>
                </footer>
              </article>
            </div>
          </section>

          <section v-else class="online-inbox">
            <div class="online-panel">
              <h3>{{ $t('onlineGroups.pendingInvitations') }}</h3>
              <p v-if="pendingInvitations.length === 0" class="online-empty-inline">{{ $t('onlineGroups.noInvitations') }}</p>
              <article v-for="item in pendingInvitations" :key="item.id" class="online-inbox-card" tabindex="-1" :data-inbox="item.id" :data-group-id="item.groupId">
                <!-- Who sent it, and how well that device is known: the marker and code are here to decide by, not to act on. -->
                <div class="online-inbox-who">
                  <OnlineIdentityCard
                    compact
                    :profile="{
                      displayName: item.fromName,
                      avatar: item.fromAvatar,
                      background: item.fromBackground,
                      tags: item.fromTags
                    }"
                  />
                  <OnlineGroupTrustMark
                    v-if="item.fromFreshness || item.fromSafetyCode"
                    :freshness="item.fromFreshness"
                    :safety-code="item.fromSafetyCode"
                    at-delivery
                  />
                </div>
                <div class="online-inbox-copy">
                  <strong><span aria-hidden="true"><UiIconText :text="item.groupIcon || 'svg:globe'" /></span> {{ item.groupName }}</strong>
                  <p>{{ item.groupDescription || $t('onlineGroups.noDescription') }}</p>
                </div>
                <div class="online-inbox-actions">
                  <UiButton variant="secondary" size="sm" class="online-btn small" type="button" :disabled="busy" @click="declineInvitation(item)">{{ $t('onlineGroups.decline') }}</UiButton>
                  <UiButton variant="secondary" size="sm" class="online-btn small accent" type="button" :disabled="busy" @click="acceptInvitation(item)">{{ $t('onlineGroups.accept') }}</UiButton>
                </div>
              </article>
            </div>

            <div class="online-panel">
              <h3>{{ $t('onlineGroups.pendingJoinRequests') }}</h3>
              <p v-if="pendingJoinRequests.length === 0" class="online-empty-inline">{{ $t('onlineGroups.noJoinRequests') }}</p>
              <article v-for="item in pendingJoinRequests" :key="item.id" class="online-inbox-card" tabindex="-1" :data-inbox="item.id" :data-group-id="item.groupId">
                <div class="online-inbox-who">
                  <OnlineIdentityCard
                    compact
                    :profile="{
                      displayName: item.fromName,
                      avatar: item.fromAvatar,
                      background: item.fromBackground,
                      tags: item.fromTags
                    }"
                  />
                  <!-- How well the requester's device is known, the code as it was when this arrived, and, when a member passed the request on, whose word that code is. -->
                  <OnlineGroupTrustMark
                    v-if="item.fromFreshness || item.fromSafetyCode || item.forwardedBy"
                    :freshness="item.fromFreshness"
                    :safety-code="item.fromSafetyCode"
                    :relayed-by="forwarderName(item)"
                    at-delivery
                  />
                </div>
                <div class="online-inbox-copy">
                  <strong><span aria-hidden="true"><UiIconText :text="item.groupIcon || 'svg:globe'" /></span> {{ item.groupName }}</strong>
                </div>
                <div class="online-inbox-actions">
                  <UiButton variant="secondary" size="sm" class="online-btn small" type="button" :disabled="busy" @click="decideJoinRequest(item, false)">{{ $t('onlineGroups.reject') }}</UiButton>
                  <UiButton variant="secondary" size="sm" class="online-btn small accent" type="button" :disabled="busy" @click="decideJoinRequest(item, true)">{{ $t('onlineGroups.approve') }}</UiButton>
                </div>
              </article>
            </div>

            <UiFloatingSurface v-if="outgoingJoinRequests.length > 0"><div  class="online-panel">
              <h3>{{ $t('onlineGroups.outgoingRequests') }}</h3>
              <article v-for="item in outgoingJoinRequests" :key="item.id" class="online-inbox-card">
                <span class="online-group-icon"><UiIconText :text="item.groupIcon || 'svg:globe'" /></span>
                <div class="online-inbox-copy">
                  <strong>{{ item.groupName }}</strong>
                  <small>{{ item.fromName }} · {{ $t('onlineGroups.waitingOwner') }}</small>
                </div>
              </article>
            </div></UiFloatingSurface>
          </section>
        </main>
      </section></UiDialogSurface>
    </div>
    <UiDialogFrame :open="props.open && createDialogOpen" :escape-dismiss="!busy" @close="createDialogOpen = false">
      <template #title>{{ $t('connect.lanCreate') }}</template>
      <div v-if="props.open && createDialogOpen" class="online-create-backdrop" @click.self="!busy && (createDialogOpen = false)">
        <UiDialogSurface>
          <form class="online-create-dialog" @submit.prevent="createGroup">
            <header class="online-panel-title-row">
              <h3>{{ $t('connect.lanCreate') }}</h3>
              <UiButton variant="ghost" size="icon-sm" type="button" :disabled="busy" :aria-label="$t('common.close')" @click="createDialogOpen = false"><span aria-hidden="true">✕</span></UiButton>
            </header>
            <p>{{ $t('connect.lanHint') }}</p>
            <p v-if="error" class="online-create-error" role="alert">{{ error }}</p>


                <div class="online-form-grid">
                  <label class="online-field icon">
                    <span>{{ $t('onlineGroups.icon') }}</span>
                    <UiIconPicker v-model="createForm.icon" />
                  </label>
                  <label class="online-field grow">
                    <span>{{ $t('onlineGroups.groupName') }}</span>
                    <UiInput as-child><input v-model="createForm.name" maxlength="80" :placeholder="$t('onlineGroups.groupNamePlaceholder')" /></UiInput>
                  </label>
                </div>
                <label class="online-field">
                  <span>{{ $t('onlineGroups.description') }}</span>
                  <UiTextarea as-child><textarea v-model="createForm.description" rows="2" maxlength="1000" /></UiTextarea>
                </label>
                <!-- Chosen here, and changeable later by the owner in the group settings. -->
                <label class="online-field">
                  <span>{{ $t('onlineGroups.joinPolicy') }}</span>
                  <UiNativeSelect as-child><select v-model="createForm.joinPolicy">
                    <option v-for="option in ONLINE_GROUP_JOIN_POLICY_OPTIONS" :key="option.id" :value="option.id">
                      {{ $t(option.label) }}
                    </option>
                  </select></UiNativeSelect>
                </label>
                <p class="online-join-hint">{{ createJoinPolicyHint }}</p>
                <div class="online-selected-peers">
                  <span>{{ $t('onlineGroups.selectedPeers', { count: selectedPeerIds.length }) }}</span>
                  <UiButton variant="ghost" size="sm" class="online-link" type="button" :disabled="selectedPeerIds.length === 0" @click="selectedPeerIds = []">
                    {{ $t('onlineGroups.clearSelection') }}
                  </UiButton>
                </div>
                <UiButton variant="default" size="sm" class="online-btn primary wide" type="button" :disabled="busy || !createForm.name.trim()" @click="createGroup">
                  {{ $t('onlineGroups.createGroup') }}
                </UiButton>


          </form>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.online-groups-backdrop {
  position: fixed;
  inset: 0;
  z-index: 12000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(11, 18, 28, 0.56);
  backdrop-filter: none;
}
.online-groups-dialog {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(980px, 95vw);
  height: min(760px, 90vh);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--app-border-strong) 72%, transparent);
  @apply rounded-xl;
  background:
    var(--ui-surface);
  box-shadow: none;
  @apply text-foreground;
}
.online-groups-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 8px 14px 8px 18px;
  border-bottom: 1px solid var(--app-border);
}
.online-groups-heading {
  display: flex;
  align-items: center;
  gap: 9px;
}
.online-groups-logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 27px;
  height: 27px;
  @apply rounded-sm;
  background: linear-gradient(145deg, color-mix(in srgb, var(--app-accent-strong) 24%, transparent), color-mix(in srgb, var(--app-accent-soft) 80%, transparent));
  @apply text-(--app-accent-strong) text-[length:15px];
}
.online-groups-heading h2 {
  margin: 0;
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
}
.online-groups-close {
  display: inline-flex;
  width: 28px;
  margin-right: 2px;
  @apply cursor-pointer;
}
.online-groups-close:hover {
  @apply text-foreground;
}
.online-profile-strip {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 18px;
  border-bottom: 1px solid var(--app-border);
  background: color-mix(in srgb, var(--app-panel-muted) 58%, transparent);
}
.online-profile-strip > :first-child {
  flex: 0 1 330px;
  min-width: 210px;
}
.online-profile-controls {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  margin-left: auto;
}
.online-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.online-field > span {
  @apply text-(--app-text-faint) text-ui-caption;
  font-weight: 650;
  letter-spacing: normal;
  @apply uppercase;
}
.online-field input,
.online-field textarea,
.online-field select,
.online-invite-existing select {
  width: 100%;
}
.online-identity-editor-backdrop {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 22px;
  background: rgba(10, 17, 27, 0.42);
  backdrop-filter: none;
}
.online-identity-editor {
  display: flex;
  flex-direction: column;
  gap: 13px;
  width: min(440px, 100%);
  max-height: 100%;
  overflow-y: auto;
  padding: 15px;
  border: 1px solid color-mix(in srgb, var(--app-border-strong) 78%, transparent);
  @apply rounded-lg [background:var(--app-panel)];
  box-shadow: none;
}
.online-identity-editor > header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 2px 2px;
}
.online-identity-editor > header strong {
  @apply text-ui-caption;
}
.online-identity-editor > header button {
  display: inline-flex;
  width: 26px;
  @apply cursor-pointer;
}
.online-identity-editor > footer {
  display: flex;
  justify-content: flex-end;
  gap: 7px;
  padding-top: 2px;
}
/* What the chosen way of joining means, under the select that chooses it. */
.online-join-hint {
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.45;
}
/* A group this instance cannot act on from the Discover tab, or already has. */
.online-peer-group-state {
  @apply text-(--app-text-faint) text-ui-caption whitespace-nowrap;
}
.online-group-stats span.admin {
  background: color-mix(in srgb, #58a6ff 16%, var(--app-panel));
  @apply text-(--app-accent-strong);
}
.online-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  @apply text-muted-foreground text-ui-caption whitespace-nowrap;
}
.online-identity-actions {
  display: flex;
  gap: 7px;
}
.online-btn {
  @apply cursor-pointer;
}
.online-btn:disabled {
  opacity: 0.48;
  @apply cursor-not-allowed;
}
.online-btn.wide {
  width: 100%;
}
.online-link {
  @apply cursor-pointer;
}
.online-link:disabled {
  opacity: 0.4;
  @apply cursor-not-allowed;
}
.online-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 22px;
  border-bottom: 1px solid var(--app-border);
  @apply text-ui-caption;
}
.online-banner.error {
  background: color-mix(in srgb, var(--app-danger) 12%, transparent);
  @apply text-(--app-danger);
  white-space: pre-line;
}
.online-banner.notice {
  background: color-mix(in srgb, var(--app-accent-strong) 10%, transparent);
  @apply text-(--app-accent-strong);
}
.online-banner button {
  @apply cursor-pointer;
}
.online-tab-count,
.online-tab-badge {
  min-width: 18px;
  padding: 1px 5px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-(--app-text-faint) text-ui-caption text-center; corner-shape: round;
}
.online-tab-badge {
  background: color-mix(in srgb, var(--app-accent-strong) 20%, transparent);
  @apply text-(--app-accent-strong);
}
.online-content {
  min-height: 0;
  flex: 1;
  overflow: hidden;
}
.online-loading {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  @apply text-muted-foreground text-ui-caption;
}
.online-discover,
.online-inbox {
  height: 100%;
  overflow-y: auto;
  padding: 13px 18px 20px;
}
.online-status-card {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 16px;
  padding: 13px 15px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-card)];
  background: color-mix(in srgb, var(--app-panel-muted) 62%, transparent);
}
/* This machine's own safety code, beside the status: a size up from the codes on the cards, to be read off the screen. */
.online-status-card .online-status-code {
  padding: 3px 10px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)] text-ui-caption;
}
.online-status-copy {
  display: grid;
  grid-template-columns: auto auto;
  grid-template-rows: auto auto;
  column-gap: 8px;
  align-items: center;
}
.online-status-copy small {
  grid-column: 2;
  @apply text-(--app-text-faint) text-ui-caption;
}
.online-status-dot {
  grid-row: span 2;
  width: 9px;
  height: 9px;
  @apply rounded-[50%] [background:var(--app-text-faint)]; corner-shape: round;
  box-shadow: none;
}
.online-status-dot.live {
  background: #3bb273;
  box-shadow: none;
}
.online-status-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-left: auto;
  @apply text-(--app-text-faint) text-ui-caption;
}
.online-status-error {
  margin: 7px 2px 0;
  @apply text-(--app-danger) text-ui-caption;
}
.online-status-error small {
  display: block;
  margin-top: 2px;
  @apply text-(--app-text-faint) text-ui-caption;
  user-select: text;
}
.online-discover-grid {
  display: grid;
  grid-template-columns: minmax(280px, 0.88fr) minmax(360px, 1.35fr);
  gap: 12px;
  margin-top: 12px;
  align-items: start;
}
.online-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-card)];
  background: color-mix(in srgb, var(--app-panel) 88%, var(--app-panel-muted));
}
.online-panel h3,
.online-invite-existing h4 {
  margin: 0;
  @apply text-ui-caption;
}
.online-panel-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.online-panel-count {
  min-width: 20px;
  padding: 1px 6px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-(--app-text-faint) text-ui-caption text-center; corner-shape: round;
}
.online-empty-inline {
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.5;
  margin: 0;
}
.online-form-grid {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.online-field.icon {
  width: 58px;
  flex: 0 0 58px;
}
.online-field.grow {
  flex: 1;
}
.online-selected-peers {
  display: flex;
  align-items: center;
  justify-content: space-between;
  @apply text-muted-foreground text-ui-caption;
}
.online-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 220px;
  padding: 24px;
  border: 1px dashed color-mix(in srgb, var(--app-border) 74%, transparent);
  @apply rounded-[var(--ui-radius-card)] text-muted-foreground text-center;
}
.online-empty > span {
  @apply text-(--app-accent-strong) text-ui-title;
}
.online-empty p {
  max-width: 280px;
  margin: 0;
  @apply text-ui-caption;
  line-height: 1.55;
}
.online-peer-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
  max-height: none;
  overflow: visible;
}
.online-peer-card {
  /* Keeps its own height: squeezed to fit the list, it clips its last lines, the trust button among them. */
  flex: none;
  border: 1px solid var(--app-border);
  @apply rounded-md [background:var(--app-panel)];
  overflow: hidden;
}
.online-peer-card.selected {
  border-color: color-mix(in srgb, var(--app-accent-strong) 60%, var(--app-border));
  background: color-mix(in srgb, var(--app-accent-soft) 38%, var(--app-panel));
}
.online-peer-select {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: auto;
  min-height: 64px;
  padding: 8px 10px;
  white-space: normal;
  @apply cursor-pointer;
}
.online-peer-select :deep(.identity-card) {
  flex: 1;
  min-width: 0;
  border-color: transparent;
  box-shadow: none;
}
.online-peer-meta {
  padding: 0 12px 7px 15px;
  @apply text-muted-foreground text-ui-caption;
}
.online-peer-select:disabled {
  @apply cursor-default;
  opacity: 0.62;
}
/* The card clips whatever sticks out of it, the browser's own focus ring included, so the ring is drawn inside. */
/* A row under the address: the text takes what is left of it, and a button sits at its end. */
.online-peer-trust,
.online-peer-note {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 10px;
  margin: 0;
  padding: 0 12px 8px 15px;
  @apply text-ui-caption;
  line-height: 1.45;
}
.online-peer-trust {
  align-items: center;
  padding-bottom: 7px;
}
.online-peer-note {
  /* The button sits on the baseline of the text's last line, whatever the line count.
     The flex-end before it is for engines without `last baseline`. */
  align-items: flex-end;
  align-items: last baseline;
  @apply text-(--app-warning);
}
.online-peer-trust > :first-child,
.online-peer-note > span {
  flex: 1 1 160px;
  min-width: 0;
}
.online-inbox-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.online-inbox-copy strong {
  overflow: hidden;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.online-inbox-copy small,
.online-inbox-copy p {
  overflow: hidden;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.45;
  @apply text-ellipsis;
}
.online-inbox-copy p {
  margin: 2px 0 0;
}
.online-peer-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 19px;
  height: 19px;
  flex: 0 0 19px;
  margin-left: auto;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-sm)];
  color: var(--app-accent-contrast, #fff);
  @apply text-ui-caption;
}
.online-peer-card.selected .online-peer-check {
  border-color: var(--app-accent-strong);
  @apply [background:var(--app-accent-strong)];
}
.online-peer-groups {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 10px 8px;
  border-top: 1px solid var(--app-border);
  background: color-mix(in srgb, var(--app-panel-muted) 54%, transparent);
}
.online-peer-group-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 8px;
  @apply text-ui-caption;
}
.online-peer-group-row > span {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}
.online-invite-existing {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 10px;
  border-top: 1px solid var(--app-border);
}
.online-groups-tab {
  height: 100%;
  overflow-y: auto;
  padding: 13px 18px 20px;
}
.online-group-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.online-group-card {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 14px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-card)] [background:var(--app-panel)];
}
.online-group-card header {
  display: flex;
  align-items: center;
  gap: 10px;
}
.online-group-card header > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.online-group-card header strong {
  overflow: hidden;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.online-group-card header small,
.online-group-card > p {
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.45;
}
.online-group-card :deep(.identity-card) {
  border-color: color-mix(in srgb, var(--app-border) 70%, transparent);
  box-shadow: none;
}
.online-group-card > p {
  flex: 1;
  margin: 0;
}
.online-group-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: 0 0 34px;
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-accent-strong) 12%, var(--app-panel-muted));
  @apply text-[length:17px];
}
.online-group-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.online-group-stats span {
  padding: 2px 7px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-muted-foreground text-ui-caption; corner-shape: round;
}
.online-group-card footer {
  display: flex;
  gap: 6px;
}
.online-group-card footer .primary {
  flex: 1;
}
.online-inbox {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.online-inbox-card {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)];
}
/* Who sent it, and how well that device is known: one block beside what they sent. */
.online-inbox-who {
  display: flex;
  flex: 0 1 190px;
  flex-direction: column;
  gap: 5px;
  min-width: 150px;
}
.online-inbox-copy {
  flex: 1;
  min-width: 120px;
}
.online-inbox-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 5px;
}
@media (max-width: 860px) {
  .online-profile-strip {
    flex-wrap: wrap;
  }
  .online-profile-strip > :first-child {
    flex-basis: 100%;
  }
  .online-profile-controls {
    width: 100%;
    margin-left: 0;
  }
  .online-discover-grid {
    grid-template-columns: 1fr;
  }
}
.online-peer-select:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }

.online-groups-backdrop { padding:28px; background:rgb(0 0 0 / .3); backdrop-filter:none; }
.online-groups-dialog { width:min(960px,calc(100vw - 56px)); height:min(760px,calc(100vh - 48px)); }
.online-groups-dialog .online-groups-header { min-height:56px; padding:12px 24px; border:0; }
.online-groups-dialog .online-groups-heading h2 { font-size:16px; line-height:24px; font-weight:600; }
.online-groups-dialog .online-groups-logo { width:28px; height:28px; border-radius: var(--ui-radius-sm); background:var(--ui-field); color:var(--ui-muted); }
.online-groups-dialog .online-profile-strip { gap:20px; padding:0 24px 20px; background:transparent; border:0; }
.online-groups-dialog .online-profile-strip > :first-child { flex:1 1 300px; min-width:0; max-width:380px; }
.online-groups-dialog .online-profile-controls { gap:16px; flex-wrap:wrap; justify-content:flex-end; }
.online-groups-dialog .online-tabs { align-self:flex-start; margin:0 24px 16px; padding:3px; }
.online-groups-dialog .online-content { background:var(--ui-canvas); border-radius: 0 0 var(--ui-radius-card) var(--ui-radius-card); }
.online-groups-dialog .online-discover, .online-groups-dialog .online-inbox { padding:20px 24px 24px; }
.online-groups-dialog .online-status-card { flex:none; margin:0 24px 16px; padding:12px 16px; border:0; border-radius: var(--ui-radius-control); background:var(--ui-surface); gap:12px; }
.online-groups-dialog .online-status-card .online-status-code { border:0; background:var(--ui-field); }
.online-groups-dialog .online-status-meta > span { display:none; }
.online-groups-dialog .online-discover-grid { display:block; margin-top:0; }
.online-groups-dialog .online-panel { padding:20px; gap:12px; border:0; background:var(--ui-surface); border-radius: var(--ui-radius-panel); }
.online-groups-dialog .online-panel h3 { font-size:14px; line-height:20px; font-weight:600; }
.online-groups-dialog .online-field > span { font-size:12px; line-height:18px; font-weight:500; text-transform:none; color:var(--ui-ink); }
.online-groups-dialog .online-field textarea { min-height:64px; }
.online-groups-dialog .online-empty { min-height:260px; padding:24px 16px; gap:12px; border:0; background:var(--ui-canvas); }
.online-groups-dialog .online-empty strong { font-size:14px; font-weight:500; }
.online-groups-dialog .online-empty p { line-height:20px; }
.online-groups-dialog .online-join-hint { margin-top:-8px; line-height:18px; }
@media(max-width:760px) { .online-groups-dialog .online-profile-strip { align-items:stretch; flex-direction:column; } .online-groups-dialog .online-profile-strip > :first-child { flex:auto; max-width:none; } .online-groups-dialog .online-discover-grid { grid-template-columns:1fr; } .online-groups-dialog .online-profile-controls { margin-left:0; justify-content:space-between; } }

.online-create-backdrop { position:fixed; inset:0; z-index:12010; display:flex; align-items:center; justify-content:center; padding:24px; background:rgb(0 0 0 / .25); }
.online-create-dialog { display:flex; flex-direction:column; gap:16px; width:min(460px,calc(100vw - 48px)); max-height:calc(100vh - 64px); overflow-y:auto; overscroll-behavior:contain; padding:24px; @apply bg-background text-foreground rounded-[var(--ui-radius-dialog)]; }
.online-create-dialog h3 { margin:0; font-size:16px; line-height:24px; font-weight:600; }
.online-create-dialog .online-field textarea { min-height:80px; }
.online-create-dialog .online-join-hint { margin:0; }
.online-create-error { margin:0; color:var(--app-danger); }
.online-selection-actions { padding:12px 16px; background:var(--ui-field); border-radius:var(--ui-radius-control); }
.online-selection-actions .online-invite-existing { display:flex; align-items:center; gap:12px; flex-wrap:wrap; margin-top:8px; }
.online-selection-actions .online-invite-existing h4 { flex-basis:100%; }
.online-selection-actions .online-invite-existing .wide { width:auto; }
.online-groups-dialog > .online-status-error { flex:none; margin:0 24px 12px; }
.online-discover { overscroll-behavior:contain; }

</style>

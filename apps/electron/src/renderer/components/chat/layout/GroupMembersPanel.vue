<script setup lang="ts">
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'
import { UserPlus } from '@lucide/vue'
import { computed, onBeforeUnmount, reactive, ref, watch, watchPostEffect } from 'vue'
import { revealNotificationTarget, sidebarNotificationFocus } from './sidebar-notification-focus'
import { useI18n } from 'vue-i18n'
import type { RoomLocalWorker } from '../../../../shared/local-agent-types'
import { roomLocalWorkerName } from '../../../../shared/local-agent-types'
import type {
  OnlineGroup,
  OnlineGroupDelegation,
  OnlineGroupIdentity,
  OnlineGroupInboxItem,
  OnlineGroupMember
} from '../../../../shared/online-group-types.js'
import type { AgentDefinition, AgentGroupDefinition, AIExecutionAuthMode } from '../panel/types'
import OnlineIdentityCard from './OnlineIdentityCard.vue'
import GroupParticipantCounts from './GroupParticipantCounts.vue'
import OnlineGroupTrustMark from './OnlineGroupTrustMark.vue'
import GroupAgentSettingsDialog from './GroupAgentSettingsDialog.vue'
import { countGroupMembers, GROUP_MEMBERS_FOLD_MS, GROUP_MEMBERS_WIDTH } from './group-members-state'
import { forwarderLabel } from './online-group-trust'

const props = defineProps<{
  group: AgentGroupDefinition
  agents: AgentDefinition[]
  localWorkers?: RoomLocalWorker[]
  onlineGroup?: OnlineGroup | null
  onlineIdentity?: OnlineGroupIdentity | null
  pendingApprovals?: OnlineGroupDelegation[]
  busy?: boolean
  authMode?: AIExecutionAuthMode
  pendingAuthCount?: number
  onlineUserIds?: string[]
  /**
   * Join requests waiting on this instance, which is the owner or an admin of
   * the group. They are dealt with where the members are listed, not only in
   * the inbox.
   */
  pendingJoinRequests?: OnlineGroupInboxItem[]
  /**
   * Folded away by the title row's member toggle. The panel stays mounted so
   * it can slide back; once folded it takes no pointer or keyboard input.
   */
  collapsed?: boolean
}>()

const emit = defineEmits<{
  (e: 'approve-delegation', delegationId: string): void
  (e: 'reject-delegation', delegationId: string): void
  (e: 'remove-agent', memberId: string): void
  (e: 'edit-identity'): void
  (e: 'local-group-updated', group: AgentGroupDefinition): void
  (e: 'local-agent-updated', agent: AgentDefinition): void
  (e: 'online-group-updated'): void
  (e: 'auth-mode-change', value: AIExecutionAuthMode): void
  (e: 'decide-join', requestId: string, approved: boolean): void
  (e: 'invite-group', groupId: string): void
  /**
   * “添加 Agent” was pressed and the dialog for it is opening. Whether a
   * command-line platform is installed changes while the app runs, so that is
   * looked for again every time.
   */
  (e: 'open-agent-picker'): void
}>()

const { t } = useI18n()
const AGENT_BRANCH_STORAGE_KEY = 'group-member-agent-branches'
// Key of the local human's fold; online humans fold under their member id.
const LOCAL_BRANCH_KEY = 'local'

function loadCollapsedAgentBranches (): Record<string, boolean> {
  if (typeof window === 'undefined') return {}
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AGENT_BRANCH_STORAGE_KEY) || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, boolean] => entry[1] === true)
    )
  } catch {
    return {}
  }
}

const collapsedAgentBranches = reactive<Record<string, boolean>>(loadCollapsedAgentBranches())

watch(collapsedAgentBranches, (value) => {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(AGENT_BRANCH_STORAGE_KEY, JSON.stringify(value))
  } catch {
    // Ignore preference persistence failures.
  }
}, { deep: true })

const isOnline = computed(() => Boolean(props.group.online))
const editing = ref<{ onlineMember?: OnlineGroupMember; agent?: AgentDefinition; worker?: RoomLocalWorker } | null>(null)
watch(() => props.group.id, () => { editing.value = null })
const selfPeerId = computed(() => props.group.online?.selfPeerId || props.onlineIdentity?.instanceId || '')
const canInvite = computed(() => {
  const group = props.onlineGroup
  return group && !group.hosted && (group.ownerPeerId === selfPeerId.value || group.accessRole === 'admin')
})

const humanSections = computed(() => {
  const group = props.onlineGroup
  if (!group) return []
  const humans = group.members
    .filter(member => member.kind === 'human' && !(group.hosted && member.peerId === group.ownerPeerId))
    .sort((left, right) => {
      const rank = (member: OnlineGroupMember): number => (
        member.peerId === group.ownerPeerId ? 0 : member.peerId === selfPeerId.value ? 1 : 2
      )
      return rank(left) - rank(right)
    })
  return humans.map(human => ({
    human,
    agents: group.members.filter(member => member.kind === 'agent' && member.peerId === human.peerId)
  }))
})

const localAgents = computed(() => {
  if (isOnline.value) return []
  const ids = new Set([props.group.coordinatorAgentId, ...props.group.memberAgentIds].filter(Boolean))
  return [...ids].flatMap(id => props.agents.find(agent => agent.id === id) || [])
})

// The local human's fold holds the group's own Agents plus its CLI workers.
const localAgentCount = computed(() => (
  localAgents.value.length + (props.localWorkers?.length || 0)
))
const memberCount = computed(() => countGroupMembers(
  props.group,
  props.agents,
  props.localWorkers,
  props.onlineGroup
))

const joinRequests = computed(() => props.pendingJoinRequests || [])
const pendingApprovalCount = computed(() => props.pendingApprovals?.length || 0)
// Everything on this list waiting for a decision: Agent approvals, tool
// approvals, and — for the owner and admins — requests to join.
const approvalCount = computed(() => (
  pendingApprovalCount.value + (props.pendingAuthCount || 0) + joinRequests.value.length
))
const onlineUserIds = computed(() => new Set(props.onlineUserIds || []))

const rootEl = ref<HTMLElement | null>(null)
watchPostEffect(cleanup => {
  const target = sidebarNotificationFocus.value
  if (target?.kind !== 'delegation' || props.collapsed || props.onlineGroup?.id !== target.groupId ||
      !props.pendingApprovals?.some(row => row.id === target.id)) return
  const rows = rootEl.value?.querySelectorAll<HTMLElement>('[data-notification-delegation]')
  const row = Array.from(rows || []).find(el => el.dataset.notificationDelegation === target.id)
  cleanup(revealNotificationTarget(target, row))
})
/**
 * Width the sheet is held at while the panel folds or unfolds. At rest it is
 * null and the sheet simply follows the panel, so a narrow window squeezes the
 * list the way it always did: rows truncate, nothing is cut off. During a fold
 * the panel's width is in flight, so the sheet is held at the width the panel
 * rests at, and the content slides under the clip instead of rewrapping.
 */
const sheetWidth = ref<number | null>(null)
let restingWidth = 0
let sheetRelease: ReturnType<typeof setTimeout> | undefined

watch(() => props.collapsed, (collapsed) => {
  // Runs before the DOM takes the new class, so a panel on its way out still
  // has the width it rests at.
  if (collapsed && rootEl.value) restingWidth = rootEl.value.clientWidth
  clearTimeout(sheetRelease)
  sheetWidth.value = restingWidth || GROUP_MEMBERS_WIDTH
  sheetRelease = setTimeout(() => {
    sheetWidth.value = null
    if (!props.collapsed && rootEl.value) restingWidth = rootEl.value.clientWidth
  }, GROUP_MEMBERS_FOLD_MS + 60)
})

onBeforeUnmount(() => clearTimeout(sheetRelease))

function isSelf (member: OnlineGroupMember): boolean {
  return member.peerId === selfPeerId.value && member.kind === 'human'
}

function isGroupOwner (member: OnlineGroupMember): boolean {
  return member.peerId === props.onlineGroup?.ownerPeerId
}

/** Owner reads first; an admin who is looking at the panel is told so in the same badge. */
function memberBadge (member: OnlineGroupMember): string | undefined {
  if (isGroupOwner(member)) return t('onlineGroups.roleOwner')
  if (member.accessRole === 'admin') return isSelf(member) ? t('onlineGroups.adminYou') : t('onlineGroups.roleAdmin')
  return isSelf(member) ? t('onlineGroups.you') : undefined
}

function memberBadgeKind (member: OnlineGroupMember): 'owner' | 'admin' | 'you' | undefined {
  if (isGroupOwner(member)) return 'owner'
  if (member.accessRole === 'admin') return 'admin'
  return isSelf(member) ? 'you' : undefined
}

function isOwnAgent (member: OnlineGroupMember): boolean {
  return member.kind === 'agent' && member.peerId === selfPeerId.value
}

/**
 * What the CLI mark says on hover. An Agent its owner named goes by that name
 * in the list, so the platform it runs on is said here and nowhere else.
 */
function cliKindTitle (member: OnlineGroupMember): string {
  const platform = member.role && member.role !== member.agentName ? member.role : ''
  return [platform, t('onlineGroups.cliAgentHint')].filter(Boolean).join(' · ')
}

function isHumanOnline (member: OnlineGroupMember): boolean {
  return member.peerId === selfPeerId.value || onlineUserIds.value.has(member.peerId)
}

function agentBranchKey (humanId: string): string {
  return `${props.group.id}:${humanId}`
}

function isAgentBranchCollapsed (key: string): boolean {
  return collapsedAgentBranches[key] === true
}

function toggleAgentBranch (key: string): void {
  collapsedAgentBranches[key] = !isAgentBranchCollapsed(key)
}

function latestAgentDelegation (member: OnlineGroupMember): OnlineGroupDelegation | null {
  const delegations = props.onlineGroup?.delegations || []
  return [...delegations]
    .filter(delegation => (
      delegation.toAgentMemberId === member.id
      && delegation.status !== 'completed'
    ))
    .sort((left, right) => (right.updatedAt || right.createdAt).localeCompare(left.updatedAt || left.createdAt))[0] || null
}

function delegationStatusLabel (delegation: OnlineGroupDelegation): string {
  if (delegation.status === 'pending_owner_approval') return t('onlineGroups.delegationStatus.pending_owner_approval')
  if (delegation.status === 'queued') return t('onlineGroups.delegationStatus.queued')
  if (delegation.status === 'approved' || delegation.status === 'running') return t('onlineGroups.delegationThinking')
  if (delegation.status === 'rejected') return t('onlineGroups.delegationStatus.rejected')
  return t('onlineGroups.delegationStatus.failed')
}

/**
 * “添加 Agent” only opens the dialog for it: which Agents there are, and
 * adding them, is that dialog's business, not the member list's.
 */
function openAgentPicker (): void {
  if (props.busy) return
  emit('open-agent-picker')
}
</script>

<template>
  <aside
    ref="rootEl"
    class="group-members-panel"
    :class="{ collapsed: props.collapsed }"
    :aria-hidden="props.collapsed ? 'true' : undefined"
  >
    <!--
      A sheet inside a clipping shell. The panel no longer has a title bar of
      its own: the chat's title row runs across it, and the fold toggle lives up
      there. While the panel folds, the sheet is held at the width the panel
      rests at, so the content slides under the clip instead of rewrapping;
      at rest it follows the shell, so a narrow window squeezes the list.
    -->
    <div
      class="group-members-inner"
      :style="sheetWidth ? { width: `${sheetWidth}px` } : undefined"
    >
      <div class="group-members-scroll">
        <section class="group-members-section group-member-list-section">
          <div class="group-section-heading">
            <h4>
              <GroupParticipantCounts v-if="onlineGroup" :humans="humanSections.length" :agents="onlineGroup.members.filter(member => member.kind === 'agent').length" />
              <template v-else>{{ $t('onlineGroups.memberPanelTitle') }}<span class="group-section-count">{{ memberCount }}</span></template>
              <span
                v-if="approvalCount"
                class="group-members-alert"
                :title="$t('onlineGroups.approvalPending', { count: approvalCount })"
              >
                <span class="group-members-alert-dot" aria-hidden="true" />
                {{ approvalCount }}
              </span>
            </h4>
            <UiButton v-if="onlineGroup && canInvite" variant="ghost" size="icon-xs"
              class="group-invite-members" type="button" :disabled="busy"
              :title="$t('onlineGroups.inviteMembers')" :aria-label="$t('onlineGroups.inviteMembers')"
              @click="emit('invite-group', onlineGroup.id)">
              <UserPlus aria-hidden="true" class="size-4" />
            </UiButton>
            <UiButton variant="ghost" size="row"
              v-if="onlineGroup && !onlineGroup.hosted"
              class="group-add-agent-toggle"
              type="button"
              :disabled="busy"
              :title="$t('onlineGroups.addMyAgent')"
              @click="openAgentPicker"
            >
              <span aria-hidden="true">＋</span>
              {{ $t('onlineGroups.addAgentShort') }}
            </UiButton>
          </div>

          <!--
            Member tree: each human is a card, and pressing the card folds or
            unfolds every Agent that human brought along.
          -->
          <div v-if="onlineGroup" class="group-member-tree">
            <div
              v-for="section in humanSections"
              :key="section.human.id"
              class="group-human-block"
              :class="{ folded: isAgentBranchCollapsed(agentBranchKey(section.human.id)), offline: !isHumanOnline(section.human) }"
            >
              <OnlineIdentityCard
                class="group-member-identity"
                tone="list"
                compact
                :toggleable="section.agents.length > 0"
                :agent-count="section.agents.length"
                :expanded="!isAgentBranchCollapsed(agentBranchKey(section.human.id))"
                :editable="isSelf(section.human)"
                :profile="{
                  displayName: section.human.peerName,
                  avatar: section.human.avatar,
                  background: section.human.background,
                  tags: section.human.tags
                }"
                :badge="memberBadge(section.human)"
                :badge-kind="memberBadgeKind(section.human)"
                :presence="isHumanOnline(section.human) ? 'online' : 'offline'"
                @toggle="toggleAgentBranch(agentBranchKey(section.human.id))"
                @edit="emit('edit-identity')"
              />
              <div
                v-if="section.agents.length && !isAgentBranchCollapsed(agentBranchKey(section.human.id))"
                class="group-agent-branch"
              >
                <div v-for="agent in section.agents" :key="agent.id" class="group-agent-row">
                  <span class="group-member-avatar agent"><UiIconText :text="agent.agentIcon || 'svg:bot'" /></span>
                  <UiButton v-if="isOwnAgent(agent)" variant="ghost" size="inline" class="group-edit-agent-name" type="button"
                    :title="[agent.agentName, agent.agentDescription].filter(Boolean).join(' · ')"
                    :aria-label="`${$t('onlineGroups.agentSettings')}: ${agent.agentName || $t('onlineGroups.agentBadge')}`"
                    @click.stop="editing = { onlineMember: agent }">
                    <strong>{{ agent.agentName || $t('onlineGroups.agentBadge') }}</strong>
                    <UiIcon name="pencil" class="group-edit-agent-icon size-3" />
                  </UiButton>
                  <div v-else class="group-member-copy">
                    <strong :title="[agent.agentName, agent.agentDescription].filter(Boolean).join(' · ')">{{ agent.agentName || $t('onlineGroups.agentBadge') }}</strong>
                  </div>
                  <!-- Runs as a command-line Agent on its owner's computer, not inside WorldBase. -->
                  <span
                    v-if="agent.agentRuntime === 'local-cli'"
                    class="group-agent-platform"
                    :title="cliKindTitle(agent)"
                  ><UiIcon name="code" /></span>
                  <span
                    v-if="latestAgentDelegation(agent)"
                    class="group-agent-status-icon"
                    :title="$t('onlineGroups.agentTaskStatus', { status: delegationStatusLabel(latestAgentDelegation(agent)!) })"
                    role="img"
                    :aria-label="delegationStatusLabel(latestAgentDelegation(agent)!)"
                    :class="latestAgentDelegation(agent)?.status"
                  >
                    <UiIcon :name="['failed', 'rejected'].includes(latestAgentDelegation(agent)!.status) ? 'alert' : 'clock'" />
                  </span>
                  <UiButton variant="ghost" size="icon-xs" class="group-remove-agent" v-if="isOwnAgent(agent)" type="button" :title="$t('onlineGroups.remove')" :aria-label="`${$t('onlineGroups.remove')} ${agent.agentName}`" :disabled="busy" @click="emit('remove-agent', agent.id)">
                    <UiIcon name="trash" />
                  </UiButton>
                </div>
              </div>
            </div>
          </div>
          <div v-else-if="!group.online" class="group-member-tree">
            <div class="group-human-block" :class="{ folded: isAgentBranchCollapsed(LOCAL_BRANCH_KEY) }">
              <OnlineIdentityCard
                class="group-member-identity"
                tone="list"
                compact
                :toggleable="localAgentCount > 0"
                :agent-count="localAgentCount"
                :expanded="!isAgentBranchCollapsed(LOCAL_BRANCH_KEY)"
                editable
                :profile="{
                  displayName: onlineIdentity?.displayName || $t('onlineGroups.localHumanLabel'),
                  avatar: onlineIdentity?.avatar,
                  background: onlineIdentity?.background,
                  tags: onlineIdentity?.tags
                }"
                :badge="$t('onlineGroups.you')"
                badge-kind="you"
                @toggle="toggleAgentBranch(LOCAL_BRANCH_KEY)"
                @edit="emit('edit-identity')"
              />
              <div v-if="localAgentCount > 0 && !isAgentBranchCollapsed(LOCAL_BRANCH_KEY)" class="group-agent-branch">
                <div v-for="agent in localAgents" :key="agent.id" class="group-agent-row">
                  <span class="group-member-avatar agent"><UiIconText :text="agent.icon || 'svg:bot'" /></span>
                  <div class="group-member-copy">
                    <strong :title="agent.name">{{ agent.name }}</strong>
                  </div>
                  <UiButton variant="ghost" size="icon-xs" class="group-edit-agent" type="button"
                    :title="$t('onlineGroups.agentSettings')" :aria-label="`${$t('onlineGroups.agentSettings')}: ${agent.name}`"
                    @click="editing = { agent }"><UiIcon name="pencil" /></UiButton>
                </div>
                <div v-for="worker in localWorkers || []" :key="worker.id" class="group-agent-row">
                  <span class="group-member-avatar agent">⌘</span>
                  <div class="group-member-copy">
                    <strong :title="roomLocalWorkerName(worker)">{{ roomLocalWorkerName(worker) }}</strong>
                  </div>
                  <span class="group-agent-kind" :title="worker.kind">{{ worker.kind }}</span>
                  <UiButton variant="ghost" size="icon-xs" class="group-edit-agent" type="button"
                    :title="$t('onlineGroups.agentSettings')" :aria-label="`${$t('onlineGroups.agentSettings')}: ${roomLocalWorkerName(worker)}`"
                    @click="editing = { worker }"><UiIcon name="pencil" /></UiButton>
                </div>
              </div>
            </div>
          </div>
          <p v-else class="group-members-empty">{{ $t('onlineGroups.loading') }}</p>
        </section>

        <section v-if="approvalCount" class="group-members-section group-auth-section">
          <div class="group-section-heading">
            <h4>
              <span class="group-auth-dot" aria-hidden="true" />
              {{ $t('onlineGroups.approvals') }}
            </h4>
            <span class="group-section-count">{{ approvalCount }}</span>
          </div>
          <article v-for="delegation in pendingApprovals" :key="delegation.id" :data-notification-delegation="delegation.id" tabindex="-1" class="group-approval-item">
            <div class="group-approval-route">
              <span>{{ delegation.fromAgentName ? `${delegation.fromAgentName} · ${delegation.fromName}` : delegation.fromName }}</span>
              <span aria-hidden="true">@</span>
              <strong>{{ delegation.toAgentName }}</strong>
            </div>
            <p>{{ delegation.task }}</p>
            <small>{{ $t('onlineGroups.approvalRunsTools') }}</small>
            <div class="group-approval-actions">
              <UiButton variant="secondary" size="sm" type="button" :disabled="busy" @click="emit('reject-delegation', delegation.id)">{{ $t('onlineGroups.reject') }}</UiButton>
              <UiButton variant="default" size="sm" class="primary" type="button" :disabled="busy" @click="emit('approve-delegation', delegation.id)">{{ $t('onlineGroups.approveAndRun') }}</UiButton>
            </div>
          </article>
          <p v-if="pendingAuthCount" class="group-members-note">
            {{ $t('onlineGroups.toolApprovalsPending', { count: pendingAuthCount }) }}
          </p>
        </section>

        <!--
          People asking to join. The owner and every admin hold a copy of each
          request; whoever decides first settles it, and the others close.
        -->
        <section v-if="joinRequests.length" class="group-members-section group-join-section">
          <div class="group-section-heading">
            <h4>
              <span class="group-auth-dot" aria-hidden="true" />
              {{ $t('onlineGroups.pendingJoinRequests') }}
            </h4>
            <span class="group-section-count">{{ joinRequests.length }}</span>
          </div>
          <article v-for="item in joinRequests" :key="item.id" class="group-join-item">
            <OnlineIdentityCard
              class="group-join-requester"
              tone="list"
              compact
              :profile="{
                displayName: item.fromName,
                avatar: item.fromAvatar,
                background: item.fromBackground,
                tags: item.fromTags
              }"
            />
            <!--
              How well the requester's device is known, and the code to compare
              it by: one line in this narrow column, to decide by and not to act
              on. When a member passed the request on, the code is their word: a
              badge says so here, and the hover says who. Only a person's row
              names them, as an Agent's row carries its owner's peer id too.
            -->
            <OnlineGroupTrustMark
              v-if="item.fromFreshness || item.fromSafetyCode || item.forwardedBy"
              :freshness="item.fromFreshness"
              :safety-code="item.fromSafetyCode"
              :relayed-by="forwarderLabel(item.forwardedBy, onlineGroup?.members)"
              at-delivery
              inline
            />
            <small v-if="item.fromRole" class="group-members-note">{{ item.fromRole }}</small>
            <div class="group-approval-actions">
              <UiButton variant="secondary" size="sm" type="button" :disabled="busy" @click="emit('decide-join', item.id, false)">{{ $t('onlineGroups.reject') }}</UiButton>
              <UiButton variant="default" size="sm" class="primary" type="button" :disabled="busy" @click="emit('decide-join', item.id, true)">{{ $t('onlineGroups.approve') }}</UiButton>
            </div>
          </article>
        </section>
      </div>
    </div>
    <GroupAgentSettingsDialog v-if="editing" :group="group" :online-group="onlineGroup" :auth-mode="authMode" v-bind="editing"
      @close="editing = null" @group-changed="emit('local-group-updated', $event)"
      @agent-changed="emit('local-agent-updated', $event)" @online-changed="emit('online-group-updated')"
      @auth-mode-changed="emit('auth-mode-change', $event)" />
  </aside>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.group-members-panel {
  --group-members-width: calc(v-bind(GROUP_MEMBERS_WIDTH) * 1px);
  /* Keep the heading's local z-index below sibling settings drawers. */
  isolation: isolate;
  contain: inline-size;
  contain-intrinsic-inline-size: var(--group-members-width);
  max-width: var(--group-members-width);
  min-width: 0;
  /*
   * A column flex box. The panel is a grid item stretched to the chat panel's
   * second row, so it is exactly as tall as the conversation; as a flex box
   * it hands that height down, and the list scrolls inside it. As a plain
   * block it was just as tall, but the sheet ran to its content's height
   * instead, and the list was cut off with nowhere to scroll.
   */
  display: flex;
  flex-direction: column;
  /*
   * The row is `minmax(0, 1fr)`, which already lets the panel shrink. Said
   * again here so a change to the row cannot stand the list back up.
   */
  min-height: 0;
  overflow: hidden;
  /* A hairline that takes no width, so a folded panel is exactly zero wide. */
  box-shadow: none;
  background: color-mix(in srgb, var(--app-panel) 92%, var(--app-panel-muted));
  @apply text-foreground;
  transition: width 0.22s ease, box-shadow 0.22s ease;
}
/*
 * Folded by the title row's member toggle. Visibility flips only after the
 * width is gone, so the sheet neither vanishes mid-slide nor lingers as a
 * clickable sliver.
 */
.group-members-panel.collapsed {
  width: 0;
  max-width: 0;
  box-shadow: none;
  visibility: hidden;
  transition: width 0.22s ease, box-shadow 0.22s ease, visibility 0s linear 0.22s;
}
/*
 * The sheet follows the shell, which is as wide as the side column gives it.
 * Only while the panel folds does the script hold it at the resting width.
 */
.group-members-inner {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  width: 100%;
  min-width: 0;
  transition: transform 0.22s ease, opacity 0.18s ease;
}
.group-members-panel.collapsed .group-members-inner {
  transform: translateX(18px);
  opacity: 0;
}
.group-members-alert {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 18px;
  height: 17px;
  padding: 0 6px;
  @apply rounded-[999px]; corner-shape: round;
  background: var(--app-danger-strong, #d33d49);
  @apply text-[#fff] text-ui-caption;
  font-weight: 750;
}
.group-members-alert-dot {
  width: 4px;
  height: 4px;
  @apply rounded-[50%]; corner-shape: round;
  background: currentColor;
}
.group-members-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 16px 20px;
  scrollbar-gutter: stable;
}
.group-members-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: 14px;
  margin-bottom: 13px;
  border-bottom: 1px solid var(--app-border);
}
.group-members-section:last-child {
  border-bottom: none;
  margin-bottom: 0;
}
.group-members-section h4 {
  margin: 0;
  @apply text-ui-caption text-foreground;
}
.group-section-heading {
  position:relative;
  z-index:13;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 24px;
}
.group-section-heading h4 {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.group-section-count {
  min-width: 18px;
  padding: 1px 6px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-(--app-text-faint) text-ui-caption text-center; corner-shape: round;
}
.group-auth-section {
  gap: 8px;
  padding: 10px;
  margin-bottom: 14px;
  border: 1px solid color-mix(in srgb, #d69d2e 42%, var(--app-border));
  @apply rounded-md;
  background: color-mix(in srgb, #d69d2e 7%, var(--app-panel));
}
.group-auth-section h4 {
  @apply text-(--app-text-strong);
}
.group-auth-dot {
  width: 7px;
  height: 7px;
  @apply rounded-[50%]; corner-shape: round;
  background: var(--app-danger-strong, #d33d49);
  box-shadow: none;
}
.group-add-agent-toggle {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 24px;
  min-height: 24px;
  padding: 0 8px;
  @apply cursor-pointer;
}
.group-section-heading:has(.group-invite-members) { flex-wrap:wrap; gap:4px; }
.group-invite-members { margin-left:auto; }
.group-member-tree {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.group-human-block {
  min-width: 0;
}
.group-human-block.offline {
  opacity: 0.55;
}
.group-member-identity {
  width: 100%;
}
/*
 * The Agents hang off their human as one indented block. The hairline is the
 * branch: it starts under the card above and stops short of the last row.
 */
.group-agent-branch {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin: 5px 0 0 14px;
  padding: 3px 0 3px 9px;
}
.group-agent-branch::before {
  content: '';
  position: absolute;
  top: -5px;
  bottom: 9px;
  left: 0;
  width: 1px;
  background: color-mix(in srgb, var(--app-accent) 30%, var(--app-border));
}
.group-agent-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 30px;
  padding: 3px 5px;
  @apply rounded-sm;
}
.group-agent-row:hover {
  background: color-mix(in srgb, var(--app-panel-muted) 72%, transparent);
}
.group-member-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 27px;
  height: 27px;
  flex: 0 0 27px;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-muted)];
}
.group-member-avatar.agent {
  width: 23px;
  height: 23px;
  flex-basis: 23px;
  @apply text-[length:0.78rem];
}
.group-member-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.group-member-copy strong,
.group-edit-agent-name strong {
  overflow: hidden;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.group-edit-agent-name,
.group-edit-agent-name:hover {
  flex: 1;
  min-width: 0;
  min-height: 27px;
  justify-content: flex-start;
  gap: 5px;
  background: transparent;
  color: inherit;
  text-align: start;
}
.group-agent-row .group-agent-description {
  overflow: hidden;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.3;
  @apply text-ellipsis whitespace-nowrap;
}
.group-agent-kind {
  flex: 0 0 auto;
  max-width: 84px;
  overflow: hidden;
  padding: 1px 6px;
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-panel-muted) 80%, transparent);
  @apply text-(--app-text-faint);
  font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.group-agent-row button {
  @apply cursor-pointer;
}
.group-agent-row button:hover {
  @apply text-foreground;
}
button:disabled {
  opacity: 0.48;
  @apply cursor-not-allowed;
}
.group-members-note,
.group-members-empty {
  margin: 0;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.5;
}
.group-approval-item {
  padding: 9px;
  border: 1px solid color-mix(in srgb, #d69d2e 36%, var(--app-border));
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-panel) 82%, transparent);
}
.group-approval-route {
  display: flex;
  align-items: center;
  gap: 5px;
  @apply text-muted-foreground text-ui-caption;
}
.group-approval-route strong {
  @apply text-(--app-text-strong);
}
.group-approval-item p {
  margin: 6px 0;
  @apply text-ui-caption;
  line-height: 1.45;
  white-space: pre-wrap;
}
.group-approval-item small {
  @apply text-(--app-text-faint) text-ui-caption;
}
.group-approval-actions {
  display: flex;
  justify-content: flex-end;
  gap: 5px;
  margin-top: 7px;
}
.group-approval-actions button {
  @apply cursor-pointer;
}
/* A join request: who is asking, and the one decision to make about them. */
.group-join-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)];
}
/* The item is already a card; the requester's card inside it keeps only its background. */
.group-join-item :deep(.identity-card) {
  border-color: transparent;
  box-shadow: none;
}
.group-join-item .group-approval-actions {
  margin-top: 1px;
}
.group-members-section { border:0; }
.group-member-tree { gap:4px; }
.group-agent-branch { margin:0 0 4px 16px; padding:0 0 0 22px; gap:0; }
.group-agent-branch::before { display:none; }
.group-agent-row { min-height:36px; padding:5px 4px; gap:7px; }
.group-member-copy strong, .group-edit-agent-name strong { font-weight:500; }
.group-agent-platform, .group-agent-status-icon { display:inline-flex; align-items:center; justify-content:center; flex:none; width:16px; height:18px; color:var(--ui-muted); }
.group-agent-platform svg, .group-agent-status-icon svg { width:13px; height:13px; }
.group-agent-status-icon.failed, .group-agent-status-icon.rejected { color:var(--app-danger); }
.group-agent-status-icon.pending_owner_approval { color:var(--app-warning,#b78022); }
.group-agent-status-icon.running, .group-agent-status-icon.queued, .group-agent-status-icon.approved { color:var(--ui-accent-ink); }
.group-remove-agent, .group-remove-agent:hover { background:transparent; border:0; box-shadow:none; }
.group-remove-agent { opacity:0; }
.group-edit-agent, .group-edit-agent:hover { flex:none; background:transparent; border:0; box-shadow:none; }
.group-edit-agent, .group-edit-agent-icon { opacity:0; }
.group-agent-row:hover :is(.group-edit-agent, .group-edit-agent-icon),
.group-agent-row:focus-within :is(.group-edit-agent, .group-edit-agent-icon) { opacity:1; }
@media (hover: none) { .group-edit-agent, .group-edit-agent-icon { opacity:1; } }
.group-agent-row:hover .group-remove-agent, .group-agent-row:focus-within .group-remove-agent { opacity:1; }
.group-members-panel .group-member-avatar { border:0; }

</style>

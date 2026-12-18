<script setup lang="ts">
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { CircleAlert, CircleCheck, CircleStop, Clock3, CornerUpLeft, Network, ShieldCheck } from '@lucide/vue'
import { subagentWorkspaceKey } from '../../workspace/subagent-workspace'
import { useI18n } from 'vue-i18n'
import {
  CODING_STOP_REASON_LABEL_KEYS,
  isCodingStatusActive,
  isCodingStatusRetryable,
  type CodingCommandOutcome,
  type CodingDiagnostic,
  type CodingStatus,
} from '../../../../shared/coding-status-types.js'
import ChatHeaderBackdrop from './ChatHeaderBackdrop.vue'
import ProviderModelDropdown from './ProviderModelDropdown.vue'
import type { ReasoningChoice, ReasoningStrength } from '../panel/types'
import ProviderDropdown from './ProviderDropdown.vue'
import SidebarIcon from './SidebarIcon.vue'
import GroupParticipantCounts from './GroupParticipantCounts.vue'

interface ChannelBindingOption {
  id: string
  connectorType: string
  externalChannelId: string
}

interface ProviderItem {
  id: string
  name: string
  models: string[]
}

interface AgentOption {
  id: string
  name: string
  icon?: string
}

const props = defineProps<{
  workspaceVisible?: boolean
  contextLabel: string
  contextDetail: string
  onlineGroupCounts?: { humans: number; agents: number }
  availableChannelBindings: ChannelBindingOption[]
  selectedChannelBindingId: string
  providers?: ProviderItem[]
  activeProviderId?: string
  selectedModel?: string
  showProviderSelector?: boolean
  reasoningStrength?: ReasoningStrength
  /** Levels the active model declares; rendered as the strength control's choices. */
  reasoningEffortOptions?: string[]
  persistentReasoning?: boolean
  temperature?: number | null
  providerDefaultTemperature?: number
  isGroupConversation?: boolean
  onlineGroupMode?: boolean
  pendingApprovalCount?: number
  /**
   * Group member list (group conversations only). The list is a side panel
   * under this row: `groupMembersCollapsed` says whether it is folded away,
   * `groupMembersHovered` whether the pointer is over it, which is what
   * reveals the fold toggle.
   */
  groupMemberCount?: number
  groupMembersCollapsed?: boolean
  groupMembersHovered?: boolean
  /** Lit while the group settings drawer that the three-dot button opens is out. */
  groupSettingsOpen?: boolean
  /** New-conversation agent switcher, pinned next to the agent name (design v1.7). */
  showAgentSelector?: boolean
  availableAgents?: AgentOption[]
  selectedAgentId?: string
  /** Latest coding run status for the conversation, if any. */
  codingStatus?: CodingStatus | null
  codingDiffFileCount?: number
  codingLoading?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:selected-channel-binding-id', channelBindingId: string): void
  (e: 'selectProviderModel', selection: { providerId: string; model: string }): void
  (e: 'update:reasoning-strength', value: ReasoningChoice): void
  (e: 'update:temperature', value: number | null): void
  (e: 'update:selected-agent-id', id: string): void
  (e: 'openCodingDiff'): void
  (e: 'cancelCoding'): void
  (e: 'retryCoding'): void
  (e: 'openGroupSettings'): void
  (e: 'toggleGroupMembers'): void
  (e: 'toggleWorkspace'): void
  (e: 'openSubagents'): void
}>()

function onChannelBindingChange (event: Event) {
  emit('update:selected-channel-binding-id', (event.target as HTMLSelectElement).value)
}

const showAgentPicker = computed(() => Boolean(
  props.showAgentSelector &&
  props.availableAgents &&
  props.availableAgents.length > 0
))

// The trigger reads the selected agent (falling back to the default agent
// label) instead of a static prompt, so the header states who will answer.
const { t, locale } = useI18n()
const agentWorkspace = inject(subagentWorkspaceKey, null)
const tasks = computed(() => !agentWorkspace?.entryVisible.value ? agentWorkspace?.summary.value : undefined)
const taskIcons = {
  queued: Clock3, running: Network, reviewing: ShieldCheck, handoff: CornerUpLeft,
  completed: CircleCheck, failed: CircleAlert, cancelled: CircleStop
}
function openSubagents (event: MouseEvent) {
  if (agentWorkspace) agentWorkspace.keyboardOpen.value = event.detail === 0
  emit('openSubagents')
}
const taskHint = computed(() => {
  const summary = tasks.value
  if (!summary) return ''
  const status = t('chatUi.subagents.headline.' + summary.status, summary.count[summary.status])
  return [t('chatUi.subagents.locate'), status,
    t('chatUi.subagents.progress', { done: summary.count.completed, total: summary.total })].join(' · ')
})
const agentPickerLabel = computed(() => {
  if (props.selectedAgentId) {
    const found = (props.availableAgents || []).find(agent => agent.id === props.selectedAgentId)
    if (found) return (found.icon ? found.icon + ' ' : '') + found.name
  }
  return t('chatUi.defaultAgent')
})

// The right-side provider pill already shows the model identity — only keep
// the detail line when it carries unique info (goal status, group size).
const showContextDetail = computed(() => Boolean(
  props.contextDetail &&
  !showAgentPicker.value &&
  !(props.showProviderSelector && props.providers && props.providers.length > 0)
))

const CODING_PHASE_LABEL_KEYS: Record<CodingStatus['phase'], string> = {
  idle: 'chatUi.codingPhaseIdle',
  plan: 'chatUi.codingPhasePlan',
  inspect: 'chatUi.codingPhaseInspect',
  edit: 'chatUi.codingPhaseEdit',
  verify: 'chatUi.codingPhaseVerify',
  diagnose: 'chatUi.codingPhaseDiagnose',
  repair: 'chatUi.codingPhaseRepair',
  complete: 'chatUi.codingPhaseComplete',
  blocked: 'chatUi.codingPhaseBlocked',
}

const CODING_PROGRESS_PHASES: ReadonlyArray<CodingStatus['phase']> = [
  'plan',
  'inspect',
  'edit',
  'verify',
  'diagnose',
  'repair',
  'complete',
]
const CODING_PROGRESS_TOTAL = CODING_PROGRESS_PHASES.length

const codingPillRef = ref<HTMLElement | null>(null)
const codingPopoverOpen = ref(false)

const showCodingPill = computed(() => Boolean(
  props.codingStatus && props.codingStatus.phase !== 'idle'
))
const codingPhaseLabel = computed(() => (
  props.codingStatus ? t(CODING_PHASE_LABEL_KEYS[props.codingStatus.phase]) : ''
))
const codingErrorCount = computed(() => (
  props.codingStatus?.diagnostics.filter(diagnostic => diagnostic.severity === 'error').length ?? 0
))
const codingRepairRound = computed(() => props.codingStatus?.repairRound ?? 0)
const codingMaxRepairRounds = computed(() => props.codingStatus?.maxRepairRounds ?? 0)
const codingDiffCount = computed(() => Math.max(0, props.codingDiffFileCount ?? 0))
const codingLatestCommand = computed<CodingCommandOutcome | null>(() => {
  const commands = props.codingStatus?.commands ?? []
  return commands[commands.length - 1] ?? null
})
const codingActive = computed(() => isCodingStatusActive(props.codingStatus))
const codingPulsing = computed(() => props.codingLoading === true && codingActive.value)
const canCancelCoding = computed(() => props.codingLoading === true && codingActive.value)
const canRetryCoding = computed(
  () => props.codingLoading !== true && isCodingStatusRetryable(props.codingStatus),
)
const codingStopReasonLabel = computed(() => {
  const reason = props.codingStatus?.stopReason
  if (!reason) {
    return t(codingActive.value ? 'chatUi.codingAwaitingVerification' : 'chatUi.codingAllClear')
  }
  const key = CODING_STOP_REASON_LABEL_KEYS[reason]
  return key ? t(key) : reason
})
const codingDotClass = computed(() => {
  const phase = props.codingStatus?.phase
  if (phase === 'complete') return 'is-complete'
  if (phase === 'blocked') return 'is-blocked'
  if (phase === 'repair') return 'is-repair'
  if (phase === 'verify' || phase === 'diagnose') return 'is-active'
  return ''
})
const codingPhaseIndex = computed(() => (
  props.codingStatus
    ? CODING_PROGRESS_PHASES.findIndex(phase => phase === props.codingStatus?.phase)
    : -1
))
const codingProgressValue = computed(() => Math.max(0, codingPhaseIndex.value + 1))
const codingProgressLabel = computed(() => (
  codingPhaseIndex.value >= 0
    ? `${codingProgressValue.value}/${CODING_PROGRESS_TOTAL}`
    : `—/${CODING_PROGRESS_TOTAL}`
))
const codingDiffHint = computed(() => {
  if (codingDiffCount.value <= 0) return ''
  return locale.value.startsWith('zh')
    ? `差异 ${codingDiffCount.value}`
    : `Diff ${codingDiffCount.value}`
})
const codingDiffHintTitle = computed(() => (
  t('chatUi.codingDiffFileCount', { count: codingDiffCount.value })
))
const codingDiagnostics = computed(() => props.codingStatus?.diagnostics ?? [])
const codingVisibleDiagnostics = computed(() => codingDiagnostics.value.slice(0, 3))
const codingHiddenDiagnosticCount = computed(() => (
  Math.max(0, codingDiagnostics.value.length - codingVisibleDiagnostics.value.length)
))
const codingPillTitle = computed(() => {
  const parts = [codingPhaseLabel.value, codingProgressLabel.value]
  if (codingErrorCount.value > 0) {
    parts.push(t('chatUi.codingErrorsCount', { count: codingErrorCount.value }))
  }
  if (codingDiffHint.value) parts.push(codingDiffHint.value)
  if (codingMaxRepairRounds.value > 0) {
    parts.push(t('chatUi.codingRepairRound', {
      current: codingRepairRound.value,
      max: codingMaxRepairRounds.value,
    }))
  }
  return parts.filter(Boolean).join(' · ')
})

function formatCodingCommand (command: CodingCommandOutcome): string {
  const parts = [command.program, ...command.args].filter(part => part.length > 0)
  return parts.length > 0 ? parts.join(' ') : '—'
}

function formatCodingDuration (durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '—'
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`
  if (durationMs < 60_000) return `${(durationMs / 1_000).toFixed(1)}s`
  return `${Math.floor(durationMs / 60_000)}m ${Math.round((durationMs % 60_000) / 1_000)}s`
}

function codingProgressState (index: number): 'completed' | 'current' | 'pending' {
  if (codingPhaseIndex.value < 0) return 'pending'
  if (index < codingPhaseIndex.value) return 'completed'
  if (index === codingPhaseIndex.value) return 'current'
  return 'pending'
}

function codingDiagnosticLocation (diagnostic: CodingDiagnostic): string {
  const file = diagnostic.file?.trim()
  if (!file) return ''
  return diagnostic.line != null ? `${file}:${diagnostic.line}` : file
}

function toggleCodingPopover (): void {
  if (!showCodingPill.value) return
  codingPopoverOpen.value = !codingPopoverOpen.value
}

function openCodingDiff (): void {
  if (codingDiffCount.value === 0) return
  codingPopoverOpen.value = false
  emit('openCodingDiff')
}

function cancelCoding (): void {
  if (!canCancelCoding.value) return
  codingPopoverOpen.value = false
  emit('cancelCoding')
}

function retryCoding (): void {
  if (!canRetryCoding.value) return
  codingPopoverOpen.value = false
  emit('retryCoding')
}

function onDocumentClick (event: MouseEvent): void {
  if (!codingPopoverOpen.value) return
  if (codingPillRef.value?.contains(event.target as Node)) return
  codingPopoverOpen.value = false
}

function onDocumentKeydown (event: KeyboardEvent): void {
  if (event.key === 'Escape') codingPopoverOpen.value = false
}

watch(showCodingPill, (visible) => {
  if (!visible) codingPopoverOpen.value = false
})

onMounted(() => {
  document.addEventListener('click', onDocumentClick, true)
  document.addEventListener('keydown', onDocumentKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick, true)
  document.removeEventListener('keydown', onDocumentKeydown)
})
</script>

<template>
  <div class="chat-header ui-window-drag">
    <ChatHeaderBackdrop class="header-backdrop" />
    <div class="chat-header-copy">
      <!-- Agent capsule: a picker for new conversations, a subdued badge once
           the conversation is bound (design v1.7). -->
      <div v-if="showAgentPicker" class="header-agent-picker">
        <ProviderDropdown
          :model-value="selectedAgentId || ''"
          :options="[{ value: '', label: $t('chatUi.defaultAgent') }, ...(availableAgents || []).map(a => ({ value: a.id, label: (a.icon ? a.icon + ' ' : '') + a.name }))]"
          :title="agentPickerLabel"
          @update:model-value="emit('update:selected-agent-id', $event)"
        />
      </div>
      <div v-else class="header-agent-badge">
        <span class="header-agent-badge-label"><UiIconText :text="contextLabel" /></span>
      </div>
      <span v-if="onlineGroupMode" class="header-online-group-tag">
        <span aria-hidden="true" />
        {{ $t('onlineGroups.onlineBadge') }}
      </span>

      <!-- The model identity lives in the right-side provider pill; only show
           the detail line when it carries unique info (goal/group status). -->
      <template v-if="showContextDetail">
        <span class="header-meta-separator" aria-hidden="true">·</span>
        <GroupParticipantCounts v-if="onlineGroupCounts" :humans="onlineGroupCounts.humans" :agents="onlineGroupCounts.agents" />
        <p v-else :title="contextDetail">{{ contextDetail }}</p>
      </template>
    </div>

    <div class="header-controls">
      <div v-if="showCodingPill" ref="codingPillRef" class="header-coding">
        <UiButton variant="ghost" size="row"
          class="header-coding-pill"
          :class="{ open: codingPopoverOpen }"
          type="button"
          aria-haspopup="dialog"
          :aria-expanded="codingPopoverOpen"
          :aria-controls="codingPopoverOpen ? 'header-coding-popover' : undefined"
          :aria-label="codingPillTitle"
          :title="codingPillTitle"
          @click.stop="toggleCodingPopover"
        >
          <span
            class="header-coding-dot"
            :class="[codingDotClass, { 'is-pulsing': codingPulsing }]"
            aria-hidden="true"
          />
          <span class="header-coding-phase">{{ codingPhaseLabel }}</span>
          <span class="header-coding-progress-count">{{ codingProgressLabel }}</span>
          <span v-if="codingErrorCount > 0" class="header-coding-error-badge">
            {{ $t('chatUi.codingErrorsCount', { count: codingErrorCount }) }}
          </span>
          <span
            v-if="codingDiffCount > 0"
            class="header-coding-diff"
            :title="codingDiffHintTitle"
          >
            {{ codingDiffHint }}
          </span>
          <svg
            class="header-coding-caret"
            :class="{ 'is-open': codingPopoverOpen }"
            width="9"
            height="9"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path d="M4 6L8 10L12 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </UiButton>

        <div
          v-if="codingPopoverOpen"
          id="header-coding-popover"
          class="header-coding-popover"
          role="dialog"
          :aria-label="$t('chatUi.codingStatusAria')"
          @click.stop
        >
          <div class="header-coding-popover-head">
            <span
              class="header-coding-dot"
              :class="[codingDotClass, { 'is-pulsing': codingPulsing }]"
              aria-hidden="true"
            />
            <span class="header-coding-popover-title">{{ $t('chatUi.codingStatusAria') }}</span>
            <span v-if="codingErrorCount > 0" class="header-coding-popover-danger">
              {{ $t('chatUi.codingErrorsCount', { count: codingErrorCount }) }}
            </span>
            <span v-if="codingMaxRepairRounds > 0" class="header-coding-popover-muted">
              {{ $t('chatUi.codingRepairRound', { current: codingRepairRound, max: codingMaxRepairRounds }) }}
            </span>
          </div>

          <div
            class="header-coding-progress"
            role="progressbar"
            :aria-label="codingPhaseLabel"
            :aria-valuemin="0"
            :aria-valuemax="CODING_PROGRESS_TOTAL"
            :aria-valuenow="codingProgressValue"
            :aria-valuetext="codingProgressLabel"
          >
            <span class="header-coding-progress-track" aria-hidden="true">
              <span
                v-for="(phase, index) in CODING_PROGRESS_PHASES"
                :key="phase"
                class="header-coding-progress-segment"
                :data-state="codingProgressState(index)"
              />
            </span>
            <span class="header-coding-progress-phase">{{ codingPhaseLabel }}</span>
            <span class="header-coding-progress-count">{{ codingProgressLabel }}</span>
          </div>

          <div class="header-coding-popover-row">
            <span class="header-coding-popover-label">{{ $t('chatUi.codingCommands') }}</span>
            <span v-if="codingLatestCommand" class="header-coding-popover-command">
              <code>{{ formatCodingCommand(codingLatestCommand) }}</code>
              <span>{{ formatCodingDuration(codingLatestCommand.durationMs) }}</span>
            </span>
            <span v-else class="header-coding-popover-muted">{{ $t('chatUi.codingNoCommands') }}</span>
          </div>

          <div class="header-coding-popover-row">
            <span class="header-coding-popover-label">{{ $t('chatUi.codingStopReason') }}</span>
            <span class="header-coding-popover-value">{{ codingStopReasonLabel }}</span>
          </div>

          <div v-if="codingDiffCount > 0" class="header-coding-popover-row">
            <span class="header-coding-popover-label">{{ $t('chatUi.codingOpenDiff') }}</span>
            <span class="header-coding-popover-value">
              {{ $t('chatUi.codingDiffFileCount', { count: codingDiffCount }) }}
            </span>
          </div>

          <div v-if="codingDiagnostics.length > 0" class="header-coding-diagnostics">
            <div class="header-coding-diagnostics-head">
              <span>{{ $t('chatUi.codingDiagnostics') }}</span>
              <span v-if="codingHiddenDiagnosticCount > 0" class="header-coding-diagnostics-more">
                +{{ codingHiddenDiagnosticCount }}
              </span>
            </div>
            <div
              v-for="(diagnostic, index) in codingVisibleDiagnostics"
              :key="`${diagnostic.severity}-${index}-${diagnostic.code || diagnostic.message}`"
              class="header-coding-diagnostic"
            >
              <span
                class="header-coding-diagnostic-dot"
                :data-severity="diagnostic.severity"
                aria-hidden="true"
              />
              <span class="header-coding-diagnostic-message" :title="diagnostic.message">
                {{ diagnostic.message }}
              </span>
              <span
                v-if="codingDiagnosticLocation(diagnostic)"
                class="header-coding-diagnostic-location"
                :title="codingDiagnosticLocation(diagnostic)"
              >
                {{ codingDiagnosticLocation(diagnostic) }}
              </span>
            </div>
          </div>

          <div class="header-coding-popover-actions">
            <UiButton variant="ghost" size="row"
              type="button"
              class="header-coding-action"
              :disabled="codingDiffCount === 0"
              @click="openCodingDiff"
            >
              {{ $t('chatUi.codingOpenDiff') }}
            </UiButton>
            <UiButton variant="ghost" size="row"
              v-if="codingLoading"
              type="button"
              class="header-coding-action"
              :disabled="!canCancelCoding"
              @click="cancelCoding"
            >
              {{ $t('chatUi.codingCancelRun') }}
            </UiButton>
            <UiButton variant="default" size="row"
              v-else-if="canRetryCoding"
              type="button"
              class="header-coding-action is-primary"
              @click="retryCoding"
            >
              {{ $t('chatUi.codingRetryRun') }}
            </UiButton>
          </div>
        </div>
      </div>

      <div v-if="!onlineGroupMode && availableChannelBindings.length > 0" class="channel-binding-selector">
        <UiNativeSelect as-child><select :value="selectedChannelBindingId" class="select-input" @change="onChannelBindingChange">
          <option value="">{{ $t('chatUi.noImBinding') }}</option>
          <option v-for="binding in availableChannelBindings" :key="binding.id" :value="binding.id">
            {{ binding.connectorType }} · {{ binding.externalChannelId }}
          </option>
        </select></UiNativeSelect>
      </div>

      <div v-if="!onlineGroupMode && showProviderSelector && providers && providers.length > 0" class="header-model-picker">
        <ProviderModelDropdown
          :providers="providers"
          :active-provider-id="activeProviderId"
          :selected-model="selectedModel"
          :title="$t('chatUi.providerModelTitle')"
          :show-tuning="true"
          :reasoning-strength="reasoningStrength"
          :reasoning-effort-options="reasoningEffortOptions"
          :persistent-reasoning="persistentReasoning"
          :temperature="temperature"
          :provider-default-temperature="providerDefaultTemperature"
          :is-group-conversation="isGroupConversation"
          @select="emit('selectProviderModel', $event)"
          @update:reasoning-strength="emit('update:reasoning-strength', $event)"
          @update:temperature="emit('update:temperature', $event)"
        />
      </div>

      <UiButton v-if="tasks && !onlineGroupMode" type="button" variant="ghost" size="xs"
        class="workspace-agents-link" :data-state="tasks.status" :aria-label="taskHint" :title="taskHint"
        @click="openSubagents">
        <component :is="taskIcons[tasks.status]" aria-hidden="true" />
        <span class="workspace-agents-label">{{ $t('chatUi.subagents.title') }}</span>
        <span v-if="tasks.active" class="workspace-agents-count">{{ tasks.count.completed }}/{{ tasks.total }}</span>
        <span v-else-if="tasks.count.failed" class="workspace-agents-count">{{ tasks.count.failed }}</span>
      </UiButton>
      <UiButton v-if="!onlineGroupMode" variant="ghost" size="icon-sm" class="header-workspace-toggle" :class="{ active: workspaceVisible }" :aria-pressed="Boolean(workspaceVisible)" :aria-label="$t(workspaceVisible ? 'chatUi.closeWorkspace' : 'chatUi.workspace')" :title="$t(workspaceVisible ? 'chatUi.closeWorkspace' : 'chatUi.workspace')" type="button" @click="emit('toggleWorkspace')">
        <svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path  d="M5.5000 4.0000L18.5000 4.0000L18.5000 4.0000L19.0924 4.0151L19.4613 4.0605L19.7675 4.1361L20.0314 4.2418L20.2600 4.3775L20.4566 4.5434L20.6225 4.7400L20.7582 4.9686L20.8639 5.2325L20.9395 5.5387L20.9849 5.9076L21.0000 6.5000L21.0000 17.5000L20.9849 18.0924L20.9395 18.4613L20.8639 18.7675L20.7582 19.0314L20.6225 19.2600L20.4566 19.4566L20.2600 19.6225L20.0314 19.7582L19.7675 19.8639L19.4613 19.9395L19.0924 19.9849L18.5000 20.0000L5.5000 20.0000L4.9076 19.9849L4.5387 19.9395L4.2325 19.8639L3.9686 19.7582L3.7400 19.6225L3.5434 19.4566L3.3775 19.2600L3.2418 19.0314L3.1361 18.7675L3.0605 18.4613L3.0151 18.0924L3.0000 17.5000L3.0000 6.5000L3.0151 5.9076L3.0605 5.5387L3.1361 5.2325L3.2418 4.9686L3.3775 4.7400L3.5434 4.5434L3.7400 4.3775L3.9686 4.2418L4.2325 4.1361L4.5387 4.0605L4.9076 4.0151L5.5000 4.0000Z" /><path d="M14.5 4v16"/><path :d="workspaceVisible ? 'm10 8 4 4-4 4' : 'm12 8-4 4 4 4'"/></svg>
      </UiButton>

      <!-- Group conversations, QQ-style: the last two controls own the side
           panel under this row. The fold toggle hides until the member list is
           hovered (it stays put once the list is folded, to bring it back);
           the three-dot button toggles the group settings drawer. -->
      <UiButton variant="ghost" size="row"
        v-if="isGroupConversation"
        class="header-group-action header-group-members"
        :class="{ collapsed: groupMembersCollapsed, revealed: groupMembersHovered }"
        type="button"
        :title="groupMembersCollapsed ? $t('onlineGroups.expandMembers') : $t('onlineGroups.collapseMembers')"
        :aria-label="groupMembersCollapsed ? $t('onlineGroups.expandMembers') : $t('onlineGroups.collapseMembers')"
        :aria-expanded="!groupMembersCollapsed"
        @click="emit('toggleGroupMembers')"
      >
        <SidebarIcon name="people" :size="14" />
        <span v-if="groupMemberCount" class="header-group-members-count">{{ groupMemberCount }}</span>
      </UiButton>

      <UiButton variant="ghost" size="row"
        v-if="isGroupConversation"
        class="header-group-action header-group-more"
        :class="{ active: groupSettingsOpen }"
        type="button"
        :title="(pendingApprovalCount || 0) > 0
          ? $t('onlineGroups.approvalPending', { count: pendingApprovalCount })
          : (onlineGroupMode ? $t('onlineGroups.groupSettings') : $t('localGroupSettings.title'))"
        :aria-label="onlineGroupMode ? $t('onlineGroups.groupSettings') : $t('localGroupSettings.title')"
        :aria-expanded="Boolean(groupSettingsOpen)"
        aria-haspopup="dialog"
        @click="emit('openGroupSettings')"
      >
        <SidebarIcon name="more" :size="16" />
        <span
          v-if="(pendingApprovalCount || 0) > 0"
          class="header-group-approval"
          :aria-label="$t('onlineGroups.approvalPending', { count: pendingApprovalCount })"
        >{{ pendingApprovalCount }}</span>
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.chat-header {
  --chat-header-gutter: 15px;
  container: chat-header / inline-size;
  anchor-scope: --coding-status-trigger;
  position: relative;
  flex: 0 0 var(--chat-toolbar-height);
  width: 100%;
  z-index: 12;
  height: var(--chat-toolbar-height);
  min-height: var(--chat-toolbar-height);
  padding: 0 var(--chat-header-gutter);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  background: transparent;
  border: 0;
  box-shadow: none;
}

/* Bound conversations drop the capsule chrome entirely — plain identity
   text. The pill look stays only on the new-conversation picker, where the
   capsule signals "this is a control you can change". */
.header-agent-badge {
  flex: 0 1 auto;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: min(260px, 30vw);
  @apply text-muted-foreground;
}

.header-agent-badge-label {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption font-medium;
}

.header-online-group-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  padding: 2px 7px;
  border: 1px solid color-mix(in srgb, #3bb273 32%, var(--app-border));
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, #3bb273 10%, transparent);
  color: color-mix(in srgb, #3bb273 82%, var(--app-text-strong));
  @apply text-ui-caption;
  font-weight: 650;
}

.header-online-group-tag > span {
  width: 5px;
  height: 5px;
  @apply rounded-[50%]; corner-shape: round;
  background: #3bb273;
}

.chat-header-copy {
  position: relative;
  z-index: 1;
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.chat-header-copy p {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  @apply text-(--app-text-soft) text-ui-caption whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.header-meta-separator {
  flex: 0 0 auto;
  @apply text-muted-foreground text-ui-caption;
  opacity: 0.7;
}

.header-model-picker {
  display: flex;
  align-items: center;
  max-width: min(360px, 54cqi);
  min-width: 0;
}

.header-controls {
  z-index: 1;
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.workspace-agents-link {
  @apply shrink-0 gap-1.5 px-2 text-ui-caption font-medium;
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
}
.workspace-agents-link:is([data-state=running],[data-state=reviewing],[data-state=queued]) {
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, currentColor 7%, transparent);
}
.workspace-agents-link[data-state=failed] { color: var(--app-danger); }
.workspace-agents-link:hover { background: color-mix(in srgb, currentColor 12%, transparent); }
.workspace-agents-count { font-size: 11px; }
@container chat-header (max-width: 700px) {
  .workspace-agents-label { display: none; }
  .workspace-agents-link { @apply gap-1 px-1.5; }
}
@container chat-header (max-width: 530px) {
  .header-controls:has(.workspace-agents-link) .header-model-picker { max-width: 46cqi; }
  .header-model-picker { max-width: min(245px, 62cqi); }
  .header-model-picker :deep(.provider-model-source) { display: none; }
}
@container chat-header (max-width: 360px) {
  .header-model-picker :deep(.provider-model-effort svg) { display: none; }
  .header-controls { gap: 3px; }
}
@container chat-header (max-width: 280px) {
  .header-model-picker :deep(.provider-model-effort) { display: none; }
}

/* Shared chrome for the two group-only controls at the row's right end. */
.header-group-action {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  height: 28px;
  padding: 0;
  @apply cursor-pointer;
  transition: opacity 0.16s ease, border-color 0.16s ease, background 0.16s ease, color 0.16s ease;
}

.header-group-action:hover,
.header-group-action.active {
  @apply text-(--app-accent-strong);
}

.header-group-action:focus-visible {
  opacity: 1;
}

.header-group-more {
  width: 30px;
}

/*
 * Member-list fold toggle: a people glyph plus the headcount. While the list
 * is out it stays out of sight — hovering the list (or this spot directly
 * above it) reveals it. Once the list is folded it stays on screen, since it
 * is the only way to bring the list back.
 */
.header-group-members {
  gap: 4px;
  min-width: 30px;
  padding: 0 8px;
  font-variant-numeric: tabular-nums;
  opacity: 0;
}

/* Invisible hit bridge down to the member list, so the pointer can travel
   from the list up to the toggle without the toggle blinking away. */
.header-group-members::after {
  content: '';
  position: absolute;
  top: -11px;
  right: -5px;
  bottom: -11px;
  left: -5px;
}

.header-group-members:hover,
.header-group-members.revealed,
.header-group-members.collapsed {
  opacity: 1;
}

.header-group-members-count {
  line-height: 1;
}

.header-group-approval {
  position: absolute;
  top: -5px;
  right: -5px;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[999px]; corner-shape: round;
  background: var(--app-danger-strong, #d33d49);
  @apply text-[#fff] text-ui-caption;
  font-weight: 750;
  @apply text-center;
  box-shadow: none;
}

/* Compact coding-run pill: status at a glance, details in the popover. */
.header-coding {
  flex: 0 1 auto;
  min-width: 0;
  max-width: min(260px, 45cqi);
}

.header-coding-pill {
  anchor-name: --coding-status-trigger;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: 24px;
  padding: 0 9px;
  overflow: hidden;
  @apply whitespace-nowrap cursor-pointer;
}

.header-coding-pill:hover,
.header-coding-pill.open {
  @apply text-(--app-text-strong);
}

.header-coding-dot {
  --coding-dot-tone: var(--app-text-faint);
  flex: none;
  width: 7px;
  height: 7px;
  @apply rounded-[50%]; corner-shape: round;
  border: 1px solid color-mix(in srgb, var(--coding-dot-tone) 48%, transparent);
  @apply [background:var(--coding-dot-tone)];
}

.header-coding-dot.is-active {
  --coding-dot-tone: var(--app-accent);
}

.header-coding-dot.is-complete {
  --coding-dot-tone: var(--app-success);
}

.header-coding-dot.is-repair {
  --coding-dot-tone: var(--app-warning);
}

.header-coding-dot.is-blocked {
  --coding-dot-tone: var(--app-danger);
}

.header-coding-dot.is-pulsing {
  animation: header-coding-pulse 1.8s ease-in-out infinite;
}

@keyframes header-coding-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--coding-dot-tone) 30%, transparent);
  }
  50% {
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--coding-dot-tone) 0%, transparent);
  }
}

.header-coding-phase {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  @apply text-inherit font-semibold text-ellipsis whitespace-nowrap;
}

.header-coding-progress-count {
  flex: none;
  @apply text-muted-foreground;
  font-family: var(--font-ui);
  @apply text-ui-caption;
  font-variant-numeric: tabular-nums;
  font-variant-numeric: tabular-nums;
}

.header-coding-error-badge {
  flex: none;
  padding: 0 5px;
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-danger) 12%, transparent);
  @apply text-(--app-danger) text-ui-caption;
  font-weight: 650;
}

.header-coding-diff {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  @apply text-muted-foreground;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}

.header-coding-caret {
  flex: none;
  opacity: 0.7;
  transition: transform var(--duration-fast) var(--ease-out);
}

.header-coding-caret.is-open {
  transform: rotate(180deg);
}

.header-coding-popover {
  --coding-popover-width: min(340px, calc(100% - 2 * var(--chat-header-gutter)));
  position: absolute;
  top: 100%;
  right: var(--chat-header-gutter);
  /* Align with the trigger when both edges fit within the chat header. */
  right: clamp(
    var(--chat-header-gutter),
    anchor(--coding-status-trigger right, var(--chat-header-gutter)),
    calc(100% - var(--coding-popover-width) - var(--chat-header-gutter))
  );
  z-index: 60;
  width: var(--coding-popover-width);
  max-height: min(70vh, calc(100vh - 70px));
  padding: 10px 12px;
  overflow-y: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)] text-foreground text-ui-caption;
  backdrop-filter: none;
}

.header-coding-popover-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  padding-bottom: 8px;
  border-bottom: 1px solid color-mix(in srgb, var(--app-border) 62%, transparent);
}

.header-coding-popover-title {
  @apply text-(--app-text-strong) text-ui-caption;
  font-weight: 650;
}

.header-coding-popover-danger {
  @apply text-(--app-danger);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  @apply text-ui-caption;
}

.header-coding-popover-muted {
  @apply text-muted-foreground text-ui-caption;
}

.header-coding-progress {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-top: 8px;
}

.header-coding-progress-track {
  display: flex;
  flex: 1 1 auto;
  gap: 3px;
  min-width: 0;
}

.header-coding-progress-segment {
  flex: 1 1 0;
  height: 3px;
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-text-muted) 22%, transparent);
}

.header-coding-progress-segment[data-state='completed'] {
  @apply [background:var(--app-success)];
}

.header-coding-progress-segment[data-state='current'] {
  @apply [background:var(--app-accent)];
}

.header-coding-progress-phase {
  flex: none;
  @apply text-(--app-text-strong) text-ui-caption font-semibold;
}

.header-coding-popover-row {
  display: grid;
  grid-template-columns: 74px minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  padding-top: 8px;
}

.header-coding-popover-label {
  @apply text-muted-foreground text-ui-caption;
}

.header-coding-popover-command {
  display: flex;
  align-items: baseline;
  gap: 7px;
  min-width: 0;
}

.header-coding-popover-command code {
  min-width: 0;
  overflow: hidden;
  @apply text-(--app-text-soft);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}

.header-coding-popover-command span {
  flex: none;
  @apply text-muted-foreground;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  @apply text-ui-caption;
}

.header-coding-popover-value {
  min-width: 0;
  @apply text-(--app-text-soft);
  overflow-wrap: anywhere;
}

.header-coding-diagnostics {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--app-border) 62%, transparent);
}

.header-coding-diagnostics-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  @apply text-muted-foreground text-ui-caption font-semibold;
}

.header-coding-diagnostics-more {
  @apply text-muted-foreground;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  @apply text-ui-caption;
}

.header-coding-diagnostic {
  display: grid;
  grid-template-columns: 6px minmax(0, 1fr) auto;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding-top: 5px;
}

.header-coding-diagnostic-dot {
  width: 6px;
  height: 6px;
  @apply rounded-[50%] [background:var(--app-text-muted)]; corner-shape: round;
}

.header-coding-diagnostic-dot[data-severity='error'] {
  @apply [background:var(--app-danger)];
}

.header-coding-diagnostic-dot[data-severity='warning'] {
  @apply [background:var(--app-warning)];
}

.header-coding-diagnostic-dot[data-severity='info'] {
  @apply [background:var(--app-accent)];
}

.header-coding-diagnostic-message {
  min-width: 0;
  overflow: hidden;
  @apply text-(--app-text-soft) text-ui-caption text-ellipsis whitespace-nowrap;
}

.header-coding-diagnostic-location {
  max-width: 140px;
  overflow: hidden;
  @apply text-muted-foreground;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}

.header-coding-popover-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid color-mix(in srgb, var(--app-border) 62%, transparent);
}

.header-coding-action {
  padding: 0;
  @apply cursor-pointer;
}

.header-coding-action:hover:not(:disabled) {
  @apply text-(--app-accent-strong);
  text-decoration: underline;
}

.header-coding-action:disabled {
  @apply text-muted-foreground cursor-not-allowed;
  opacity: 0.5;
}

@container chat-header (max-width: 530px) {
  .header-coding-diff { display: none; }
}

@container chat-header (max-width: 360px) {
  .header-coding-pill { gap: 4px; padding-inline: 7px; }
  .header-coding-error-badge { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .header-coding-dot.is-pulsing {
    animation: none;
  }

  .header-coding-caret {
    transition: none;
  }
}

/* New-conversation agent switcher, sitting next to the agent name (design v1.7). */
.header-agent-picker {
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  min-width: 0;
  max-width: min(240px, 28vw);
}

.header-agent-picker :deep(.provider-dropdown-trigger) {
  height: 24px;
  max-width: 100%;
  padding: 0 9px;
  gap: 5px;
  border: 1px solid var(--app-border);
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-panel-strong) 72%, transparent);
  @apply text-muted-foreground text-ui-caption;
  box-shadow: none;
}

.header-agent-picker :deep(.provider-dropdown-trigger:hover:not(:disabled)),
.header-agent-picker :deep(.provider-dropdown-trigger.open),
.header-agent-picker :deep(.provider-dropdown-trigger:focus) {
  border-color: color-mix(in srgb, var(--app-accent) 40%, var(--app-border));
  @apply [background:var(--app-panel-strong)] text-(--app-text-strong);
}

.header-agent-picker :deep(.provider-dropdown-title) {
  max-width: 100%;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

/* ---- header「更多」settings menu (design v1.7 P2) ---- */
/* (moved into ProviderModelDropdown's tuning section) */

.channel-binding-selector,
.auth-mode-selector {
  display: flex;
  align-items: center;
  min-width: 0;
}

.select-input {
  max-width: min(220px, 24vw);
  @apply cursor-pointer;
}

.select-input option {
  @apply [background:var(--app-input-bg)] text-foreground;
}

.select-input:disabled {
  opacity: 0.5;
  @apply cursor-not-allowed;
}


.skill-selector {
  position: relative;
}

.skill-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 10px;
  background: color-mix(in srgb, var(--app-panel-strong) 72%, transparent);
  border: 1px solid var(--app-border);
  @apply rounded-[999px] text-muted-foreground text-ui-caption cursor-pointer; corner-shape: round;
  transition: all 0.12s;
  @apply whitespace-nowrap;
}

.skill-spark {
  @apply text-(--app-accent-strong) text-ui-caption;
}

.skill-toggle-btn:hover {
  border-color: color-mix(in srgb, var(--app-accent) 40%, var(--app-border));
  @apply text-foreground;
}

.skill-toggle-btn.has-active {
  border-color: color-mix(in srgb, var(--app-accent) 40%, var(--app-border));
  @apply text-(--app-text-strong) [background:var(--app-accent-soft)];
}

.skill-dropdown {
  position: absolute;
  top: 100%;
  right: 0;
  margin-top: 6px;
  min-width: 200px;
  max-width: min(320px, calc(100vw - 32px));
  max-height: min(420px, calc(100vh - 140px));
  overflow-y: auto;
  @apply [background:var(--app-panel)];
  border: 1px solid var(--app-border-strong);
  @apply rounded-sm;
  padding: 6px;
  z-index: 50;
  backdrop-filter: none;
  overscroll-behavior: contain;
}

.skill-dropdown-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 4px 4px 8px;
}

.skill-dropdown-action {
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)] text-foreground rounded-[var(--ui-radius-sm)];
  padding: 4px 10px;
  @apply text-ui-caption cursor-pointer;
}

.skill-dropdown-action:disabled {
  opacity: 0.45;
  @apply cursor-not-allowed;
}

.skill-dropdown-action:not(:disabled):hover {
  border-color: var(--app-accent);
  @apply text-(--app-text-strong);
}

.skill-option {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  @apply rounded-[var(--ui-radius-sm)] cursor-pointer text-ui-caption text-muted-foreground;
  transition: background 0.1s;
}

.skill-option:hover {
  @apply [background:var(--app-panel-muted)] text-foreground;
}

.skill-option.selected {
  @apply text-(--app-text-strong) [background:var(--app-accent-soft)];
}

.skill-check {
  width: 13px;
  height: 13px;
  @apply rounded-[var(--ui-radius-xs)];
  border: 1px solid var(--app-border-strong);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  @apply text-primary-foreground;
}

.skill-check.on {
  border-color: transparent;
  @apply [background:var(--app-accent)];
}

.skill-check svg {
  width: 10px;
  height: 10px;
}

.skill-option-name {
  flex: 1;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}
</style>

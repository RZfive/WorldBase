<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, toRefs, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Copy, MessageSquarePlus, Quote, RotateCcw, Square } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import ChatInput from '../../chat/layout/ChatInput.vue'
import { subagentActive, type SubagentAction, type SubagentTask } from '../../../../shared/subagents.js'
import { avatarState, executorName, quietWorker, teamStatus } from '../../../../shared/team.js'
import { formatElapsedDuration } from '../../chat/message-utils'
import { useChatLinkHandler } from '../../chat/message-links'
import { copyTextToClipboard } from '../../chat/export-utils'
import { describeTool } from '../../chat/tool-labels'
import { materialIssue, workerActivity } from '../../subagents/activity'
import { toolIcons } from '../../chat/tool-presentation'
import ExecutionDisclosure from '../../chat/blocks/ExecutionDisclosure.vue'
import MarkdownBody from '../../chat/blocks/MarkdownBody.vue'
import type { ThreadState } from '../subagent-workspace'
import SubagentAvatar from '../../subagents/SubagentAvatar.vue'
import type { SubagentIdentity } from '../../subagents/identity'

const props = defineProps<{
  task: SubagentTask
  identity: SubagentIdentity
  state: ThreadState
  now: number
  sessionId?: string
  readOnly?: boolean
  affected?: string[]
  reviewer?: string
  authorization?: string
}>()
const emit = defineEmits<{ addToContext: [text: string]; draftSubagentRetry: [text: string] }>()
const { t } = useI18n()
const followWebLink = useChatLinkHandler()
const root = ref<HTMLElement>()
const input = ref<InstanceType<typeof ChatInput>>()
const { draft, editing, pending, busy, stopping, error } = toRefs(props.state)
const copied = ref(false)
let copiedTimer: number | undefined
onBeforeUnmount(() => {
  window.clearTimeout(copiedTimer)
  if (editing.value === 'stop') editing.value = undefined
})

const active = computed(() => subagentActive(props.task.status))
const local = computed(() => !!props.task.assignment && props.task.assignment.executor !== 'worldbase')
const retryable = computed(() => !props.readOnly && !props.task.assignment && (props.task.status === 'failed' || props.task.status === 'cancelled'))
const controllable = computed(() => !props.readOnly && active.value && !!props.sessionId && !!window.electronAPI?.controlSubagent)
const elapsed = computed(() => {
  const { elapsedMs, updatedAt } = props.task
  const ms = elapsedMs + (active.value ? Math.max(0, props.now - updatedAt) : 0)
  return formatElapsedDuration(ms / 1000, t)
})
const metrics = computed(() => {
  const { model, toolCount, inputTokens, outputTokens, totalCost } = props.task
  return [
    model,
    toolCount > 0 && t('chatUi.subagents.tools', { count: toolCount }),
    (inputTokens > 0 || outputTokens > 0) && t('chatUi.subagents.usage', {
      input: inputTokens.toLocaleString(), output: outputTokens.toLocaleString()
    }),
    totalCost > 0 && t('chatUi.subagents.estimate', { amount: totalCost.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') })
  ].filter(Boolean).join(' · ')
})
function toolName (name: string) {
  if (name === 'local_agent' && props.task.assignment) return executorName(props.task.assignment.executor)
  return describeTool({ name, id: '', status: 'running', progress: [] }, t).action
}
type StepStatus = 'running' | 'completed' | 'failed' | 'neutral'
interface ProcessStep {
  key: number
  kind: 'tool' | 'instruction'
  title: string
  icon: string
  detail: string
  pathDetail: boolean
  status: StepStatus
  meta: string
  tool: string
  text: string
  callId?: string
  artifact?: string
  exitCode?: number
  hint?: string
}
const activity = computed(() => workerActivity(props.task, t))
const blocked = computed(() => materialIssue(props.task, t))
const receivedTask = computed(() => props.task.prompt?.trim() || props.task.description)
// Pair starts and receipts by call id. Legacy events have no receipt.
const processSteps = computed<ProcessStep[]>(() => {
  const items = props.task.activity
  const running = active.value
  const total = props.task.elapsedMs + (running ? Math.max(0, props.now - props.task.updatedAt) : 0)
  let lastToolIndex = -1
  items.forEach((item, index) => { if (item.kind === 'tool') lastToolIndex = index })
  return items.map((item, index) => {
    const toolRunning = running && (item.state ? item.state === 'started' : index === lastToolIndex && props.task.tool === item.text)
    const end = item.endMs ?? (toolRunning ? total : item.elapsedMs)
    const duration = Math.max(0, end - item.elapsedMs)
    if (item.kind === 'instruction') {
      return {
        key: item.seq, kind: 'instruction', title: t('chatUi.subagents.instruction'), icon: 'message',
        detail: item.text, pathDetail: false, status: 'completed', meta: '', tool: '', text: item.text
      }
    }
    const status: StepStatus = toolRunning && !props.readOnly ? 'running'
      : item.state === 'failed' ? 'failed'
        : item.state === 'succeeded' ? 'completed' : 'neutral'
    const label = describeTool({
      name: item.text, id: '',
      status: status === 'running' ? 'running' : status === 'failed' ? 'failed' : 'completed',
      progress: [], summary: item.summary
    }, t)
    return {
      key: item.seq, kind: 'tool', title: item.text === 'local_agent' ? toolName(item.text) : label.action,
      icon: status === 'failed' ? 'alert' : toolIcons[label.category],
      detail: label.target, pathDetail: label.category === 'read' || label.category === 'edit',
      status, meta: duration >= 1000 ? formatElapsedDuration(duration / 1000, t) : '',
      hint: [
        item.exitCode != null && t('team.exitCode', { n: item.exitCode }),
        item.artifact !== label.target && item.artifact
      ].filter(Boolean).join(' · '),
      tool: item.text, text: item.text, callId: item.callId, exitCode: item.exitCode, artifact: item.artifact
    }
  })
})
const quiet = computed(() => !props.readOnly && !stopping.value && quietWorker(props.task, props.now))
const quietText = computed(() => t('team.awaitingUpdate', {
  duration: formatElapsedDuration((props.now - props.task.updatedAt) / 1000, t)
}))
const statusText = computed(() => {
  if (!props.readOnly && stopping.value && active.value) return t('chatUi.subagents.stopping')
  return quiet.value ? t('team.stale') : t(teamStatus(props.task))
})

function toggleControl (type?: 'steer' | 'stop') {
  error.value = ''
  const previous = editing.value
  editing.value = type === previous ? undefined : type
  void nextTick(() => {
    if (!root.value?.isConnected) return
    if (editing.value === 'steer') input.value?.focus()
    else if (editing.value === 'stop') root.value?.querySelector<HTMLElement>('.cancel-action')?.focus()
    else if (previous) {
      const action = root.value?.querySelector<HTMLElement>('.task-' + previous + ':enabled')
      const summary = root.value?.querySelector<HTMLElement>('.task-title')
      const target = action ?? summary
      target?.focus({ preventScroll: true })
    }
  })
}
watch(() => props.task.seq, seq => {
  if (props.readOnly) return
  const queued = pending.value
  if (queued && seq > queued.seq && props.task.activity.some(item =>
    item.kind === 'instruction' && item.seq > queued.seq && item.text === queued.text
  )) pending.value = undefined
}, { immediate: true })
watch(active, running => {
  if (props.readOnly || running) return
  editing.value = undefined
  stopping.value = false
  error.value = ''
}, { immediate: true })

async function control (action: SubagentAction) {
  if (!props.sessionId || !controllable.value || stopping.value || busy.value) return
  if (action.type === 'steer' && (!action.text || pending.value)) return
  error.value = ''
  busy.value = true
  if (action.type === 'steer') pending.value = { seq: props.task.seq, text: action.text }
  try {
    const accepted = await window.electronAPI?.controlSubagent(props.sessionId, props.task.taskId, action)
    if (!accepted) throw new Error('not accepted')
    if (action.type === 'stop') stopping.value = true
    else draft.value = ''
    toggleControl()
  } catch {
    if (action.type === 'steer') pending.value = undefined
    if (active.value) error.value = t('chatUi.subagents.controlFailed')
  } finally {
    busy.value = false
  }
}
function sendInstruction () {
  void control({ type: 'steer', text: draft.value.trim() })
}
async function copyResult () {
  if (!props.task.result) return
  try {
    await copyTextToClipboard(props.task.result)
    copied.value = true
    error.value = ''
    window.clearTimeout(copiedTimer)
    copiedTimer = window.setTimeout(() => { copied.value = false }, 1800)
  } catch {
    error.value = t('chatUi.subagents.copyFailed')
  }
}
function retry () {
  emit('draftSubagentRetry', [
    t('chatUi.subagents.retryDraft', { name: props.task.description }), pending.value?.text, draft.value.trim()
  ].filter(Boolean).join('\n'))
}
</script>

<template>
  <article ref="root" class="agent-thread" :data-status="task.status">
    <header class="thread-heading">
      <div class="thread-identity">
        <SubagentAvatar :identity="identity" :status="readOnly ? undefined : avatarState(task, now)" size="lg" />
        <h3 class="task-title" tabindex="-1">
          <span class="thread-agent-name">{{ identity.name }}</span>
          <span class="thread-agent-desc">{{ task.description }}</span>
        </h3>
      </div>
      <div class="thread-status">
        <span class="task-status" role="status">{{ statusText }}</span>
        <span class="task-duration">{{ elapsed }}</span>
      </div>
    </header>
    <div class="task-details">
      <p v-if="quiet" class="task-info task-quiet">{{ quietText }}</p>
      <p v-if="activity" class="task-info task-activity"><b>{{ t(quiet ? 'team.lastReport' : 'team.latestAction') }}</b>　{{ activity }}</p>
      <p v-else-if="blocked" class="task-error">{{ blocked }}</p>
      <p v-else-if="!quiet && !task.phase && (task.status === 'handoff' || (active && (!task.tool || task.status !== 'running')))" class="task-info">{{ t('chatUi.subagents.' + task.status + 'Detail') }}</p>
      <div v-if="controllable && !editing" class="task-actions">
        <UiButton v-if="!local && task.status !== 'queued'" class="task-steer" variant="ghost" size="xs" type="button"
          :aria-expanded="editing === 'steer'" :disabled="busy || !!pending || stopping"
          :aria-label="t('chatUi.subagents.steer') + ' · ' + task.description" :title="t('chatUi.subagents.steer')"
          @click="toggleControl('steer')"><MessageSquarePlus class="size-3.5" aria-hidden="true" />{{ t('chatUi.subagents.steer') }}</UiButton>
        <UiButton class="task-stop" variant="ghost" size="xs" type="button"
          :aria-expanded="editing === 'stop'" :disabled="busy || stopping"
          :aria-label="t('chatUi.subagents.stop') + ' · ' + task.description" :title="t('chatUi.subagents.stop')"
          @click="toggleControl('stop')"><Square aria-hidden="true" />{{ t('chatUi.subagents.stop') }}</UiButton>
      </div>
      <div v-if="controllable && !local && editing === 'steer'" class="task-instruction" @keydown.esc.stop="!$event.isComposing && !$event.defaultPrevented && toggleControl()">
        <ChatInput ref="input" v-model="draft" embedded force-expanded :maxlength="16000"
          :disabled="busy || stopping" :send-disabled="!!pending || !controllable"
          :input-label="t('chatUi.subagents.steerHint')" :placeholder="t('chatUi.subagents.steerHint')"
          :send-label="t('chatUi.subagents.send')" @send="sendInstruction">
          <template #execution-controls>
            <UiButton class="cancel-action" variant="ghost" size="xs" type="button" :disabled="busy" @click="toggleControl()">{{ t('common.cancel') }}</UiButton>
          </template>
        </ChatInput>
      </div>
      <div v-else-if="controllable && editing === 'stop'" class="task-confirm" @keydown.esc.stop.prevent="toggleControl()">
        <span>{{ t('chatUi.subagents.stopPrompt') }}
          <span v-if="affected?.length">{{ t('team.stopChildren', { names: affected.join(' · ') }) }}</span>
        </span>
        <div class="task-buttons">
          <UiButton class="cancel-action" variant="ghost" size="xs" type="button" :disabled="busy" @click="toggleControl()">{{ t('common.cancel') }}</UiButton>
          <UiButton class="confirm-stop" variant="destructive" size="xs" type="button" :disabled="busy"
            @click="control({ type: 'stop' })">{{ t('chatUi.subagents.stop') }}</UiButton>
        </div>
      </div>
      <p v-if="!readOnly && pending && active" class="task-note" role="status" :title="pending.text">{{ t('chatUi.subagents.pending') }}</p>
      <p v-if="!readOnly && error" class="task-note task-error" role="alert">{{ error }}</p>
      <p v-if="!readOnly && !active && (pending || draft.trim())" class="task-info">{{ t('chatUi.subagents.undelivered') }} {{ pending?.text || draft }}</p>
      <p v-if="task.status === 'failed' && task.error" class="task-error">{{ task.error }}</p>
      <section v-if="task.assignment" class="task-section task-prompt">
        <h4 class="task-section-title">{{ t('team.version', { n: task.assignment.attempt }) }} · {{ executorName(task.assignment.executor) }}<template v-if="authorization"> · {{ authorization }}</template></h4>
        <p class="task-prompt-text"><b>{{ t('team.scope') }}</b>　{{ task.assignment.scope }}</p>
        <p class="task-prompt-text"><b>{{ t('team.criteria') }}</b>　{{ task.assignment.acceptance }}</p>
        <p v-if="task.assignment.materials?.length" class="task-prompt-text">{{ task.assignment.materials.join(' · ') }}</p>
        <p v-if="task.assignment.review" class="task-prompt-text">
          <b>{{ reviewer || 'WorldBase' }} · {{ t('team.' + task.assignment.review.decision) }}</b>　{{ task.assignment.review.evidence }}
        </p>
      </section>
      <section class="task-section task-prompt" role="region" :aria-label="t('chatUi.subagents.receivedTask')">
        <h4 class="task-section-title">{{ t('chatUi.subagents.receivedTask') }}</h4>
        <p class="task-prompt-text">{{ receivedTask }}</p>
      </section>
      <section v-if="processSteps.length" class="task-section task-process" role="region"
        :aria-label="t('chatUi.subagents.process')">
        <h4 class="task-section-title">{{ t('chatUi.subagents.process') }} <span>{{ processSteps.length }}</span></h4>
        <div class="task-steps">
          <ExecutionDisclosure v-for="step in processSteps" :key="step.key" class="task-step"
            :data-kind="step.kind" :title="step.title" :icon="step.icon" :detail="step.detail"
            :path-detail="step.pathDetail" :hint="step.hint" :status="step.status" :meta="step.meta">
            <div v-if="step.kind === 'tool'" class="task-step-body">
              <div class="task-step-identity">
                <code>{{ step.tool }}</code>
                <code v-if="step.callId">{{ step.callId }}</code>
                <span v-if="step.exitCode !== undefined">{{ t('team.exitCode', { n: step.exitCode }) }}</span>
                <span v-if="step.artifact">{{ step.artifact }}</span>
                <span v-if="step.detail" class="task-step-target">{{ step.detail }}</span>
              </div>
            </div>
            <p v-else class="task-step-body task-step-instruction">{{ step.text }}</p>
          </ExecutionDisclosure>
        </div>
      </section>
      <div v-if="task.result && !blocked" class="task-result" role="region" :aria-label="t('chatUi.subagents.result')"
        @click="followWebLink" @auxclick="followWebLink">
        <MarkdownBody :text="task.result" />
      </div>
      <div v-if="task.result || retryable" class="task-result-actions">
        <UiButton v-if="task.result" variant="ghost" size="xs" type="button" @click="copyResult">
          <Check v-if="copied" aria-hidden="true" /><Copy v-else aria-hidden="true" />{{ t(copied ? 'chatUi.copied' : 'chatUi.copy') }}
        </UiButton>
        <UiButton v-if="task.result && !readOnly" class="quote-result" variant="ghost" size="xs" type="button"
          @click="emit('addToContext', task.description + '\n' + task.result)"><Quote aria-hidden="true" />{{ t('chatUi.addToContext') }}</UiButton>
        <UiButton v-if="retryable" class="retry-task" variant="ghost" size="xs"
          type="button" :title="t('chatUi.subagents.retryHint')" @click="retry">
          <RotateCcw aria-hidden="true" />{{ t('chatUi.subagents.retry') }}
        </UiButton>
      </div>
      <div v-if="metrics" class="task-meta">{{ metrics }}</div>
    </div>
  </article>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.agent-thread { @apply min-w-0; padding: 8px 20px 28px; overflow-wrap: anywhere; }
.thread-heading { @apply mb-3; }
.thread-identity { @apply flex min-w-0 items-start gap-2.5; }
.task-title { @apply m-0 flex min-w-0 flex-col gap-0.5 font-semibold; outline: none; }
.thread-agent-name { color: var(--ui-ink); font-size: 17px; line-height: 1.35; }
.thread-agent-desc { color: var(--ui-muted); font-size: 13px; font-weight: 400; line-height: 1.5; }
.thread-status { @apply mt-3 flex items-center gap-2 text-ui-caption; color: var(--ui-muted); }
.task-duration { @apply ml-auto shrink-0; font-variant-numeric: tabular-nums; }
:is([data-status=running], [data-status=reviewing]) .task-status { color: var(--ui-accent-ink); }
[data-status=handoff] .task-status { color: var(--ui-handoff-ink); }
[data-status=failed] .task-status { color: var(--app-danger); }
.task-meta { @apply pt-3 mt-4 text-ui-caption; border-top: 1px solid var(--ui-stroke); }
.task-actions, .task-buttons, .task-result-actions { @apply flex items-center; }
.task-actions { @apply flex-wrap gap-1 my-1.5; margin-left: -8px; }
.task-steer { color: var(--ui-accent-ink); }
.task-stop:hover { color: var(--app-danger); }
.task-details {
  min-width: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-muted);
  overflow-wrap: anywhere;
}
.task-instruction, .task-confirm, .task-note { padding: 6px 0 2px; }
.task-confirm { @apply flex flex-wrap items-center justify-between gap-2; color: var(--ui-ink); }
.task-buttons { @apply ml-auto justify-end gap-1; }
.task-info, .task-error { white-space: pre-wrap; margin: 0 0 6px; }
.task-activity { color: var(--ui-accent-ink); user-select: text; }
.task-activity b { font-weight: 550; }
.task-error { color: var(--app-danger); }
.task-section { margin-top: 14px; }
.task-section-title {
  @apply m-0 mb-1.5 flex items-baseline gap-1.5 text-ui-caption font-medium;
  color: var(--ui-muted);
}
.task-section-title span { font-weight: 400; opacity: .75; }
.task-prompt-text {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--ui-field);
  color: var(--ui-ink);
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  user-select: text;
}
.task-steps { display: flex; flex-direction: column; gap: 1px; margin-inline: -7px; }
.task-step-body { @apply text-ui-caption; color: var(--ui-muted); }
.task-step-identity { @apply flex flex-wrap gap-x-3 gap-y-1; overflow-wrap: anywhere; }
.task-step-identity code { color: var(--app-text-muted); }
.task-step-target { color: var(--app-text-strong); }
.task-step-instruction {
  margin: 0;
  color: var(--app-text-strong);
  white-space: pre-wrap;
  user-select: text;
}
.task-result {
  min-width: 0;
  padding-block: 8px;
  user-select: text;
  color: var(--ui-ink);
  font-size: 13px;
  line-height: 1.65;
}
.task-result-actions { @apply flex-wrap gap-1 mt-1; margin-left: -8px; }
@container task-workspace (max-width: 350px) { .agent-thread { padding-inline: 14px; } }
</style>

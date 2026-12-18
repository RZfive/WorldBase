<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, toRefs, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUp, Check, ChevronDown, Copy, MessageSquarePlus, Quote, RotateCcw, Square } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { subagentActive, type SubagentAction, type SubagentTask } from '../../../../shared/subagents.js'
import { formatElapsedDuration } from '../../chat/message-utils'
import { copyTextToClipboard } from '../../chat/export-utils'
import { describeTool } from '../../chat/tool-labels'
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
}>()
const emit = defineEmits<{ addToContext: [text: string]; draftSubagentRetry: [text: string] }>()
const { t } = useI18n()
const root = ref<HTMLElement>()
const textarea = ref<HTMLTextAreaElement>()
const { historyOpen, draft, editing, pending, busy, stopping, error } = toRefs(props.state)
const copied = ref(false)
let copiedTimer: number | undefined
onBeforeUnmount(() => {
  window.clearTimeout(copiedTimer)
  if (editing.value === 'stop') editing.value = undefined
})

const active = computed(() => subagentActive(props.task.status))
const retryable = computed(() => (props.task.status === 'failed' || props.task.status === 'cancelled'))
const controllable = computed(() => active.value && !!props.sessionId && !!window.electronAPI?.controlSubagent)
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
  return describeTool({ name, id: '', status: 'running', progress: [] }, t).action
}
const statusText = computed(() => {
  if (stopping.value && active.value) return t('chatUi.subagents.stopping')
  const status = t('chatUi.subagents.status.' + props.task.status)
  return props.task.status === 'running' && props.task.tool ? status + ' · ' + toolName(props.task.tool) : status
})

function toggleControl (type?: 'steer' | 'stop') {
  error.value = ''
  const previous = editing.value
  editing.value = type === previous ? undefined : type
  void nextTick(() => {
    if (!root.value?.isConnected) return
    if (editing.value === 'steer') textarea.value?.focus()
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
  const queued = pending.value
  if (queued && seq > queued.seq && props.task.activity.some(item =>
    item.kind === 'instruction' && item.seq > queued.seq && item.text === queued.text
  )) pending.value = undefined
}, { immediate: true })
watch(active, running => {
  if (running) return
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
function handleEnter (event: KeyboardEvent) {
  if (event.isComposing || event.shiftKey) return
  event.preventDefault()
  sendInstruction()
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
        <SubagentAvatar :identity="identity" :status="task.status" size="lg" />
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
      <p v-if="task.status === 'handoff' || (active && (!task.tool || task.status !== 'running'))" class="task-info">{{ t('chatUi.subagents.' + task.status + 'Detail') }}</p>
      <div v-if="controllable && !editing" class="task-actions">
        <UiButton v-if="task.status !== 'queued'" class="task-steer" variant="ghost" size="xs" type="button"
          :aria-expanded="editing === 'steer'" :disabled="busy || !!pending || stopping"
          :aria-label="t('chatUi.subagents.steer') + ' · ' + task.description" :title="t('chatUi.subagents.steer')"
          @click="toggleControl('steer')"><MessageSquarePlus class="size-3.5" aria-hidden="true" />{{ t('chatUi.subagents.steer') }}</UiButton>
        <UiButton class="task-stop" variant="ghost" size="xs" type="button"
          :aria-expanded="editing === 'stop'" :disabled="busy || stopping"
          :aria-label="t('chatUi.subagents.stop') + ' · ' + task.description" :title="t('chatUi.subagents.stop')"
          @click="toggleControl('stop')"><Square aria-hidden="true" />{{ t('chatUi.subagents.stop') }}</UiButton>
      </div>
      <div v-if="editing === 'steer'" class="task-instruction" @keydown.esc.stop="!$event.isComposing && toggleControl()">
        <UiTextarea as-child><textarea ref="textarea" v-model="draft" class="task-input"
          rows="2" maxlength="16000" :disabled="busy" :aria-label="t('chatUi.subagents.steerHint')"
          :placeholder="t('chatUi.subagents.steerHint')" @keydown.enter.stop="handleEnter" /></UiTextarea>
        <div class="task-buttons">
          <UiButton class="cancel-action" variant="ghost" size="xs" type="button" :disabled="busy" @click="toggleControl()">{{ t('common.cancel') }}</UiButton>
          <UiButton class="send-instruction" size="xs" type="button" :disabled="busy || !draft.trim()" @click="sendInstruction">
            <ArrowUp aria-hidden="true" />{{ t('chatUi.subagents.send') }}
          </UiButton>
        </div>
      </div>
      <div v-else-if="editing === 'stop'" class="task-confirm" @keydown.esc.stop.prevent="toggleControl()">
        <span>{{ t('chatUi.subagents.stopPrompt') }}</span>
        <div class="task-buttons">
          <UiButton class="cancel-action" variant="ghost" size="xs" type="button" :disabled="busy" @click="toggleControl()">{{ t('common.cancel') }}</UiButton>
          <UiButton class="confirm-stop" variant="destructive" size="xs" type="button" :disabled="busy"
            @click="control({ type: 'stop' })">{{ t('chatUi.subagents.stop') }}</UiButton>
        </div>
      </div>
      <p v-if="pending && active" class="task-note" role="status" :title="pending.text">{{ t('chatUi.subagents.pending') }}</p>
      <p v-if="error" class="task-note task-error" role="alert">{{ error }}</p>
      <p v-if="!active && (pending || draft.trim())" class="task-info">{{ t('chatUi.subagents.undelivered') }} {{ pending?.text || draft }}</p>
      <p v-if="task.status === 'failed' && task.error" class="task-error">{{ task.error }}</p>
      <div v-if="task.result" class="task-result" role="region" :aria-label="t('chatUi.subagents.result')">
        <MarkdownBody :text="task.result" />
      </div>
      <div v-if="task.result || retryable" class="task-result-actions">
        <UiButton v-if="task.result" variant="ghost" size="xs" type="button" @click="copyResult">
          <Check v-if="copied" aria-hidden="true" /><Copy v-else aria-hidden="true" />{{ t(copied ? 'chatUi.copied' : 'chatUi.copy') }}
        </UiButton>
        <UiButton v-if="task.result" class="quote-result" variant="ghost" size="xs" type="button"
          @click="emit('addToContext', task.description + '\n' + task.result)"><Quote aria-hidden="true" />{{ t('chatUi.addToContext') }}</UiButton>
        <UiButton v-if="retryable" class="retry-task" variant="ghost" size="xs"
          type="button" :title="t('chatUi.subagents.retryHint')" @click="retry">
          <RotateCcw aria-hidden="true" />{{ t('chatUi.subagents.retry') }}
        </UiButton>
      </div>
      <div v-if="task.activity.length" class="task-activity">
        <UiButton variant="ghost" size="xs" type="button" class="history-toggle"
          :aria-expanded="historyOpen" @click="historyOpen = !historyOpen">
          <ChevronDown class="task-arrow" aria-hidden="true" />{{ t('chatUi.subagents.activity') }} · {{ task.activity.length }}
        </UiButton>
        <ol v-if="historyOpen">
          <li v-for="item in task.activity" :key="item.seq">
            <span>{{ formatElapsedDuration(item.elapsedMs / 1000, t) }}</span>
            <span v-if="item.kind === 'instruction'">{{ t('chatUi.subagents.instruction') }} · {{ item.text }}</span>
            <span v-else>{{ toolName(item.text) }}</span>
          </li>
        </ol>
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
:is([data-status=running], [data-status=reviewing], [data-status=handoff]) .task-status { color: var(--ui-accent-ink); }
[data-status=failed] .task-status { color: var(--app-danger); }
.task-meta { @apply pt-3 mt-4 text-ui-caption; border-top: 1px solid var(--ui-stroke); }
.task-arrow { transition: transform .15s ease; }
[aria-expanded=false] .task-arrow { transform: rotate(-90deg); }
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
.task-input { min-height: 60px; max-height: 160px; margin-bottom: 6px; font-size: 13px; }
.task-info, .task-error { white-space: pre-wrap; margin: 0 0 6px; }
.task-error { color: var(--app-danger); }
.task-activity { margin: 16px 0 6px; }
.history-toggle { margin-left: -7px; padding-inline: 7px; }
.task-activity ol { @apply list-none m-0 py-1 pl-1; }
.task-activity li { @apply flex items-baseline gap-3 py-1; }
.task-activity li > :first-child { flex: none; min-width: 42px; }
.task-activity li > :last-child { color: var(--ui-ink); white-space: pre-wrap; }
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
@media (prefers-reduced-motion: reduce) { .task-arrow { transition: none; } }
</style>

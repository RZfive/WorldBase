<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RoomReplyStatus } from '../../../../shared/agent-workspace-types.js'
import type { ChatMessageBlock, ToolRun } from '../types'
import {
  deriveWorkGroupStatus,
  formatElapsedDuration,
  getToolRunDisplayName,
  type WorkGroupToolCounts
} from '../message-utils'
import type { WorkBurstBlock, WorkBurstEntry } from '../message-segments'
import { formatProgressEntry } from '../progress-i18n'
import ExecutionDisclosure from './ExecutionDisclosure.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import ToolRunBlock from './ToolRunBlock.vue'
import WebSearchBlock from './WebSearchBlock.vue'
import WebFetchBlock from './WebFetchBlock.vue'
import WorkActivityTicker from './WorkActivityTicker.vue'

type ThinkingBlockModel = Extract<ChatMessageBlock, { kind: 'thinking' }>
type ToolBlockModel = Extract<ChatMessageBlock, { kind: 'tool' }>

const props = withDefaults(defineProps<{
  entries: WorkBurstEntry[]
  /** Whether the owning message is the currently streaming one. */
  messageStreaming?: boolean
  roomStatus?: RoomReplyStatus
}>(), {
  messageStreaming: false
})

const emit = defineEmits<{
  (e: 'openFilePath', filePath: string): void
}>()

defineSlots<{
  'tool-action'?: (props: { run: ToolRun }) => unknown
}>()

const { t } = useI18n()

// The parent only marks the trailing group of the streaming message as live,
// so the whole final work row keeps its live timer until the turn settles.
const isActive = computed(() => props.messageStreaming && props.entries.length > 0)
const hasDetails = computed(() => props.entries.some(({ block }) => block.kind !== 'thinking' || block.text.trim()))

// Status counts drive the summary color: one failed call inside a large
// successful turn must not paint the whole trace red (see
// `deriveWorkGroupStatus`). The row intentionally shows no failure count;
// expanded tool rows keep their own per-call status.
const toolCounts = computed<WorkGroupToolCounts>(() => {
  const counts: WorkGroupToolCounts = { running: 0, completed: 0, failed: 0 }
  for (const { block } of props.entries) {
    if (block.kind !== 'tool') continue
    if (block.toolRun.status === 'running') counts.running += 1
    else if (block.toolRun.status === 'failed') counts.failed += 1
    else counts.completed += 1
  }
  return counts
})

const nowTick = ref(Date.now())
let tickTimer: number | null = null

watch(isActive, (active) => {
  if (active && tickTimer == null) {
    nowTick.value = Date.now()
    tickTimer = window.setInterval(() => {
      nowTick.value = Date.now()
    }, 1000)
  } else if (!active && tickTimer != null) {
    window.clearInterval(tickTimer)
    tickTimer = null
  }
}, { immediate: true })

onBeforeUnmount(() => {
  if (tickTimer != null) {
    window.clearInterval(tickTimer)
    tickTimer = null
  }
})

function getBlockStartedAt (block: WorkBurstBlock): number | undefined {
  if (block.kind === 'tool') return block.toolRun.startedAt
  if (block.kind === 'thinking') return block.startedAt
  return undefined
}

function getBlockEndedAt (block: WorkBurstBlock): number | undefined {
  if (block.kind === 'tool') return block.toolRun.endedAt
  if (block.kind === 'thinking') return block.endedAt
  return undefined
}

const elapsedLabel = computed(() => {
  const startedValues = props.entries
    .map(({ block }) => getBlockStartedAt(block))
    .filter((value): value is number => typeof value === 'number')
  const endedValues = props.entries
    .map(({ block }) => getBlockEndedAt(block))
    .filter((value): value is number => typeof value === 'number')

  if (startedValues.length === 0) return ''
  const startedAt = Math.min(...startedValues)

  let seconds: number
  if (isActive.value) {
    seconds = (nowTick.value - startedAt) / 1000
  } else {
    const endedAt = endedValues.length > 0 ? Math.max(...endedValues) : null
    if (endedAt == null || endedAt < startedAt) return ''
    seconds = (endedAt - startedAt) / 1000
  }
  if (seconds < 1) return ''
  return formatElapsedDuration(seconds, t)
})

function toolLabel (block: ToolBlockModel): string {
  const display = getToolRunDisplayName(block.toolRun.name)
  const summary = block.toolRun.summary?.trim()
  if (summary) return `${display} · ${summary}`
  const latestProgress = block.toolRun.progress[block.toolRun.progress.length - 1]
  if (latestProgress) {
    const progressText = formatProgressEntry(latestProgress, t, ' · ')
    if (progressText) return progressText
  }
  return display
}

const activityText = computed(() => {
  for (let index = props.entries.length - 1; index >= 0; index -= 1) {
    const block = props.entries[index].block
    if (block.kind === 'tool' && block.toolRun.status === 'running') return toolLabel(block)
  }

  const lastBlock = props.entries[props.entries.length - 1]?.block
  if (isActive.value && lastBlock?.kind === 'thinking' && lastBlock.endedAt == null) {
    return t('chatUi.thinkingStreaming')
  }

  for (let index = props.entries.length - 1; index >= 0; index -= 1) {
    const block = props.entries[index].block
    if (block.kind === 'thinking') continue
    if (block.kind === 'web_search') return `${t('chatUi.toolVerbWebSearch')} ${block.query}`.trim()
    if (block.kind === 'web_fetch') return `${t('chatUi.toolVerbFetch')} ${block.result.url || block.query || ''}`.trim()
    return toolLabel(block)
  }

  return isActive.value ? t('chatUi.toolStatusRunning') : ''
})

const statusClass = computed(() => {
  if (isActive.value) return 'running' as const
  if (props.roomStatus === 'stopped') return 'neutral'
  if (props.roomStatus === 'failed') return 'failed'
  return deriveWorkGroupStatus(toolCounts.value)
})

// Historical conversations must open with every summary collapsed — a stored
// failure should not turn every old conversation into a wall of open traces.
// While the message is actively streaming, a fresh failure still pops the
// group open once so the error is seen as it happens.
const shouldAutoExpand = computed(() => {
  return !props.roomStatus && props.messageStreaming &&
    props.entries.some(({ block }) => block.kind === 'tool' && block.toolRun.status === 'failed')
})

// Inner thinking blocks manage their own collapse locally — the shared
// collapsedThinking map in the parent only knows top-level block ids.
const localCollapsed = ref<Record<string, boolean>>({})

function isThinkingCollapsed (block: ThinkingBlockModel): boolean {
  return localCollapsed.value[block.id] !== false
}

function toggleThinking (blockId: string): void {
  localCollapsed.value[blockId] = !isThinkingCollapsedById(blockId)
}

function isThinkingCollapsedById (blockId: string): boolean {
  return localCollapsed.value[blockId] !== false
}

function isInnerThinkingStreaming (block: ThinkingBlockModel, index: number): boolean {
  if (!props.messageStreaming) return false
  if (block.endedAt != null) return false
  return index === props.entries.length - 1
}

</script>

<template>
  <ExecutionDisclosure
    :title="elapsedLabel ? $t('chatUi.workingElapsed', { time: elapsedLabel }) : $t('chatUi.workSummaryShort')"
    :status="statusClass"
    :default-expanded="shouldAutoExpand"
    :collapse-on-settle="Boolean(props.roomStatus)"
    class="tool-group"
  >
    <template #meta>
      <span v-if="activityText" class="tool-group-ticker-sep" aria-hidden="true">·</span>
      <WorkActivityTicker class="tool-group-ticker" :text="activityText" :active="isActive" />
    </template>

    <template v-if="hasDetails" #default>
      <div class="tool-group-body">
        <template v-for="(entry, index) in props.entries" :key="entry.block.id">
          <ThinkingBlock
            v-if="entry.block.kind === 'thinking' && entry.block.text.trim()"
            :block="entry.block"
            :is-streaming="isInnerThinkingStreaming(entry.block, index)"
            :is-collapsed="isThinkingCollapsed(entry.block)"
            class="tool-group-item"
            @toggle="toggleThinking(entry.block.id)"
          />
          <WebSearchBlock
            v-else-if="entry.block.kind === 'web_search'"
            :block="entry.block"
            class="tool-group-item"
          />
          <WebFetchBlock
            v-else-if="entry.block.kind === 'web_fetch'"
            :block="entry.block"
            class="tool-group-item"
          />
          <div v-else-if="entry.block.kind === 'tool' && $slots['tool-action']" class="tool-group-item tool-group-action-row">
            <ToolRunBlock :block="entry.block" @open-file-path="filePath => emit('openFilePath', filePath)" />
            <slot name="tool-action" :run="entry.block.toolRun" />
          </div>
          <ToolRunBlock
            v-else-if="entry.block.kind === 'tool'"
            :block="entry.block"
            class="tool-group-item"
            @open-file-path="filePath => emit('openFilePath', filePath)"
          />
        </template>
      </div>
    </template>
  </ExecutionDisclosure>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.tool-group-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tool-group-item {
  margin: 0;
}

.tool-group-action-row { display: flex; align-items: flex-start; gap: 4px; }
.tool-group-action-row > .tool-run { flex: 1; }

.tool-group-ticker-sep {
  flex: 0 0 auto;
  @apply text-(--app-text-faint);
}

.tool-group-ticker {
  flex: 1 1 auto;
  min-width: 0;
}

</style>

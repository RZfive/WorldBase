<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CanvasConversationTurn } from '@worldbase/creative-canvas/host-ui'
import MarkdownBody from '../components/chat/blocks/MarkdownBody.vue'
import ToolGroupBlock from '../components/chat/blocks/ToolGroupBlock.vue'
import ErrorBlock from '../components/chat/blocks/ErrorBlock.vue'
import type { WorkBurstEntry } from '../components/chat/message-segments'
import UiButton from '../components/ui/button/Button.vue'
import UiIcon from '../components/ui/icon/UiIcon.vue'

const props = defineProps<{
  turn: CanvasConversationTurn
  streaming: boolean
  focusLabel: string
  canFocusNode: (id?: string) => boolean
}>()
const emit = defineEmits<{ (e: 'focus-node', id: string): void }>()
const { t } = useI18n()

const entries = computed<WorkBurstEntry[]>(() => (props.turn.operations ?? []).map((operation, blockIndex) => {
  const interrupted = operation.state === 'running' && !props.streaming
  const detail = operation.detail || (interrupted ? t('chatUi.toolStageStopped') : undefined)
  return {
    blockIndex,
    block: {
      kind: 'tool', id: operation.id,
      toolRun: {
        id: operation.id,
        name: operation.label,
        status: operation.state === 'done' ? 'completed' : operation.state === 'error' || interrupted ? 'failed' : 'running',
        startedAt: operation.startedAt,
        endedAt: operation.endedAt,
        progress: detail ? [{ stage: operation.label, detail }] : [],
      },
    },
  }
}))
const nodeIds = computed(() => new Map(props.turn.operations?.flatMap(operation => operation.nodeId ? [[operation.id, operation.nodeId] as const] : [])))

function focusNode (runId: string) {
  const nodeId = nodeIds.value.get(runId)
  if (nodeId) emit('focus-node', nodeId)
}

function openMarkdownLink (event: MouseEvent) {
  if (!(event.target instanceof Element)) return
  const link = event.target.closest('.markdown-body a[href]')
  if (!link) return
  event.preventDefault()
  const href = link.getAttribute('href')?.trim()
  if (href && /^https?:\/\//i.test(href)) void window.electronAPI?.openExternalUrl?.(href).catch(() => {})
}
</script>

<template>
  <div class="canvas-transcript-content" @click="openMarkdownLink" @auxclick="openMarkdownLink">
    <MarkdownBody class="conversation-user" :text="turn.prompt" />
    <div v-if="entries.length || turn.reply || turn.error" class="canvas-agent-reply">
      <ToolGroupBlock v-if="entries.length" :entries="entries" :message-streaming="streaming">
        <template #tool-action="{ run }">
          <UiButton v-if="canFocusNode(nodeIds.get(run.id))" type="button" variant="ghost" size="icon-xs"
            class="canvas-tool-focus" :aria-label="`${focusLabel} · ${run.name}`" :title="focusLabel" @click="focusNode(run.id)">
            <UiIcon name="target" />
          </UiButton>
        </template>
      </ToolGroupBlock>
      <MarkdownBody v-if="turn.reply" class="conversation-reply" :text="turn.reply" />
      <ErrorBlock v-if="turn.error" :block="{ id: `${turn.id}-error`, kind: 'error', message: turn.error }" />
    </div>
  </div>
</template>

<style scoped>
.canvas-transcript-content { display: grid; min-width: 0; gap: 8px; }
.conversation-user {
  justify-self: end;
  box-sizing: border-box;
  max-width: 92%;
  padding: 7px 11px;
  border-radius: var(--ui-radius-control);
  background: var(--ui-field);
}
.canvas-agent-reply { display: grid; gap: 8px; min-width: 0; }
.conversation-reply { padding: 4px 6px; }
.canvas-transcript-content :deep(.markdown-body) { font-size: 12px; }
.canvas-tool-focus { flex: none; margin-top: 3px; color: var(--ui-muted); }
</style>

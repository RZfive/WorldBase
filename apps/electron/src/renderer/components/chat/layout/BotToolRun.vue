<script setup lang="ts">
import { computed, inject } from 'vue'
import { useI18n } from 'vue-i18n'
import { botStepPreview } from '../panel/bot-progress-display'
import type { BotOutputFile, LongTermGoalRunToolRun } from '../../../../shared/long-term-goal-types'
import { openWorkspaceFileKey } from '../../workspace/workspace-file'
import { openBotOutputKey } from '../panel/bot-workspace'
import ToolRunBlock from '../blocks/ToolRunBlock.vue'
import BotFileText from './BotFileText.vue'

const props = defineProps<{ tool: LongTermGoalRunToolRun; outputs?: BotOutputFile[]; live?: boolean }>()
const { t } = useI18n()
const preview = computed(() => botStepPreview(props.tool, t))
const host = inject(openWorkspaceFileKey, null)
const openOutput = inject(openBotOutputKey, null)

function openFile (path: string) {
  if (props.outputs?.length && openOutput) return void openOutput(path, props.outputs)
  void host?.follow(path)
}
</script>

<template>
  <ToolRunBlock :preview="preview" :block="{ kind: 'tool', id: tool.id, toolRun: tool }"
    :stopped="!live" :disable-file-link="!host" @open-file-path="openFile">
    <template #progress="{ text }"><BotFileText :text="text" :outputs="outputs" /></template>
  </ToolRunBlock>
</template>

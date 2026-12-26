<script setup lang="ts">
import { inject } from 'vue'
import type { BotOutputFile, LongTermGoalRunToolRun } from '../../../../shared/long-term-goal-types'
import { openWorkspaceFileKey } from '../../workspace/workspace-file'
import { openBotOutputKey } from '../panel/bot-workspace'
import ToolRunBlock from '../blocks/ToolRunBlock.vue'
import BotFileText from './BotFileText.vue'

const props = defineProps<{ tool: LongTermGoalRunToolRun; outputs?: BotOutputFile[]; live?: boolean }>()
const host = inject(openWorkspaceFileKey, null)
const openOutput = inject(openBotOutputKey, null)

function openFile (path: string) {
  if (props.outputs?.length && openOutput) return void openOutput(path, props.outputs)
  void host?.follow(path)
}
</script>

<template>
  <ToolRunBlock :block="{ kind: 'tool', id: tool.id, toolRun: tool }"
    :stopped="!live" :disable-file-link="!host" @open-file-path="openFile">
    <template #progress="{ text }"><BotFileText :text="text" :outputs="outputs" /></template>
  </ToolRunBlock>
</template>

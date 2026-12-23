<script setup lang="ts">
import { computed, inject } from 'vue'
import { openWorkspaceFileKey } from '../../workspace/workspace-file'
import { botFileSegments } from '../panel/bot-file-links'
import { openBotOutputKey } from '../panel/bot-workspace'
import type { BotOutputFile } from '../../../../shared/long-term-goal-types'

const props = defineProps<{ text: string; outputs?: BotOutputFile[] }>()
const openOutput = inject(openBotOutputKey, null)
const host = inject(openWorkspaceFileKey, null)
const segments = computed(() => botFileSegments(props.text))

function follow (path: string, menu = false) {
  if (props.outputs?.length && openOutput) return void openOutput(path, props.outputs, menu)
  void host?.follow(path, { menu })
}
</script>

<template>
  <span class="bot-file-text">
    <template v-for="(part, index) in segments" :key="index">
      <a v-if="part.path && host" href="#" :title="part.path" :data-file-path="part.path"
        @click.prevent.stop="follow(part.path)" @contextmenu.prevent.stop="follow(part.path, true)">{{ part.text }}</a>
      <template v-else>{{ part.text }}</template>
    </template>
  </span>
</template>

<style scoped>
.bot-file-text { overflow-wrap: anywhere; }
a { color: var(--app-accent-strong); text-decoration: underline dotted; text-underline-offset: 2px; }
a:hover, a:focus-visible { text-decoration-style: solid; }
</style>

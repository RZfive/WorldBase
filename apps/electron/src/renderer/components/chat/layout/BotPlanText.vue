<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { botPlanPreview } from '../panel/bot-progress-display'
import UiIcon from '../../ui/icon/UiIcon.vue'

const props = defineProps<{ text: string }>()
const { t } = useI18n()
const preview = computed(() => botPlanPreview(props.text))
</script>

<template>
  <details v-if="preview !== text" :key="text">
    <summary><span>{{ preview || t('chatUi.botRun.fullText') }}</span><UiIcon name="chevron-right" /></summary>
    <p>{{ text }}</p>
  </details>
  <span v-else>{{ text }}</span>
</template>

<style scoped>
summary { list-style: none; display: flex; gap: 4px; cursor: pointer; align-items: baseline; }
summary:hover { color: var(--app-accent-strong); }
summary svg { margin-left: auto; color: var(--app-text-muted); }
details[open] svg { transform: rotate(90deg); }
p { margin: 6px 0 0; color: var(--app-text-soft); white-space: pre-wrap; user-select: text; }
</style>

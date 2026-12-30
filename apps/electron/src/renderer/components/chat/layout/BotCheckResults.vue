<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BotAcceptanceRunResult } from '../../../../shared/bot-acceptance-types'
import { displayText } from '../../../../shared/tool-display-text'
import { botCheckLabel, botCheckState } from '../panel/bot-progress-display'
import UiIcon from '../../ui/icon/UiIcon.vue'

const props = defineProps<{ checks: BotAcceptanceRunResult }>()
const { t } = useI18n()
const rows = computed(() => props.checks.results.map(item => ({
  id: item.checkId, label: botCheckLabel(item, t), state: botCheckState(item), detail: displayText(item.detail)
})))
</script>

<template>
  <section class="check-results">
    <h3>{{ t('chatUi.botRun.checkCount', { passed: checks.passedCount, total: checks.total }) }}</h3>
    <details v-for="row in rows" :key="row.id" :class="row.state">
      <summary>
        <UiIcon :name="row.state === 'skipped' ? 'clock' : row.state === 'passed' ? 'success' : 'alert'" />
        <span>{{ row.label }}</span><b>{{ t('chatUi.botRun.' + row.state) }}</b>
        <UiIcon name="chevron-right" />
      </summary>
      <p v-if="row.detail">{{ row.detail }}</p>
    </details>
  </section>
</template>

<style scoped>
.check-results { margin: 16px 0; font-size: 13px; color: var(--app-text-soft); overflow-wrap: anywhere; }
h3 { font-size: 13px; margin: 0 0 6px; font-weight: 600; color: var(--app-text-strong); }
summary { display: flex; align-items: center; gap: 8px; list-style: none; cursor: pointer; padding-block: 5px; }
summary:hover { color: var(--app-text-strong); }
summary b { margin-left: auto; flex: none; font-size: 12px; font-weight: 500; }
.passed :is(b, svg:first-child) { color: var(--app-success); }
.failed :is(b, svg:first-child) { color: var(--app-danger); }
details[open] svg:last-child { transform: rotate(90deg); }
p { margin: 2px 0 5px 21px; font-size: 12px; color: var(--app-text-muted); white-space: pre-wrap; user-select: text; }
</style>

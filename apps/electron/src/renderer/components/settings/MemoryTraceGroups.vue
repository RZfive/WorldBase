<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { TraceScope } from '../../../shared/agent-workspace-types.js'
import UiButton from '../ui/button/Button.vue'

defineProps<{
  groups: TraceReport['groups']
  label: (scope: Required<TraceScope>) => string
}>()
const { t } = useI18n()
const limit = ref(12)
</script>

<template>
  <article v-for="(group, i) in groups.slice(0, limit)" :key="i" class="trace-group">
    <div class="trace-head">
      <strong :title="group.scopeId">{{ label(group) }}</strong>
      <small>{{ t('settings.memory.traces.effect', { count: group.count }) }}</small>
    </div>
    <code dir="ltr">{{ group.sequence.join(' → ') }}</code>
    <p>{{ t('settings.memory.traces.' + (group.format || 'completed')) }} · {{ t('settings.memory.traces.basis', { observations: group.observations, sources: group.sources }) }}
      <span v-if="group.similar"> · {{ t('settings.memory.traces.similar', { n: group.similar }) }}</span>
    </p>
  </article>
  <UiButton v-if="limit < groups.length" type="button" variant="ghost" size="xs" @click="limit += 12">
    {{ t('settings.memory.more', { count: groups.length - limit }) }}
  </UiButton>
</template>

<style scoped>
@reference '../../../tailwind.css';
.trace-group { padding-top: 12px; margin-top: 12px; border-top: 1px solid var(--ui-stroke); }
.trace-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px 12px; }
strong { font-weight: 500; }
small, p { @apply text-ui-muted text-ui-caption; }
p { margin: 4px 0 0; }
code { color: var(--ui-accent-ink); font-size: 12px; display: block; margin-top: 6px; }
</style>

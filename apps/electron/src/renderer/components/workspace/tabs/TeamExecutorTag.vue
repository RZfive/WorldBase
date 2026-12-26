<script setup lang="ts">
import type { SubagentAssignment } from '../../../../shared/subagents.js'
import { executorName } from '../../../../shared/team.js'

defineProps<{ kind?: SubagentAssignment['executor']; compact?: boolean; count?: number }>()
const short = { claude: 'CC', codex: 'CX', opencode: 'OC' }
</script>

<template>
  <span v-if="kind && kind !== 'worldbase'" class="executor-tag" :class="{ compact }" :data-executor="kind">
    <span v-if="compact || count" class="monogram" aria-hidden="true">{{ short[kind] }}</span>
    <span :class="{ 'sr-only': compact }">{{ executorName(kind) }}</span>
    <span v-if="count" class="count">×{{ count }}</span>
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.executor-tag {
  @apply inline-flex flex-none items-center gap-1 align-middle whitespace-nowrap font-semibold;
  --brand: #c3572e;
  color: color-mix(in srgb, var(--brand) 65%, var(--ui-ink));
  background: color-mix(in srgb, var(--brand) 10%, var(--ui-surface));
  border-radius: 5px; padding: 0 4px; font-size: 10.5px; line-height: 16px;
}
.executor-tag[data-executor=codex] { --brand: #3073c6; }
.executor-tag[data-executor=opencode] { --brand: #087e75; }
.executor-tag.compact { padding: 0; }
.monogram {
  @apply grid place-items-center text-white;
  font-size: 9px; line-height: 14px; font-weight: 650; width: 17px;
  background: var(--brand); border-radius: 4px; letter-spacing: -.2px;
}
.count { @apply font-medium tabular-nums; }
.executor-tag:has(.count) { line-height: 22px; padding: 0 6px 0 4px; font-size: 11.5px; }
</style>

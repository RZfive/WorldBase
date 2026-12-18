<script setup lang="ts">
import { Check, CircleAlert, CircleStop, Clock3, CornerUpLeft, LoaderCircle, ShieldCheck } from '@lucide/vue'
import type { SubagentStatus } from '../../../../shared/subagents.js'

defineProps<{ status: SubagentStatus }>()
const icons = {
  queued: Clock3, running: LoaderCircle, reviewing: ShieldCheck, handoff: CornerUpLeft,
  completed: Check, failed: CircleAlert, cancelled: CircleStop
}
</script>

<template>
  <span class="agent-mark" :data-state="status" aria-hidden="true">
    <component :is="icons[status]" class="size-4" />
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.agent-mark {
  @apply inline-grid size-6 shrink-0 place-items-center rounded-full;
  color: var(--ui-muted);
  background: color-mix(in srgb, currentColor 7%, transparent);
}
.agent-mark:is([data-state=running], [data-state=reviewing], [data-state=handoff]) { color: var(--ui-accent-ink); }
.agent-mark[data-state=completed] { color: var(--app-success); }
.agent-mark[data-state=failed] { color: var(--app-danger); }
.agent-mark[data-state=running] svg { animation: task-rotate 1.6s linear infinite; }
@keyframes task-rotate { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .agent-mark[data-state=running] svg { animation: none; } }
</style>

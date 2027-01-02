<script setup lang="ts">
import type { SubagentStatus } from '../../../shared/subagents.js'
import type { SubagentIdentity } from './identity'
import SubagentAvatarFace from './SubagentAvatarFace.vue'

withDefaults(defineProps<{
  identity: SubagentIdentity
  status?: SubagentStatus
  size?: 'sm' | 'md' | 'lg'
}>(), { size: 'md' })
</script>

<template>
  <span class="subagent-avatar" :data-size="size" :data-state="status" :data-avatar="identity.avatar"
    :style="{ '--subagent-hue': String(identity.hue) }" aria-hidden="true">
    <SubagentAvatarFace :avatar="identity.avatar" />
    <span v-if="status" class="subagent-avatar-status" />
  </span>
</template>

<style scoped>
@reference '../../../tailwind.css';

.subagent-avatar {
  @apply relative inline-grid size-(--subagent-avatar-size) flex-none place-items-center rounded-full leading-none select-none;
  --subagent-avatar-size: 28px;
  background: color-mix(in srgb, hsl(var(--subagent-hue, 220) 72% 58%) 20%, var(--ui-surface));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, hsl(var(--subagent-hue, 220) 68% 50%) 32%, transparent);
}
.subagent-avatar[data-size=sm] { --subagent-avatar-size: 22px; }
.subagent-avatar[data-size=md] { --subagent-avatar-size: 28px; }
.subagent-avatar[data-size=lg] { --subagent-avatar-size: 38px; }
.subagent-avatar-status {
  @apply absolute -right-px -bottom-px box-border size-[10px] rounded-full bg-ui-muted;
  border: 2px solid var(--ui-surface);
}
.subagent-avatar[data-size=sm] .subagent-avatar-status { @apply size-[8px]; }
.subagent-avatar[data-size=lg] .subagent-avatar-status { @apply size-[11px]; }
.subagent-avatar:is([data-state=running], [data-state=reviewing]) .subagent-avatar-status {
  @apply bg-ui-accent;
}
.subagent-avatar[data-state=handoff] .subagent-avatar-status { background: var(--ui-handoff-ink); }
.subagent-avatar[data-state=completed] .subagent-avatar-status { background: var(--app-success); }
.subagent-avatar[data-state=failed] .subagent-avatar-status { background: var(--app-danger); }
.subagent-avatar[data-state=running] .subagent-avatar-status { animation: subagent-pulse 1.6s ease-in-out infinite; }
@keyframes subagent-pulse {
  50% { opacity: .4; }
}
@media (prefers-reduced-motion: reduce) {
  .subagent-avatar[data-state=running] .subagent-avatar-status { animation: none; }
}
</style>

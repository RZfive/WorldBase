<script setup lang="ts">
import type { SubagentStatus } from '../../../shared/subagents.js'
import type { SubagentIdentity } from './identity'

withDefaults(defineProps<{
  identity: SubagentIdentity
  status?: SubagentStatus
  size?: 'sm' | 'md' | 'lg'
}>(), { size: 'md' })
</script>

<template>
  <span class="subagent-avatar" :data-size="size" :data-state="status"
    :style="{ '--subagent-hue': String(identity.hue) }" aria-hidden="true">
    <span class="subagent-avatar-face">{{ identity.avatar }}</span>
    <span v-if="status" class="subagent-avatar-status" />
  </span>
</template>

<style scoped>
@reference '../../../tailwind.css';
.subagent-avatar {
  --subagent-avatar-size: 28px;
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: none;
  width: var(--subagent-avatar-size);
  height: var(--subagent-avatar-size);
  border-radius: 50%;
  background: color-mix(in srgb, hsl(var(--subagent-hue, 220) 72% 58%) 20%, var(--ui-surface));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, hsl(var(--subagent-hue, 220) 68% 50%) 32%, transparent);
  line-height: 1;
  user-select: none;
}
.subagent-avatar[data-size=sm] { --subagent-avatar-size: 22px; }
.subagent-avatar[data-size=md] { --subagent-avatar-size: 28px; }
.subagent-avatar[data-size=lg] { --subagent-avatar-size: 38px; }
.subagent-avatar-face {
  font-size: calc(var(--subagent-avatar-size) * 0.56);
  line-height: 1;
  transform: translateY(0.02em);
}
.subagent-avatar-status {
  position: absolute;
  right: -1px;
  bottom: -1px;
  box-sizing: border-box;
  width: 10px;
  height: 10px;
  border: 2px solid var(--ui-surface);
  border-radius: 50%;
  background: var(--ui-muted);
}
.subagent-avatar[data-size=sm] .subagent-avatar-status { width: 8px; height: 8px; }
.subagent-avatar[data-size=lg] .subagent-avatar-status { width: 11px; height: 11px; }
.subagent-avatar:is([data-state=running], [data-state=reviewing], [data-state=handoff]) .subagent-avatar-status {
  background: var(--ui-accent-ink);
}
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

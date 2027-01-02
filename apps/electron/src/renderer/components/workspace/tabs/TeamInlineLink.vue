<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowLeft, ArrowRight, Pause } from '@lucide/vue'
import type { SubagentTask } from '../../../../shared/subagents.js'
import { teamLink } from '../team-connections'

const props = defineProps<{ task: SubagentTask; now: number; parent: string; name: string }>()
const { t } = useI18n()
const link = computed(() => teamLink(props.task, props.now, true))
const label = computed(() => {
  const { direction, kind } = link.value
  const [from, to] = direction === 'in' ? [props.name, props.parent] : [props.parent, props.name]
  const action = t('team.link' + kind.charAt(0).toUpperCase() + kind.slice(1))
  return t(direction === 'idle' ? 'team.linkIdle' : 'team.linkFrom', { from, to, action })
})
</script>

<template>
  <span class="inline-wire" :title="label" :data-signal="link.kind" :data-flow="link.direction">
    <i v-if="link.moving" aria-hidden="true" />
    <ArrowRight v-if="link.direction === 'out'" />
    <ArrowLeft v-else-if="link.direction === 'in'" />
    <Pause v-else />
    <span class="sr-only">{{ label }}</span>
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.inline-wire { @apply relative inline-flex shrink-0 items-center; width: 25px; height: 18px; color: var(--ui-muted); }
.inline-wire::before { content:''; width: 11px; align-self: stretch; margin-top: -15px; height: 22px; border: 1px solid var(--ui-check-border); border-right: none; border-top: none; border-bottom-left-radius: 5px; }
.inline-wire svg { width: 16px; height: 16px; margin-left: -2px; }
.inline-wire:is([data-signal=working],[data-signal=checking],[data-signal=rework]) { color: var(--ui-accent-ink); }
.inline-wire:is([data-signal=handoff],[data-signal=returning]) { color: var(--ui-handoff-ink); }
.inline-wire[data-signal=accepted] { color: var(--ui-online-badge-text); }
.inline-wire:is([data-signal=approval],[data-signal=unverified]) { color: var(--app-warning); }
.inline-wire[data-signal=issue] { color: var(--app-danger); }
.inline-wire i { position: absolute; top: 7px; left: 0; width: 4px; height: 4px; border-radius: 50%; background: currentColor; animation: deliver 1.8s ease-in-out infinite; }
@keyframes deliver { 0% { transform: translateX(0); opacity: 0; } 25%,70% { opacity: 1; } 100% { transform: translateX(20px); opacity: 0; } }
@media (prefers-reduced-motion:reduce) { .inline-wire i { display:none; } }
</style>


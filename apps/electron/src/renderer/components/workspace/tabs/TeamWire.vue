<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ChevronLeft, ChevronRight, Clock3, Pause } from '@lucide/vue'
import type { TeamMember } from '../team-connections'
import UiButton from '../../ui/button/Button.vue'

const { t } = useI18n()
defineProps<{ member: TeamMember; selected: boolean; annotate?: boolean }>()
defineEmits<{ trace: [id: string] }>()
</script>

<template>
  <UiButton type="button" variant="ghost" size="inline" class="team-wire" :aria-label="member.path"
    :title="member.state.kind === 'silent' ? member.title : member.path" :aria-pressed="selected" :data-trace="member.id" :data-signal="member.state.kind"
    :data-flow="member.state.direction" :data-moving="member.state.moving" @click="$emit('trace', member.id)">
    <span v-if="member.state.moving" class="packet" />
    <span v-if="annotate" class="wire-label" aria-hidden="true">{{ t(member.task.interrupted ? 'team.interrupted' : 'team.wire' + member.state.kind.charAt(0).toUpperCase() + member.state.kind.slice(1)) }}</span>
    <ChevronRight v-if="member.state.direction === 'out'" />
    <ChevronLeft v-else-if="member.state.direction === 'in'" />
    <Clock3 v-else-if="member.state.kind === 'silent' && !member.task.interrupted" />
    <Pause v-else />
  </UiButton>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-wire {
  @apply absolute z-[1] flex items-center justify-center;
  top: 50%; right: 100%; transform: translateY(-50%); height: 26px; width: var(--wire-width);
  color: var(--signal); background: transparent; border-radius: 6px;
}
.team-wire::before { content: ''; position: absolute; inset-inline: 0; height: 0; border-top: 1.5px solid currentColor; opacity: .62; }
.wire-label { display: none; }
@container team-map (min-width: 573px) {
  .wire-label {
    display: inline-flex; align-items:center; position:relative; padding: 1px 4px;
    font-size: 10.5px; line-height: 15px; font-weight: 550; background:var(--ui-surface);
    box-shadow: inset 0 0 0 1px color-mix(in srgb,currentColor 24%,transparent); border-radius: 6px;
  }
  .team-wire:has(.wire-label)[data-flow=idle] svg { left: auto; right:-4px; }
  .team-wire[data-flow=in] .wire-label { margin-left: 5px; }
  .team-wire[data-flow=out] .wire-label { margin-right: 5px; }
  .team-wire:has(.wire-label) .packet { margin-top: -10px; width: 4px; height:4px; }
  .team-wire:has(.wire-label)::before { border-color: color-mix(in srgb,currentColor 65%,var(--team-track)); }
}
.team-wire[data-flow=idle]::before { border-top-style: dashed; opacity: .55; }
.team-wire svg { width: 11px; height: 11px; position: absolute; right: -2px; stroke-width: 2.8; }
.team-wire[data-flow=in] svg { right: auto; left: -2px; }
.team-wire[data-flow=idle] svg { left: 50%; transform: translateX(-50%); background: var(--wire-bg, var(--team-paper)); width: 9px; height: 10px; }
.team-wire[aria-pressed=true], .team-wire:focus-visible, .team-wire:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
.team-wire:is(:hover,:focus-visible,[aria-pressed=true])::before { opacity: 1; border-top-width: 2px; }
.packet { position: absolute; top: calc(50% - 2px); left: 0; width: 5px; height: 5px; border-radius: 50%; background: currentColor; box-shadow: 0 0 4px color-mix(in srgb,currentColor 52%,transparent); animation: team-send 1.8s ease-in-out infinite; }
.team-wire[data-flow=in] .packet { animation-direction: reverse; }
@keyframes team-send { 0% { left: 0; opacity: 0; } 27%,65% { opacity: 1; } 100% { left: calc(100% - 4px); opacity: 0; } }
</style>


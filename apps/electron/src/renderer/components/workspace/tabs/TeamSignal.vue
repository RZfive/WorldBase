<script setup lang="ts">
import { ArrowUpLeft, Check, CircleAlert, Clock3, RotateCcw, ShieldQuestionMark, Square, Unplug } from '@lucide/vue'
import type { TeamMember } from '../team-connections'

defineProps<{ member: TeamMember; label?: string }>()
</script>

<template>
  <span class="signal" :data-signal="member.state.kind" :title="label || member.state.kind === 'silent' ? member.title : member.path">
    <span v-if="member.state.moving" class="wave" aria-hidden="true"><i /><i /><i /></span>
    <Check v-else-if="member.state.kind === 'accepted'" />
    <ArrowUpLeft v-else-if="member.state.kind === 'returning' || member.state.kind === 'handoff'" />
    <ShieldQuestionMark v-else-if="member.state.kind === 'approval'" />
    <CircleAlert v-else-if="member.state.kind === 'issue' || member.state.kind === 'unverified'" />
    <RotateCcw v-else-if="member.state.kind === 'rework'" />
    <Unplug v-else-if="member.task.interrupted" />
    <Square v-else-if="member.state.kind === 'stopped'" />
    <Clock3 v-else />
    <span>{{ label || member.status }}</span>
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.signal { @apply inline-flex shrink-0 items-center; color: var(--signal); font-size: 11.5px; font-weight: 550; gap: 4px; line-height: 16px; white-space: nowrap; }
.signal svg { height: 13px; width: 13px; stroke-width: 1.8; }
.wave { display: inline-flex; align-items: center; gap: 2px; height: 13px; }
.wave i { display: block; height: 10px; width: 2px; border-radius: 2px; background: currentColor; animation: team-wave .82s infinite alternate ease-in-out; }
.wave i:first-child { height: 6px; animation-delay: -.45s; }
.wave i:last-child { height: 8px; animation-delay: -.7s; }
@keyframes team-wave { from { transform: scaleY(.36); } to { transform: scaleY(1.1); } }
</style>


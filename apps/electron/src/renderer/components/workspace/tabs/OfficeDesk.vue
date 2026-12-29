<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import SubagentAvatarFace from '../../subagents/SubagentAvatarFace.vue'
import type { TeamMember } from '../team-connections'
import TeamSignal from './TeamSignal.vue'
import TeamExecutorTag from './TeamExecutorTag.vue'

defineProps<{ member: TeamMember; lead: boolean; highlight: boolean; compact?: boolean }>()
defineEmits<{ inspect: [id: string] }>()
const { t } = useI18n()
</script>

<template>
  <UiButton type="button" variant="ghost" size="row" class="person office-desk" :class="{ highlight }"
    :aria-label="[t('team.roomMember', { name: member.identity.name }), member.executor, member.status, member.task.description, member.activity].filter(Boolean).join(' · ')"
    :title="member.title" :data-attempt="member.id" :aria-current="member.atCursor ? 'step' : undefined" :data-busy="member.state.moving" :data-signal="member.state.kind"
    :style="{ '--hue': String(member.identity.hue) }" @click="$emit('inspect', member.id)">
    <span class="desk-art" aria-hidden="true">
      <svg class="desk-layer" viewBox="0 0 96 88">
        <ellipse cx="48" cy="81" rx="42" ry="6" fill="#31263e" opacity=".16" />
        <rect x="27" y="18" width="45" height="42" rx="13" fill="var(--chair)" stroke="var(--rim)" stroke-width="1.6"/>
        <rect x="31" y="21" width="37" height="31" rx="10" fill="var(--upholstery)" />
        <path d="M37 48q0-13 12-13t13 13v8H37Z" fill="var(--chair)" stroke="var(--rim)" stroke-width="1.5" />
        <path d="M45 39l4 5 4-5" fill="#fff3d6" />
      </svg>
      <SubagentAvatarFace :avatar="member.identity.avatar" class="occupant" />
      <svg class="desk-layer" viewBox="0 0 96 88" stroke-linejoin="round" stroke-linecap="round">
        <g stroke="#985f40" stroke-width="1.4">
          <path d="M11 60h73v20h-8V68H20v12h-9Z" fill="#b47c51"/>
          <rect x="14" y="63" width="18" height="16" rx="2" fill="#ce8c58" />
          <path d="M15 71h16m-11-3h5m-5 6h5" fill="none"/>
          <path d="M15 45H81L90 59H6Z" fill="#ffe2ab"/>
          <rect x="6" y="58" width="84" height="6" rx="2" fill="#e2a16a" />
        </g>
        <path d="M9 59H87" stroke="#fff1cb" stroke-width="1.6" />
        <rect x="34" y="48" width="29" height="8" rx="1.5" fill="#eff2fa" stroke="#758198" stroke-width="1"/>
        <path d="M38 51H59m-18 2h14" stroke="#a3b0c1" stroke-width="1.6" stroke-dasharray="2 1"/>
        <g stroke="var(--rim)" stroke-width="1">
          <ellipse class="paw left-paw" cx="40" cy="47" rx="5" ry="3.8" fill="#fff1d5"/>
          <ellipse class="paw right-paw" cx="58" cy="47" rx="5" ry="3.8" fill="#fff1d5"/>
        </g>
        <path d="M23 47v6m-8 1h16" stroke="#485568" stroke-width="3"/>
        <g transform="rotate(-4 23 41)">
          <rect x="8" y="30" width="29" height="19" rx="2" fill="#3b4d64" stroke="#2d3d56" stroke-width="1.5" />
          <rect x="10" y="32" width="25" height="14" rx="1" fill="var(--screen)"/>
          <g v-if="member.state.kind === 'accepted'" stroke="#bafccb" stroke-width="2.4" fill="none"><path d="m17 39 4 4 7-8"/></g>
          <path v-else-if="['issue','unverified','approval'].includes(member.state.kind)" d="M22 35v4m0 4v.3" stroke="#ffd992" stroke-width="2.5" />
          <g v-else-if="member.state.moving" stroke-width="1.6">
            <path d="M13 35h11m-9 3h6m-6 3h11" stroke="#9ce1e4" />
            <path class="cursor" d="M29 40v3" stroke="#ffe696" />
          </g>
          <path v-else d="M17 39h1m4 0h1m4 0h1" stroke="#9cb5d0" stroke-width="1.8" />
        </g>
        <g v-if="lead">
          <rect x="68" y="45" width="15" height="9" rx="1" fill="#5b77a8" />
          <path d="M69 50h12" stroke="#fff4d8" stroke-width="3" />
          <path d="M67 46h14" stroke="#e78560" stroke-width="4" />
        </g>
        <g v-else><path d="M77 44h3q6 4-3 6" stroke="#fff7e6" fill="none" stroke-width="2"/>
          <rect x="68" y="42" width="10" height="11" rx="2" fill="#fff3df" stroke="#b58566" stroke-width="1"/>
          <ellipse cx="73" cy="43" rx="4" ry="1.5" fill="#926345"/></g>
        <g v-if="['issue','approval','unverified'].includes(member.state.kind)">
          <path d="M70 4h16q3 0 3 4v11q0 3-3 3h-8l-6 5 1-5h-3q-3 0-3-3V8q0-4 3-4" fill="#ffd277" stroke="#b47526" stroke-width="1.2"/>
          <path d="M78 9v4m0 4v.1" stroke="#7e4a10" stroke-width="2.5" />
        </g>
      </svg>
    </span>
    <TeamExecutorTag class="desk-executor" :kind="member.task.assignment?.executor" :compact="compact" />
    <span class="desk-badge">
      <b>{{ member.identity.name }}</b>
      <TeamSignal :member="member" :label="member.activity && member.state.kind === 'working'
        ? compact ? member.activity : member.task.description : undefined" />
      <span v-if="!compact && member.task.status === 'running' && !member.task.phase" class="desk-activity">{{ member.activity || member.task.description }}</span>
    </span>
  </UiButton>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.office-desk {
  @apply relative flex w-full min-w-0 flex-col items-center justify-end;
  --screen: #394f68; --chair: hsl(var(--hue) 39% 56%); --upholstery: hsl(var(--hue) 46% 73%); --rim: hsl(var(--hue) 27% 37%);
  padding: 0; border-radius: 9px; gap: 0; background: none; color: var(--ui-ink); text-align: center;
}
.office-desk[data-busy=true] { --screen: #2a6283; }
.office-desk[data-signal=accepted] { --screen: #217b68; }
.office-desk:is([data-signal=approval],[data-signal=unverified],[data-signal=issue]) { --screen: #96551f; }
.desk-art { position: relative; display: block; width: min(100%,102px); aspect-ratio: 96/88; filter: var(--desk-light); }
@container office-space (min-width: 473px) {
  .desk-art { width: min(100%,clamp(65px,14.6cqh,105px)); }
}
@container studio (max-width: 580px) {
  .desk-badge :deep(.signal svg), .desk-badge :deep(.signal .wave) { display: none; }
}
.office-desk .desk-layer { width: 100%; height: 100%; position: absolute; inset: 0; }
.office-desk .occupant { position: absolute; width: 59%; height: 64.36%; left: 21.8%; top: -6%; filter: drop-shadow(0px 1px 0px #442b3b55); }
.office-desk .desk-executor { position:relative; z-index:1; margin:-21px 0 5px; box-shadow:0 1px 3px #402c2a24; }
.office-desk .desk-executor.compact { position:absolute; top:0; left:0; margin:0; }
.desk-badge {
  display: flex; align-items:center; justify-content:center; flex-direction:column; gap: 0;
  margin-top: -7px; padding: 3px 4px; max-width: 100%; position: relative; min-width: 0;
  background: color-mix(in srgb,var(--ui-surface) 96%,transparent); border: 1px solid var(--team-border);
  box-shadow: 0 2px 3px #24172513; border-radius: 8px; min-width: min(68px,100%);
}
.desk-badge b { @apply block max-w-full truncate; font-size: 12px; font-weight: 600; line-height: 16px; }
.desk-activity { @apply block max-w-full truncate; font-size: 10.5px; line-height: 15px; color: var(--ui-ink); }
.desk-badge :deep(.signal) { font-size: 10.5px; gap: 2px; height: 15px; max-width:100%; }
.desk-badge :deep(.signal span:last-child) { @apply truncate; }
.desk-badge :deep(.signal svg) { height: 11px; width: 11px; }
.office-desk:is(.highlight,:hover,:focus-visible) .desk-badge { border-color: var(--signal); box-shadow: 0 0 0 2px color-mix(in srgb,var(--signal) 25%,transparent); }
.office-desk[data-busy=true] .paw { animation: desk-type .38s ease-in-out infinite alternate; }
.office-desk[data-busy=true] .left-paw { animation-delay: -.38s; }
.office-desk[data-busy=true] .occupant { transform-origin: bottom center; animation: desk-read 3.5s ease-in-out infinite; }
.office-desk[data-busy=true] .cursor { animation: desk-cursor 1s step-end infinite; }
@keyframes desk-type { 0% { transform: translateY(-1.5px); } 100% { transform: translateY(2.4px); } }
@keyframes desk-read { 0%, 76%, 100% { transform: rotate(0); } 30%, 55% { transform: rotate(-6deg) translateY(1px); } }
@keyframes desk-cursor { 50% { opacity: .1; } }
</style>


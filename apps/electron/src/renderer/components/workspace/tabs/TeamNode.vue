<script setup lang="ts">
import { ChevronDown, ChevronRight } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import SubagentAvatar from '../../subagents/SubagentAvatar.vue'
import type { TeamMember } from '../team-connections'
import TeamSignal from './TeamSignal.vue'
import TeamExecutorTag from './TeamExecutorTag.vue'
import TeamWire from './TeamWire.vue'

defineProps<{
  member: TeamMember
  reports?: number
  collapsed?: boolean
  compact: boolean
  highlight: boolean
  selected: boolean
  filtering?: boolean
}>()
defineEmits<{ inspect: [id: string]; trace: [id: string]; toggle: [id: string] }>()
const { t } = useI18n()
</script>

<template>
  <div class="station" :class="{ boss: reports !== undefined, highlight }">
    <TeamWire v-if="member.focused" :member="member" :annotate="reports === undefined" :selected="selected" @trace="$emit('trace', $event)" />
    <UiButton type="button" variant="ghost" size="row" class="person" :data-attempt="member.id" :aria-current="member.atCursor ? 'step' : undefined" :data-signal="member.state.kind"
      :data-busy="member.state.moving" :title="member.title" @click="$emit('inspect', member.id)">
      <SubagentAvatar :identity="member.identity" />
      <span class="person-copy">
        <span class="person-label">
          <b>{{ member.identity.name }}</b>
          <small v-if="reports">{{ t('team.lead') }}</small>
          <TeamExecutorTag v-if="member.executor !== 'WorldBase'" :kind="member.task.assignment?.executor" />
          <small v-else-if="!reports && !(compact && member.activity)" class="executor">{{ member.executor }}</small>
          <small v-if="(member.task.assignment?.attempt ?? 1) > 1" class="version">v{{ member.task.assignment?.attempt }}</small>
          <small v-if="compact && member.activity" class="person-subject">{{ member.task.description }}</small>
        </span>
        <span v-if="compact && member.activity" class="person-title live-action">{{ member.activity }}</span>
        <span v-else class="person-title">{{ member.task.description }}</span>
      </span>
      <span class="person-meta">
        <TeamSignal :member="member" />
        <time>{{ member.time }}</time>
      </span>
      <span v-if="!compact && member.hint && member.task.description !== member.hint" class="person-action" :class="{ 'live-action': member.activity }">{{ member.hint }}</span>
      <span v-if="member.attached" class="member-contact">{{ member.attached }}</span>
    </UiButton>
    <UiButton v-if="reports" variant="ghost" type="button" size="xs" class="report-count" :disabled="filtering"
      :aria-expanded="!collapsed" :aria-label="t(collapsed ? 'team.expand' : 'team.collapse') + ' · ' + member.identity.name"
      :title="t(collapsed ? 'team.expand' : 'team.collapse')" @click="$emit('toggle', member.id)">
      {{ t('team.leadCount', { n: reports }) }}
      <ChevronRight v-if="collapsed" /><ChevronDown v-else />
    </UiButton>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.station { @apply relative min-w-0; }
.person {
  @apply grid w-full min-w-0 items-center text-left;
  grid-template-columns: auto minmax(0,1fr) auto; gap: 4px 8px;
  padding: 7px 9px; color: var(--ui-ink); border: 1px solid var(--team-border); background: var(--ui-surface);
  border-radius: 11px; box-shadow: var(--team-shadow); white-space: normal;
  transition: border-color .15s, box-shadow .15s;
}
.person:is([data-signal=issue],[data-signal=approval],[data-signal=unverified]) {
  border-color: color-mix(in srgb,var(--signal) 45%,var(--team-border));
  background: color-mix(in srgb,var(--app-warning) 9%,var(--ui-surface));
}
.person[data-signal=rework] { border-color: color-mix(in srgb,var(--signal) 68%,var(--team-border)); }
.person:is(:hover,:focus-visible), .highlight .person, .station:has(.team-wire:is(:hover,:focus-visible)) .person {
  border-color: var(--signal);
  box-shadow: 0 0 0 2px color-mix(in srgb,var(--signal) 10%,transparent), var(--team-shadow);
}
.person :deep(.subagent-avatar) { width: 31px; height: 31px; corner-shape: round; }
.person[data-busy=true] :deep(.subagent-avatar-face) { animation: team-nod 2.4s infinite ease-in-out; }
@keyframes team-nod { 0%, 55%, 100% { transform: translateY(0); } 26% { transform: translateY(-1.8px); } }
.person-copy { display: grid; grid-template-columns: minmax(0,1fr); gap: 1px; }
.person-label { display: flex; align-items: baseline; min-width: 0; gap: 5px; font-size: 12.5px; line-height: 18px; }
.person-label b { @apply truncate; font-weight: 600; min-width: min(2em,100%); }
.person-label small { @apply truncate; font-size: 10.5px; color: var(--ui-muted); }
.person-label .person-subject { font-size: 11.5px; flex: 1; }
.person-label .version { flex: none; color: var(--ui-accent-ink); }
.person-title, .person-action, .member-contact, time { @apply truncate; color: var(--ui-muted); font-size: 11.5px; line-height: 17px; }
.person-meta { @apply flex flex-col items-end; gap: 1px; }
time { font-size: 11px; white-space: nowrap; }
.person-action, .member-contact { grid-column: 1 / -1; }
.member-contact, .live-action { color: var(--ui-accent-ink); }
.person-action.live-action { @apply line-clamp-2; white-space: normal; overflow-wrap: anywhere; }
.boss .person { grid-template-columns: auto minmax(0,1fr); padding: 9px 10px; gap: 6px 8px; }
.boss .person-meta { grid-column: 1 / -1; flex-direction: row; align-items: center; justify-content: space-between; }
.boss:has(.report-count) time { display: none; }
.boss :deep(.subagent-avatar) { width: 34px; height: 34px; }
.boss:has(.report-count) .person-meta { grid-row: 2; padding-right: 55px; }
.boss:has(.report-count) .person:has(.person-action) .person-meta { grid-row: 3; }
.boss:has(.report-count) .person:has(.member-contact) .person-meta { grid-row: 4; }
.boss:has(.report-count) .person-action { grid-row: 2; }
.report-count { position: absolute; bottom: 3px; right: 3px; font-size: 11px; padding-inline: 6px; gap: 3px; }
@container team-map (max-width: 495px) {
  .person, .boss .person { padding: 6px 7px; gap: 4px 6px; }
  .person :deep(.subagent-avatar) { width: 27px; height: 27px; }
  .person-label { gap: 3px; }
  .person-meta :deep(.signal) { font-size: 11px; gap: 2px; }
  .report-count { bottom: 1px; right: 0; gap: 0; font-size: 10.5px; }
}
@container team-map (max-width: 394px) {
  .boss .person { display: grid; grid-template-columns: auto minmax(0,1fr) auto; }
  .boss .person-meta { grid-column: 3; grid-row: 1; flex-direction: column; align-items: flex-end; }
  .boss:has(.report-count) .person.person .person-meta { grid-row: 1; align-self: start; padding-right: 0; }
  .boss:has(.report-count) .person-action { grid-row: 2; }
  .report-count { top: 24px; bottom: auto; height: 22px; padding-inline: 7px; }
}
</style>


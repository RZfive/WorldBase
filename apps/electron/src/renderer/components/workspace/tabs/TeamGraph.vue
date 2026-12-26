<script setup lang="ts">
import { ChevronRight, FileText, ListTree } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import type { TeamGroup } from '../team-connections'
import TeamNode from './TeamNode.vue'
import TeamMatrix from './TeamMatrix.vue'

defineProps<{
  groups: TeamGroup[]
  collapsed: Set<string>
  filtering: boolean
  compact: boolean
  overview?: boolean
  trace: string
}>()
defineEmits<{ inspect: [id: string]; toggle: [id: string]; focus: [id: string]; trace: [id: string] }>()
const { t } = useI18n()
</script>

<template>
  <div class="team-map" :class="{ compact }">
    <slot />
    <TeamMatrix v-if="overview" :groups="groups" :trace="trace" @trace="$emit('trace', $event)"
      @inspect="$emit('inspect', $event)" @focus="$emit('focus', $event)" />
    <template v-else>
    <div v-for="{ lead, workers, totalReports } in groups" :key="lead.id" class="branch"
      :class="{ orphan: !lead.focused, extended: workers.length >= 5, solo: !workers.length || collapsed.has(lead.id) && !filtering }">
      <TeamNode :member="lead" :reports="totalReports ?? workers.length" :compact="compact" :filtering="filtering"
        :collapsed="collapsed.has(lead.id) && !filtering" :selected="trace === lead.id"
        :highlight="trace === lead.id || workers.some(w => w.id === trace)"
        @toggle="$emit('toggle', $event)" @inspect="$emit('inspect', $event)" @trace="$emit('trace', $event)" />
      <div v-if="workers.length && (filtering || !collapsed.has(lead.id))" class="workers">
        <TeamNode v-for="item in workers" :key="item.id" :member="item" :compact="compact" :selected="trace === item.id"
          :highlight="trace === item.id || trace === lead.id" @inspect="$emit('inspect', $event)" @trace="$emit('trace', $event)" />
      </div>
      <UiButton v-else-if="workers.length" type="button" variant="ghost" size="row" class="output"
        @click="$emit('toggle', lead.id)">
        <ListTree /><span>{{ t('team.expand') }} · {{ workers.length }}</span><ChevronRight />
      </UiButton>
      <UiButton v-else type="button" variant="ghost" size="row" class="output" :title="lead.hint"
        @click="$emit('inspect', lead.id)">
        <FileText /><span><b>{{ lead.task.assignment ? t('team.criteria') : t('team.latestAction') }}</b>
        {{ lead.task.assignment?.acceptance || lead.hint || lead.task.description }}</span><ChevronRight />
      </UiButton>
    </div>
    </template>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-map {
  @apply relative min-h-full min-w-0;
  container: team-map / inline-size;
  --rail: 22px; --gutter: 38px; --branch-gap: 12px; --row-gap: 6px;
  padding: 13px 14px 15px;
  background: radial-gradient(circle at 1px 1px, var(--team-dot) .85px, transparent 1px) 0 0 / 13px 13px, var(--team-paper);
}
.branch {
  --wire-width: var(--rail);
  display: grid; align-items: center; grid-template-columns: minmax(130px,37.5%) minmax(0,1fr);
  gap: var(--gutter); position: relative; margin-left: calc(var(--rail) + 9px);
  padding-top: var(--branch-gap);
}
.branch:not(.orphan)::before {
  content: ''; position: absolute; left: calc(-1 * var(--rail)); top: 0; bottom: 0;
  border-left: 1px solid var(--team-track);
}
.branch:last-child::before { bottom: calc(50% - var(--branch-gap) / 2); }
.workers { display: grid; grid-template-columns: minmax(0,1fr); gap: var(--row-gap); position: relative; --wire-width: calc(var(--gutter) * .62); }
.workers::before, .output::before {
  content: ''; position: absolute; width: calc(var(--gutter) - var(--wire-width)); left: calc(-1 * var(--gutter));
  top: 50%; border-top: 1px solid var(--team-track);
}
.workers > .station::before {
  content: ''; position: absolute; left: calc(-1 * var(--wire-width));
  top: calc(-.5 * var(--row-gap)); bottom: calc(-.5 * var(--row-gap)); border-left: 1px solid var(--team-track);
}
.workers > .station:first-child::before { top: 50%; }
.workers > .station:last-child::before { bottom: 50%; }
.branch.extended:not(.solo) > .station { position:sticky; top:6px; align-self:start; z-index:2; }
@container team-map (min-width:395px) {
  .branch.extended:not(.solo):last-child::before { bottom:42px; }
  .branch.extended .workers::before { display:none; }
  .branch.extended:not(.solo) > .station::after { content:''; position:absolute; left:100%; top:50%;
    width:calc(var(--gutter) * .38); border-top:1px solid var(--team-track); }
}
@container team-map (max-width:394px) {
  .branch.extended .workers > .station { scroll-margin-top:100px; }
}
.output {
  position: relative; width: 100%; gap: 8px; padding: 9px 11px; border-radius: 10px; color: var(--ui-muted); min-width: 0;
  background: color-mix(in srgb,var(--ui-field) 65%,var(--ui-surface)); font-size: 12px;
}
.output:hover { background: var(--ui-field); }
.output::before { width: var(--gutter); }
.output svg { color: var(--ui-accent-ink); }
.output span { @apply min-w-0 flex-1 truncate; }
.output b { display: block; font-weight: 550; }
@container roster-space (max-height: 525px) {
  .team-map { padding-block:8px; --branch-gap:8px; --row-gap:4px; }
  .team-map :deep(.team-root) { padding-block:6px; }
}
@container task-workspace (max-width: 525px) {
  .team-map { padding: 10px; --rail: 17px; --gutter: 31px; --branch-gap: 10px; }
}
@container team-map (max-width: 394px) {
  .branch { grid-template-columns: minmax(0,1fr); gap: var(--row-gap); margin-left: calc(var(--rail) + 5px); }
  .branch:last-child::before { bottom: auto; height: calc(var(--branch-gap) + 27px); }
  .branch:last-child:not(.orphan) > .station::before { content:""; position:absolute; top:0; bottom:50%; left:calc(-1 * var(--rail)); border-left:1px solid var(--team-track); }
  .workers { margin-left: 32px; --wire-width: 18px; }
  .workers::before { content: none; }
  .workers > .station:first-child::before { top: calc(-1 * var(--row-gap)); }
  .output { display: none; }
}
@container team-map (min-width: 573px) {
  .branch { --gutter: 78px; grid-template-columns: minmax(165px,35%) minmax(0,1fr); }
  .workers { --wire-width: calc(var(--gutter) - 13px); }
  .branch.extended:not(.solo) > .station::after { width:13px; }
}
@container team-map (min-width: 820px) {
  .branch { --gutter: 94px; grid-template-columns: minmax(225px, 35%) minmax(0,1fr); }
}
</style>


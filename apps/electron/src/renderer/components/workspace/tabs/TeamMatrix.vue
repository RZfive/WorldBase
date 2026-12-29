<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import SubagentAvatar from '../../subagents/SubagentAvatar.vue'
import type { TeamGroup, TeamMember } from '../team-connections'
import { matrixRows } from '../team-window'
import OfficeDesk from './OfficeDesk.vue'
import TeamExecutorTag from './TeamExecutorTag.vue'
import TeamWire from './TeamWire.vue'
import TeamSignal from './TeamSignal.vue'

const props = defineProps<{ groups: TeamGroup[]; trace: string; office?: boolean }>()
defineEmits<{ inspect: [id: string]; trace: [id: string]; focus: [id: string]; hover: [id: string] }>()
const { t, locale } = useI18n()
const matrix = ref<HTMLElement>()
const width = ref(660)
const rows = computed(() => matrixRows(props.groups))
const direct = computed(() => rows.value.length === 1 && !rows.value[0].lead)
const smallRoom = computed(() => props.office && direct.value && props.groups.length <= 12)
const owner = computed(() => direct.value || width.value < 415 ? 0 : Math.round(Math.min(186, Math.max(128, width.value * .25))))
const columns = computed(() => {
  const room = width.value - owner.value - (owner.value ? 48 : 43)
  const perDesk = smallRoom.value ? 96 : props.office ? 69 : 73
  const fit = Math.max(1, Math.floor(room / perDesk))
  if (!smallRoom.value) return fit
  const n = props.groups.length
  return Math.ceil(n / Math.ceil(n / fit))
})
// Count the actual rows of desks, including wrapped and uneven groups.
// Use the available height to scale the artwork, keeping badges legible.
const bands = computed(() => rows.value.reduce((n, row) =>
  n + Math.max(1, Math.ceil(row.workers.length / columns.value)), 0))
function lines (workers: TeamMember[]) {
  const size = columns.value
  return Array.from({ length: Math.ceil(workers.length / size) }, (_, i) => workers.slice(i * size, (i+1) * size))
}
let observer: ResizeObserver | undefined
onMounted(() => {
  if (!matrix.value) return
  // Measure the content box on the first frame too. A padding-width
  // difference can reflow every desk when restoring a narrow split pane.
  const style = getComputedStyle(matrix.value)
  width.value = matrix.value.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  observer = new ResizeObserver(([entry]) => { width.value = entry.contentRect.width })
  observer.observe(matrix.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div ref="matrix" class="team-matrix" :class="{ studio: office, stacked: !owner, flat: direct, small: smallRoom, translated: !locale.startsWith('zh') }" :style="{ '--owner': owner + 'px', '--bands': Math.max(1, bands) }">
    <section v-for="({ lead, workers, number, total }) in rows" :key="lead?.id ?? workers[0].id"
      class="lane" :class="{ direct: !lead, extended: lead && workers.length > columns, lone: !lead && !direct && workers.length === 1 }" :data-zone="(number - 1) % 5" :data-team="lead?.id"
      :aria-label="lead?.task.description ?? t('team.directReports')">
      <div class="chief" @mouseenter="$emit('hover', lead?.id ?? '')" @mouseleave="$emit('hover', '')"
        @focusin="$emit('hover', lead?.id ?? '')" @focusout="$emit('hover', '')">
        <template v-if="lead">
          <TeamWire v-if="lead.focused" :member="lead" :selected="trace === lead.id" @trace="$emit('trace', $event)" />
          <div class="supervisor" :class="{ active: trace === lead.id || workers.some(w => w.id === trace) }">
            <UiButton type="button" variant="ghost" size="row" class="person supervisor-info" :data-attempt="lead.id" :aria-current="lead.atCursor ? 'step' : undefined"
              :title="lead.title" :aria-label="lead.identity.name + ' · ' + lead.title" @click="$emit('inspect', lead.id)">
              <SubagentAvatar :identity="lead.identity" size="sm" />
              <span><b>{{ lead.task.description }}</b><span class="chief-state">{{ lead.identity.name }} <TeamSignal :member="lead" /></span></span>
            </UiButton>
            <UiButton type="button" size="inline" variant="ghost" class="focus-lane" :data-focus-group="lead.id"
              :aria-label="t('team.focusGroup', { name: lead.task.description, n: total })"
              :title="t('team.focusGroup', { name: lead.task.description, n: total })" @click="$emit('focus', lead.id)">
              {{ t('team.leadCount', { n: total }) }}<ChevronRight />
            </UiButton>
          </div>
        </template>
        <div v-else class="direct-heading">
          <b>{{ workers.length === 1 ? workers[0].task.description : 'WorldBase' }}</b>
          <span>{{ t('team.directReports') }}</span>
        </div>
      </div>
      <div v-if="workers.length" class="bank">
        <div v-for="row in lines(workers)" :key="row[0].id" class="line"
          :style="{ '--count': Math.min(columns, workers.length), '--in-row': row.length }">
          <div v-for="member in row" :key="member.id" class="spot"
            @mouseenter="$emit('hover', member.id)" @mouseleave="$emit('hover', '')"
            @focusin="$emit('hover', member.id)" @focusout="$emit('hover', '')">
            <div v-if="member.focused" class="link">
              <TeamWire :member="member" :selected="trace === member.id" @trace="$emit('trace', $event)" />
            </div>
            <OfficeDesk v-if="office" :member="member" :lead="false" :compact="!smallRoom" :highlight="member.id === trace || lead?.id === trace"
              @inspect="$emit('inspect', $event)" />
            <UiButton v-else type="button" variant="ghost" size="row" class="person worker"
              :class="{ active: member.id === trace || lead?.id === trace }" :data-attempt="member.id" :aria-current="member.atCursor ? 'step' : undefined" :data-signal="member.state.kind"
              :title="member.title" :aria-label="member.identity.name + ' · ' + member.title" @click="$emit('inspect', member.id)">
              <span class="worker-id"><SubagentAvatar :identity="member.identity" size="sm" /><b>{{ member.identity.name }}</b></span>
              <TeamExecutorTag :kind="member.task.assignment?.executor" compact />
              <TeamSignal :member="member" :label="member.state.moving ? member.activity : undefined" />
              <span v-if="lead && workers.length <= 2 && columns >= 4" class="worker-job">{{ member.task.description }}</span>
            </UiButton>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-matrix {
  @apply relative min-w-0;
  --track:var(--team-track); --left:27px; --inset:19px; --drop:16px; --stride:11px; --spacing:8px;
  font-size:12px; font-variant-numeric:tabular-nums;
}
.lane { position:relative; display:grid; grid-template-columns:var(--owner) minmax(0,1fr); align-items:center; gap:var(--inset);
  margin-left:var(--left); padding-top:var(--stride); }
.lane::before { content:''; position:absolute; left:-19px; top:0; bottom:0; border-left:1px solid var(--track); }
.lane:last-child::before { bottom:calc(50% - var(--stride) / 2); }
.chief { position:relative; --wire-width:19px; min-width:0; }
.supervisor, .worker, .direct-heading { background:var(--ui-surface); border-radius:10px; box-shadow:var(--team-shadow);
  border:1px solid var(--team-border); min-width:0; color:var(--ui-ink); }
.chief b, .worker b, .signal :deep(span:last-child) { @apply block min-w-0 truncate; font-weight:550; }
.supervisor-info { color:var(--ui-ink); font-size:12px; width:100%; min-width:0; display:flex; gap:7px; padding:5px 7px 0; line-height:17px; justify-content:start; }
.supervisor-info > span:last-child { display:block; text-align:left; min-width:0; flex:1; }
.chief-state { display:flex; gap:5px; font-size:11px; color:var(--ui-muted); align-items:center; white-space:nowrap; overflow:hidden; }
.supervisor .signal, .spot .worker .signal { font-size:10.5px; gap:2px; min-width:0; max-width:100%; flex-shrink:1; }
.team-matrix .signal :deep(svg) { width:11px; height:11px; flex:none; }
.focus-lane { display:flex; justify-content:flex-end; width:100%; height:20px; gap:1px; padding:0 7px; border-radius:6px;
  font-size:10.5px; color:var(--ui-accent-ink); align-items:center; }
.focus-lane svg { width:12px; height:12px; }
.direct-heading { display:flex; flex-direction:column; padding:9px; color:var(--ui-muted); }
.direct-heading b { color:var(--ui-ink); }
.direct .chief::before { content:''; position:absolute; left:-19px; top:50%; width:19px; border-top:1px solid var(--track); }
.bank { position:relative; min-width:0; }
.bank::before { content:''; position:absolute; top:50%; left:calc(-1 * var(--inset)); width:calc(var(--inset) / 2); border-top:1px solid var(--track); }
.line { display:grid; grid-template-columns:repeat(var(--count),minmax(0,1fr)); position:relative; }
.line + .line { margin-top:var(--spacing); }
.line::before, .line::after { content:''; position:absolute; left:calc(-.5 * var(--inset)); }
.line::before { top:0; bottom:calc(-1 * var(--spacing)); border-left:1px solid var(--track); }
.line:last-child::before { display:none; }
.line:only-child::before { display:block; bottom:50%; }
.line::after { top:0; width:calc((var(--in-row) - .5) * 100% / var(--count) + var(--inset) / 2); border-top:1px solid var(--track); }
.spot { display:flex; position:relative; min-width:0; padding:var(--drop) 2px 0; }
.link { position:absolute; top:0; left:50%; width:0; height:0; transform:rotate(90deg); --wire-width:var(--drop); }
.link :deep(.team-wire) { left:0; right:auto; }
.worker { width:100%; padding:4px 2px; line-height:16px; display:flex; align-items:center; justify-content:center; gap:1px; flex-direction:column; }
.team-matrix .worker, .team-matrix .supervisor-info { min-height:0; }
.team-matrix .supervisor-info { flex:1 1 auto; }
.worker-id { display:flex; justify-content:center; max-width:100%; gap:3px; align-items:center; font-size:11.5px; }
.worker-id :deep(.subagent-avatar) { width:19px; height:19px; }
.worker { position:relative; }
.worker .executor-tag { position:absolute; left:0; top:-7px; }
.worker:is(.active,:hover,:focus-visible), .supervisor:is(.active,:hover,:focus-within) {
  box-shadow:0 0 0 1px var(--ui-accent-ink); border-color:transparent;
}
.worker:is([data-signal=issue],[data-signal=approval],[data-signal=unverified]) {
  border-color:color-mix(in srgb,var(--signal) 50%,var(--team-border));
  background:color-mix(in srgb,var(--signal) 5%,var(--ui-surface));
}
.studio { --track:var(--office-track); --stride:7px; --drop:14px; --wire-bg:var(--rug); --left:24px; padding:0 11px 10px 1px; }
.studio .lane { --zone:#6892df; padding-right:5px; }
.studio .lane[data-zone="1"] { --zone:#35b58e; }
.studio .lane[data-zone="2"] { --zone:#b17ad1; }
.studio .lane[data-zone="3"] { --zone:#d2944d; }
.studio .lane[data-zone="4"] { --zone:#db7990; }
.studio .lane::after { content:''; position:absolute; z-index:0; inset:var(--stride) 0 0;
  border:1px solid color-mix(in srgb,var(--zone) 45%,var(--rug)); border-radius:12px;
  background:color-mix(in srgb,var(--zone) 21%,var(--rug)); box-shadow:inset 0 0 0 3px color-mix(in srgb,var(--zone) 12%,transparent),0 1px 2px var(--floor-shadow); }
.studio .bank, .studio .chief { z-index:1; }
.studio .bank { margin:5px 0 4px; }
.studio .chief { padding-inline:4px 0; }
.studio .supervisor { background:color-mix(in srgb,var(--ui-surface) 92%,transparent); }
.studio .spot :deep(.desk-art) { width:min(100%,53px); }
.studio .spot :deep(.desk-badge) { padding:0 3px; min-width:min(56px,100%); border-radius:6px; margin-top:-5px; }
.studio .spot :deep(.desk-badge b) { font-size:10.5px; line-height:13px; }
.studio .spot :deep(.desk-badge .signal) { font-size:10px; line-height:13px; height:13px; }
.flat { --spacing:5px; }
.flat .direct-heading { padding:5px 9px; }
.flat.studio { --spacing:3px; }
.flat.studio .direct-heading { padding-block:2px; }
.stacked { --left:21px; --inset:18px; }
.stacked .lane { grid-template-columns:minmax(0,1fr); gap:0; }
.stacked .lane:last-child::before { height:calc(var(--stride) + 22px); }
.stacked .chief { padding-top:0; }
.stacked .supervisor { display:flex; align-items:center; }
.stacked .supervisor-info { width:auto; padding:4px 7px; }
.stacked .focus-lane { width:auto; flex:none; height:32px; }
.stacked .bank { margin-left:var(--inset); margin-top:7px; }
.stacked .bank::before { border-top:none; border-left:1px solid var(--track); height:8px; left:calc(-.5 * var(--inset)); top:-8px; }
.stacked .line:only-child::before { display:none; }
.stacked .direct-heading { flex-direction:row; align-items:center; gap:8px; }
.stacked.studio .chief { padding-top:4px; }
.worker-job { @apply block min-w-0 truncate; max-width:100%; font-size:11px; font-weight:400; color:var(--ui-muted); }
/* Long branches keep their owner next to the visible workers. The short
   horizontal segment follows that card along the two stationary rails. */
.extended .chief { position:sticky; top:6px; align-self:start; z-index:2; }
.extended:last-child::before { bottom:30px; }
.team-matrix:not(.stacked) .extended .bank::before { display:none; }
.team-matrix:not(.stacked) .extended .chief::after {
  content:''; position:absolute; left:100%; top:50%; width:calc(var(--inset) / 2); border-top:1px solid var(--track);
}
.stacked .extended .chief { top:2px; }
.stacked .extended .supervisor { background:var(--ui-surface); }
.stacked .extended .spot { scroll-margin-top:52px; }
.stacked .lone { grid-template-columns:minmax(0,1fr) minmax(79px,32%); gap:var(--inset); }
.stacked .lone .direct-heading { flex-direction:column; align-items:stretch; gap:1px; }
.stacked .lone .bank { margin-left:0; margin-top:0; }
.stacked .lone .bank::before { border-left:none; border-top:1px solid var(--track); left:calc(-1 * var(--inset)); top:50%; }
.stacked .lone .line:only-child::before { display:block; }
@container office-space (max-width: 564px) and (max-height: 435px) {
  .studio { --stride:4px; --spacing:4px; --drop:13px; }
  .studio:not(.small) .spot :deep(.desk-art) { width:min(100%,43px); }
  .studio .bank { margin-block:3px; }
}
@container office-space (min-width: 565px) and (max-height: 879px) {
  .studio {
    --drop:13px; --stride:4px; padding-bottom:4px;
    /* The host takes 14% of the height, the status strip and padding 40px. */
    --room-per-row:calc((86cqh - 40px) / var(--bands));
  }
  .studio .bank { margin:3px 0; }
  .studio .spot :deep(.office-desk) { min-height:0; }
  .studio .spot :deep(.desk-art) { width:min(100%,clamp(43px,calc(var(--room-per-row) - 42px),66px)); }
}
@container office-space (min-width: 565px) and (max-height: 669px) {
  .studio .spot :deep(.desk-art) { width:min(100%,clamp(39px,calc(var(--room-per-row) - 30px),58px)); }
  .studio .spot :deep(.desk-badge) { flex-direction:row; gap:2px; margin-top:-6px; padding-inline:1px; letter-spacing:-.15px; }
  .studio .spot :deep(.desk-badge .signal) { min-width:0; flex-shrink:1; }
  .studio .spot :deep(.desk-badge .signal svg), .studio .spot :deep(.desk-badge .signal .wave) { display:none; }
  .studio.translated .spot :deep(.desk-badge) { flex-direction:column; gap:0; padding:0 3px; }
  .studio.translated .spot :deep(.desk-badge b), .studio.translated .spot :deep(.desk-badge .signal) { line-height:11px; height:11px; }
  .studio.translated .spot :deep(.desk-art) { width:min(100%,clamp(32px,calc(var(--room-per-row) - 39px),53px)); }
}
@container office-space (min-width: 565px) and (max-height: 536px) {
  .studio { --stride:3px; --drop:12px; }
  .studio .bank { margin:2px 0; }
  .studio .supervisor-info { padding-top:2px; }
  .studio .focus-lane { height:17px; }
  .studio .spot :deep(.desk-art) { width:min(100%,clamp(35px,calc(var(--room-per-row) - 25px),44px)); }
  .studio.translated .spot :deep(.desk-art) { width:min(100%,clamp(27px,calc(var(--room-per-row) - 34px),38px)); }
}
@container office-space (min-width: 565px) and (max-height: 466px) {
  .studio { --stride:2px; --drop:11px; }
  .studio .bank { margin-bottom:1px; }
}
@container roster-space (max-height: 525px) {
  .team-matrix { --stride:6px; --drop:13px; }
  .supervisor .focus-lane { height:17px; }
}
@container roster-space (max-height: 460px) {
  .team-matrix .supervisor-info { padding-top:3px; }
  .team-matrix { --stride:5px; }
}
@container office-space (min-width: 860px) and (min-height: 880px) {
  .studio .spot :deep(.desk-art) { width:min(100%,66px); }
}
.team-matrix.studio.small { --spacing:13px; --drop:18px; padding-bottom:12px; }
.small.studio .bank { margin-block:10px 14px; }
.small.studio .direct-heading { padding-block:6px; }
.team-matrix.studio.small .spot :deep(.desk-art) { width:min(95%,clamp(64px,15cqh,104px)); }
.team-matrix.studio.small .spot :deep(.desk-badge) { flex-direction:column; padding:2px 5px; gap:0; }
.team-matrix.studio.small .spot :deep(.desk-badge b),
.team-matrix.studio.small .spot :deep(.desk-badge .signal) { height:15px; line-height:15px; font-size:11px; }
.team-matrix.studio.small .spot :deep(.desk-badge .signal svg) { display:inline; }
</style>


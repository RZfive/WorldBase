<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight } from '@lucide/vue'
import type { SubagentTask } from '../../../../shared/subagents.js'
import { assignmentKey, executorName, type TeamRecord } from '../../../../shared/team.js'
import TeamExecutorTag from './TeamExecutorTag.vue'
import { eventSignal, isDecision, isIssue, operatorOf, publicEvents, timelineLanes } from '../team-timeline'
import Button from '../../ui/button/Button.vue'
import TeamChoice from './TeamChoice.vue'
import TeamPager from './TeamPager.vue'
import TeamPlayback from './TeamPlayback.vue'
import { Select, SelectItem, SelectContent, SelectTrigger, SelectValue } from '../../ui/select'
import { orderedSubagents } from '../../chat/subagent-progress'
import { useTeamEventCopy } from '../team-event-copy'

const props = defineProps<{
  records: TeamRecord[]
  attempts: SubagentTask[]
  through: number
  now: number
  name: (id?: string) => string
  clock: (at: number) => string
}>()
const emit = defineEmits<{ seek: [order: number]; inspect: [id: string] }>()
const { t } = useI18n()
const player = ref<InstanceType<typeof TeamPlayback>>()
const { label, detail } = useTeamEventCopy()
const actor = ref('all')
const filter = ref('allEvents')
const limit = ref(60)
const events = computed(() => publicEvents(props.records))
const index = computed(() => props.through === Infinity ? events.value.length - 1 :
  events.value.filter(record => record.order <= props.through).length - 1)
const visible = computed(() => events.value.slice(0, index.value + 1))
const start = computed(() => visible.value[0]?.at ?? props.now)
const end = computed(() => Math.max(start.value + 1, props.now))
const recordsById = computed(() => new Map(visible.value.map(record => [record.order, record])))
const lanes = computed(() => timelineLanes(visible.value, end.value))
const operators = computed(() => new Map(props.attempts.map(task => [task.taskId, task])))
const members = computed(() => {
  const members = new Map<string, SubagentTask>()
  for (const task of props.attempts) members.set(assignmentKey(task), task)
  return orderedSubagents([...members.values()])
})
const choices = computed(() => {
  const parents = new Set(members.value.map(task => task.parentTaskId).filter(Boolean))
  const leads = members.value.filter(task => parents.has(task.taskId))
  return [
    { value: 'all', label: t('team.allWorkers') },
    ...leads.map(task => ({ value: 'group/' + assignmentKey(task),
      label: props.name(task.taskId) + ' · ' + t('team.group'), detail: task.description })),
    ...members.value.map(task => ({ value: assignmentKey(task),
      label: [props.name(task.taskId), task.assignment && task.assignment.executor !== 'worldbase' && executorName(task.assignment.executor)].filter(Boolean).join(' · '), detail: task.description }))
  ]
})
const lanePage = ref(0)
const laneSize = 12
function includesActor (owner: SubagentTask) {
  if (actor.value === 'all') return true
  if (actor.value.startsWith('group/')) {
    const group = (owner.parentTaskId && operators.value.get(owner.parentTaskId)) || owner
    return actor.value === 'group/' + assignmentKey(group)
  }
  return actor.value === assignmentKey(owner)
}
const tracks = computed(() => members.value.filter(includesActor))
const shown = computed(() => tracks.value.slice(lanePage.value * laneSize, (lanePage.value + 1) * laneSize))
watch(actor, () => { lanePage.value = 0 }, { flush: 'sync' })
watch(() => props.through, order => {
  if (order === Infinity) return
  const event = visible.value.at(-1)
  if (!event || !(isIssue(event) || event.action === 'requested' || event.task?.phase === 'awaitingApproval')) return
  const owner = operators.value.get(operatorOf(event))
  if (!owner) return
  if (!includesActor(owner)) actor.value = 'all'
  const index = tracks.value.findIndex(member => assignmentKey(member) === assignmentKey(owner))
  if (index >= 0) lanePage.value = Math.floor(index / laneSize)
}, { immediate: true })
const matched = computed(() => visible.value.filter(record => {
  if (filter.value === 'errors' && !isIssue(record)) return false
  if (filter.value === 'decisions' && !isDecision(record)) return false
  if (actor.value === 'all') return true
  const owner = operators.value.get(operatorOf(record))
  return owner && includesActor(owner)
}).reverse())
watch([filter, actor], () => { limit.value = 60 })
watch(members, items => {
  if (actor.value !== 'all' && !items.some(task => assignmentKey(task) === actor.value.replace(/^group\//, ''))) actor.value = 'all'
})

function pct (n: number) { return Math.min(100, Math.max(0, n / (end.value - start.value) * 100)) + '%' }
function mark (order: number) { player.value?.pause(); emit('seek', order) }
</script>

<template>
  <div class="grid min-w-0 gap-3 px-3 pb-4 text-xs">
    <TeamPlayback ref="player" class="-mx-3" :records="records" :through="through" @seek="emit('seek', $event)" />
    <div class="grid min-w-0 grid-cols-2 gap-2">
      <TeamChoice v-model="actor" :options="choices" :label="t('team.allWorkers')" />
      <Select v-model="filter">
        <SelectTrigger class="w-full min-w-0" :aria-label="t('team.allEvents')"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem v-for="key in ['allEvents', 'errors', 'decisions']" :key="key" :value="key">{{ t('team.' + key) }}</SelectItem>
        </SelectContent>
      </Select>
    </div>
    <div v-if="tracks.length > laneSize" class="flex items-center gap-2 text-ui-muted">
      <span>{{ t('team.boardMembers', { n: tracks.length }) }}</span>
      <TeamPager v-model="lanePage" :pages="Math.ceil(tracks.length / laneSize)" />
    </div>
    <div class="flex justify-between pl-[88px] text-ui-muted"><time>{{ clock(start) }}</time><time>{{ clock(end) }}</time></div>
    <div class="lanes">
      <div v-for="member in shown" :key="assignmentKey(member)" class="flex items-center">
        <Button type="button" variant="ghost" size="xs" class="w-[88px] justify-start truncate px-1.5"
          :title="member.description" @click="emit('inspect', member.taskId)">
          <TeamExecutorTag :kind="member.assignment?.executor" compact />
          <span class="min-w-0 truncate">{{ member.parentTaskId ? '↳ ' : '' }}{{ name(member.taskId) }}</span>
        </Button>
        <div class="lane">
          <Button v-for="segment in lanes.get(assignmentKey(member))" :key="segment.order" type="button" variant="ghost" size="row"
            :class="segment.state" :style="{ left: pct(segment.start - start), width: pct(segment.end - segment.start) }"
            :title="name(member.taskId) + ' · ' + clock(segment.start) + ' · ' + label(recordsById.get(segment.order)!)"
            @click="mark(segment.order)" />
        </div>
      </div>
    </div>
    <div class="lane-legend">
      <span class="active-bar">{{ t('team.working') }}</span>
      <span class="waiting-bar">{{ t('team.waitingChildren') }}</span>
      <span class="approval-bar">{{ t('team.awaitingApproval') }}</span>
      <span class="handoff-bar">{{ t('team.delivered') }}</span>
      <span class="accepted-bar">{{ t('team.accept') }}</span>
      <span class="failure-bar">{{ t('team.errors') }}</span>
    </div>
    <p v-if="!matched.length" class="p-4 text-center text-ui-muted">{{ t('team.noEvents') }}</p>
    <div class="min-w-0">
      <div v-for="record in matched.slice(0, limit)" :key="record.order" class="flex min-w-0 items-center gap-1">
        <Button variant="ghost" size="row" type="button" class="event" :aria-pressed="through === record.order"
          :data-signal="eventSignal(record)" @click="mark(record.order)">
          <time>{{ clock(record.at) }}</time>
          <span class="min-w-0 flex-1"><b>{{ name(operatorOf(record)) }} · {{ label(record) }}</b>
            <span v-if="detail(record)" :class="through === record.order ? 'whitespace-pre-wrap break-words' : 'truncate'" class="block text-xs text-ui-muted">{{ detail(record) }}</span>
          </span>
        </Button>
        <Button v-if="operators.has(operatorOf(record))" size="icon-xs" variant="ghost" type="button" :aria-label="t('team.taskDetail')"
          @click="mark(record.order); emit('inspect', operatorOf(record))"><ChevronRight /></Button>
      </div>
      <Button v-if="matched.length > limit" variant="ghost" size="sm" type="button" @click="limit += 60">{{ t('team.more') }}</Button>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.lane { @apply relative mr-[3px] h-[11px] flex-1 rounded-[3px] bg-ui-field; }
.lane-legend { @apply flex flex-wrap items-center gap-x-2.5 gap-y-1 text-ui-muted; }
.lane-legend span { display: flex; align-items: center; gap: 4px; }
.lane-legend span::before { content: ''; display: inline-block; width: 9px; height: 9px; border-radius: 3px; background: var(--ui-accent-ink); }
.lane-legend .waiting-bar::before { background: repeating-linear-gradient(-45deg, var(--ui-muted) 0 1px, transparent 1px 4px); }
.lane-legend .approval-bar::before { background: #ce913c; }
.lane-legend .failure-bar::before { background: var(--app-danger); }
.lane button { position: absolute; appearance: none; padding: 0; border: 0; height: 100%; min-height: 0; border-radius: 2px; min-width: 3px; background: var(--ui-muted); cursor: pointer; }
.lane button.running, .lane button.checking { background: var(--ui-accent-ink); }
.lane button.queued, .lane button.preparing, .lane button.reviewApproved { background: color-mix(in srgb, var(--ui-muted) 25%, transparent); }
.lane button.reviewingApproval { background: color-mix(in srgb, var(--ui-accent-ink) 62%, transparent); }
.lane button.waitingChildren { background: repeating-linear-gradient(-45deg, var(--ui-muted) 0 1px, transparent 1px 4px); }
.lane button.accept, .lane-legend .accepted-bar::before { background: var(--app-success); }
.lane button.completed { background: var(--ui-muted); }
.lane button.handoff, .lane-legend .handoff-bar::before { background: var(--ui-handoff-ink); }
.lane button.failed, .lane button.retry, .lane button.unverified { background: var(--app-danger); }
.lane button.awaitingApproval, .lane button.reviewing { background: #ce913c; }
.lane button:hover, .lane button:focus-visible { outline: 2px solid var(--ui-ink); z-index: 1; }
.event { padding: 8px 4px; align-items: flex-start; flex: 1; min-width: 0; white-space: normal; text-align: left; }
.event[aria-pressed=true] { background: var(--ui-field); }
.event[data-signal] b { color: var(--signal); }
.event time { color: var(--ui-muted); font-size: 12px; }
.event b { font-weight: 550; overflow-wrap: anywhere; }
</style>

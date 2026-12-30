<script setup lang="ts">
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LongTermGoalSchedule } from '../../../../shared/long-term-goal-types'
import { describeBotSchedule } from '../panel/bot-request'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'

export interface BotScheduleChoice {
  schedule: LongTermGoalSchedule
  automationMode: 'on_demand' | 'scheduled'
  fixedSchedule: boolean
}

const props = defineProps<{ schedule: LongTermGoalSchedule; automationMode?: BotScheduleChoice['automationMode']; fixedSchedule?: boolean }>()
const emit = defineEmits<{ change: [choice: BotScheduleChoice]; valid: [valid: boolean] }>()
const { t, locale } = useI18n()
const label = (key: string) => t('chatUi.botAutomation.' + key)
const weekdays = [1, 2, 3, 4, 5]
const days = computed(() => {
  const formatter = new Intl.DateTimeFormat(locale.value, { weekday: 'short', timeZone: 'UTC' })
  return Array.from({ length: 7 }, (_, index) => ({
    id: index + 1, label: formatter.format(Date.UTC(2024, 0, index + 1))
  }))
})
const mode = computed(() => props.automationMode === 'on_demand' ? 'on_demand' : props.schedule.kind)
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
const error = computed(() => {
  const schedule = props.schedule
  if (mode.value === 'on_demand') return ''
  if (schedule.kind === 'once' && !(Date.parse(schedule.runAt) > Date.now())) return label('invalidDate')
  if (schedule.kind === 'dates' && !schedule.dates.some(at => Date.parse(at) > Date.now())) return label('invalidDate')
  if (schedule.kind === 'interval' && (!Number.isInteger(schedule.everyMinutes) ||
    schedule.everyMinutes < 5 || schedule.everyMinutes > 10080)) return label('invalidInterval')
  if ('timeOfDay' in schedule && (!schedule.timeOfDay || (schedule.kind === 'weekly' && !schedule.weekdays.length))) {
    return label('invalidTime')
  }
  return ''
})
watch(error, value => emit('valid', !value), { immediate: true })

function update (schedule: LongTermGoalSchedule, fixedSchedule = !!props.fixedSchedule) {
  emit('change', { automationMode: 'scheduled', schedule, fixedSchedule })
}

function select (kind: string) {
  const schedule = props.schedule
  const timeOfDay = 'timeOfDay' in schedule && schedule.timeOfDay || '09:00'
  if (kind === 'on_demand') return emit('change', { automationMode: 'on_demand', schedule, fixedSchedule: !!props.fixedSchedule })
  if (kind === schedule.kind) return update(schedule)
  if (kind === 'daily') update({ kind, timeOfDay })
  if (kind === 'weekly') update({ kind, timeOfDay, weekdays: [...weekdays] })
  if (kind === 'interval') update({ kind, everyMinutes: 60 })
  if (kind === 'once') {
    const next = new Date(Date.now() + 3600_000)
    next.setSeconds(0, 0)
    update({ kind, runAt: next.toISOString() })
  }
}
function toggleDay (day: number) {
  const schedule = props.schedule
  if (schedule.kind !== 'weekly') return
  const days = new Set(schedule.weekdays)
  if (days.has(day)) days.delete(day)
  else days.add(day)
  update({ ...schedule, weekdays: [...days].sort((a, b) => a - b) })
}
function localDateTime (value: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}
function setDate (value: string) {
  const date = new Date(value)
  update({ kind: 'once', runAt: Number.isFinite(date.getTime()) ? date.toISOString() : '' })
}
</script>

<template>
  <div class="bot-schedule">
    <div class="fields">
      <span>{{ label('frequency') }}</span>
      <UiNativeSelect as-child>
        <select data-bot-frequency :aria-label="label('frequency')" :value="mode" @change="select(($event.target as HTMLSelectElement).value)">
          <option v-for="key in ['on_demand', 'daily', 'weekly', 'interval', 'once']" :key="key" :value="key">{{ label(key) }}</option>
          <option v-if="schedule.kind === 'dates'" value="dates">{{ label('dates') }}</option>
        </select>
      </UiNativeSelect>
      <template v-if="mode !== 'on_demand'">
        <UiInput v-if="schedule.kind === 'daily' || schedule.kind === 'weekly'" as-child>
          <input type="time" :value="schedule.timeOfDay" :aria-label="label('time')"
            @input="update({ ...schedule, timeOfDay: ($event.target as HTMLInputElement).value })">
        </UiInput>
        <template v-else-if="schedule.kind === 'interval'">
          <UiInput as-child><input type="number" min="5" max="10080" :aria-label="label('minutes')" :value="schedule.everyMinutes || ''"
            @input="update({ ...schedule, everyMinutes: Number(($event.target as HTMLInputElement).value) })"></UiInput>
          {{ label('minutes') }}
        </template>
        <UiInput v-else-if="schedule.kind === 'once'" as-child>
          <input type="datetime-local" :value="localDateTime(schedule.runAt)" :aria-label="label('time')"
            @input="setDate(($event.target as HTMLInputElement).value)">
        </UiInput>
      </template>
    </div>
    <div v-if="mode === 'weekly' && schedule.kind === 'weekly'" class="days" role="group" :aria-label="label('days')">
      <UiButton v-for="day in days" :key="day.id" type="button" variant="ghost" size="xs"
        :aria-pressed="schedule.weekdays.includes(day.id)" @click="toggleDay(day.id)">{{ day.label }}</UiButton>
      <UiButton size="xs" type="button" variant="link" @click="update({ ...schedule, weekdays: [...weekdays] })">{{ label('weekdays') }}</UiButton>
    </div>
    <label v-if="mode !== 'on_demand'" class="fixed-time">
      <UiCheckbox as-child><input type="checkbox" data-bot-fixed :checked="!!fixedSchedule"
        @change="update(schedule, ($event.target as HTMLInputElement).checked)"></UiCheckbox>
      {{ label('fixed') }}
    </label>
    <small v-if="error" role="alert">{{ error }}</small>
    <small v-else-if="mode === 'on_demand'">{{ label('onDemandHint') }}</small>
    <small v-else>
      <template v-if="schedule.kind === 'dates'">{{ describeBotSchedule(schedule, t, locale) }} · </template>
      <template v-if="schedule.kind === 'interval' && schedule.startAt && Date.parse(schedule.startAt) > Date.now()">
        {{ t('chatUi.botAutomation.firstAt', { time: new Date(schedule.startAt).toLocaleString(locale) }) }} ·
      </template>
      {{ t('chatUi.botAutomation.localTime', { zone }) }}
      · {{ label(fixedSchedule ? 'fixedHint' : 'adaptiveHint') }}
    </small>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.bot-schedule { @apply grid; gap: 8px; margin-block: 12px; font-size: 13px; }
.fields, .days { @apply flex flex-wrap items-center; gap: 6px; }
.fields > span { font-weight: 550; margin-right: 6px; }
.fields input, .fields :deep([data-native-select-trigger]) { width: auto; max-width: 100%; height: 32px; font-size: 13px; background-color: var(--app-chat-canvas); border: 1px solid var(--app-border); }
.fields input:focus-visible { border-color: var(--app-accent-strong); }
:global([data-theme="dark"] .bot-schedule .fields input) { color-scheme: dark; }
.fixed-time { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; width: fit-content; }
.fields input[type="number"] { width: 86px; }
.days button[aria-pressed] { border: 1px solid var(--app-border); padding: 4px 7px; }
.days button[aria-pressed="true"] { color: var(--app-accent-strong); background: var(--app-accent-soft); border-color: transparent; }
small { font-size: 12px; color: var(--app-text-muted); line-height: 1.6; }
small[role="alert"] { color: var(--app-danger); }
</style>

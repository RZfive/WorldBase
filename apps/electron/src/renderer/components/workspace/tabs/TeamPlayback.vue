<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronFirst, ChevronLast, CircleAlert, Pause, Play } from '@lucide/vue'
import type { TeamRecord } from '../../../../shared/team.js'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { isIssue, publicEvents } from '../team-timeline'

const props = defineProps<{ records: TeamRecord[]; through: number }>()
const emit = defineEmits<{ seek: [order: number] }>()
const { t } = useI18n()
const playing = ref(false)
const events = computed(() => publicEvents(props.records))
const index = computed(() => props.through === Infinity ? events.value.length - 1 :
  events.value.filter(record => record.order <= props.through).length - 1)
const firstIssue = computed(() => events.value.findIndex(isIssue))
const active = computed(() => events.value[index.value])
const start = computed(() => events.value[0]?.at ?? 0)
const time = computed(() => {
  const seconds = Math.max(0, Math.floor(((active.value?.at ?? 0) - start.value) / 1000))
  return [Math.floor(seconds / 60), seconds % 60].map(n => n.toString().padStart(2, '0')).join(':')
})
const progress = computed(() => t('team.stepOf', { i: index.value + 1, n: events.value.length }))
function seek (i: number) {
  playing.value = false
  if (events.value[i]) emit('seek', events.value[i].order)
}
function play () {
  if (playing.value) { playing.value = false; return }
  if (index.value >= events.value.length - 1) emit('seek', events.value[0].order)
  playing.value = true
}
// Do not keep playing after the user returns to live work, changes runs, or
// leaves the board. Every stop lands on an exact journal cursor.
watch(() => props.through, order => { if (order === Infinity) playing.value = false })
watch(playing, (value, _, cleanup) => {
  if (!value) return
  const timer = window.setInterval(() => {
    const next = events.value[index.value + 1]
    if (!next) { playing.value = false; return }
    emit('seek', next.order)
    if (isIssue(next) || next.action === 'requested' || next.task?.phase === 'awaitingApproval' || next === events.value.at(-1)) playing.value = false
  }, 650)
  cleanup(() => window.clearInterval(timer))
})
defineExpose({ pause: () => { playing.value = false } })
</script>

<template>
  <div v-if="events.length" class="team-player">
    <UiButton type="button" variant="ghost" size="xs" class="play" :aria-pressed="playing" @click="play">
      <Pause v-if="playing" /><Play v-else />{{ t(playing ? 'team.pause' : 'team.play') }}
    </UiButton>
    <UiButton variant="ghost" size="icon-xs" type="button" :disabled="index <= 0" :aria-label="t('team.previous')" @click="seek(index - 1)"><ChevronFirst /></UiButton>
    <time :title="progress">{{ time }}</time>
    <UiInput as-child>
      <input type="range" min="0" :max="Math.max(0, events.length - 1)" :value="index" :disabled="events.length < 2"
        :style="{ '--position': 100 * index / Math.max(1, events.length - 1) + '%' }"
        :aria-label="t('team.replay')" :aria-valuetext="progress" :title="progress" @input="seek(Number(($event.target as HTMLInputElement).value))">
    </UiInput>
    <UiButton variant="ghost" size="icon-xs" type="button" :disabled="index >= events.length - 1" :aria-label="t('team.next')" @click="seek(index + 1)"><ChevronLast /></UiButton>
    <UiButton class="first-issue" size="xs" variant="ghost" type="button" :disabled="firstIssue < 0" :title="t('team.firstIssue')"
      :aria-label="t('team.firstIssue')" @click="seek(firstIssue)"><CircleAlert /><span>{{ t('team.firstIssue') }}</span></UiButton>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-player { @apply flex min-w-0 shrink-0 items-center; border-top: 1px solid var(--team-border); background: var(--ui-surface); padding: 7px 10px; gap: 4px; }
.team-player time { font-size: 11.5px; color: var(--ui-muted); }
.team-player input[type=range] { display: block; width: 0; min-width: 0; flex: 1; margin: 0 3px; padding: 0; height: 24px; appearance: none; background: transparent; cursor: pointer; }
.team-player input[type=range]::-webkit-slider-runnable-track { border-radius: 3px; height: 4px;
  background: linear-gradient(90deg, color-mix(in srgb,var(--ui-accent-ink) 72%,var(--ui-surface)) var(--position), var(--ui-field-hover) var(--position)); }
.team-player input[type=range]::-webkit-slider-thumb { appearance: none; width: 12px; height: 12px; background: var(--ui-accent-ink); border: 2px solid var(--ui-surface); box-shadow: 0 0 0 1px var(--ui-accent-ink); border-radius: 50%; margin-top:-4px; }
@supports not selector(input::-webkit-slider-runnable-track) {
  .team-player input[type=range] { appearance: auto; accent-color: var(--ui-accent-ink); }
}
.play, .first-issue { font-size: 12px; padding-inline: 8px; }
.play { color: var(--ui-accent-ink); background: var(--team-tint); }
.first-issue:not(:disabled) svg { color: var(--app-warning); }
@container task-workspace (max-width: 410px) {
  .team-player { gap: 1px; padding-inline: 7px; }
  .first-issue span { @apply sr-only; }
  .play, .first-issue { padding-inline: 6px; }
}
</style>


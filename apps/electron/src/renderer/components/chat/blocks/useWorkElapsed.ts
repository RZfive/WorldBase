import { computed, ref, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatElapsedDuration } from '../message-utils'

interface WorkTiming {
  startedAt?: number
  endedAt?: number
  running: boolean
}

// Group and individual timers only tick while visible work is in progress.
export function useWorkElapsed (getTiming: () => WorkTiming) {
  const { t } = useI18n()
  const timing = computed(getTiming)
  const now = ref(Date.now())
  watchEffect((onCleanup) => {
    if (!timing.value.running || timing.value.startedAt == null) return
    now.value = Date.now()
    const timer = window.setInterval(() => { now.value = Date.now() }, 1000)
    onCleanup(() => window.clearInterval(timer))
  })
  return computed(() => {
    const { startedAt, endedAt, running } = timing.value
    const end = running ? now.value : endedAt
    if (startedAt == null || end == null || end - startedAt < 1000) return ''
    return formatElapsedDuration((end - startedAt) / 1000, t)
  })
}

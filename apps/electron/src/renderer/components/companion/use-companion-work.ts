import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { ConversationTaskSummary } from '../../../shared/conversation-task.js'
import { useStorage } from '@vueuse/core'
import { collectWork, companionState, reviewKey, workPriority, type ReportRow, type WorkItem } from './activity'
import { companionActivities } from './companion-state'

export function useCompanionWork (active: () => boolean = () => true) {
  const tasks = shallowRef<ConversationTaskSummary[]>([])
  const reports = shallowRef<ReportRow[]>([])
  const loading = ref(false)
  const incomplete = ref(false)
  const items = computed(() => collectWork(companionActivities.value, tasks.value, reports.value))
  const reviewed = useStorage<string[]>('worldbase.companion.reviewed', [], undefined, { writeDefaults: false })
  const reviewedKeys = computed(() => new Set(Array.isArray(reviewed.value) ? reviewed.value : []))
  function seen (item: WorkItem) {
    const key = reviewKey(item)
    return !!key && reviewedKeys.value.has(key)
  }
  function toggleReview (item: WorkItem) {
    const key = reviewKey(item)
    if (!key) return
    const next = new Set(reviewedKeys.value)
    if (!next.delete(key)) next.add(key)
    reviewed.value = Array.from(next).slice(-250)
  }
  const current = computed(() => items.value.filter(item => !seen(item)))
  const state = computed(() => companionState(current.value))
  let disposed = false
  let refreshPending = false
  let timer: ReturnType<typeof setTimeout> | undefined

  // The activity menu only needs the latest outcome, never a transcript, a
  // scheduled prompt or the contents of a file.
  async function refresh () {
    if (disposed || loading.value || document.hidden || !active()) return
    const api = window.electronAPI
    if (!api) return
    clearTimeout(timer)
    refreshPending = false
    loading.value = true
    try {
      const [handoffs, schedules] = await Promise.allSettled([
        Promise.resolve().then(() => api.listConversationTasks()),
        Promise.resolve().then(() => api.listScheduledTasks())
      ])
      if (disposed) return
      incomplete.value = handoffs.status === 'rejected' || schedules.status === 'rejected'
      if (handoffs.status === 'fulfilled') tasks.value = handoffs.value
      if (schedules.status === 'fulfilled') {
        reports.value = schedules.value.flatMap((row): ReportRow[] => {
          if (row.hidden || !row.lastReportId || !row.lastStatus || row.lastStatus === 'idle') return []
          // lastRunAt is only written when a run ends. The desktop snapshot
          // supplies the live timestamp when available, including on first run.
          return [{ id: row.lastReportId, taskTitle: row.title, taskId: row.id,
            status: row.lastStatus, startedAt: row.lastRunAt || row.updatedAt || row.createdAt }]
        })
      }
    } finally {
      loading.value = false
      if (!disposed && !document.hidden && active()) {
        const running = items.value.some(item => workPriority(item.phase) === 2)
        timer = setTimeout(refresh, refreshPending ? 600 : running ? 5000 : 30000)
      }
    }
  }
  function onVisibility () {
    if (document.hidden || !active()) clearTimeout(timer)
    else if (loading.value) refreshPending = true
    else void refresh()
  }
  watch(active, onVisibility)
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibility)
    void refresh()
  })
  // Streaming updates can change progress and timestamps on every token.
  // Refresh the indexes only for status changes and coalesce those during IPC.
  watch(() => active() && JSON.stringify(companionActivities.value.map(row => [
    row.target.kind, row.target.id, row.target.reportId, row.target.receiptId,
    row.attention, row.failed, row.running, row.unread, row.mentioned
  ])), (_, prior) => {
    if (prior === false || !active() || document.hidden || refreshPending) return
    refreshPending = true
    if (loading.value) return
    clearTimeout(timer)
    timer = setTimeout(refresh, 600)
  })
  onUnmounted(() => {
    disposed = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', onVisibility)
  })
  return { items, current, seen, toggleReview, state, loading, incomplete, refresh }
}

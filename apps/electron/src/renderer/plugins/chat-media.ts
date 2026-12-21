import { computed, type InjectionKey } from 'vue'
import { createStudioImageQueue, type CanvasServices } from '@worldbase/creative-canvas/host-ui'
import { isGeneratedMediaId, type GeneratedMedia } from '../../shared/generated-media'

type ChatMediaServices = Partial<Pick<CanvasServices,
  'generateStudioImage' | 'getImageLibraryData' | 'queryImageLibrary' | 'loadStudioImageTasks' |
  'saveStudioImageTasks' | 'drainPendingStudioImageTasks' | 'onStudioImageTasksAdded' | 'listCreativeCanvasVideos'>>

export const chatMediaKey: InjectionKey<ReturnType<typeof createChatMedia>> = Symbol('chat media')

export function createChatMedia (api: ChatMediaServices, openQueue: () => void, fallbackError: () => string) {
  const imageQueue = createStudioImageQueue(api, fallbackError)
  const images = computed(() => new Map(imageQueue.tasks.value.map(task => [task.id, task])))
  let drain: Promise<void> | undefined

  // A tool receipt can arrive before the main window's tasksAdded event. The
  // atomic drain only transfers existing jobs, never submits another request.
  async function lookupImages (id: string) {
    if (!isGeneratedMediaId(id)) return []
    await imageQueue.start()
    if (!images.value.has(id)) {
      drain ??= imageQueue.drainAgentTasks().finally(() => { drain = undefined })
      await drain
    }
    const current = images.value.get(id)
    if (current) return current.entries.map(entry => entry.id)
    // Successful jobs leave the checkpoint. The library keeps the original
    // queue ID even after a restart or when a completed row is dismissed.
    const page = await api.queryImageLibrary?.({ folder: '*', search: id, limit: 4 })
    return page?.items.filter(item => item.queueId === id).map(item => item.id) ?? []
  }

  // Share one list request across all mounted video cards. The main process
  // owns remote polling and downloads. Chat observes local jobs only.
  const subscriptions = new Set<{ id: string, update: (job?: GeneratedMedia) => void }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let polling = false
  let failures = 0

  async function pollVideos () {
    timer = undefined
    if (polling || !subscriptions.size) return
    polling = true
    const pending = [...subscriptions]
    try {
      const jobs = await api.listCreativeCanvasVideos?.() ?? []
      failures = 0
      const index = new Map(jobs.map(job => [job.id, job]))
      for (const subscription of pending) {
        if (!subscriptions.has(subscription)) continue
        const job = index.get(subscription.id)
        if (!job || job.status === 'success' || job.status === 'error') subscriptions.delete(subscription)
        subscription.update(job && { kind: 'video', id: job.id, status: job.status, error: job.error })
      }
    } catch {
      if (++failures >= 3) {
        for (const subscription of pending) {
          if (subscriptions.delete(subscription)) subscription.update()
        }
      }
    } finally {
      polling = false
      if (subscriptions.size) timer = setTimeout(pollVideos, 2400)
    }
  }

  function followVideo (id: string, update: (job?: GeneratedMedia) => void) {
    const subscription = { id, update }
    subscriptions.add(subscription)
    if (!polling && !timer) timer = setTimeout(pollVideos, 0)
    return () => {
      subscriptions.delete(subscription)
      if (!subscriptions.size) {
        clearTimeout(timer)
        timer = undefined
        failures = 0
      }
    }
  }

  return { imageQueue, images, lookupImages, followVideo, openQueue }
}

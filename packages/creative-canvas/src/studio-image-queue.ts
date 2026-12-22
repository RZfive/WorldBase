import { ref } from 'vue'
import type { ImageLibraryEntry, ImageStudioGenerateRequest, ImageStudioTask, StudioMediaTask } from './contracts/image-studio-types'
import type { CanvasServices } from './host-ui'
import { imageRepair } from './generation-recovery.ts'
import { applyImageCorrections } from './ui/studio-auto-repair.ts'

export const MIN_CONCURRENT_TASKS = 1
export const MAX_CONCURRENT_TASKS_LIMIT = 8
const DEFAULT_CONCURRENT_TASKS = 2
const CONCURRENCY_STORAGE_KEY = 'studio:maxConcurrentTasks'
const DISMISSED_TASKS_KEY = 'worldbase.creative-canvas.dismissed-tasks.v1'

function loadInitialConcurrency () {
  try {
    const raw = Number(window.localStorage.getItem(CONCURRENCY_STORAGE_KEY))
    if (raw >= MIN_CONCURRENT_TASKS && raw <= MAX_CONCURRENT_TASKS_LIMIT) return Math.round(raw)
  } catch { /* use the default if storage is unavailable */ }
  return DEFAULT_CONCURRENT_TASKS
}

function readDismissedTasks (): Set<string> {
  try {
    const keys: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_TASKS_KEY) ?? '[]')
    if (Array.isArray(keys)) return new Set(keys.filter(key => typeof key === 'string' && /^(image|video|audio):.+/.test(key)))
  } catch { /* keep the queue usable if storage is unavailable */ }
  return new Set()
}

// Only the two arrays can be nested Vue proxies. Avoid copying full-size
// image strings through JSON when serializing an IPC request or checkpoint.
function imageRequestPayload (request: ImageStudioGenerateRequest) {
  const copy = { ...request }
  if (copy.tags) copy.tags = [...copy.tags]
  if (copy.inputImages) copy.inputImages = [...copy.inputImages]
  return copy
}

export type StudioImageQueue = ReturnType<typeof createStudioImageQueue>

/** One scheduler per host, usable before the Studio view has ever mounted. */
export function createStudioImageQueue (api: Partial<CanvasServices>, fallbackError = () => 'Image generation failed') {
  const tasks = ref<ImageStudioTask[]>([])
  const tasksLoaded = ref(false)
  const maxConcurrentTasks = ref(loadInitialConcurrency())
  const dismissed = ref(readDismissedTasks())
  const listeners = new Set<(entries: ImageLibraryEntry[]) => void>()
  let unsubscribe: (() => void) | undefined
  let started: Promise<void> | undefined
  let restore: Promise<void> | undefined
  let persistInFlight = false
  let persistPending = false

  function onGenerated (listener: (entries: ImageLibraryEntry[]) => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function isTaskDismissed (kind: 'image' | StudioMediaTask['kind'], id: string) {
    return dismissed.value.has(kind + ':' + id)
  }

  // Record removals before the async checkpoint so even an interrupted save
  // cannot restore or run a removed task on startup.
  function rememberDismissals (keys: string[]) {
    if (!keys.length) return
    for (const key of readDismissedTasks()) dismissed.value.add(key)
    for (const key of keys) dismissed.value.add(key)
    try {
      window.localStorage.setItem(DISMISSED_TASKS_KEY, JSON.stringify([...dismissed.value]))
    } catch { /* keep dismissals for this session */ }
  }

  function syncDismissals (event: StorageEvent) {
    if (event.key !== DISMISSED_TASKS_KEY) return
    for (const key of readDismissedTasks()) dismissed.value.add(key)
    tasks.value = tasks.value.filter(task => task.status === 'running' || !isTaskDismissed('image', task.id))
  }

  // Coalesce saves and flush mutations made during a prior write, even when
  // that write failed. Successful results already live in the image library.
  async function persistTasks () {
    if (!api.saveStudioImageTasks) return
    if (persistInFlight || !tasksLoaded.value) {
      persistPending = true
      return
    }
    persistInFlight = true
    try {
      do {
        persistPending = false
        const snapshot = tasks.value
          .filter(task => !isTaskDismissed('image', task.id) && (
            task.status === 'queued' || task.status === 'error' ||
            (task.status === 'running' && task.request._queueId)
          ))
          .map(task => {
            const checkpoint = { ...task, request: imageRequestPayload(task.request), entries: [] }
            if (task.status !== 'running') return checkpoint
            // The status remains queryable while the native worker is starting.
            delete checkpoint.request.inputImages
            delete checkpoint.inputPreview
            return { ...checkpoint, statusOnly: true }
          })
        try {
          await api.saveStudioImageTasks(snapshot)
        } catch { /* the in-memory queue remains available */ }
      } while (persistPending)
    } finally {
      persistInFlight = false
    }
  }

  function runScheduler () {
    if (!started || !api.generateStudioImage) return
    let running = tasks.value.filter(task => task.status === 'running').length
    // Oldest first, even though the queue is displayed newest first.
    for (let i = tasks.value.length - 1; i >= 0 && running < maxConcurrentTasks.value; i--) {
      const task = tasks.value[i]
      if (task.status !== 'queued') continue
      running++
      void executeTask(task)
    }
  }

  function setConcurrency (next: number) {
    const clamped = Math.min(MAX_CONCURRENT_TASKS_LIMIT, Math.max(MIN_CONCURRENT_TASKS, Math.round(next)))
    if (clamped === maxConcurrentTasks.value) return
    maxConcurrentTasks.value = clamped
    try {
      window.localStorage.setItem(CONCURRENCY_STORAGE_KEY, String(clamped))
    } catch { /* keep the in-memory value */ }
    runScheduler()
    void persistTasks()
  }

  async function executeTask (task: ImageStudioTask) {
    task.status = 'running'
    try {
      const payload = imageRequestPayload(task.request)
      const response = await api.generateStudioImage!(payload)
      if (!response.ok) {
        task.status = 'error'
        task.error = response.error
        return
      }
      applyImageCorrections(task.request, payload, response.entries[0])
      task.entries = response.entries
      task.status = 'success'
      // Release inputs only after every result has a complete copy on disk.
      const inputs = task.request.inputImages?.length
      if (inputs && api.getImageLibraryData && response.entries.length &&
          response.entries.every(entry => entry.sourceImageFileNames?.length === inputs)) {
        delete task.request.inputImages
        delete task.inputPreview
      }
    } catch (error) {
      task.status = 'error'
      task.error = error instanceof Error ? error.message : fallbackError()
    } finally {
      runScheduler()
      void persistTasks()
    }
    if (task.status === 'success') {
      for (const listener of listeners) listener(task.entries)
    }
  }

  function enqueue (request: ImageStudioGenerateRequest, createdByAgent = false) {
    const id = request._queueId || crypto.randomUUID()
    if (isTaskDismissed('image', id) || tasks.value.some(task => task.id === id)) return
    const task: ImageStudioTask = {
      id, status: 'queued', createdAt: Date.now(), request, label: request.prompt,
      createdByAgent: createdByAgent || undefined,
      inputPreview: request.mode === 'edit' ? request.inputImages?.[0] : undefined,
      entries: []
    }
    tasks.value.unshift(task)
    runScheduler()
    void persistTasks()
    return task
  }

  function removeTask (id: string) {
    const task = tasks.value.find(item => item.id === id)
    if (!task || task.status === 'running') return false
    rememberDismissals(['image:' + id])
    tasks.value = tasks.value.filter(item => item.id !== id)
    void persistTasks()
    return true
  }

  function clearFinished (mediaKeys: string[]) {
    rememberDismissals([...tasks.value.filter(task => task.status === 'success').map(task => 'image:' + task.id), ...mediaKeys])
    tasks.value = tasks.value.filter(task => task.status !== 'success')
    void persistTasks()
  }

  function retryTask (id: string, repair = false) {
    const task = tasks.value.find(item => item.id === id)
    if (!task || task.status !== 'error') return
    if (repair) {
      const patch = imageRepair(task.request, task.error)
      if (!patch) return
      task.request = { ...task.request, ...patch }
    }
    task.status = 'queued'
    task.error = undefined
    task.entries = []
    runScheduler()
    void persistTasks()
  }

  async function loadPersistedTasks () {
    try {
      const persisted = await api.loadStudioImageTasks?.() ?? []
      const existing = new Set(tasks.value.map(task => task.id))
      const fresh: ImageStudioTask[] = []
      for (const task of persisted) {
        // Older Studio versions generated a second ID while retaining the
        // original chat receipt ID on the request. Honor either dismissal.
        const id = task.request._queueId || task.id
        // Running snapshots are status records. Replaying one after a
        // renderer restart could submit a second provider request.
        if (task.status === 'running' || isTaskDismissed('image', task.id) || isTaskDismissed('image', id) || existing.has(id)) {
          persistPending = true
          continue
        }
        existing.add(id)
        fresh.push({ ...task, id })
        if (id !== task.id || task.status === 'queued') persistPending = true
      }
      if (fresh.length) tasks.value.push(...fresh.reverse())
    } catch { /* start with the in-memory queue if the checkpoint is unavailable */ }
    tasksLoaded.value = true
  }

  async function drainAgentTasks () {
    // Merge with existing rows before accepting any live handoff. The main
    // process atomically drains the pending list across concurrent callers.
    await restore
    if (!started || !api.generateStudioImage || !api.drainPendingStudioImageTasks) return
    try {
      const pending = await api.drainPendingStudioImageTasks()
      for (const request of pending) enqueue(request, true)
    } catch { /* the next activation or notification can retry the drain */ }
  }

  function start () {
    if (started) return started
    globalThis.window?.addEventListener?.('storage', syncDismissals)
    restore ??= loadPersistedTasks()
    started = restore.then(() => {
      if (!started) return
      runScheduler()
      if (persistPending) void persistTasks()
      return drainAgentTasks()
    })
    unsubscribe = api.onStudioImageTasksAdded?.(() => { void drainAgentTasks() })
    return started
  }

  function stop () {
    globalThis.window?.removeEventListener?.('storage', syncDismissals)
    unsubscribe?.()
    unsubscribe = undefined
    started = undefined
  }

  return {
    tasks, tasksLoaded, maxConcurrentTasks, start, stop, drainAgentTasks, onGenerated,
    setConcurrency, enqueue, removeTask, retryTask, clearFinished, isTaskDismissed, rememberDismissals,
  }
}

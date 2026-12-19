<script setup lang="ts">
import { computed, nextTick, provide, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { MAX_STUDIO_INPUT_IMAGES as MAX_INPUT_IMAGES } from '../contracts/image-studio-types'
import type {
  ImageStudioImageQuality,
  ImageLibraryEntry,
  ImageLibraryItem,
  ImageLibraryFolderCard,
  ImageLibraryData,
  ImageStudioGenerateRequest,
  ImageStudioMode,
  ImageStudioOutputFormat,
  ImageStudioTask,
  StudioMediaTask
} from '../contracts/image-studio-types'
import { studioPageActiveKey, useCanvasHost } from '../host-ui'
import type { CanvasProvidersConfig as ProvidersConfig } from '../host-ui'
import type { AssetBrowserPosition } from '../media-library'
import ImageLibraryPanel from './ImageLibraryPanel.vue'
import PromptOptimizeDialog from './PromptOptimizeDialog.vue'
import { batchRetryable, imageRepair, type FailedGeneration, type RecoveryKind } from '../generation-recovery'
import { recoveryKey } from './studio-recovery'
import { applyImageCorrections, imageFormOptions } from './studio-auto-repair'
import StudioTaskQueue from './StudioTaskQueue.vue'
import StudioTaskDetail from './StudioTaskDetail.vue'
import CreativeCanvasWorkbench from './CreativeCanvasWorkbench.vue'
import type { CanvasNode } from '../document'
import {
  RATIO_PRESETS,
  MIN_DIMENSION,
  MAX_DIMENSION,
  buildModelOptions,
  buildTextModelOptions,
  normalizeCustomSize,
  fileToDataUrl
} from './image-studio-utils'

const { t, locale } = useI18n()
const providerDefault = computed(() => locale.value.startsWith('zh') ? '服务商默认' : 'Provider default')
const props = defineProps<{ workspaceRoot?: string }>()
const emit = defineEmits<{
  (event: 'model-settings', providerId?: string): void
  (event: 'active-project', id: string | null): void
  (event: 'remove-project', id: string): void
}>()
const { ui: { UiIcon, UiNumberStepper, UiButton, UiInput, UiNativeSelect, UiTextarea }, services: api } = useCanvasHost()
const pageActive = ref(true)
provide(studioPageActiveKey, pageActive)

const MAX_COUNT = 4
// How many image generation/edit jobs may run at the same time. Adjustable in
// the task queue and persisted; multiple tasks can be queued while
// others are still in flight, so editing several images runs concurrently.
const MIN_CONCURRENT_TASKS = 1
const MAX_CONCURRENT_TASKS_LIMIT = 8
const DEFAULT_CONCURRENT_TASKS = 2
const CONCURRENCY_STORAGE_KEY = 'studio:maxConcurrentTasks'

type ImageTarget = { projectId: string; nodeId: string }

const providersConfig = ref<ProvidersConfig | null>(null)
const mode = ref<ImageStudioMode>('generate')
const canvasWorkbench = ref<InstanceType<typeof CreativeCanvasWorkbench> | null>(null)
const imageTarget = ref<ImageTarget | null>(null)
const showImageSettings = ref(false)
const selectedValue = ref('')
const prompt = ref('')
const negativePrompt = ref('')
const aspectRatio = ref('1:1')
const sizeMode = ref<'preset' | 'custom'>('preset')
const selectedSize = ref(RATIO_PRESETS[0]?.defaultSize ?? '1080x1080')
const customWidth = ref(1024)
const customHeight = ref(1024)
const quality = ref<ImageStudioImageQuality | undefined>('high')
const outputFormat = ref<ImageStudioOutputFormat | undefined>('png')
const count = ref(1)
const inputImages = ref<string[]>([])

const errorMsg = ref('')
const tasks = ref<ImageStudioTask[]>([])
const tasksLoaded = ref(false)

/** User-adjustable cap on concurrent generation/edit jobs (persisted to localStorage). */
function loadInitialConcurrency (): number {
  try {
    const raw = Number(window.localStorage.getItem(CONCURRENCY_STORAGE_KEY))
    if (Number.isFinite(raw) && raw >= MIN_CONCURRENT_TASKS && raw <= MAX_CONCURRENT_TASKS_LIMIT) {
      return Math.round(raw)
    }
  } catch {
    // storage unavailable — fall back to default
  }
  return DEFAULT_CONCURRENT_TASKS
}

const maxConcurrentTasks = ref(loadInitialConcurrency())

function setConcurrency (next: number) {
  const clamped = Math.min(MAX_CONCURRENT_TASKS_LIMIT, Math.max(MIN_CONCURRENT_TASKS, Math.round(next)))
  if (clamped === maxConcurrentTasks.value) return
  maxConcurrentTasks.value = clamped
  try {
    window.localStorage.setItem(CONCURRENCY_STORAGE_KEY, String(clamped))
  } catch {
    // storage unavailable — keep the in-memory value
  }
  // Raising the limit should immediately start more queued tasks.
  runScheduler()
}

// Task-queue dropdown + open task detail
const showTaskDropdown = ref(false)
const activeTaskId = ref<string | null>(null)

// Library items are immutable display data replaced wholesale on each load, so a
// shallowRef avoids Vue deep-converting thousands of objects into reactive proxies.
const libraryEntries = shallowRef<ImageLibraryItem[]>([])
const libraryLoading = ref(false)
const assetBrowserPosition = shallowRef<AssetBrowserPosition>()
const folders = ref<ImageLibraryFolderCard[]>([])
let libraryMutationVersion = 0

const fileInput = ref<HTMLInputElement | null>(null)

// Prompt optimization dialog state
const showOptimizeDialog = ref(false)
const optimizeIsNegative = ref(false)
const optimizeDialogRef = ref<InstanceType<typeof PromptOptimizeDialog> | null>(null)

const modelOptions = computed(() => buildModelOptions(providersConfig.value, mode.value))
const currentRatio = computed(() => RATIO_PRESETS.find(r => r.label === aspectRatio.value) ?? RATIO_PRESETS[0])

const textModelOptions = computed(() => buildTextModelOptions(providersConfig.value))
const defaultTextModelValue = computed(() => textModelOptions.value[0]?.value ?? '')

const dismissedTasksKey = 'worldbase.creative-canvas.dismissed-tasks.v1'
const dismissedTasks = ref(readDismissedTasks())
const folderNames = computed(() => folders.value.map(f => f.name))
const activeTaskDetail = computed(() => tasks.value.find(t => t.id === activeTaskId.value) ?? null)

const QUALITY_OPTIONS: ImageStudioImageQuality[] = ['high', 'auto', 'medium', 'low']
const OUTPUT_FORMAT_OPTIONS: ImageStudioOutputFormat[] = ['png', 'webp', 'jpeg']

function entryToLibraryItem (entry: ImageLibraryEntry): ImageLibraryItem {
  const imageUrl = (variant: 'thumb' | 'full') => `studio-img://i/${encodeURIComponent(entry.id)}/${variant}`
  return {
    id: entry.id,
    autoRepair: entry.autoRepair,
    createdAt: entry.createdAt,
    mode: entry.mode,
    providerId: entry.providerId,
    model: entry.model,
    prompt: entry.prompt,
    negativePrompt: entry.negativePrompt,
    aspectRatio: entry.aspectRatio,
    size: entry.size,
    quality: entry.quality,
    outputFormat: entry.outputFormat,
    folder: entry.folder,
    tags: entry.tags,
    width: entry.width,
    height: entry.height,
    thumbUrl: entry.thumbUrl || imageUrl('thumb'),
    fullUrl: entry.fullUrl || imageUrl('full')
  }
}

function prependLibraryEntries (entries: ImageLibraryEntry[]) {
  const nextItems = entries
    .map(entryToLibraryItem)
    .filter((item): item is ImageLibraryItem => Boolean(item))
  if (nextItems.length === 0) return

  libraryMutationVersion += 1
  const incoming = new Set(nextItems.map(item => item.id))
  libraryEntries.value = [
    ...nextItems,
    ...libraryEntries.value.filter(item => !incoming.has(item.id))
  ]
}

const finalSize = computed<string | null>(() => {
  if (sizeMode.value === 'custom') {
    return normalizeCustomSize(customWidth.value, customHeight.value)
  }
  return selectedSize.value || null
})

const needsInput = computed(() => mode.value === 'edit')

const canGenerate = computed(() => {
  if (!selectedValue.value) return false
  if (!prompt.value.trim()) return false
  if (!finalSize.value) return false
  if (needsInput.value && inputImages.value.length === 0) return false
  if (imageTarget.value && !canvasWorkbench.value?.canSubmitImage(imageTarget.value)) return false
  return true
})

function ensureValidSelection () {
  if (!modelOptions.value.some(option => option.value === selectedValue.value)) {
    selectedValue.value = modelOptions.value[0]?.value ?? ''
  }
}

watch(modelOptions, ensureValidSelection, { flush: 'sync' })

watch(aspectRatio, () => {
  if (!currentRatio.value.sizes.includes(selectedSize.value)) {
    selectedSize.value = currentRatio.value.defaultSize
  }
})

let providerRevision = 0
async function loadProviders () {
  if (!api.getProviders) return
  const revision = ++providerRevision
  try {
    const config = await api.getProviders()
    if (revision === providerRevision) providersConfig.value = config
  } catch {
    // ignore — empty model list will show the empty state
  }
}

async function loadLibrary () {
  if (!api.queryImageLibrary) return
  const mutationVersion = libraryMutationVersion
  libraryLoading.value = true
  try {
    // Fetch all library metadata (lightweight: no base64). Images themselves
    // stream from disk via the studio-img:// protocol only when rendered.
    const collected: ImageLibraryItem[] = []
    let offset = 0
    for (;;) {
      const page = await api.queryImageLibrary({ folder: '*', limit: 200, offset })
      collected.push(...page.items)
      if (page.nextOffset === null) break
      offset = page.nextOffset
    }
    if (mutationVersion === libraryMutationVersion) {
      libraryEntries.value = collected
    } else {
      const queried = new Set(collected.map(item => item.id))
      const generatedWhileLoading = libraryEntries.value.filter(item => !queried.has(item.id))
      libraryEntries.value = [...generatedWhileLoading, ...collected]
    }
  } catch {
    // ignore
  } finally {
    libraryLoading.value = false
  }
}

async function loadFolders () {
  if (!api.listImageLibraryFolders) return
  try {
    folders.value = await api.listImageLibraryFolders()
  } catch {
    // ignore
  }
}

/* ---- Task queue ---- */

function findNextQueuedTask (): ImageStudioTask | null {
  // Schedule oldest-first (FIFO) even though the list renders newest-first.
  for (let i = tasks.value.length - 1; i >= 0; i--) {
    if (tasks.value[i].status === 'queued') return tasks.value[i]
  }
  return null
}

function runScheduler () {
  let running = tasks.value.filter(t => t.status === 'running').length
  while (running < maxConcurrentTasks.value) {
    const next = findNextQueuedTask()
    if (!next) break
    running += 1
    void executeTask(next)
  }
}

async function executeTask (task: ImageStudioTask) {
  task.status = 'running'
  try {
    // task.request is a Vue reactive proxy (it lives inside the reactive tasks array);
    // proxies can't be structured-cloned across IPC, so send a plain deep copy.
    const payload = JSON.parse(JSON.stringify(task.request)) as ImageStudioGenerateRequest
    const response = await api.generateStudioImage!(payload)
    if (response.ok) {
      applyImageCorrections(task.request, payload, response.entries[0])
      task.status = 'success'
      task.entries = response.entries
      prependLibraryEntries(response.entries)
      await Promise.all([loadLibrary(), loadFolders()])
      prependLibraryEntries(response.entries)
    } else {
      task.status = 'error'
      task.error = response.error
    }
  } catch (error) {
    task.status = 'error'
    task.error = error instanceof Error ? error.message : t('studioUi.imageGenerationFailed')
  } finally {
    // Both success and error change what should be persisted: success drops the
    // task from the checkpoint (its images already landed in the library), error
    // adds the failure reason so it survives a restart.
    void persistTasks()
    runScheduler()
  }
}

function enqueueTask (req: ImageStudioGenerateRequest, opts?: { createdByAgent?: boolean; canvas?: ImageTarget }) {
  if (!api.generateStudioImage) {
    errorMsg.value = t('studioUi.imageGenerationUnsupported')
    return
  }
  errorMsg.value = ''
  const projectFolder = opts?.canvas ? canvasWorkbench.value?.getProjectFolder(opts.canvas.projectId) : undefined
  const request = { ...req, folder: req.folder || projectFolder || undefined }
  const task: ImageStudioTask = {
    id: crypto.randomUUID(),
    status: 'queued',
    createdAt: Date.now(),
    request,
    label: request.prompt,
    createdByAgent: opts?.createdByAgent || undefined,
    inputPreview: request.mode === 'edit' ? request.inputImages?.[0] : undefined,
    entries: []
  }
  // Newest task on top of the queue panel.
  tasks.value = [task, ...tasks.value]
  if (opts?.canvas) canvasWorkbench.value?.trackImage(opts.canvas, task)
  void persistTasks()
  runScheduler()
}

/**
 * Pull any image tasks the AI agent handed to the studio and add them to the queue.
 * Idempotent across callers: the main process clears its buffer atomically on drain,
 * so invoking this from both the activation hook and the live "tasks added" event
 * never double-enqueues.
 */
async function drainAgentTasks () {
  if (!api.drainPendingStudioImageTasks) return
  try {
    const pending = await api.drainPendingStudioImageTasks()
    for (const req of pending) {
      enqueueTask(req, { createdByAgent: true })
    }
  } catch {
    // ignore — tasks stay buffered in main for the next drain
  }
}

function removeTask (id: string) {
  const task = tasks.value.find(item => item.id === id)
  if (!task || task.status === 'running') return
  rememberDismissals(['image:' + id])
  tasks.value = tasks.value.filter(item => item.id !== id)
  if (activeTaskId.value === id) closeTaskDetail()
  void persistTasks()
}

function retryTask (id: string, repair = false) {
  const task = tasks.value.find(t => t.id === id)
  if (!task || task.status !== 'error') return
  if (repair) {
    const patch = imageRepair(task.request, task.error)
    if (!patch) return
    task.request = { ...task.request, ...patch }
  }
  task.status = 'queued'
  task.error = undefined
  task.entries = []
  void persistTasks()
  runScheduler()
}

// The media services keep jobs for the library and node retries. Only dismiss
// their queue entries. Record image removals before the async checkpoint too,
// so an interrupted save cannot restore (or run) a removed task on startup.
function readDismissedTasks (): Set<string> {
  try {
    const keys: unknown = JSON.parse(window.localStorage.getItem(dismissedTasksKey) ?? '[]')
    if (Array.isArray(keys)) return new Set(keys.filter(key => typeof key === 'string' && /^(image|video|audio):.+/.test(key)))
  } catch { /* keep the queue usable if storage is unavailable */ }
  return new Set()
}

function isTaskDismissed (kind: 'image' | StudioMediaTask['kind'], id: string) {
  return dismissedTasks.value.has(kind + ':' + id)
}

function rememberDismissals (keys: string[]) {
  if (!keys.length) return
  for (const key of readDismissedTasks()) dismissedTasks.value.add(key)
  for (const key of keys) dismissedTasks.value.add(key)
  try {
    window.localStorage.setItem(dismissedTasksKey, JSON.stringify([...dismissedTasks.value]))
  } catch { /* keep dismissals for this session */ }
}

function syncDismissals (event: StorageEvent) {
  if (event.key !== dismissedTasksKey) return
  for (const key of readDismissedTasks()) dismissedTasks.value.add(key)
  tasks.value = tasks.value.filter(task => task.status === 'running' || !isTaskDismissed('image', task.id))
}

function mediaTaskKey (task: StudioMediaTask) {
  return `${task.kind}:${task.id}`
}

function visibleMediaTasks (mediaTasks: StudioMediaTask[]) {
  return mediaTasks.filter(task => !isTaskDismissed(task.kind, task.id))
}

function dismissMediaTask (task: StudioMediaTask) {
  if (task.status === 'success' || task.status === 'error') rememberDismissals([mediaTaskKey(task)])
}

function clearFinishedQueue (mediaTasks: StudioMediaTask[]) {
  rememberDismissals([
    ...tasks.value.filter(task => task.status === 'success').map(task => 'image:' + task.id),
    ...mediaTasks.filter(task => task.status === 'success').map(mediaTaskKey),
  ])
  tasks.value = tasks.value.filter(task => task.status !== 'success')
  void persistTasks()
}

const pendingRetries = ref(new Set<string>())
const failures = computed(() => {
  const index = new Map<string, FailedGeneration>()
  for (const task of tasks.value) {
    if (task.status === 'error') index.set('image:' + task.id, { kind: 'image', id: task.id, status: task.status, error: task.error, request: task.request })
  }
  for (const task of visibleMediaTasks(canvasWorkbench.value?.mediaTasks ?? [])) {
    if (task.status === 'error') index.set(mediaTaskKey(task), task)
  }
  return index
})

function lookupFailure (kind: RecoveryKind, id: string) {
  return failures.value.get(kind + ':' + id)
}

async function retryFailure (item: FailedGeneration, repair: boolean) {
  const current = lookupFailure(item.kind, item.id)
  if (!current || current.error !== item.error) return
  if (current.kind === 'image') return retryTask(current.id, repair)
  const key = mediaTaskKey(current)
  const workbench = canvasWorkbench.value
  if (!workbench || pendingRetries.value.has(key) || (repair && !current.repair)) return
  pendingRetries.value.add(key)
  try {
    if (current.kind === 'audio') {
      if (current.canRetry) await workbench.retryAudioTask(current.id, repair)
    } else {
      await workbench.retryVideoTask(current.id, repair)
      // Video retries have new IDs. Speech retries update the original row.
      dismissMediaTask(current)
    }
  } finally {
    pendingRetries.value.delete(key)
  }
}

provide(recoveryKey, {
  lookup: lookupFailure,
  pending: (kind, id) => pendingRetries.value.has(kind + ':' + id),
  retry: retryFailure,
  languageModel: () => canvasWorkbench.value?.languageModel,
  openSettings (providerId) {
    showTaskDropdown.value = false
    closeTaskDetail()
    emit('model-settings', providerId)
  },
})

function retryFailedQueue () {
  for (const item of failures.value.values()) {
    if (batchRetryable(item)) void retryFailure(item, false).catch(() => undefined)
  }
}

/**
 * Persist the queue so failed/queued tasks survive an app restart. Only those two
 * states are worth saving — `success` results already live in the image library,
 * and `running` is transient. Fire-and-forget: a missed checkpoint just means the
 * in-memory queue is the source of truth until the next state change.
 */
let persistInFlight = false
let persistPending = false
async function persistTasks (): Promise<void> {
  if (!api.saveStudioImageTasks) return
  // Coalesce concurrent calls: if a save is already in flight, flag a follow-up
  // and let the in-flight one re-check when it finishes. This avoids N parallel
  // IPC writes when several tasks transition in the same tick.
  if (persistInFlight || !tasksLoaded.value) {
    persistPending = true
    return
  }
  persistInFlight = true
  try {
    do {
      persistPending = false
      const snapshot = tasks.value
        .filter(t => (t.status === 'queued' || t.status === 'error') && !isTaskDismissed('image', t.id))
        .map(task => {
          // Electron cannot clone nested Vue proxies. Copy arrays without
          // serializing large base64 images through a temporary JSON string.
          const request = { ...task.request }
          if (request.tags) request.tags = [...request.tags]
          if (request.inputImages) request.inputImages = [...request.inputImages]
          return { ...task, request, entries: [] }
        })
      try {
        await api.saveStudioImageTasks(snapshot)
      } catch { /* still flush any changes made while this save was pending */ }
    } while (persistPending)
  } finally {
    persistInFlight = false
  }
}

/** Reload any failed/queued tasks left over from a previous session. */
async function loadPersistedTasks () {
  if (!api.loadStudioImageTasks) return
  try {
    const persisted = await api.loadStudioImageTasks()
    if (!persisted.length) return
    // Drop any whose id already matches a task we already have (e.g. an
    // agent-queued task drained before this resolved) to avoid duplicates.
    const existing = new Set(tasks.value.map(t => t.id))
    const remaining = persisted.filter(t => !isTaskDismissed('image', t.id))
    if (remaining.length !== persisted.length) persistPending = true
    const fresh = remaining.filter(t => !existing.has(t.id))
    if (!fresh.length) return
    // tasks render newest-first; persisted tasks are oldest-first, so prepend in
    // reverse so the oldest ends up at the bottom of the visible list.
    tasks.value = [...fresh.reverse(), ...tasks.value]
    runScheduler()
  } catch {
    // Non-fatal — start with an empty queue.
  }
}

function buildRequestFromForm (): ImageStudioGenerateRequest | null {
  const option = modelOptions.value.find(item => item.value === selectedValue.value)
  if (!option || !finalSize.value) return null
  const { providerId, model } = option

  return {
    providerId,
    model,
    mode: mode.value,
    prompt: prompt.value.trim(),
    negativePrompt: mode.value === 'generate' && negativePrompt.value.trim() ? negativePrompt.value.trim() : undefined,
    aspectRatio: sizeMode.value === 'preset' ? aspectRatio.value : undefined,
    size: finalSize.value,
    quality: quality.value,
    outputFormat: outputFormat.value,
    n: count.value,
    inputImages: mode.value === 'edit' ? [...inputImages.value] : undefined
  }
}

async function onGenerate () {
  if (!canGenerate.value) return
  const req = buildRequestFromForm()
  if (!req) return
  enqueueTask(req, { canvas: imageTarget.value ?? undefined })
  if (!errorMsg.value) showImageSettings.value = false
}

function openCanvasImageSettings (target: ImageTarget, node: CanvasNode, inputs: string[]) {
  imageTarget.value = target
  mode.value = inputs.length ? 'edit' : 'generate'
  prompt.value = node.prompt ?? ''
  negativePrompt.value = ''
  inputImages.value = [...inputs]
  count.value = 1
  errorMsg.value = ''
  const savedModel = `${node.providerId}::${node.model}`
  if (modelOptions.value.some(option => option.value === savedModel)) selectedValue.value = savedModel
  ensureValidSelection()
  // The canvas links to the library asset by ID. Read its effective settings
  // when opening the node, never into a form the user is already editing.
  const saved = node.assetId && libraryEntries.value.find(item => item.id === node.assetId)
  if (saved && saved.autoRepair?.length && selectedValue.value === savedModel &&
      saved.providerId === node.providerId && saved.model === node.model) {
    if (saved.autoRepair.includes('size')) loadImageSize(saved)
    const options = imageFormOptions(saved)
    if (saved.autoRepair.includes('quality')) quality.value = options.quality
    if (saved.autoRepair.includes('output_format')) outputFormat.value = options.outputFormat
  }
  showImageSettings.value = true
}

function triggerFilePicker () {
  fileInput.value?.click()
}

async function onFilesSelected (event: Event) {
  const target = event.target as HTMLInputElement
  const files = Array.from(target.files ?? [])
  for (const file of files) {
    if (inputImages.value.length >= MAX_INPUT_IMAGES) break
    if (!file.type.startsWith('image/')) continue
    try {
      inputImages.value = [...inputImages.value, await fileToDataUrl(file, t('studioUi.readFileFailed'))]
      mode.value = 'edit'
    } catch {
      // skip unreadable file
    }
  }
  target.value = ''
}

function removeInput (index: number) {
  inputImages.value = inputImages.value.filter((_, i) => i !== index)
  if (!inputImages.value.length) mode.value = 'generate'
}

function clampCount () {
  if (!Number.isFinite(count.value)) count.value = 1
  count.value = Math.min(MAX_COUNT, Math.max(1, Math.round(count.value)))
}

function clampCustomDimensions () {
  const clamp = (value: number) => {
    const rounded = Math.round((Number.isFinite(value) ? value : MIN_DIMENSION) / 16) * 16
    return Math.min(MAX_DIMENSION, Math.max(MIN_DIMENSION, rounded))
  }
  customWidth.value = clamp(customWidth.value)
  customHeight.value = clamp(customHeight.value)
}

/* ---- Library actions ---- */

/**
 * Resolve full image bytes. Task entries already carry the data URL (just
 * generated); library items are metadata-only, so fetch bytes on demand.
 */
async function resolveImageData (source: ImageLibraryItem | ImageLibraryEntry): Promise<ImageLibraryData | null> {
  if ('dataUrl' in source && source.dataUrl) {
    return { dataUrl: source.dataUrl, sourceDataUrls: 'sourceDataUrls' in source ? source.sourceDataUrls : undefined }
  }
  if (!api.getImageLibraryData) return null
  return api.getImageLibraryData(source.id)
}

async function handleRegenerate (item: ImageLibraryItem) {
  await handleLoadParams(item)
}

async function handleLoadParams (item: ImageLibraryItem) {
  imageTarget.value = null
  showImageSettings.value = true
  mode.value = item.mode
  inputImages.value = []
  // selection set after mode so the mode watcher keeps a valid value
  const candidate = `${item.providerId}::${item.model}`
  selectedValue.value = modelOptions.value.some(o => o.value === candidate)
    ? candidate
    : (modelOptions.value[0]?.value ?? '')

  prompt.value = item.prompt
  negativePrompt.value = item.negativePrompt ?? ''

  loadImageSize(item)
  const options = imageFormOptions(item)
  quality.value = options.quality
  outputFormat.value = options.outputFormat
  count.value = 1

  if (item.mode === 'edit') {
    const data = await api.getImageLibraryData?.(item.id)
    if (data?.sourceDataUrls?.length) {
      inputImages.value = [...data.sourceDataUrls].slice(0, MAX_INPUT_IMAGES)
    }
  }
}

function loadImageSize (item: ImageLibraryItem) {
  const matchedRatio = item.aspectRatio && RATIO_PRESETS.some(r => r.label === item.aspectRatio)
  if (matchedRatio && item.aspectRatio) {
    aspectRatio.value = item.aspectRatio
  }

  const ratioForSize = RATIO_PRESETS.find(r => r.label === aspectRatio.value) ?? RATIO_PRESETS[0]
  if (ratioForSize.sizes.includes(item.size)) {
    sizeMode.value = 'preset'
    selectedSize.value = item.size
  } else {
    const [w, h] = item.size.split('x').map(Number)
    if (Number.isFinite(w) && Number.isFinite(h)) {
      sizeMode.value = 'custom'
      customWidth.value = w
      customHeight.value = h
    }
  }
}

async function handleUseAsInput (source: ImageLibraryItem | ImageLibraryEntry) {
  const node = canvasWorkbench.value?.addMaterial(source)
  if (node) await canvasWorkbench.value?.openImage(node.id, true)
}

async function handleSaveToFile (source: ImageLibraryItem | ImageLibraryEntry) {
  if (!api.saveImageToFile) return
  const data = await resolveImageData(source)
  if (!data?.dataUrl) return
  const stamp = source.createdAt.replace(/[:.]/g, '-')
  await api.saveImageToFile(data.dataUrl, `worldbase-${stamp}`)
}

async function handleDelete (ids: string[]) {
  if (!api.deleteImageLibrary || ids.length === 0) return
  await api.deleteImageLibrary(ids)
  // Drop any deleted entries that are still shown inside completed task results.
  const removed = new Set(ids)
  for (const task of tasks.value) {
    if (task.entries.length) {
      task.entries = task.entries.filter(entry => !removed.has(entry.id))
    }
  }
  await loadLibrary()
}

/** Batch-download the selected library images into one user-picked folder. */
async function handleDownloadSelected (ids: string[]) {
  if (!api.exportSelectedLibraryImages || ids.length === 0) return
  const result = await api.exportSelectedLibraryImages(ids)
  if (result?.error) {
    errorMsg.value = result.error
  }
}

/* ---- Folder & Tag actions ---- */

async function handleUpdateFolder (ids: string[], folder: string | undefined) {
  if (!api.setImageLibraryFolder) return
  await api.setImageLibraryFolder(ids, folder)
  await loadLibrary()
  await loadFolders()
}

async function handleUpdateTags (id: string, tags: string[]) {
  if (!api.setImageLibraryTags) return
  await api.setImageLibraryTags(id, tags)
  await loadLibrary()
}

async function handleCreateFolder (name: string) {
  if (!api.createImageLibraryFolder) return
  folders.value = await api.createImageLibraryFolder(name)
}

async function handleExportFolder (name: string) {
  if (!api.exportImageLibraryFolder) return
  const result = await api.exportImageLibraryFolder(name)
  if (result?.error) {
    errorMsg.value = result.error
  }
}

async function handleRenameFolder (oldName: string, newName: string) {
  if (!api.renameImageLibraryFolder) return
  await api.renameImageLibraryFolder(oldName, newName)
  await loadLibrary()
  await loadFolders()
}

async function handleDeleteFolder (name: string) {
  if (!api.deleteImageLibraryFolder) return
  await api.deleteImageLibraryFolder(name)
  await loadLibrary()
  await loadFolders()
}

async function handleLibraryRefresh () {
  await loadLibrary()
  await loadFolders()
}

/* ---- Task dropdown & detail ---- */

function openTaskDetail (task: ImageStudioTask) {
  activeTaskId.value = task.id
  showTaskDropdown.value = false
}

function sendQueueResult (result: ImageLibraryEntry | StudioMediaTask) {
  showTaskDropdown.value = false
  closeTaskDetail()
  canvasWorkbench.value?.useQueueResult(result)
}

function closeTaskDetail () {
  activeTaskId.value = null
}

/* ---- Prompt optimization ---- */

function openOptimizeDialog (isNegative: boolean) {
  optimizeIsNegative.value = isNegative
  showOptimizeDialog.value = true
  nextTick(() => {
    optimizeDialogRef.value?.onOpen()
  })
}

function applyOptimizedPrompt (optimized: string) {
  if (optimizeIsNegative.value) {
    negativePrompt.value = optimized
  } else {
    prompt.value = optimized
  }
}

// This component is cached by <KeepAlive> in App.vue, so its in-memory state — the
// task queue, in-flight generations, and the form — survives switching to a chat or
// another view and is only discarded when the app closes. onActivated fires on the
// initial mount *and* every time the studio is reopened, so external data (providers,
// library, folders) stays fresh while the cached task queue is preserved.
function refreshStudio () {
  void loadProviders()
  void loadLibrary()
  void loadFolders()
  void drainAgentTasks()
}

let activatedOnce = false
onActivated(() => {
  pageActive.value = true
  if (activatedOnce) refreshStudio()
  activatedOnce = true
})

onDeactivated(() => {
  pageActive.value = false
  showTaskDropdown.value = false
})

let unsubscribeAgentTasks: (() => void) | null = null
let unsubscribeProviders: (() => void) | undefined
let unsubscribeImageLibraryChanged: (() => void) | null = null

onMounted(() => {
  window.addEventListener('storage', syncDismissals)
  unsubscribeProviders = api.onProvidersChanged?.(config => {
    // Ignore an older getProviders response that is still in flight.
    providerRevision++
    providersConfig.value = config
  })
  refreshStudio()
  // Live drain when the agent queues tasks while the studio is already open.
  unsubscribeAgentTasks = api.onStudioImageTasksAdded?.(() => { void drainAgentTasks() }) ?? null
  unsubscribeImageLibraryChanged = api.onImageLibraryChanged?.(() => { void handleLibraryRefresh() }) ?? null
  // Restore any failed/queued tasks left over from the last session so the user
  // can retry or dismiss them.
  void loadPersistedTasks().finally(() => {
    tasksLoaded.value = true
    if (persistPending) void persistTasks()
  })
})

onUnmounted(() => {
  window.removeEventListener('storage', syncDismissals)
  providerRevision++
  unsubscribeProviders?.()
  unsubscribeAgentTasks?.()
  unsubscribeAgentTasks = null
  unsubscribeImageLibraryChanged?.()
  unsubscribeImageLibraryChanged = null
})
</script>

<template>
  <div class="studio">
    <CreativeCanvasWorkbench ref="canvasWorkbench" :providers="providersConfig" :tasks="tasks" :tasks-loaded="tasksLoaded" :image-settings-open="showImageSettings" :queue-open="showTaskDropdown" :workspace-root="props.workspaceRoot"
      :is-task-dismissed="isTaskDismissed"
      @active-project="emit('active-project', $event)" @remove-project="emit('remove-project', $event)"
      @image-settings="openCanvasImageSettings" @retry-image="retryTask" @close-image-settings="showImageSettings = false"
      @queue-image="(target, request) => enqueueTask(request, { canvas: target, createdByAgent: true })" @queue-quick-image="enqueueTask($event)">
      <template #workspace-tools><slot name="workspace-tools" /></template>
      <template #workspace><slot name="workspace" /></template>
      <template #queue="{ mediaTasks }">
        <StudioTaskQueue
          v-model:open="showTaskDropdown"
          :tasks="tasks"
          :media-tasks="visibleMediaTasks(mediaTasks)"
          :action-label="canvasWorkbench?.queueActionLabel"
          @send="sendQueueResult"
          @open="openTaskDetail"
          @remove="removeTask"
          @dismiss-media="dismissMediaTask"
          @retry-all-failed="retryFailedQueue"
          @clear-finished="clearFinishedQueue(mediaTasks)"
        >
          <template #settings>
            <UiNumberStepper class="task-concurrency-stepper" :model-value="maxConcurrentTasks" :min="MIN_CONCURRENT_TASKS" :max="MAX_CONCURRENT_TASKS_LIMIT"
              :label="$t('studioUi.concurrencyTitle')" :decrease-label="$t('studioUi.decreaseConcurrency')" :increase-label="$t('studioUi.increaseConcurrency')" @update:model-value="setConcurrency" />
          </template>
        </StudioTaskQueue>
      </template>
      <template #materials="{ assets, picker, referencePicker, collect, revealCollection, collectionStatus, importAssets, useAsset, useImage, previewAsset, loadImage, removeAsset, sendImages, quick, quickReference, close }">
        <ImageLibraryPanel
          class="studio-library"
          :entries="libraryEntries"
          :loading="libraryLoading"
          :folder-names="folderNames"
          :media="assets"
          :picker="picker"
          :initial-position="picker ? undefined : assetBrowserPosition"
          @remember-position="assetBrowserPosition = $event"
          :reference-picker="referencePicker"
          @close="close"
          :can-collect="Boolean(collect)" :reveal-collection="revealCollection" :collection-status="collectionStatus" @collect="collect"
          @import-media="importAssets"
          @use-media="useAsset"
          @send-images="sendImages"
          @quick-reference="quickReference"
          @quick="quick"
          @preview-media="previewAsset"
          @remove-media="removeAsset"
          @refresh="handleLibraryRefresh"
          @delete="handleDelete"
          @download="handleDownloadSelected"
          @regenerate="loadImage ? loadImage($event) : handleRegenerate($event)"
          @load="loadImage ? loadImage($event) : handleLoadParams($event)"
          @use-as-input="handleUseAsInput"
          @add-to-canvas="useImage ? useImage($event) : canvasWorkbench?.addMaterial($event)"
          @save-to-file="handleSaveToFile"
          @update-folder="handleUpdateFolder"
          @update-tags="handleUpdateTags"
          @create-folder="handleCreateFolder"
          @export-folder="handleExportFolder"
          @rename-folder="handleRenameFolder"
          @delete-folder="handleDeleteFolder"
        />
      </template>
      <template #image-settings>
        <section class="studio-image-settings" :aria-label="$t('studioUi.workbenchTitle')">
          <header class="studio-image-settings-head">
            <label v-if="modelOptions.length" class="param-label" for="studio-image-model">{{ $t('studioUi.model') }}</label>
            <span v-else class="param-label">{{ $t('studioUi.model') }}</span>
            <UiButton v-if="mode === 'generate'" variant="ghost" size="icon-xs" type="button" class="studio-add-reference"
              :aria-label="$t('studioUi.inputImages')" :title="$t('studioUi.inputImages')" @click="triggerFilePicker"><UiIcon name="image" /></UiButton>
            <UiButton variant="ghost" size="icon-xs" type="button" class="studio-image-settings-close" :aria-label="$t('common.close')" @click="showImageSettings = false"><UiIcon name="x" /></UiButton>
          </header>
          <UiInput as-child><input ref="fileInput" type="file" accept="image/*" multiple hidden @change="onFilesSelected" /></UiInput>
          <div v-if="modelOptions.length === 0" class="param-empty">
            <p>{{ $t('studioUi.noImageModels', { mode: mode === 'edit' ? $t('studioUi.imageEdit') : $t('studioUi.imageGeneration') }) }}</p>
            <span>{{ $t('studioUi.noImageModelsHint') }}</span>
          </div>

        <template v-else>
            <UiNativeSelect as-child><select id="studio-image-model" v-model="selectedValue" class="param-input">
              <option v-for="option in modelOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select></UiNativeSelect>

          <div class="param-field">
            <div class="param-field-head">
              <label class="param-label" for="studio-prompt">{{ $t('studioUi.prompt') }}</label>
              <UiButton variant="secondary" size="xs"
                v-if="textModelOptions.length > 0"
                class="optimize-btn"
                type="button"
                :disabled="!prompt.trim()"
                @click="openOptimizeDialog(false)"
              ><UiIcon name="sparkles" /> {{ $t('studioUi.aiOptimize') }}</UiButton>
            </div>
            <UiTextarea as-child><textarea id="studio-prompt" v-model="prompt" class="param-textarea" rows="3" :placeholder="$t('studioUi.promptPlaceholder')"></textarea></UiTextarea>
          </div>

          <div v-if="mode === 'generate'" class="param-field">
            <div class="param-field-head">
              <label class="param-label" for="studio-negative-prompt">{{ $t('studioUi.negativePrompt') }} <span class="param-hint">{{ $t('studioUi.partialProviderSupport') }}</span></label>
              <UiButton variant="secondary" size="xs"
                v-if="textModelOptions.length > 0"
                class="optimize-btn"
                type="button"
                :disabled="!negativePrompt.trim()"
                @click="openOptimizeDialog(true)"
              ><UiIcon name="sparkles" /> {{ $t('studioUi.aiOptimize') }}</UiButton>
            </div>
            <UiTextarea as-child><textarea id="studio-negative-prompt" v-model="negativePrompt" class="param-textarea" rows="2" :placeholder="$t('studioUi.negativePromptPlaceholder')"></textarea></UiTextarea>
          </div>
        </template>

          <div v-if="mode === 'edit'" class="param-field">
            <span class="param-label">{{ $t('studioUi.inputImages') }} <span class="param-hint">{{ $t('studioUi.maxImagesHint', { count: MAX_INPUT_IMAGES }) }}</span></span>
            <div class="input-images">
              <div v-for="(img, index) in inputImages" :key="index" class="input-thumb">
                <img :src="img" alt="" />
                <UiButton variant="ghost" size="row" type="button" class="input-thumb-remove" @click="removeInput(index)">✕</UiButton>
              </div>
              <UiButton variant="secondary" size="icon-sm"
                v-if="inputImages.length < MAX_INPUT_IMAGES"
                type="button"
                class="input-add"
                :aria-label="$t('studioUi.inputImages')"
                @click="triggerFilePicker"
              >＋</UiButton>
            </div>
          </div>

        <template v-if="modelOptions.length">
          <div class="param-field" role="group" aria-labelledby="studio-aspect-ratio">
            <span id="studio-aspect-ratio" class="param-label">{{ $t('studioUi.aspectRatio') }}</span>
            <div class="ratio-grid">
              <UiButton variant="ghost" size="xs"
                v-for="ratio in RATIO_PRESETS"
                :key="ratio.label"
                type="button"
                class="ratio-chip"
                :aria-pressed="aspectRatio === ratio.label"
                @click="aspectRatio = ratio.label"
              >{{ ratio.label }}</UiButton>
            </div>
          </div>

          <div class="param-row size-count-row">
            <label class="param-field">
              <span class="param-label">{{ $t('studioUi.size') }}</span>
              <div class="size-row">
                <UiNativeSelect as-child><select v-model="sizeMode" class="param-input size-mode">
                  <option value="preset">{{ $t('studioUi.preset') }}</option>
                  <option value="custom">{{ $t('studioUi.custom') }}</option>
                </select></UiNativeSelect>
                <UiNativeSelect as-child v-if="sizeMode === 'preset'"><select  v-model="selectedSize" class="param-input">
                  <option v-for="preset in currentRatio.sizePresets" :key="preset.value" :value="preset.value">{{ preset.label }} · {{ preset.value }}</option>
                </select></UiNativeSelect>
                <div v-else class="custom-size">
                  <UiInput as-child><input v-model.number="customWidth" type="number" class="param-input" :min="MIN_DIMENSION" :max="MAX_DIMENSION" @change="clampCustomDimensions" /></UiInput>
                  <span class="custom-x">×</span>
                  <UiInput as-child><input v-model.number="customHeight" type="number" class="param-input" :min="MIN_DIMENSION" :max="MAX_DIMENSION" @change="clampCustomDimensions" /></UiInput>
                </div>
              </div>
              <span v-if="sizeMode === 'custom' && !finalSize" class="param-error">{{ $t('studioUi.sizeRangeError', { min: MIN_DIMENSION, max: MAX_DIMENSION }) }}</span>
            </label>

            <label class="param-field">
              <span class="param-label">{{ $t('studioUi.count') }}</span>
              <UiInput as-child><input v-model.number="count" type="number" class="param-input count-input" min="1" :max="MAX_COUNT" @change="clampCount" /></UiInput>
            </label>
          </div>

          <div class="param-row quality-format-row">
            <label class="param-field">
              <span class="param-label">{{ $t('studioUi.quality') }}</span>
              <UiNativeSelect as-child><select v-model="quality" class="param-input">
                <option :value="undefined">{{ providerDefault }}</option>
                <option v-for="option in QUALITY_OPTIONS" :key="option" :value="option">{{ $t(`studioUi.quality_${option}`) }}</option>
              </select></UiNativeSelect>
            </label>

            <label class="param-field">
              <span class="param-label">{{ $t('studioUi.outputFormat') }}</span>
              <UiNativeSelect as-child><select v-model="outputFormat" class="param-input">
                <option :value="undefined">{{ providerDefault }}</option>
                <option v-for="option in OUTPUT_FORMAT_OPTIONS" :key="option" :value="option">{{ option.toUpperCase() }}</option>
              </select></UiNativeSelect>
            </label>
          </div>

          <UiButton variant="default" size="sm" class="generate-btn" type="button" :disabled="!canGenerate" @click="onGenerate">
            ＋ {{ $t('studioUi.addToQueue', { mode: mode === 'edit' ? $t('studioUi.editModeParenthetical') : $t('studioUi.generateModeParenthetical') }) }}
          </UiButton>

          <p v-if="errorMsg" class="param-error param-error-box">{{ errorMsg }}</p>
          </template>
        </section>
      </template>
    </CreativeCanvasWorkbench>

    <!-- Task detail modal -->
    <StudioTaskDetail
      :task="activeTaskDetail"
      :can-use-as-input="canvasWorkbench?.canEditTaskImage ?? false"
      :action-label="canvasWorkbench?.queueActionLabel"
      @send="sendQueueResult"
      @close="closeTaskDetail"
      @save-to-file="handleSaveToFile"
      @use-as-input="(entry) => { handleUseAsInput(entry); closeTaskDetail() }"
    />

    <!-- Prompt Optimization Dialog -->
    <PromptOptimizeDialog
      ref="optimizeDialogRef"
      :visible="showOptimizeDialog"
      :original-prompt="optimizeIsNegative ? negativePrompt : prompt"
      :is-negative="optimizeIsNegative"
      :model-options="textModelOptions"
      :default-model-value="defaultTextModelValue"
      @close="showOptimizeDialog = false"
      @apply="applyOptimizedPrompt"
    />
  </div>
</template>

<style scoped>
@reference './studio-theme.css';

.studio {
  --app-main-surface: var(--ui-content-surface);
  --ui-surface: var(--ui-content-surface);
  --app-panel: var(--ui-content-surface);
  --app-panel-strong: var(--ui-content-surface);
  display: flex;
  flex-direction: column;
  height: 100%;
  @apply [background:var(--app-main-surface)] text-foreground;
}

.studio-image-settings-head { display: flex; align-items: center; gap: 4px; margin-block-end: -4px; }
.studio-image-settings-head .param-label { margin-inline-end: auto; }

.studio-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 24px;
  border-bottom: 1px solid var(--app-border);
  background: var(--ui-surface);
}

.studio-header-left { display: flex; align-items: center; gap: 16px; min-width: 0; }

.studio-title { display: flex; align-items: center; gap: 10px; }
.studio-emoji { @apply text-[length:1.65em]; }
.studio-title h2 { margin: 0; @apply text-ui-dialog text-(--app-text-strong); }

.studio-body {
  flex: 1;
  display: flex;
  min-height: 0;
}

.studio-image-settings {
  width: 100%;
  min-width: 0;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--ui-surface);
}

.param-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 30px 12px;
  @apply text-center text-(--app-text-faint);
}

.param-empty p { margin: 0; @apply text-muted-foreground; }
.param-empty span { @apply text-ui-caption; }

.param-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.param-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 26px;
}
.param-label { @apply text-ui-caption font-semibold text-(--app-text-soft); }
.param-hint { @apply font-normal text-(--app-text-faint) text-ui-caption; }

.param-row {
  display: grid;
  gap: 8px;
  align-items: start;
}

.size-count-row {
  grid-template-columns: minmax(0, 1fr);
}

.quality-format-row {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

.param-input,
.param-textarea {
  width: 100%;
  box-sizing: border-box;
}

.param-input, .studio-image-settings :deep([data-native-select-trigger].param-input) { height: 32px; padding-block: 4px; }
.param-textarea { min-height: 0; padding-block: 6px; resize: vertical; }

.optimize-btn {
  flex-shrink: 0;
  @apply cursor-pointer;
  transition: all 0.12s ease;
}

.optimize-btn:hover:not(:disabled) {
  @apply text-[#fff];
}

.optimize-btn:disabled { opacity: 0.4; @apply cursor-not-allowed; }

.ratio-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
}

.ratio-chip {
  min-width: 0;
  padding-inline: 0;
}

.ratio-chip[aria-pressed='true'] {
  background: var(--ui-field);
  color: var(--ui-accent-ink);
}

.size-row { display: flex; gap: 7px; min-width: 0; }
.size-row > .param-input:not(.size-mode) { min-width: 0; }
.size-mode { flex: 0 0 78px; }
.custom-size { display: flex; align-items: center; gap: 6px; flex: 1; }
.custom-size .param-input { min-width: 0; }
.custom-x { @apply text-muted-foreground; }

.param-error { @apply text-ui-caption text-(--app-danger); }
.param-error-box {
  padding: 9px 11px;
  @apply rounded-[var(--ui-radius-control)];
  background: rgba(220, 38, 38, 0.1);
  border: 1px solid rgba(220, 38, 38, 0.3);
}

.input-images { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }

.input-thumb, .input-add { width: 44px; height: 44px; }

.input-thumb {
  position: relative;
  @apply rounded-[var(--ui-radius-control)];
  overflow: hidden;
  border: 1px solid var(--app-border-strong);
}

.input-thumb img { width: 100%; height: 100%; object-fit: cover; }

.input-thumb-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 18px;
  height: 18px;
  @apply cursor-pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}

.input-add {
  @apply cursor-pointer;
  transition: all 0.12s ease;
}

.input-add:hover { @apply text-ui-accent; }

.generate-btn {
  margin-top: 2px;
  @apply cursor-pointer;
  display: flex;
  transition: all 0.14s ease;
}

.generate-btn:hover:not(:disabled) { filter: brightness(1.08); transform: translateY(-1px); }
.generate-btn:disabled { opacity: 0.5; @apply cursor-not-allowed; }

.studio-main {
  flex: 1;
  min-width: 0;
  padding: 20px 24px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.studio-main-workbench { overflow: hidden; }

.studio-library { flex: 1; min-height: 0; }

/* Workbench latest-result preview */
.workbench-result {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.workbench-result-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.workbench-result-head h3 { margin: 0; @apply text-ui-caption text-(--app-text-strong); }
.workbench-result-count {
  margin-left: 8px;
  @apply text-ui-caption font-medium text-muted-foreground;
}
.workbench-result-actions { display: flex; gap: 8px; }

.lib-like-btn {
  @apply cursor-pointer;
  transition: all 0.12s ease;
}

.lib-like-btn:hover { @apply text-(--app-text-strong); }

.workbench-preview {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

/* Thumbnail strip below the preview for switching between multiple generated images */
.workbench-thumbs {
  flex-shrink: 0;
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 2px;
}

.workbench-thumb {
  width: 60px;
  height: 60px;
  padding: 0;
  overflow: hidden;
  @apply cursor-pointer;
  transition: border-color 0.12s ease;
}
.workbench-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }

.workbench-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  @apply text-muted-foreground text-center;
}

.workbench-empty-emoji { @apply text-[length:2.4em]; opacity: 0.6; }
.workbench-empty p { margin: 0; @apply text-ui-caption; }
.workbench-empty-hint { @apply text-ui-caption text-(--app-text-faint); }

@media (max-width: 860px) {
  .studio-body { flex-direction: column; }
}
</style>

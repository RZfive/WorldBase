<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onActivated, onMounted, onUnmounted, reactive, ref, shallowReactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { createNode, createProject, readProjects, writeProjects } from '../document'
import type { CanvasConversationTurn, CanvasKind, CanvasNode, CanvasProject, CanvasWorkflowOperation } from '../document'
import { expandCanvasSelection } from '../selection'
import { deleteCanvasResource, listCanvasResources, saveCanvasResource } from '../resources'
import type { CanvasResource } from '../resources'
import type { ImageLibraryEntry, ImageLibraryItem, ImageStudioGenerateRequest, ImageStudioTask, StudioMediaAsset, StudioMediaTask } from '../contracts/image-studio-types'
import { MAX_STUDIO_INPUT_IMAGES } from '../contracts/image-studio-types'
import type { NodeAnchor, Point } from './CreativeCanvasViewport.vue'
import { MAX_VIDEO_REFERENCE_IMAGES, QUICK_MEDIA_PROJECT_ID, maxVideoReferenceImages, maxVideoReferenceVideos, normalizeVideoSettings, videoModelIssue } from '../contracts/creative-canvas-video'
import { supportsVideoReferenceInput } from '../contracts/generation-models'
import type { CanvasVideoSettings, CreativeCanvasVideoJob } from '../contracts/creative-canvas-video'
import type { CanvasAgentPermission, CanvasAgentRequest, CanvasAgentToolName } from '../contracts/creative-canvas-agent'
import { DEFAULT_CANVAS_AGENT_PERMISSION } from '../contracts/creative-canvas-agent'
import { defaultStudioSpeechVoice, normalizeStudioSpeechVoice, STUDIO_SPEECH_TEXT_LIMIT } from '../contracts/creative-canvas-audio'
import { generationModels } from '../contracts/generation-models'
import type { CreativeCanvasAudioAsset, CreativeCanvasAudioJob, StudioSpeechVoice } from '../contracts/creative-canvas-audio'
import type { QuickMediaDraft, QuickMediaGeneration, QuickMediaPreview, QuickMediaReference } from '../contracts/creative-canvas-quick-generate'
import { buildCanvasLanguageModelOptions } from './image-studio-utils'
import type { StudioModelOption } from './image-studio-utils'
import type { DirectorFrame } from '../director-scene'
import { executeCanvasTool } from '../canvas-tools'
import type { CanvasToolAsset } from '../canvas-tools'
import { canvasDraftStep, canvasImageReferences, canvasMotionReferences, canvasVideoInputs, canvasVideoSettings, executeCanvasSteps, orderStoryboardSteps } from '../workflow'
import type { CanvasGenerationStep, CanvasRuntimeStep, CanvasWorkflowRun } from '../workflow'
import { useCanvasHost } from '../host-ui'
import type { CanvasProvidersConfig as ProvidersConfig } from '../host-ui'
import CreativeCanvasActions from './CreativeCanvasActions.vue'
import CreativeCanvasAgent from './CreativeCanvasAgent.vue'
import CreativeCanvasLibraries from './CreativeCanvasLibraries.vue'
import CreativeCanvasStoryboard from './CreativeCanvasStoryboard.vue'
import CreativeCanvasVideoSettings from './CreativeCanvasVideoSettings.vue'
import CreativeCanvasQuickGenerate from './CreativeCanvasQuickGenerate.vue'
import { fileToDataUrl } from './image-studio-utils'

const CreativeCanvasViewport = defineAsyncComponent(() => import('./CreativeCanvasViewport.vue'))
const CreativeCanvasDirector = defineAsyncComponent(() => import('./CreativeCanvasDirector.vue'))

type LibraryView = 'projects' | 'materials' | 'quick'
type HistoryDirection = 'undo' | 'redo'
type ImageTarget = { projectId: string; nodeId: string }
type VisibleResource = CanvasResource & { src: string }
type AudioForm = ImageTarget & { text: string; model: string; voice: StudioSpeechVoice; voices: Record<string, StudioSpeechVoice> }
type VideoForm = ImageTarget & { sourceId: string; lastFrameId: string; referenceIds: string[]; videoReferenceIds: string[]; prompt: string; model: string; settings: CanvasVideoSettings }

const props = defineProps<{
  providers: ProvidersConfig | null
  tasks: ImageStudioTask[]
  tasksLoaded: boolean
  imageSettingsOpen: boolean
  queueOpen?: boolean
  workspaceRoot?: string
}>()
const emit = defineEmits<{
  (event: 'active-project', id: string | null): void
  (event: 'remove-project', id: string): void
  (event: 'image-settings', target: ImageTarget, node: CanvasNode, inputs: string[]): void
  (event: 'retry-image', id: string): void
  (event: 'queue-image', target: ImageTarget, request: ImageStudioGenerateRequest): void
  (event: 'queue-quick-image', request: ImageStudioGenerateRequest): void
  (event: 'close-image-settings'): void
}>()
defineSlots<{
  queue(props: { mediaTasks: StudioMediaTask[]; retryVideo: (id: string) => Promise<void> }): unknown
  'workspace-tools'(): unknown
  workspace(): unknown
  materials(props: {
    assets: StudioMediaAsset[]
    picker: boolean
    referencePicker?: boolean
    importAssets?: () => void
    useAsset?: (asset: StudioMediaAsset) => void
    useImage?: (image: ImageLibraryItem) => void
    previewAsset?: (asset: StudioMediaAsset) => void
    loadImage?: (image: ImageLibraryItem) => void
    removeAsset?: (asset: StudioMediaAsset) => void
    close?: () => void
  }): unknown
  'image-settings'(): unknown
}>()
const { locale } = useI18n()
const { ui: { UiButton, UiButtonGroup, UiIcon, UiInput, UiNativeSelect, UiTextarea }, services } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const labels = computed<Record<CanvasKind, string>>(() => ({
  note: say('便签', 'Note'), image: say('图片', 'Image'), video: say('视频', 'Video'), audio: say('音频', 'Audio'),
  director: say('导演构图', 'Director shot'), sequence: say('分镜序列', 'Storyboard')
}))
const projects = ref<CanvasProject[]>(readProjects())
const projectSummaries = computed(() => projects.value.map(({ id, title, updatedAt, nodes, edges }) => ({
  id, title, updatedAt: Date.parse(updatedAt), nodeCount: nodes.length,
  covers: nodes.flatMap(node => {
    if (node.kind !== 'image') return []
    const src = node.src || resources.value.find(resource => resource.id === node.assetId)?.src
    return src ? [src.replace(/^(studio-img:.*)\/full$/, '$1/thumb')] : []
  }).slice(0, 3), graph: nodes.slice(0, 18).map(node => ({ id: node.id, x: node.x, y: node.y, kind: node.kind })),
  links: edges.slice(0, 30).map(({ from, to }) => ({ from, to }))
})))
const activeId = ref<string | null>(null)
watch(activeId, id => emit('active-project', id), { flush: 'sync' })
const activeProject = computed(() => projects.value.find(project => project.id === activeId.value) ?? null)
const hasOpenProject = computed(() => activeProject.value !== null)
const libraryView = ref<LibraryView>('projects')
const assetPickerOpen = ref(false)
const videoJobs = ref<CreativeCanvasVideoJob[]>([])
const audioMaterials = ref<CreativeCanvasAudioAsset[]>([])
const audioJobs = ref<CreativeCanvasAudioJob[]>([])
const quickPickerOpen = ref(false)
const quickGenerate = ref<InstanceType<typeof CreativeCanvasQuickGenerate> | null>(null)
const quickDraftReferences = ref<QuickMediaReference[]>([])
const quickLibraryImages = ref<QuickMediaPreview[]>([])
const quickBusy = ref(false)
const quickError = ref('')
const quickNotice = ref('')
const selectedIds = ref<string[]>([])
const selectedId = ref<string | null>(null)
const selected = computed(() => activeProject.value?.nodes.find(node => node.id === selectedId.value) ?? null)
const canUngroup = computed(() => activeProject.value?.nodes.some(node => node.groupId && selectedIds.value.includes(node.id)))
const canGroup = computed(() => selectedIds.value.length > 1 && (!selected.value?.groupId || activeProject.value?.nodes.some(node => selectedIds.value.includes(node.id) && node.groupId !== selected.value?.groupId)))
const resources = ref<VisibleResource[]>([])
const viewport = ref<InstanceType<typeof CreativeCanvasViewport> | null>(null)
const mainAgent = ref<InstanceType<typeof CreativeCanvasAgent> | null>(null)
const workflows = ref(new Map<string, CanvasWorkflowRun>())
const workflowControllers = new Map<string, AbortController>()
const activeWorkflow = computed(() => activeId.value ? workflows.value.get(activeId.value) : undefined)
const nodeAgent = ref<InstanceType<typeof CreativeCanvasAgent> | null>(null)
const nodeAgentId = ref<string | null>(null)
let focusNodeAgentOnReveal = false
const agentLanguageModelValue = ref(readAgentLanguageModel())
const stage = ref<HTMLElement | null>(null)
const toolbar = ref<HTMLElement | null>(null)
const assetPicker = ref<HTMLElement | null>(null)
const inspector = ref<HTMLElement | null>(null)
const nodeAnchor = ref<NodeAnchor | null>(null)
const nextNodeMenu = ref<{ sourceId: string; point: Point; screen: Point } | null>(null)
const nextNodePanel = ref<HTMLElement | null>(null)
const pickingLinkTarget = ref(false)
const linkQuery = ref('')
const linkRole = ref('auto')
const linkRoles = computed(() => [
  { value: 'auto', title: say('自动匹配', 'Automatic') },
  { value: 'reference', title: say('参考', 'Reference') },
  { value: 'first-frame', title: say('首帧', 'First frame') },
  { value: 'last-frame', title: say('尾帧', 'Last frame') },
  { value: 'image-reference', title: say('图片参考', 'Image reference') },
  { value: 'video-reference', title: say('参考视频（兼容模型）', 'Video reference (compatible models)') },
  { value: 'motion-reference', title: say('运镜参考（本地预览）', 'Motion reference (local preview)') },
  { value: 'style', title: say('风格', 'Style') },
  { value: 'continuation', title: say('延续 / 后续', 'Continuation') },
])
const linkTargets = computed(() => {
  const menu = nextNodeMenu.value
  if (!menu) return []
  const query = linkQuery.value.trim().toLocaleLowerCase()
  return (activeProject.value?.nodes ?? []).filter(node => node.id !== menu.sourceId && (!query ||
    [node.title, labels.value[node.kind]].some(text => text.toLocaleLowerCase().includes(query))))
})
const importInput = ref<HTMLInputElement | null>(null)
const alert = ref('')
const editor = ref<{ projectId: string; nodeId: string; title: string; text: string } | null>(null)
const preview = ref<CanvasNode | null>(null)
const director = ref<ImageTarget | null>(null)
const directorState = computed(() => director.value ? findTarget(director.value)?.node.directorState : undefined)
const storyboard = ref<ImageTarget | null>(null)
const storyboardNode = computed(() => storyboard.value ? findTarget(storyboard.value)?.node : undefined)
const storyboardCandidates = computed(() => canvasNodes.value.filter(node => node.kind === 'video'))
const storyboardItems = computed(() => {
  const target = storyboard.value
  const project = activeProject.value
  if (!target || !project) return []
  return project.edges.filter(edge => edge.role === 'sequence' && edge.to === target.nodeId).flatMap(edge => {
    const node = canvasNodes.value.find(item => item.id === edge.from)
    if (!node || node.kind !== 'video') return []
    const { sourceId, lastFrameId, referenceIds } = canvasVideoInputs(project, node)
    const findNode = (id: string) => canvasNodes.value.find(item => item.id === id)
    return [{ edge, node, first: findNode(sourceId), last: findNode(lastFrameId), references: referenceIds.flatMap(id => findNode(id) ?? []), videoReferences: providerVideoReferencesFor(project, node.id), motionReferences: motionReferencesFor(node.id) }]
  })
})
const videoForm = ref<VideoForm | null>(null)
const audioForm = ref<AudioForm | null>(null)
const submittingVideos = reactive(new Set<string>())
const retryingVideos = new Map<string, Promise<void>>()
const busy = computed(() => Boolean(videoForm.value && submittingVideos.has(videoForm.value.nodeId)))
const historyByProject = shallowReactive(new Map<string, Record<HistoryDirection, CanvasProject[]>>())
const activeHistory = computed(() => activeId.value ? historyByProject.get(activeId.value) : undefined)
let timer: ReturnType<typeof setInterval> | undefined
let videoPollActive = false
let workbenchDisposed = false
let audioPollActive = false
const requestedAudioJobs = new Set<string>()

function resourceKind (mime: string): 'image' | 'video' | 'audio' {
  if (mime.startsWith('audio/')) return 'audio'
  return mime.startsWith('video/') ? 'video' : 'image'
}

const canvasNodes = computed(() => (activeProject.value?.nodes ?? []).map(node => {
  if (node.src || !node.assetId) return node
  const resource = resources.value.find(resource => resource.id === node.assetId)
  return resource ? { ...node, src: resource.src, mime: resource.mime } : node
}))
const assetEntries = computed<StudioMediaAsset[]>(() => [
  ...resources.value.map(resource => ({ id: resource.id, title: resource.title, src: resource.src, kind: resourceKind(resource.mime), origin: 'imported' as const })),
  ...videoJobs.value.flatMap(job => job.status === 'success' && job.src ? [{ id: job.id, title: videoMaterialTitle(job), src: job.src, kind: 'video' as const, origin: 'generated' as const, folder: job.folder || getProjectFolder(job.projectId) }] : []),
  ...audioMaterials.value.map(asset => ({ ...asset, title: asset.title || say('生成音频', 'Generated audio'), kind: 'audio' as const, origin: 'generated' as const }))
])
const quickReferenceAssets = computed(() => assetEntries.value.filter(asset => asset.kind === 'image'))
const mediaTasks = computed<StudioMediaTask[]>(() => {
  const audioSources = new Map(audioMaterials.value.map(asset => [asset.id, asset.src]))
  return [
    ...videoJobs.value.map(job => ({ ...job, kind: 'video' as const, title: videoMaterialTitle(job) })),
    ...audioJobs.value.map(job => ({ ...job, kind: 'audio' as const, title: job.title || labels.value.audio, src: audioSources.get(job.id) })),
  ]
})
const quickPreviewAssets = computed<QuickMediaPreview[]>(() => {
  const imageTasks = props.tasks.flatMap<QuickMediaPreview>(task => task.entries.length
    ? task.entries.map(entry => quickImagePreview(entry, task.request))
    : task.status === 'queued' || task.status === 'running' || task.status === 'error'
      ? [{ id: task.id, title: task.label || say('图片生成任务', 'Image generation'), src: task.request.inputImages?.[0] ?? '', kind: 'image', status: task.status, error: task.error, generation: quickImageGeneration(task.request) }]
      : [])
  const imageTaskIds = new Set(imageTasks.map(preview => preview.id))
  const libraryImages = quickLibraryImages.value.filter(image => !imageTaskIds.has(image.id))
  const videos = videoJobs.value.map<QuickMediaPreview>(job => ({
    id: job.id, title: videoMaterialTitle(job), src: job.src ?? '', kind: 'video', status: job.status, error: job.error,
    generation: job.generation && job.providerId && job.model ? { kind: 'video', providerId: job.providerId, model: job.model, ...job.generation } : undefined,
  }))
  const audioById = new Map(audioMaterials.value.map(asset => [asset.id, asset]))
  const audio = audioJobs.value.map<QuickMediaPreview>(job => {
    const asset = audioById.get(job.id)
    audioById.delete(job.id)
    return asset ? quickAudioPreview(asset) : { id: job.id, title: job.title || labels.value.audio, src: '', kind: 'audio', status: job.status, error: job.error }
  })
  for (const asset of audioById.values()) audio.push(quickAudioPreview(asset))
  return [...imageTasks, ...libraryImages, ...videos, ...audio]
})
const enabledProviders = computed(() => {
  const config = props.providers
  if (!config) return []
  const ids = new Set(config.enabledProviderIds.length ? config.enabledProviderIds : [config.activeProviderId])
  const providers = config.providers.filter(provider => ids.has(provider.id))
  return providers.length ? providers : config.providers
})
const videoOptions = computed(() => generationModels(enabledProviders.value, 'videoGeneration'))
const videoSources = computed(() => canvasNodes.value.filter(node => node.kind === 'image'))
const videoMotionReferences = computed(() => videoForm.value ? motionReferencesFor(videoForm.value.nodeId) : [])
const videoReferenceVideos = computed(() => videoForm.value ? referenceVideoNodesFor(videoForm.value.nodeId) : [])
const audioOptions = computed(() => generationModels(enabledProviders.value, 'audioGeneration'))
const imageGenerationModels = computed(() => generationModels(enabledProviders.value, 'imageGeneration'))
const imageEditModels = computed(() => generationModels(enabledProviders.value, 'imageEditing'))
const agentLanguageModels = computed(() => {
  const config = props.providers
  return buildCanvasLanguageModelOptions(config ? { ...config, providers: enabledProviders.value } : null)
})
const agentImageModels = computed<StudioModelOption[]>(() => {
  const options = new Map<string, StudioModelOption>()
  for (const model of imageGenerationModels.value) options.set(model.value, { ...model, label: `${model.label} · ${say('生成', 'generate')}` })
  for (const model of imageEditModels.value) {
    if (!options.has(model.value)) options.set(model.value, { ...model, label: `${model.label} · ${say('编辑', 'edit')}` })
  }
  return [...options.values()]
})

async function downscaleAgentImage (dataUrl: string): Promise<string | null> {
  if (!dataUrl.startsWith('data:image/')) return null
  try {
    const image = new Image()
    image.decoding = 'async'
    image.src = dataUrl
    await image.decode()
    if (!image.naturalWidth || !image.naturalHeight) return null
    const scale = Math.min(1, 1024 / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.78)
  } catch {
    return null
  }
}

async function loadAgentVisionImages (projectId: string, nodeIds: string[]): Promise<Array<{ nodeId: string; dataUrl: string }>> {
  const project = projects.value.find(item => item.id === projectId)
  if (!project) return []
  const result: Array<{ nodeId: string; dataUrl: string }> = []
  for (const id of [...new Set(nodeIds)].slice(0, 4)) {
    const node = project.nodes.find(item => item.id === id && item.kind === 'image')
    if (!node) continue
    const dataUrl = await imageData(node).catch(() => undefined)
    if (!dataUrl) continue
    const compact = await downscaleAgentImage(dataUrl)
    if (compact) result.push({ nodeId: id, dataUrl: compact })
  }
  return result
}

function readAgentLanguageModel (): string {
  try { return window.localStorage.getItem('creative-canvas:agent-language-model') ?? '' } catch { return '' }
}

watch(agentLanguageModelValue, value => {
  try { window.localStorage.setItem('creative-canvas:agent-language-model', value) } catch { /* keep session preference */ }
})

const nodeAgentNode = computed(() => activeProject.value?.nodes.find(node => node.id === nodeAgentId.value) ?? null)
const nodeAgentReferences = computed(() => {
  const project = activeProject.value
  const target = nodeAgentNode.value
  if (!project || !target) return []
  const sources = [
    ...(target.kind === 'image' && (target.src || target.assetId) ? [target] : []),
    ...canvasImageReferences(project, target),
  ]
  const seen = new Set<string>()
  return sources.slice(0, MAX_STUDIO_INPUT_IMAGES).flatMap(source => {
    if (seen.has(source.id)) return []
    seen.add(source.id)
    const url = resources.value.find(resource => resource.id === source.assetId)?.src ?? source.src ??
      (source.assetId ? `studio-img://i/${encodeURIComponent(source.assetId)}/thumb` : undefined)
    return url ? [{ id: source.id, title: source.title, src: url.replace(/^(studio-img:.*)\/full$/, '$1/thumb') }] : []
  }).slice(0, MAX_STUDIO_INPUT_IMAGES)
})
const nodeAgentPosition = computed(() => {
  const anchor = nodeAnchor.value
  if (!anchor || anchor.id !== nodeAgentId.value) return null
  const cardWidth = Math.min(370, anchor.width - 24)
  const left = `${Math.max(12, Math.min(anchor.width - cardWidth - 12, anchor.x - cardWidth / 2))}px`
  const below = anchor.height - anchor.bottom
  if (below >= 116) return { left, top: `${anchor.bottom + 10}px`, '--node-agent-available-height': `${below - 22}px` }
  if (anchor.top >= 116) return { left, bottom: `${anchor.height - anchor.top + 10}px`, '--node-agent-available-height': `${anchor.top - 22}px` }
  return null
})

function save () {
  if (!writeProjects(projects.value)) {
    alert.value = say('画布未能保存。请检查本地存储空间。', 'Could not save the canvas. Check local storage.')
  }
}

function pushSnapshot (stack: CanvasProject[], project: CanvasProject): CanvasProject[] {
  const editable = { ...project, conversation: undefined, agentPermission: undefined }
  return [...stack.slice(-19), JSON.parse(JSON.stringify(editable)) as CanvasProject]
}

function mutate (project: CanvasProject, edit: () => void, undoable = true) {
  if (undoable) {
    const history = historyByProject.get(project.id)
    historyByProject.set(project.id, { undo: pushSnapshot(history?.undo ?? [], project), redo: [] })
  }
  edit()
  project.revision += 1
  project.updatedAt = new Date().toISOString()
  save()
}

function restoreHistory (direction: HistoryDirection) {
  if (busy.value || activeWorkflow.value?.state === 'planning' || activeWorkflow.value?.state === 'running') return
  const project = activeProject.value
  const history = activeHistory.value
  const snapshot = history?.[direction].at(-1)
  if (!project || !history || !snapshot) return
  const opposite = direction === 'undo' ? 'redo' : 'undo'
  historyByProject.set(project.id, {
    ...history,
    [direction]: history[direction].slice(0, -1),
    [opposite]: pushSnapshot(history[opposite], project),
  })
  const currentNodes = new Map(project.nodes.map(node => [node.id, node]))
  for (const node of snapshot.nodes) {
    const live = currentNodes.get(node.id)
    if (!live?.jobId) continue
    Object.assign(node, {
      jobId: live.jobId, status: live.status, error: live.error, src: live.src, assetId: live.assetId
    })
  }
  snapshot.revision = project.revision + 1
  snapshot.updatedAt = new Date().toISOString()
  snapshot.conversation = project.conversation
  snapshot.agentPermission = project.agentPermission
  projects.value.splice(projects.value.indexOf(project), 1, snapshot)
  selectMany(selectedIds.value.filter(id => snapshot.nodes.some(node => node.id === id)), selectedId.value ?? undefined)
  closeInspector()
  syncImageJobs()
  save()
  viewport.value?.focusCanvas()
}

function openProject (id: string) {
  if (!projects.value.some(project => project.id === id)) return
  activeId.value = id
  void nextTick(() => viewport.value?.fit())
}

function closeProject () {
  activeId.value = null
  libraryView.value = 'projects'
}

function pickLocalAssets () {
  if (activeProject.value) assetPickerOpen.value = true
  else if (libraryView.value !== 'quick') return
  importInput.value?.click()
}

function closeAssetPicker () {
  assetPickerOpen.value = false
  toolbar.value?.querySelector<HTMLButtonElement>('.canvas-materials-button')?.focus()
}

function newProject (title: string) {
  if (!title.trim()) return
  const project = createProject(title.trim())
  projects.value.unshift(project)
  save()
}

function createConnectedExample () {
  const project = activeProject.value
  if (!project || project.nodes.length) return
  const idea = createNode('note', say('创意方向', 'Creative direction'), { x: 0, y: 100 }, {
    text: say('轻盈、克制的产品短片。由细节建立质感，再收束到完整产品。', 'A restrained product film: establish texture with details, then resolve on the full product.'),
  })
  const detail = createNode('image', say('材质特写', 'Material close-up'), { x: 360, y: 0 }, {
    prompt: say('柔和侧光下的材质与细节', 'Material detail in soft side light'),
  })
  const hero = createNode('image', say('产品主画面', 'Hero frame'), { x: 360, y: 270 }, {
    prompt: say('简洁背景中的完整产品主视觉', 'A clean hero view of the complete product'),
  })
  const sequence = createNode('sequence', say('产品短片节奏', 'Product film sequence'), { x: 790, y: 125 }, {
    text: say('1. 由材质特写进入；2. 平稳推近；3. 落在完整产品主画面。', '1. Open on material detail; 2. push in steadily; 3. land on the full hero frame.'),
  })
  mutate(project, () => {
    project.nodes = [idea, detail, hero, sequence]
    project.edges = [
      { id: crypto.randomUUID(), from: idea.id, to: detail.id, role: 'style' },
      { id: crypto.randomUUID(), from: idea.id, to: hero.id, role: 'composition' },
      { id: crypto.randomUUID(), from: detail.id, to: sequence.id, role: 'sequence' },
      { id: crypto.randomUUID(), from: hero.id, to: sequence.id, role: 'sequence' },
    ]
  })
  selectMany([idea.id, detail.id, hero.id], idea.id)
  void nextTick(() => viewport.value?.fit())
}

function renameProject (id: string, title: string) {
  const project = projects.value.find(item => item.id === id)
  if (project && title.trim()) mutate(project, () => { project.title = title.trim() })
}

function removeProject (id: string) {
  stopWorkflow(id)
  if (activeId.value === id) closeProject()
  projects.value = projects.value.filter(project => project.id !== id)
  historyByProject.delete(id)
  workflows.value.delete(id)
  emit('remove-project', id)
  save()
}

function addNode (kind: CanvasKind, fields: Partial<CanvasNode> = {}, sourceId?: string, role = 'reference', at?: Point): CanvasNode | undefined {
  const project = activeProject.value
  if (!project) return
  const source = sourceId ? project.nodes.find(node => node.id === sourceId) : undefined
  const center = viewport.value?.center() ?? { x: 0, y: 0 }
  const position = at ?? (source
    ? { x: source.x + source.width + 110, y: source.y + project.edges.filter(edge => edge.from === source.id).length * 52 }
    : { x: center.x - 100, y: center.y - 50 })
  const node = createNode(kind, fields.title || labels.value[kind], position, fields)
  if (project.nodes.some(item => item.x < node.x + node.width + 20 && item.x + item.width + 20 > node.x &&
    item.y < node.y + node.height + 20 && item.y + item.height + 20 > node.y)) {
    node.x = Math.max(...project.nodes.map(item => item.x + item.width)) + 72
  }
  mutate(project, () => {
    project.nodes.push(node)
    if (source) project.edges.push({ id: crypto.randomUUID(), from: source.id, to: node.id, role })
  })
  selectMany([node.id], node.id)
  if (!at) void nextTick(() => viewport.value?.focus(node.id))
  return project.nodes.find(item => item.id === node.id)!
}

function selectNode (id: string | null, focus = false) {
  selectMany(id ? [id] : [], id ?? undefined)
  if (focus && id) viewport.value?.focus(id)
}

function selectMany (ids: string[], primary?: string) {
  const nextId = primary && ids.includes(primary) ? primary : selectedId.value && ids.includes(selectedId.value) ? selectedId.value : ids[0] ?? null
  if (selectedId.value !== nextId || selectedIds.value.length !== ids.length) closeInspector()
  nextNodeMenu.value = null
  selectedIds.value = ids
  selectedId.value = nextId
  if (ids.length !== 1 || nodeAgentId.value !== nextId) nodeAgentId.value = null
}

function changeGroup (ungroup: boolean) {
  const project = activeProject.value
  if (!project || (ungroup ? !canUngroup.value : selectedIds.value.length < 2)) return
  const ids = new Set(expandCanvasSelection(project.nodes, selectedIds.value))
  const members = project.nodes.filter(node => ids.has(node.id))
  if (!ungroup && members[0]?.groupId && members.every(node => node.groupId === members[0].groupId)) return
  const groupId = ungroup ? undefined : crypto.randomUUID()
  mutate(project, () => { for (const node of members) node.groupId = groupId })
}

function closeInspector () {
  viewport.value?.stopVideoPlayback()
  editor.value = null
  storyboard.value = null
  preview.value = null
  audioForm.value = null
  if (!busy.value) videoForm.value = null
  emit('close-image-settings')
}

function focusMainAgent () {
  mainAgent.value?.focusInput()
}

function openNodeAgent (id: string | null = selectedId.value, focus = false) {
  if (!id || !activeProject.value?.nodes.some(node => node.id === id)) return
  if (id !== selectedId.value || selectedIds.value.length !== 1) selectNode(id)
  nodeAgentId.value = id
  focusNodeAgentOnReveal = focus
  if (!focus) return
  void nextTick(() => {
    if (id !== nodeAgentId.value) return
    const dock = stage.value?.querySelector<HTMLElement>('.canvas-project-agent')
    const bottomInset = stage.value && dock ? stage.value.getBoundingClientRect().bottom - dock.getBoundingClientRect().top : 0
    viewport.value?.makeRoomBelowNode(id, 158, bottomInset + 12)
    focusRevealedNodeAgent()
  })
}

function focusRevealedNodeAgent () {
  if (nodeAgentPosition.value && focusNodeAgentOnReveal) {
    focusNodeAgentOnReveal = false
    nodeAgent.value?.focusInput()
  }
}

watch(nodeAgentPosition, focusRevealedNodeAgent, { flush: 'post' })

function edgeRole (from: CanvasNode, to: CanvasKind, target?: CanvasNode) {
  if (from.kind === 'audio' && (to === 'video' || to === 'sequence')) return 'narration'
  if (from.kind === 'image' && to === 'video' && (from.src || from.assetId)) return 'first-frame'
  if (from.kind === 'video' && to === 'sequence') return 'sequence'
  if (from.kind === 'video' && to === 'video' && (from.src || from.assetId)) {
    const targetSupportsVideoReference = target ? supportsNodeVideoReference(target) : videoOptions.value.some(option => option.videoReferenceInput)
    if (targetSupportsVideoReference && isProviderVideoReference(from)) return 'video-reference'
    return 'motion-reference'
  }
  if (from.kind === 'image' && to === 'image' && (from.src || from.assetId)) return 'image-reference'
  return 'reference'
}

function connectPorts (fromId: string, toId: string) {
  const from = activeProject.value?.nodes.find(node => node.id === fromId)
  const to = activeProject.value?.nodes.find(node => node.id === toId)
  if (from && to) connect(from.id, to.id, edgeRole(from, to.kind, to))
}

function addNodeImageReference (sourceId: string) {
  const project = activeProject.value
  const target = nodeAgentNode.value
  const source = project?.nodes.find(node => node.id === sourceId && node.kind === 'image' && (node.src || node.assetId))
  if (!project || target?.kind !== 'image' || !source || source.id === target.id) return
  const references = canvasImageReferences(project, target)
  if (references.some(reference => reference.id === source.id)) return
  const referenceLimit = MAX_STUDIO_INPUT_IMAGES - (target.src || target.assetId ? 1 : 0)
  if (references.length >= referenceLimit) {
    alert.value = say(`最多添加 ${MAX_STUDIO_INPUT_IMAGES} 张参考图。`, `Add up to ${MAX_STUDIO_INPUT_IMAGES} reference images.`)
    return
  }
  connect(source.id, target.id, 'image-reference')
}

function openNextNode (sourceId: string, point: Point, screen: Point) {
  pickingLinkTarget.value = false
  linkQuery.value = ''
  linkRole.value = 'auto'
  nextNodeMenu.value = { sourceId, point, screen }
  focusNextNodeMenu('.next-node-option')
}

function focusNextNodeMenu (selector: string) {
  void nextTick(() => nextNodePanel.value?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true }))
}

function showLinkTargets () {
  pickingLinkTarget.value = true
  focusNextNodeMenu('.next-node-search input')
}

function closeNextNodeMenu (restoreFocus = false) {
  const sourceId = nextNodeMenu.value?.sourceId
  nextNodeMenu.value = null
  if (!restoreFocus || !sourceId) return
  const port = stage.value?.querySelector<HTMLButtonElement>(`.cc-port-out[data-node-id="${CSS.escape(sourceId)}"]`)
  if (port) port.focus({ preventScroll: true })
  else viewport.value?.focusCanvas()
}

function backFromLinkTargets () {
  pickingLinkTarget.value = false
  focusNextNodeMenu('.next-node-link')
}

function submitNodeLink (targetId: string) {
  const sourceId = nextNodeMenu.value?.sourceId
  if (!sourceId) return
  if (linkRole.value === 'auto') connectPorts(sourceId, targetId)
  else connect(sourceId, targetId, linkRole.value)
  closeNextNodeMenu(true)
}

function connectOnlySearchResult (event: KeyboardEvent) {
  if (event.isComposing || linkTargets.value.length !== 1) return
  event.preventDefault()
  submitNodeLink(linkTargets.value[0].id)
}

function closeNextMenuOnOutside (event: PointerEvent) {
  if (event.target instanceof Element && !event.target.closest('.canvas-next-menu, .cc-port')) nextNodeMenu.value = null
}

function addNextNode (kind: CanvasKind) {
  const menu = nextNodeMenu.value
  const source = activeProject.value?.nodes.find(node => node.id === menu?.sourceId)
  if (!menu || !source) return
  nextNodeMenu.value = null
  const role = edgeRole(source, kind)
  const node = addNode(kind, { sourceId: role === 'first-frame' || role === 'image-reference' ? source.id : undefined }, source.id, role, menu.point)
  if (node) openNodeAgent(node.id, true)
}

function moveNode (id: string, x: number, y: number) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id)
  if (!project || !node) return
  const moving = new Set(selectedIds.value.length ? selectedIds.value : [id])
  moveNodes(project.nodes.filter(item => moving.has(item.id)).map(item => ({ id: item.id, x: item.x + x - node.x, y: item.y + y - node.y })))
}

function moveNodes (positions: Array<{ id: string; x: number; y: number }>) {
  const project = activeProject.value
  if (!project) return
  const index = new Map(positions.filter(item => Number.isFinite(item.x) && Number.isFinite(item.y)).map(item => [item.id, item]))
  if (!project.nodes.some(node => index.has(node.id))) return
  mutate(project, () => {
    for (const node of project.nodes) {
      const position = index.get(node.id)
      if (position) Object.assign(node, { x: position.x, y: position.y })
    }
  })
}

function connect (from: string, to: string, role: string) {
  const project = activeProject.value
  if (project) connectInProject(project, from, to, role)
}

function connectInProject (project: CanvasProject, from: string, to: string, role: string) {
  const source = project.nodes.find(node => node.id === from)
  const target = project.nodes.find(node => node.id === to)
  if (from === to || !source || !target) return
  if (role === 'motion-reference' && (source.kind !== 'video' || target.kind !== 'video')) {
    alert.value = say('运镜参考只能连接两个视频节点。', 'Motion references connect two video nodes.')
    return
  }
  if (role === 'video-reference' && (source.kind !== 'video' || target.kind !== 'video' ||
      !isProviderVideoReference(source) || (target.providerId && source.providerId !== target.providerId) || !supportsNodeVideoReference(target))) {
    alert.value = say('只有兼容模型可以连入已完成的供应商视频参考。', 'Only compatible models can accept completed provider video references.')
    return
  }
  if (project.edges.some(edge => edge.from === from && edge.to === to && edge.role === role)) return
  mutate(project, () => {
    if (role === 'first-frame' || role === 'last-frame') project.edges = project.edges.filter(edge => edge.role !== role || edge.to !== to)
    project.edges.push({ id: crypto.randomUUID(), from, to, role })
    if (role === 'first-frame' || role === 'last-frame' || role === 'image-reference') {
      if (role === 'first-frame') {
        target.sourceId = from
        if (videoForm.value?.nodeId === to) videoForm.value.sourceId = from
      } else if (role === 'last-frame') {
        if (videoForm.value?.nodeId === to) videoForm.value.lastFrameId = from
      } else if (target.kind === 'image') target.sourceId ??= from
      else if (videoForm.value?.nodeId === to && !videoForm.value.referenceIds.includes(from)) videoForm.value.referenceIds.push(from)
    }
  })
}

function removeEdge (id: string) {
  const project = activeProject.value
  const edge = project?.edges.find(item => item.id === id)
  if (!project || !edge) return
  mutate(project, () => {
    project.edges = project.edges.filter(item => item.id !== id)
    if (edge.role === 'first-frame' || edge.role === 'image-reference') {
      const target = project.nodes.find(node => node.id === edge.to)
      if (target?.sourceId === edge.from) {
        const next = project.edges.find(item => item.to === target.id &&
          (edge.role === 'first-frame' ? item.role === 'first-frame' : item.role === 'image-reference'))
        target.sourceId = next?.from
      }
      if (videoForm.value?.nodeId === edge.to && videoForm.value.sourceId === edge.from) {
        videoForm.value.sourceId = project.edges.find(item => item.to === edge.to && item.role === 'first-frame')?.from ?? ''
      }
    }
    if (videoForm.value?.nodeId === edge.to && edge.role === 'last-frame') videoForm.value.lastFrameId = ''
    if (videoForm.value?.nodeId === edge.to && edge.role === 'image-reference') {
      videoForm.value.referenceIds = videoForm.value.referenceIds.filter(id => id !== edge.from)
    }
  })
}

function workflowModels (kind: CanvasGenerationStep['kind'], editing: boolean) {
  return kind === 'image' ? generationModels(enabledProviders.value, editing ? 'imageEditing' : 'imageGeneration')
    : kind === 'video' ? videoOptions.value : audioOptions.value
}

function placeAgentNode (project: CanvasProject, center: Point, kind: CanvasKind, fields: Partial<CanvasNode>, sourceId?: string, role?: string) {
  const source = project.nodes.find(node => node.id === sourceId)
  const node = createNode(kind, fields.title || labels.value[kind], source
    ? { x: source.x + source.width + 105, y: source.y }
    : { x: center.x - 150, y: center.y - 100 }, fields)
  for (const other of [...project.nodes].sort((first, second) => first.y - second.y)) {
    if (other.x < node.x + node.width + 36 && other.x + other.width + 36 > node.x &&
      other.y < node.y + node.height + 36 && other.y + other.height + 36 > node.y) node.y = other.y + other.height + 36
  }
  mutate(project, () => {
    project.nodes.push(node)
    if (source && role) project.edges.push({ id: crypto.randomUUID(), from: source.id, to: node.id, role })
  })
  return node
}

async function searchAgentAssets (query: string, kind?: CanvasToolAsset['kind']): Promise<CanvasToolAsset[]> {
  const [images] = await Promise.all([
    !kind || kind === 'image' ? services.queryImageLibrary?.({ folder: '*', search: query || undefined, limit: 12 }).catch(() => undefined) : undefined,
    !kind || kind === 'video' ? pollVideo(true) : undefined,
    !kind || kind === 'audio' ? refreshAudio(true) : undefined,
  ])
  const term = query.toLocaleLowerCase()
  const local = assetEntries.value.filter(asset => (!kind || asset.kind === kind) && (!term || asset.title.toLocaleLowerCase().includes(term)))
    .map((asset): CanvasToolAsset => ({ kind: asset.kind, title: asset.title, fields: asset.origin === 'imported'
      ? { assetId: asset.id, mime: resources.value.find(resource => resource.id === asset.id)?.mime }
      : { src: asset.src, mime: asset.kind === 'video' ? 'video/mp4' : 'audio/mpeg' } }))
  const library = (images?.items ?? []).map((image): CanvasToolAsset => ({ kind: 'image', title: image.prompt.trim().slice(0, 100) || labels.value.image,
    fields: { assetId: image.id, src: image.fullUrl, mime: 'image/*', prompt: image.prompt } }))
  return [...local, ...library].slice(0, 12)
}

function operationLabel (name: CanvasAgentToolName | string) {
  const names: Record<CanvasAgentToolName, string> = {
    canvas_read_graph: say('查看画布', 'Read canvas'), canvas_search_assets: say('搜索素材库', 'Search assets'),
    canvas_use_asset: say('引用素材', 'Use asset'), canvas_create_node: say('创建节点', 'Create node'),
    canvas_prepare_media: say('配置生成节点', 'Prepare media node'),
    canvas_connect: say('连接节点', 'Connect nodes'), canvas_update_node: say('更新节点', 'Update node'),
    canvas_set_director: say('布置导演场景', 'Stage director scene'), canvas_record_director_keyframe: say('记录导演关键帧', 'Record director keyframe'),
    canvas_capture_frame: say('添加构图帧', 'Add camera frame'), canvas_capture_motion: say('添加运镜动画', 'Add motion animation'),
  }
  return names[name as CanvasAgentToolName] ?? name
}

function logOperation (turn: CanvasConversationTurn, id: string, label: string) {
  turn.operations ??= []
  turn.operations.push({ id, label, state: 'running', startedAt: Date.now() })
  return turn.operations[turn.operations.length - 1]
}

function completeOperation (operation: CanvasWorkflowOperation, state: 'done' | 'error', detail?: string) {
  Object.assign(operation, { state, detail, endedAt: Date.now() })
  if (!workbenchDisposed) save()
}

function setAgentPermission (mode: CanvasAgentPermission) {
  const project = activeProject.value
  if (!project || (mode !== 'review' && mode !== 'auto')) return
  project.agentPermission = mode
  save()
}

async function runAgent (request: CanvasAgentRequest) {
  const project = activeProject.value
  const existing = activeWorkflow.value
  if (!project || project.id !== request.projectId || (existing && ['planning', 'review', 'running'].includes(existing.state))) return
  const permission = project.agentPermission ?? DEFAULT_CANVAS_AGENT_PERMISSION
  const controller = new AbortController()
  workflowControllers.set(project.id, controller)
  const workflow = reactive<CanvasWorkflowRun>({ id: request.id, scope: request.scope, selectedId: request.selectedId,
    state: 'planning', totalNodes: 0, completed: 0, failed: 0, unavailable: 0, steps: [] })
  const selectedNode = request.scope === 'node' ? project.nodes.find(node => node.id === request.selectedId) : undefined
  project.conversation ??= []
  project.conversation.push({ id: request.id, prompt: request.prompt, scope: selectedNode?.title })
  workflows.value.set(project.id, workflow)
  save()
  const turn = project.conversation.at(-1)!
  const created = new Set<string>()
  const drafts = new Set<string>()
  const catalog = new Map<string, CanvasToolAsset>()
  const center = viewport.value?.center() ?? { x: 0, y: 0 }
  const isLive = () => !controller.signal.aborted && !workbenchDisposed && workflows.value.get(project.id) === workflow && projects.value.includes(project)
  try {
    if (!services.runCreativeCanvasAgent) throw new Error(say('画布 Agent 接口不可用。', 'The canvas Agent is unavailable.'))
    const operations = new Map<string, CanvasWorkflowOperation>()
    const result = await services.runCreativeCanvasAgent({ ...request, workspaceRoot: props.workspaceRoot }, async event => {
      if (!isLive() || workflow.state !== 'planning') return { error: 'This canvas Agent run is no longer active.' }
      if (event.type === 'todos') {
        workflow.todos = event.items
        return
      }
      if (event.type === 'activity') {
        const operation = operations.get(event.id) ?? logOperation(turn, `agent:${event.id}`, event.name)
        if (event.state === 'running') {
          operation.detail = event.detail
          operations.set(event.id, operation)
        } else {
          operations.delete(event.id)
          completeOperation(operation, event.state, event.detail ?? operation.detail)
        }
        return
      }
      if (event.type === 'tool-error') {
        const operation = logOperation(turn, crypto.randomUUID(), operationLabel(event.name))
        completeOperation(operation, 'error', event.error)
        return
      }
      const { call } = event
      const operation = logOperation(turn, call.id, operationLabel(call.name))
      const previousSize = created.size
      try {
        const output = await executeCanvasTool(call, {
          project, drafts, created, catalog,
          models: kind => kind === 'image' ? agentImageModels.value : workflowModels(kind, false),
          search: searchAgentAssets,
          create: (kind, fields, source, role) => placeAgentNode(project, center, kind, fields, source, role),
          connect: (from, to, role) => connectInProject(project, from, to, role),
          change: edit => mutate(project, edit),
        })
        if (!isLive()) return { error: 'This canvas Agent run is no longer active.' }
        if (typeof output.nodeId === 'string') operation.nodeId = output.nodeId
        const detail = typeof output.title === 'string' ? output.title
          : Array.isArray(output.assets) ? say(`找到 ${output.assets.length} 项素材`, `${output.assets.length} assets found`)
            : Array.isArray(output.nodes) ? say(`读取 ${output.nodes.length} 个节点`, `${output.nodes.length} nodes read`) : undefined
        completeOperation(operation, 'done', detail)
        workflow.totalNodes = created.size
        if (created.size > previousSize && operation.nodeId && activeId.value === project.id) {
          void nextTick(() => {
            if (activeId.value !== project.id) return
            const dock = stage.value?.querySelector<HTMLElement>('.canvas-project-agent')
            viewport.value?.frameNodes([...created].slice(-4), (dock?.offsetHeight ?? 0) + 18)
          })
        }
        return output
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        if (isLive()) completeOperation(operation, 'error', detail)
        return { error: detail, reported: true }
      }
    })
    if (!isLive()) return
    if (!result.ok) throw new Error(result.error)
    turn.reply = result.answer || say('已完成画布规划。', 'Canvas planning completed.')
    save()
    workflow.steps = [...drafts].flatMap(id => {
      const node = project.nodes.find(item => item.id === id)
      return (node && canvasDraftStep(project, node, workflowModels)) || []
    })
    workflow.unavailable = workflow.steps.filter(step => step.issue).length
    if (!workflow.steps.length) workflow.state = 'done'
    else if (permission === 'auto') await generateWorkflow(project.id, turn, workflow, controller, 3)
    else workflow.state = 'review'
  } catch (error) {
    if (!isLive()) return
    turn.error = error instanceof Error ? error.message : String(error)
    for (const operation of turn.operations ?? []) {
      if (operation.state === 'running') Object.assign(operation, { state: 'error', detail: turn.error, endedAt: Date.now() })
    }
    save()
    workflow.state = 'blocked'
  } finally {
    if (workflow.state !== 'review' && workflowControllers.get(project.id) === controller) workflowControllers.delete(project.id)
  }
}

function workflowStepDetails (target: ImageTarget, step: CanvasRuntimeStep) {
  const binding = findTarget(target)
  if (!binding || binding.node.jobId || binding.node.src || binding.node.assetId) return
  const current = canvasDraftStep(binding.project, binding.node, workflowModels)
  if (JSON.stringify(current) !== JSON.stringify(step)) return
  return binding
}

async function waitForWorkflowJob (target: ImageTarget, jobId: string, signal: AbortSignal) {
  const deadline = Date.now() + 30 * 60_000
  while (!workbenchDisposed && !signal.aborted && Date.now() < deadline) {
    const node = findTarget(target)?.node
    if (!node || node.jobId !== jobId || node.status === 'error') throw new Error(node?.error || say('生成任务已中断。', 'The generation job was interrupted.'))
    if (node.status === 'success' && (node.src || node.assetId)) return
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  signal.throwIfAborted()
  throw new Error(say('等待生成超时。', 'Timed out waiting for generation.'))
}

async function runWorkflowStep (projectId: string, step: CanvasRuntimeStep, signal: AbortSignal) {
  const target = { projectId, nodeId: step.nodeId }
  signal.throwIfAborted()
  if (step.issue) throw new Error(step.issue === 'model' ? step.issueDetail || say('缺少可用的生成模型。', 'No compatible generation model.')
    : step.issue === 'prompt' ? say('提示词太长。', 'The prompt is too long.') : say('请检查该节点的素材连线。', 'Check this node’s media inputs.'))
  const details = workflowStepDetails(target, step)
  if (!details) throw new Error(say('节点已更改，保留草稿。', 'The node changed; its draft was kept.'))
  const stillApproved = () => !signal.aborted && !workbenchDisposed && Boolean(workflowStepDetails(target, step))
  if (step.kind === 'capture' && step.capture) {
    const { renderDirectorAnimation, renderDirectorFrame } = await import('../director-render')
    const { frame, state } = step.capture
    signal.throwIfAborted()
    const blob = frame === 'motion' ? await renderDirectorAnimation(state, { signal }) : await renderDirectorFrame(state, frame)
    if (!stillApproved()) throw new Error(say('导演镜头已更改或停止。', 'The director shot changed or was stopped.'))
    const resource = await storeDirectorCapture(blob, details.node.title, frame === 'motion' ? 'video' : 'image')
    if (!stillApproved()) throw new Error(say('导演镜头已更改或停止。', 'The director shot changed or was stopped.'))
    mutate(details.project, () => Object.assign(details.node, { assetId: resource.id, mime: resource.mime, status: 'success' }), false)
    return
  }
  if (step.kind === 'image') {
    const option = workflowModels('image', step.inputs.length > 0).find(model => model.value === step.model)
    if (!services.generateStudioImage || !option) throw new Error(say('图片生成不可用。', 'Image generation is unavailable.'))
    const inputs = await Promise.all(step.inputs.map(async id => {
      const source = details.project.nodes.find(node => node.id === id)
      const data = source && await imageData(source)
      if (!data) throw new Error(say(`参考图不可用：${source?.title ?? id}`, `Reference image unavailable: ${source?.title ?? id}`))
      return data
    }))
    if (!stillApproved()) throw new Error(say('图片节点已更改或停止。', 'The image draft changed or was stopped.'))
    emit('queue-image', target, {
      providerId: option.providerId, model: option.model, prompt: step.prompt,
      mode: inputs.length ? 'edit' : 'generate', size: '1024x1024', n: 1,
      ...(inputs.length ? { inputImages: inputs } : {}),
    })
  } else if (step.kind === 'video' && step.video) {
    const { sourceId, lastFrameId, referenceIds, videoReferenceIds, ...settings } = step.video
    await submitVideo({ ...target, sourceId, lastFrameId, referenceIds, videoReferenceIds, settings, prompt: step.prompt, model: step.model }, stillApproved)
  } else if (step.kind === 'audio') {
    const option = audioOptions.value.find(model => model.value === step.model)
    void submitAudio({ ...target, text: step.prompt, model: step.model, voice: defaultStudioSpeechVoice(option?.model, option?.audioAdapter), voices: {} })
  }
  const jobId = findTarget(target)?.node.jobId
  if (!jobId) throw new Error(findTarget(target)?.node.error || say('未能启动生成任务。', 'The generation job could not start.'))
  await waitForWorkflowJob(target, jobId, signal)
}

async function generateWorkflow (projectId: string, turn: CanvasConversationTurn, workflow: CanvasWorkflowRun, controller: AbortController, concurrency: number) {
  workflow.state = 'running'
  const running = new Map<string, CanvasWorkflowOperation>()
  await executeCanvasSteps(workflow.steps, concurrency, step => runWorkflowStep(projectId, step, controller.signal), (step, state, detail) => {
    const kind = step.kind === 'capture' ? step.capture?.frame === 'motion' ? 'video' : 'image' : step.kind
    const title = findTarget({ projectId, nodeId: step.nodeId })?.node.title ?? labels.value[kind]
    const label = step.capture?.frame === 'motion' ? say('渲染运镜动画', 'Render motion animation')
      : step.kind === 'capture' ? say('渲染构图帧', 'Render camera frame') : say('生成素材', 'Generate media')
    const operation = running.get(step.nodeId) ?? logOperation(turn, `generate:${step.nodeId}`, `${label} · ${title}`)
    operation.nodeId = step.nodeId
    if (state === 'running') running.set(step.nodeId, operation)
    else {
      running.delete(step.nodeId)
      const progress = detail || (state === 'skipped' ? controller.signal.aborted ? say('已停止。', 'Stopped.') : say('上游素材未就绪。', 'An upstream asset was not available.') : undefined)
      completeOperation(operation, state === 'done' ? 'done' : 'error', progress)
      if (state === 'done') workflow.completed += 1
      else workflow.failed += 1
    }
    workflow.current = [...running.values()].map(item => item.label.split(' · ').at(-1)).join(' / ')
  }, controller.signal)
  workflow.current = undefined
  workflow.state = controller.signal.aborted ? 'skipped' : 'done'
  if (!workbenchDisposed && projects.value.some(item => item.id === projectId)) {
    const status = controller.signal.aborted ? say('已停止后续生成。', 'Remaining generation stopped.')
      : say(`生成结果：${workflow.completed} 项完成，${workflow.failed} 项失败或跳过。`, `Generation: ${workflow.completed} completed, ${workflow.failed} failed or skipped.`)
    turn.reply = [turn.reply, status].filter(Boolean).join('\n\n')
    save()
  }
  if (workflowControllers.get(projectId) === controller) workflowControllers.delete(projectId)
}

function approveWorkflow () {
  const project = activeProject.value
  const workflow = activeWorkflow.value
  const controller = project ? workflowControllers.get(project.id) : undefined
  const turn = project?.conversation?.find(item => item.id === workflow?.id)
  if (!project || workflow?.state !== 'review' || !controller || !turn) return
  workflow.steps = orderStoryboardSteps(project, workflow.steps.map(step => {
    const target = findTarget({ projectId: project.id, nodeId: step.nodeId })
    return (target && canvasDraftStep(project, target.node, workflowModels)) || step
  }))
  workflow.unavailable = workflow.steps.filter(step => step.issue).length
  void generateWorkflow(project.id, turn, workflow, controller, 1)
}

function skipWorkflow () {
  if (activeWorkflow.value?.state === 'review') stopWorkflow()
}

function stopWorkflow (projectId = activeId.value) {
  if (!projectId) return
  const workflow = workflows.value.get(projectId)
  if (!workflow || !['planning', 'review', 'running'].includes(workflow.state)) return
  workflowControllers.get(projectId)?.abort()
  const turn = projects.value.find(project => project.id === projectId)?.conversation?.find(item => item.id === workflow.id)
  if (workflow.state === 'planning' && workflow.id) {
    void services.stopCreativeCanvasAgent?.(workflow.id).catch(() => {})
    if (turn) turn.reply = say('已停止规划，保留已添加的节点。', 'Planning stopped. Existing nodes were kept.')
    for (const operation of turn?.operations ?? []) {
      if (operation.state === 'running') Object.assign(operation, { state: 'error', detail: say('已停止。', 'Stopped.'), endedAt: Date.now() })
    }
    save()
  } else if (turn && workflow.state === 'review') {
    turn.reply = [turn.reply, say('已保留草稿，未提交生成。', 'Drafts kept. No media jobs were submitted.')].filter(Boolean).join('\n\n')
    save()
  }
  workflow.state = 'skipped'
  workflowControllers.delete(projectId)
}

function removeSelectedNodes () {
  const project = activeProject.value
  const ids = new Set(selectedIds.value)
  if (!project || !project.nodes.some(node => ids.has(node.id))) return
  mutate(project, () => {
    project.nodes = project.nodes.filter(node => !ids.has(node.id))
    project.edges = project.edges.filter(edge => !ids.has(edge.from) && !ids.has(edge.to))
    for (const node of project.nodes) {
      if (node.sourceId && ids.has(node.sourceId)) node.sourceId = undefined
    }
  })
  selectMany([])
  viewport.value?.focusCanvas()
}

function duplicateNode (id: string) {
  const node = activeProject.value?.nodes.find(item => item.id === id)
  if (!node) return
  const { kind, title, text, prompt, mime, assetId, src, directorState, voice, video } = node
  addNode(kind, { title: `${title} ${say('副本', 'copy')}`, text, prompt, mime, assetId, src, directorState, voice, video }, id, 'variant')
}

function editNode (id: string) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id)
  if (!project || !node) return
  nodeAgentId.value = null
  if (node.kind === 'image') return openImage(id)
  if (node.kind === 'video') { openVideo(id); return }
  if (node.kind === 'audio') { openAudio(id); return }
  if (node.kind === 'director' || node.kind === 'sequence') { previewNode(id); return }
  closeInspector()
  editor.value = { projectId: project.id, nodeId: id, title: node.title, text: node.text ?? '' }
}

async function focusAndEditNode (id: string) {
  const projectId = activeId.value
  selectNode(id)
  const node = activeProject.value?.nodes.find(item => item.id === id)
  if (node?.kind === 'video' && node.src) previewNode(id)
  else await editNode(id)
  await nextTick()
  if (activeId.value !== projectId || selectedId.value !== id) return
  viewport.value?.focus(id, {
    left: assetPicker.value ? assetPicker.value.offsetWidth + 32 : undefined,
    right: inspector.value ? inspector.value.offsetWidth + 32 : undefined,
  })
}

function activateCanvasNode (id: string) {
  const node = canvasNodes.value.find(item => item.id === id)
  if (node?.kind === 'video' && node.src) {
    selectNode(id)
    playVideoNode(id)
    return
  }
  viewport.value?.stopVideoPlayback()
  openNodeAgent(id)
}

function saveEditor () {
  const draft = editor.value
  if (!draft?.title.trim()) return
  const project = projects.value.find(item => item.id === draft.projectId)
  const node = project?.nodes.find(item => item.id === draft.nodeId)
  if (project && node) mutate(project, () => Object.assign(node, { title: draft.title.trim(), text: draft.text.trim() }))
  editor.value = null
}

function previewNode (id: string) {
  const node = canvasNodes.value.find(item => item.id === id)
  if (node?.kind === 'director' && activeProject.value) {
    closeInspector()
    nodeAgentId.value = null
    director.value = { projectId: activeProject.value.id, nodeId: id }
  }
  else if (node?.kind === 'sequence' && activeProject.value) {
    closeInspector()
    storyboard.value = { projectId: activeProject.value.id, nodeId: id }
  }
  else if (node?.kind === 'video' && node.src) playVideoNode(id)
  else if (node?.src) { closeInspector(); preview.value = node }
  else editNode(id)
}

function playVideoNode (id: string): void {
  const node = canvasNodes.value.find(item => item.id === id)
  if (node?.kind !== 'video' || !node.src) return
  closeInspector()
  nodeAgentId.value = null
  viewport.value?.playVideo(id)
}

function editPreviewImage () {
  const node = preview.value
  if (!node || node.kind !== 'image') return
  preview.value = null
  void nextTick(() => editNode(node.id))
}

function addStoryboardClip (nodeId: string) {
  if (storyboard.value) connect(nodeId, storyboard.value.nodeId, 'sequence')
}

function createStoryboardClip () {
  const node = storyboardNode.value
  const project = activeProject.value
  if (!node || !project) return
  const shotNumber = storyboardItems.value.length + 1
  const shot = placeAgentNode(project, { x: node.x - 280, y: node.y + 100 }, 'video', {
    title: say(`镜头 ${shotNumber}`, `Shot ${shotNumber}`), video: { mode: 'frames', duration: 5 },
  })
  connect(shot.id, node.id, 'sequence')
}

function editStoryboardClip (id: string, offset?: number) {
  const project = activeProject.value
  if (!project) return
  const items = storyboardItems.value
  const itemIndex = items.findIndex(item => item.edge.id === id)
  const position = project.edges.findIndex(edge => edge.id === id)
  if (itemIndex < 0 || position < 0) return
  if (offset === undefined) {
    mutate(project, () => project.edges.splice(position, 1))
    return
  }
  const other = items[itemIndex + offset]
  if (!other) return
  const otherPosition = project.edges.findIndex(edge => edge.id === other.edge.id)
  if (otherPosition < 0) return
  mutate(project, () => {
    const current = project.edges[position]
    project.edges[position] = project.edges[otherPosition]
    project.edges[otherPosition] = current
  })
}

function saveDirector (state: string) {
  const binding = director.value ? findTarget(director.value) : null
  if (binding) mutate(binding.project, () => { binding.node.directorState = state })
  director.value = null
}

function motionReferencesFor (id: string) {
  const project = activeProject.value
  return project ? canvasMotionReferences({ nodes: canvasNodes.value, edges: project.edges }, id) : []
}

function isProviderVideoReference (node: CanvasNode) {
  return node.kind === 'video' && Boolean(node.jobId && videoJobs.value.find(job => job.id === node.jobId && job.status === 'success' && job.remoteId))
}

function supportsNodeVideoReference (node: CanvasNode) {
  if (node.kind !== 'video') return false
  const model = node.providerId && node.model
    ? videoOptions.value.find(option => option.providerId === node.providerId && option.model === node.model)
    : videoOptions.value.find(option => !videoModelIssue(option.model, { mode: 'text', videoAdapter: option.videoAdapter }))
  return model ? Boolean(model.videoReferenceInput ?? supportsVideoReferenceInput(model.model)) : false
}

function providerVideoReferencesFor (project: CanvasProject, nodeId: string) {
  const ids = new Set(project.edges.filter(edge => edge.to === nodeId && edge.role === 'video-reference').map(edge => edge.from))
  const generated = project.nodes.filter(node => ids.has(node.id) && node.kind === 'video' && isProviderVideoReference(node))
  return generated.map(node => ({ ...node, src: node.src }))
}

function referenceVideoNodesFor (nodeId: string) {
  const project = activeProject.value
  const target = project?.nodes.find(node => node.id === nodeId)
  return project && target?.kind === 'video' && supportsNodeVideoReference(target) ? providerVideoReferencesFor(project, nodeId) : []
}

async function storeDirectorCapture (blob: Blob, title: string, kind: 'image' | 'video' = 'image') {
  const mime = kind === 'video' ? 'video/webm' : 'image/png'
  const resource = { id: crypto.randomUUID(), title: `${title}.${kind === 'video' ? 'webm' : 'png'}`, mime, blob }
  await saveCanvasResource(resource)
  if (!workbenchDisposed) resources.value.push({ ...resource, src: URL.createObjectURL(blob) })
  return resource
}

async function captureDirector (blob: Blob, state: string, frame: DirectorFrame = 'current', kind: 'image' | 'video' = 'image') {
  const target = director.value
  if (!target) return
  const binding = findTarget(target)
  if (!binding) return
  const previousState = binding.node.directorState
  const label = kind === 'video' ? say('位移动画', 'Motion reference')
    : frame === 'start' ? say('首帧', 'First frame') : frame === 'end' ? say('尾帧', 'Last frame') : say('截图', 'Capture')
  const title = `${binding.node.title} · ${label}`
  try {
    const resource = await storeDirectorCapture(blob, title, kind)
    const latest = findTarget(target)
    if (!latest || workbenchDisposed) return
    if (director.value === target && latest.node.directorState === previousState && state !== previousState) {
      mutate(latest.project, () => { latest.node.directorState = state })
    }
    placeAgentNode(latest.project, { x: 0, y: 0 }, kind, { title, assetId: resource.id, mime: resource.mime }, latest.node.id, 'camera-capture')
  } catch {
    alert.value = say('无法保存导演构图导出。', 'Could not save the director export.')
  }
}

function addMaterial (source: ImageLibraryItem | ImageLibraryEntry) {
  const src = source.fullUrl || ('dataUrl' in source ? source.dataUrl : undefined)
  return addNode('image', {
    title: source.prompt.trim().slice(0, 72) || labels.value.image,
    prompt: source.prompt, assetId: source.id, mime: 'image/*', src
  })
}

function videoMaterialTitle (job: CreativeCanvasVideoJob) {
  return findTarget(job)?.node.title || job.title || `${say('生成视频', 'Generated video')} · ${job.id.slice(0, 8)}`
}

function getProjectFolder (projectId: string) {
  return projects.value.find(project => project.id === projectId)?.title.trim().slice(0, 160) || undefined
}

function addVideoMaterial (job: CreativeCanvasVideoJob) {
  if (job.src && job.status === 'success') addNode('video', {
    title: videoMaterialTitle(job), src: job.src, mime: 'video/mp4', jobId: job.id, status: 'success', providerId: job.providerId, model: job.model
  })
}

function useAsset (asset: StudioMediaAsset) {
  if (asset.origin === 'imported') useResource(asset.id)
  else if (asset.kind === 'audio') addNode('audio', { title: asset.title, src: asset.src, mime: 'audio/mpeg' })
  else {
    const job = videoJobs.value.find(item => item.id === asset.id)
    if (job) addVideoMaterial(job)
  }
}

function useResource (id: string) {
  const resource = resources.value.find(item => item.id === id)
  if (resource) addNode(resourceKind(resource.mime), {
    title: resource.title, assetId: id, mime: resource.mime
  })
}

const allowedMediaTypes = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/opus', 'audio/flac', 'audio/webm', 'audio/x-m4a'
])

async function importResources (event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  const quick = !activeProject.value && libraryView.value === 'quick'
  if (!activeProject.value && !quick) return
  alert.value = ''
  for (const file of files) {
    if (!allowedMediaTypes.has(file.type) || (quick && !file.type.startsWith('image/')) || file.size > 100 * 1024 * 1024 || !file.size) {
      alert.value = say('请选择受支持的图片、视频或音频，大小不超过 100 MB。', 'Choose a supported image, video or audio file up to 100 MB.')
      continue
    }
    const resource = { id: crypto.randomUUID(), title: file.name, mime: file.type, blob: file }
    try {
      await saveCanvasResource(resource)
      if (!workbenchDisposed) {
        const visible = { ...resource, src: URL.createObjectURL(file) }
        resources.value.push(visible)
        if (quick) appendQuickReference(visible)
      }
    } catch {
      alert.value = say('导入失败。请检查本地存储空间。', 'Import failed. Check local storage.')
    }
  }
}

async function removeResource (id: string) {
  if (projects.value.some(project => project.nodes.some(node => node.assetId === id))) {
    alert.value = say('此资源仍被画布引用，请先移除相关节点。', 'A canvas still references this resource. Remove its nodes first.')
    return
  }
  const resource = resources.value.find(item => item.id === id)
  if (!resource) return
  try {
    await deleteCanvasResource(id)
    URL.revokeObjectURL(resource.src)
    resources.value = resources.value.filter(item => item.id !== id)
    removeQuickReference(id)
  } catch {
    alert.value = say('无法删除资源。', 'Could not remove the resource.')
  }
}

async function imageData (node: CanvasNode): Promise<string | undefined> {
  const resource = resources.value.find(item => item.id === node.assetId && item.mime.startsWith('image/'))
  if (resource) return fileToDataUrl(new File([resource.blob], resource.title, { type: resource.mime }), say('无法读取图片', 'Unable to read image'))
  if (node.src?.startsWith('data:image/')) return node.src
  if (node.assetId) return (await services.getImageLibraryData?.(node.assetId))?.dataUrl
}

async function videoInputData (data: string, title: string) {
  const usable = /^data:image\/(?:png|jpeg|webp);base64,/.test(data) && data.length < 20_000_000 ? data : await downscaleAgentImage(data)
  if (!usable) throw new Error(say(`视频参考图不可用：${title}`, `Video reference image unavailable: ${title}`))
  return usable
}

async function openImage (id: string, variant = false) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id)
  if (!project || !node) return
  try {
    let target = node
    const references = canvasImageReferences(project, node)
    const useSelf = Boolean(variant || (!references.length && (node.src || node.assetId)))
    const sources = useSelf ? [node, ...(variant ? references : [])] : [
      ...(node.kind === 'image' && (node.src || node.assetId) ? [node] : []),
      ...references,
    ]
    if (sources.length > MAX_STUDIO_INPUT_IMAGES) throw new Error(say(`图像编辑最多使用 ${MAX_STUDIO_INPUT_IMAGES} 张参考图，请减少入线。`, `Image editing supports up to ${MAX_STUDIO_INPUT_IMAGES} reference images. Remove extra links.`))
    const inputs = await Promise.all(sources.map(async source => {
      const input = await imageData(source)
      if (!input) throw new Error(say(`参考图「${source.title}」不可用。`, `Reference image “${source.title}” is unavailable.`))
      return input
    }))
    if (activeProject.value?.id !== project.id || !project.nodes.some(item => item.id === id)) return
    closeInspector()
    if (useSelf && variant) {
      const variantNode = addNode('image', { title: say('图片变体', 'Image variant'), sourceId: node.id }, node.id, 'image-reference')
      if (!variantNode) return
      target = variantNode
    }
    emit('image-settings', { projectId: project.id, nodeId: target.id }, target, inputs)
  } catch (error) {
    alert.value = error instanceof Error ? error.message : String(error)
  }
}

function newNode (kind: CanvasKind) {
  const node = addNode(kind)
  if (!node) return
  closeInspector()
  openNodeAgent(node.id, true)
}

function findTarget (target: ImageTarget) {
  const project = projects.value.find(item => item.id === target.projectId)
  const node = project?.nodes.find(item => item.id === target.nodeId)
  return project && node ? { project, node } : null
}

function canSubmitImage (target: ImageTarget) {
  const node = findTarget(target)?.node
  return node?.kind === 'image' && node.status !== 'queued' && node.status !== 'running'
}

function trackImage (target: ImageTarget, task: ImageStudioTask) {
  const binding = findTarget(target)
  if (!binding) return
  mutate(binding.project, () => Object.assign(binding.node, {
    jobId: task.id, status: task.status, prompt: task.request.prompt, providerId: task.request.providerId, model: task.request.model
  }), false)
}

function syncImageJobs () {
  const jobs = new Map(props.tasks.map(task => [task.id, task]))
  for (const project of projects.value) {
    for (const node of [...project.nodes]) {
      if (node.kind !== 'image' || !node.jobId || node.status === 'success') continue
      const task = jobs.get(node.jobId)
      if (!task) {
        if (props.tasksLoaded && (node.status === 'running' || node.status === 'queued')) {
          mutate(project, () => Object.assign(node, {
            status: 'error', error: say('原图片任务已中断。可从节点重试。', 'The original image job was interrupted. Retry from the node.')
          }), false)
        }
        continue
      }
      if (node.status === task.status && node.error === task.error) continue
      mutate(project, () => {
        node.status = task.status
        node.error = task.error
        if (task.status !== 'success') return
        for (const [index, entry] of task.entries.entries()) {
          const fields = { src: entry.fullUrl ?? entry.dataUrl, assetId: entry.id, mime: 'image/*' }
          if (index === 0) Object.assign(node, fields)
          else {
            const sibling = createNode('image', `${node.title} ${index + 1}`, { x: node.x, y: node.y + (node.height + 42) * index }, fields)
            project.nodes.push(sibling)
            project.edges.push({ id: crypto.randomUUID(), from: node.id, to: sibling.id, role: 'variant' })
          }
        }
      }, false)
    }
  }
}

function openVideo (id: string) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id)
  if (!project || !node) return
  closeInspector()
  videoForm.value = {
    projectId: project.id, nodeId: id, ...canvasVideoInputs(project, node), settings: { ...canvasVideoSettings(project, node) },
    videoReferenceIds: canvasVideoInputs(project, node).videoReferenceIds,
    prompt: node.prompt ?? '', model: videoOptions.value.find(option => option.providerId === node.providerId && option.model === node.model)?.value ?? videoOptions.value[0]?.value ?? '',
  }
}

function imageToVideo (id: string) {
  const node = addNode('video', { sourceId: id }, id, 'first-frame')
  if (!node) return
  closeInspector()
  openNodeAgent(node.id, true)
}

function openAudio (id: string) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id && item.kind === 'audio')
  if (!project || !node) return
  closeInspector()
  const matchedModel = audioOptions.value.find(option => option.providerId === node.providerId && option.model === node.model)
  const model = matchedModel ?? audioOptions.value[0]
  const voice = normalizeStudioSpeechVoice(matchedModel ? node.voice : undefined, model?.model, model?.audioAdapter)
  const source = project.nodes.find(item => item.id === node.sourceId && item.kind === 'note')
  audioForm.value = {
    projectId: project.id, nodeId: id, text: node.prompt ?? node.text ?? source?.text ?? '', model: model?.value ?? '', voice,
    voices: model?.value ? { [model.value]: voice } : {}
  }
}

function changeAudioModel (event: Event) {
  const form = audioForm.value
  const modelValue = (event.target as HTMLSelectElement).value
  if (!form || !modelValue || form.model === modelValue) return
  if (form.model) form.voices[form.model] = form.voice
  const option = audioOptions.value.find(model => model.value === modelValue)
  form.model = modelValue
  form.voice = form.voices[modelValue] ?? defaultStudioSpeechVoice(option?.model, option?.audioAdapter)
}

function applyAudioAsset (node: CanvasNode, asset: CreativeCanvasAudioAsset) {
  Object.assign(node, { src: asset.src, mime: 'audio/mpeg', status: 'success', error: undefined })
}

async function submitAudio (form = audioForm.value) {
  const api = services
  if (!form || !api?.generateCreativeCanvasAudio || !form.text.trim() || form.text.length > STUDIO_SPEECH_TEXT_LIMIT) return
  const binding = findTarget(form)
  const option = audioOptions.value.find(item => item.value === form.model)
  if (!binding || binding.node.kind !== 'audio' || binding.node.status === 'running' || !option) return
  const id = crypto.randomUUID()
  requestedAudioJobs.add(id)
  mutate(binding.project, () => Object.assign(binding.node, {
    jobId: id, status: 'running', error: undefined, prompt: form.text.trim(), voice: form.voice,
    providerId: option.providerId, model: option.model
  }), false)
  if (audioForm.value?.nodeId === form.nodeId) audioForm.value = null
  alert.value = ''
  try {
    const asset = await api.generateCreativeCanvasAudio({
      id, title: binding.node.title, folder: binding.project.title.trim().slice(0, 160) || undefined,
      text: form.text.trim(), voice: form.voice, providerId: option.providerId, model: option.model
    })
    audioMaterials.value = [asset, ...audioMaterials.value.filter(item => item.id !== asset.id)]
    const latest = findTarget(form)
    if (latest?.node.jobId === id) mutate(latest.project, () => applyAudioAsset(latest.node, asset), false)
  } catch (error) {
    const latest = findTarget(form)
    if (!latest || latest.node.jobId !== id) return
    const message = error instanceof Error ? error.message : String(error)
    mutate(latest.project, () => Object.assign(latest.node, { status: 'error', error: message }), false)
    if (latest.project.id === activeId.value) alert.value = message
  } finally {
    requestedAudioJobs.delete(id)
  }
}

async function refreshAudio (force = false) {
  const api = services
  if (!api?.listCreativeCanvasAudio || audioPollActive) return
  if (!force && !props.queueOpen && !requestedAudioJobs.size && !audioJobs.value.some(job => job.status === 'running') &&
      !projects.value.some(project => project.nodes.some(node => node.kind === 'audio' && node.status === 'running'))) return
  audioPollActive = true
  try {
    const { assets, runningIds, jobs } = await api.listCreativeCanvasAudio()
    if (workbenchDisposed) return
    audioMaterials.value = assets
    audioJobs.value = jobs ?? []
    const index = new Map(assets.map(asset => [asset.id, asset]))
    const running = new Set(runningIds)
    for (const project of projects.value) {
      for (const node of project.nodes) {
        if (node.kind !== 'audio' || node.status !== 'running' || !node.jobId || running.has(node.jobId) || requestedAudioJobs.has(node.jobId)) continue
        const asset = index.get(node.jobId)
        if (asset) mutate(project, () => applyAudioAsset(node, asset), false)
        else mutate(project, () => Object.assign(node, {
          status: 'error', error: say('原音频任务已中断，可手动重试。', 'The original audio job was interrupted. Retry manually.')
        }), false)
      }
    }
  } catch {
    return
  } finally {
    audioPollActive = false
  }
}

function boundVideoForm (form: VideoForm) {
  const binding = findTarget(form)
  const settings = normalizeVideoSettings(form.settings)
  if (!binding || binding.node.kind !== 'video' || !settings || binding.node.status === 'queued' || binding.node.status === 'running') return
  const sourceId = settings.mode === 'frames' ? form.sourceId : ''
  const lastFrameId = settings.mode === 'frames' ? form.lastFrameId : ''
  const referenceIds = settings.mode === 'references' || settings.mode === 'video-references' ? [...new Set(form.referenceIds)] : []
  const videoReferenceIds = settings.mode === 'video-references' ? [...new Set(form.videoReferenceIds ?? [])] : []
  const option = videoOptions.value.find(item => item.value === form.model)
  const modelForLimits = option?.model ?? form.model
  const images = new Map(binding.project.nodes.filter(node => node.kind === 'image').map(node => [node.id, node]))
  const inputs = [sourceId, lastFrameId, ...referenceIds].filter(Boolean)
  if (referenceIds.length > maxVideoReferenceImages(modelForLimits) || inputs.some(id => !images.has(id))) return
  const compatibleVideoReferences = providerVideoReferencesFor(binding.project, form.nodeId).filter(node => node.providerId === option?.providerId)
  if (videoReferenceIds.length > maxVideoReferenceVideos(modelForLimits) || videoReferenceIds.some(id => !compatibleVideoReferences.some(node => node.id === id))) return
  if (settings.mode === 'video-references' && !option?.videoReferenceInput) return
  return { ...binding, settings, images, sourceId, lastFrameId, referenceIds, videoReferenceIds, option }
}

function applyVideoForm (draft: NonNullable<ReturnType<typeof boundVideoForm>>, prompt: string) {
  const { node, project, settings, sourceId, lastFrameId, referenceIds, videoReferenceIds, option } = draft
  Object.assign(node, { prompt: prompt.trim() || undefined, providerId: option?.providerId, model: option?.model, video: settings, sourceId: sourceId || undefined })
  const previous = project.edges.filter(edge => edge.to === node.id && (edge.role === 'first-frame' || edge.role === 'last-frame' || edge.role === 'image-reference' || edge.role === 'video-reference'))
  project.edges = project.edges.filter(edge => !previous.includes(edge))
  const addInput = (id: string, role: string) => {
    if (!id) return
    project.edges.push(previous.find(edge => edge.from === id && edge.role === role) ?? { id: crypto.randomUUID(), from: id, to: node.id, role })
  }
  addInput(sourceId, 'first-frame')
  addInput(lastFrameId, 'last-frame')
  for (const id of referenceIds) addInput(id, 'image-reference')
  for (const id of videoReferenceIds) addInput(id, 'video-reference')
}

function saveVideoForm (form: VideoForm) {
  const draft = boundVideoForm(form)
  if (!draft || submittingVideos.has(form.nodeId)) return
  mutate(draft.project, () => applyVideoForm(draft, form.prompt))
  videoForm.value = null
}

async function submitVideo (form: VideoForm, stillApproved?: () => boolean) {
  const submit = services.submitCreativeCanvasVideo
  const draft = boundVideoForm(form)
  if (!submit || !draft?.option || submittingVideos.has(form.nodeId)) throw new Error(say('视频节点或模型不可用。', 'The video node or model is unavailable.'))
  const { option, settings, sourceId, lastFrameId, referenceIds, videoReferenceIds, images } = draft
  if ((settings.mode === 'frames' && !sourceId) || (settings.mode === 'references' && !referenceIds.length) ||
      (settings.mode === 'video-references' && !videoReferenceIds.length)) {
    throw new Error(say('请选择该模式对应的图片。', 'Choose image inputs for this mode.'))
  }
  const issue = videoModelIssue(option.model, {
    ...settings, hasLastFrame: Boolean(lastFrameId), referenceImageCount: referenceIds.length,
    referenceVideoCount: videoReferenceIds.length, supportsVideoReferenceInput: option.videoReferenceInput, videoAdapter: option.videoAdapter
  })
  if (issue) throw new Error(issue)
  const prompt = [form.prompt.trim(), settings.motion ? `Camera: ${settings.motion}` : ''].filter(Boolean).join('\n')
  if (!form.prompt.trim() || Array.from(prompt).length > 2000) throw new Error(say('请输入不超过 2000 字的镜头提示词（含运镜）。', 'Enter a shot prompt of up to 2,000 characters, including camera motion.'))
  submittingVideos.add(form.nodeId)
  try {
    const loadImage = async (id: string) => {
      const source = images.get(id)
      const data = source && await imageData(source)
      if (!data) throw new Error(say(`图片不可用：${source?.title ?? id}`, `Image unavailable: ${source?.title ?? id}`))
      return videoInputData(data, source?.title ?? id)
    }
    const [sourceDataUrl, lastFrameDataUrl, referenceImageDataUrls] = await Promise.all([
      sourceId ? loadImage(sourceId) : undefined, lastFrameId ? loadImage(lastFrameId) : undefined,
      referenceIds.length ? Promise.all(referenceIds.map(loadImage)) : undefined,
    ])
    const referenceVideoJobIds = videoReferenceIds.flatMap(nodeId => {
      const source = draft.project.nodes.find(node => node.id === nodeId)
      return source?.jobId ? [source.jobId] : []
    })
    if (settings.mode === 'video-references' && (!option.videoReferenceInput || referenceVideoJobIds.length !== videoReferenceIds.length)) {
      throw new Error(say('请选择兼容模型和已完成的视频参考。', 'Choose a compatible model and completed video references.'))
    }
    const binding = findTarget(form)
    if (!binding || binding.node !== draft.node || workbenchDisposed || (stillApproved && !stillApproved())) {
      throw new Error(say('视频节点已更改或停止。', 'The video draft changed or was stopped.'))
    }
    const id = crypto.randomUUID()
    const previousJobId = binding.node.jobId
    mutate(binding.project, () => {
      applyVideoForm(draft, form.prompt)
      Object.assign(binding.node, { jobId: id, status: 'queued', error: undefined, mime: 'video/mp4' })
    }, false)
    const job = await submit({
      id, projectId: form.projectId, nodeId: form.nodeId,
      providerId: option.providerId, model: option.model, title: binding.node.title.trim() || undefined,
      folder: binding.project.title.trim().slice(0, 160) || undefined, prompt, sourceDataUrl, lastFrameDataUrl, referenceImageDataUrls,
      referenceVideoJobIds: referenceVideoJobIds.length ? referenceVideoJobIds : undefined,
      duration: settings.duration, referenceTaskType: settings.referenceTaskType, ratio: settings.ratio, resolution: settings.resolution, seed: settings.seed, generateAudio: settings.generateAudio,
    }).catch(async error => {
      const recorded = await services.listCreativeCanvasVideos?.().then(jobs => jobs.find(job => job.id === id), () => undefined)
      if (recorded) return recorded
      if (binding.node.jobId === id) {
        mutate(binding.project, () => Object.assign(binding.node, {
          jobId: previousJobId, status: 'error', error: error instanceof Error ? error.message : String(error)
        }), false)
      }
      throw error
    })
    recordVideoJob(job)
    if (videoForm.value?.nodeId === form.nodeId && videoForm.value.projectId === form.projectId) videoForm.value = null
  } finally {
    submittingVideos.delete(form.nodeId)
  }
}

function submitManualVideo (form: VideoForm) {
  alert.value = ''
  void submitVideo(form).catch(error => { alert.value = error instanceof Error ? error.message : String(error) })
}

function applyVideoJobs (jobs: CreativeCanvasVideoJob[]) {
  for (const job of jobs) {
    const binding = findTarget(job)
    if (!binding || binding.node.kind !== 'video' || binding.node.jobId !== job.id) continue
    if (binding.node.status === job.status && binding.node.src === job.src && binding.node.error === job.error) continue
    mutate(binding.project, () => Object.assign(binding.node, { status: job.status, src: job.src, error: job.error }), false)
  }
}

function recordVideoJob (job: CreativeCanvasVideoJob) {
  videoJobs.value = [job, ...videoJobs.value.filter(item => item.id !== job.id)]
  applyVideoJobs([job])
}

async function pollVideo (refresh = false) {
  if (videoPollActive || !services.listCreativeCanvasVideos) return
  if (!refresh && !props.queueOpen && !videoJobs.value.some(job => job.status === 'queued' || job.status === 'running') &&
      !projects.value.some(project => project.nodes.some(node => node.kind === 'video' && node.jobId && ['queued', 'running'].includes(node.status ?? '')))) return
  videoPollActive = true
  try {
    const jobs = await services.listCreativeCanvasVideos()
    if (workbenchDisposed) return
    videoJobs.value = [...jobs].reverse()
    applyVideoJobs(jobs)
  } catch {
    return
  } finally {
    videoPollActive = false
  }
}

function appendQuickReference (reference: QuickMediaReference) {
  if (quickDraftReferences.value.some(item => item.id === reference.id)) return
  if (quickDraftReferences.value.length >= MAX_VIDEO_REFERENCE_IMAGES) {
    quickError.value = say(`最多选择 ${MAX_VIDEO_REFERENCE_IMAGES} 张图片。`, `Select up to ${MAX_VIDEO_REFERENCE_IMAGES} images.`)
    return
  }
  quickError.value = ''
  quickDraftReferences.value.push({ id: reference.id, title: reference.title, src: reference.src })
}

function addQuickLibraryImage (image: ImageLibraryItem) {
  appendQuickReference({ id: image.id, title: quickTitle(image.prompt) || labels.value.image, src: image.fullUrl || image.thumbUrl })
}

function removeQuickReference (id: string) {
  quickError.value = ''
  quickDraftReferences.value = quickDraftReferences.value.filter(item => item.id !== id)
}

function restoreQuickReferences (references: QuickMediaReference[]) {
  quickError.value = ''
  quickNotice.value = ''
  quickDraftReferences.value = references
}

async function quickReferenceData (id: string, video = false) {
  const entry = quickDraftReferences.value.find(item => item.id === id)
  const resource = entry && resources.value.find(item => item.id === id && item.mime.startsWith('image/'))
  const data = resource
    ? await fileToDataUrl(new File([resource.blob], resource.title, { type: resource.mime }), say('无法读取图片', 'Unable to read image'))
    : entry?.src.startsWith('data:image/') && id.startsWith('original:') ? entry.src
      : entry && (await services.getImageLibraryData?.(id))?.dataUrl
  if (!data) throw new Error(say(`图片不可用：${entry?.title ?? id}`, `Image unavailable: ${entry?.title ?? id}`))
  return video ? videoInputData(data, entry?.title ?? id) : data
}

function quickImageGeneration (record: ImageStudioGenerateRequest | ImageLibraryEntry | ImageLibraryItem): QuickMediaGeneration | undefined {
  const { providerId, model, prompt, mode, size, aspectRatio, quality, outputFormat, negativePrompt } = record
  if (!providerId || !model || typeof prompt !== 'string' || (mode !== 'generate' && mode !== 'edit')) return
  return { kind: 'image', providerId, model, prompt, mode, size, aspectRatio, quality, outputFormat, negativePrompt, n: 'n' in record ? record.n : undefined }
}

function quickImagePreview (image: ImageLibraryEntry | ImageLibraryItem, request?: ImageStudioGenerateRequest): QuickMediaPreview {
  return {
    id: image.id, title: quickTitle(image.prompt) || labels.value.image,
    src: image.fullUrl || image.thumbUrl || '', thumbSrc: image.thumbUrl, kind: 'image', status: 'success',
    generation: quickImageGeneration(request ?? image),
  }
}

function quickAudioPreview (asset: CreativeCanvasAudioAsset): QuickMediaPreview {
  const saved = asset.generation
  return {
    id: asset.id, title: asset.title || labels.value.audio, src: asset.src, kind: 'audio', status: 'success',
    generation: saved && { kind: 'audio', providerId: saved.providerId, model: saved.model, prompt: saved.text, voice: saved.voice },
  }
}

async function loadQuickImageSources (id: string): Promise<QuickMediaReference[]> {
  const task = props.tasks.find(item => item.id === id || item.entries.some(entry => entry.id === id))
  const sources = task?.request.inputImages ?? (await services.getImageLibraryData?.(id))?.sourceDataUrls ?? []
  return sources.filter(src => src.startsWith('data:image/')).slice(0, MAX_STUDIO_INPUT_IMAGES).map((src, index) => ({
    id: `original:${id}:${index}`, src, title: say(`原参考图 ${index + 1}`, `Original reference ${index + 1}`),
  }))
}

function selectQuickLibraryImage (image: ImageLibraryItem) {
  quickGenerate.value?.selectLibraryPreview(quickImagePreview(image))
  quickPickerOpen.value = false
}

function previewQuickAsset (asset: StudioMediaAsset) {
  const { id, title, src, kind } = asset
  quickGenerate.value?.selectLibraryPreview({ id, title, src, kind, status: 'success' })
  quickPickerOpen.value = false
}

let quickLibraryRequest = 0
async function refreshQuickPreviewLibrary () {
  if (!services.queryImageLibrary) return
  const request = ++quickLibraryRequest
  try {
    const page = await services.queryImageLibrary({ folder: '*', limit: 40 })
    if (workbenchDisposed || request !== quickLibraryRequest) return
    quickLibraryImages.value = page.items.map(item => quickImagePreview(item))
  } catch {
    if (request === quickLibraryRequest) quickLibraryImages.value = []
  }
}

function quickTitle (prompt: string) {
  return prompt.trim().replace(/\s+/g, ' ').slice(0, 100)
}

async function submitQuickMedia (draft: QuickMediaDraft) {
  if (quickBusy.value) return
  quickBusy.value = true
  quickError.value = ''
  quickNotice.value = ''
  const accepted = say('已提交，可在任务队列查看。', 'Submitted. Track it in the task queue.')
  try {
    if (draft.kind === 'image') {
      const editing = draft.references.length > 0
      const model = workflowModels('image', editing).find(item => item.value === draft.model)
      if (!model || !services.generateStudioImage) throw new Error(say('图片生成服务暂不可用。', 'Image generation is unavailable.'))
      if (draft.references.length > MAX_STUDIO_INPUT_IMAGES) throw new Error(say('参考图数量超过上限。', 'Too many reference images.'))
      const inputImages = editing ? await Promise.all(draft.references.map(id => quickReferenceData(id))) : undefined
      if (workbenchDisposed) return
      emit('queue-quick-image', {
        providerId: model.providerId, model: model.model, mode: editing ? 'edit' : 'generate', prompt: draft.prompt,
        size: draft.size, aspectRatio: draft.aspectRatio, negativePrompt: draft.negativePrompt,
        quality: draft.quality, outputFormat: draft.outputFormat, n: draft.count, inputImages,
      })
      quickNotice.value = accepted
      return
    }
    if (draft.kind === 'audio') {
      const model = audioOptions.value.find(item => item.value === draft.model)
      const api = services.generateCreativeCanvasAudio
      if (!model || !api) throw new Error(say('配音生成服务暂不可用。', 'Speech generation is unavailable.'))
      const id = crypto.randomUUID()
      const pending = api({ id, title: quickTitle(draft.prompt), text: draft.prompt, voice: draft.voice,
        providerId: model.providerId, model: model.model })
      requestedAudioJobs.add(id)
      quickNotice.value = accepted
      void pending.then(asset => {
        if (!workbenchDisposed) audioMaterials.value = [asset, ...audioMaterials.value.filter(item => item.id !== asset.id)]
      }, error => {
        if (!workbenchDisposed) {
          quickNotice.value = ''
          quickError.value = error instanceof Error ? error.message : String(error)
        }
      }).finally(() => {
        requestedAudioJobs.delete(id)
        if (!workbenchDisposed) void refreshAudio(true)
      })
      return
    }
    const model = videoOptions.value.find(item => item.value === draft.model)
    const submit = services.submitCreativeCanvasVideo
    if (!model || !submit) throw new Error(say('视频生成服务暂不可用。', 'Video generation is unavailable.'))
    const settings = normalizeVideoSettings(draft.settings)
    if (!settings) throw new Error(say('视频参数无效。', 'Video parameters are invalid.'))
    const issue = videoModelIssue(model.model, { ...settings, hasLastFrame: Boolean(draft.lastFrameId), videoAdapter: model.videoAdapter })
    if (issue) throw new Error(issue)
    const [sourceDataUrl, lastFrameDataUrl, referenceImageDataUrls] = await Promise.all([
      settings.mode === 'frames' && draft.firstFrameId ? quickReferenceData(draft.firstFrameId, true) : undefined,
      settings.mode === 'frames' && draft.lastFrameId ? quickReferenceData(draft.lastFrameId, true) : undefined,
      settings.mode === 'references' ? Promise.all(draft.references.map(id => quickReferenceData(id, true))) : undefined,
    ])
    if (workbenchDisposed) return
    const id = crypto.randomUUID()
    const job = await submit({
      id, projectId: QUICK_MEDIA_PROJECT_ID, nodeId: id, providerId: model.providerId, model: model.model, title: quickTitle(draft.prompt),
      prompt: [draft.prompt.trim(), settings.motion ? `Camera: ${settings.motion}` : ''].filter(Boolean).join('\n'),
      sourceDataUrl, lastFrameDataUrl, referenceImageDataUrls,
      duration: settings.duration, ratio: settings.ratio, resolution: settings.resolution, seed: settings.seed, generateAudio: settings.generateAudio,
    })
    if (!workbenchDisposed) {
      recordVideoJob(job)
      quickNotice.value = accepted
    }
  } catch (error) {
    quickError.value = error instanceof Error ? error.message : String(error)
  } finally {
    quickBusy.value = false
  }
}

async function retryVideoTask (id: string) {
  const retry = services.retryCreativeCanvasVideo
  if (!retry) return
  const pending = retryingVideos.get(id)
  if (pending) return pending
  const task = retry(id).then(job => {
    if (workbenchDisposed) return
    const binding = findTarget(job)
    if (binding?.node.jobId === id) mutate(binding.project, () => { binding.node.jobId = job.id }, false)
    recordVideoJob(job)
  }).catch(error => {
    alert.value = error instanceof Error ? error.message : String(error)
    throw error
  }).finally(() => retryingVideos.delete(id))
  retryingVideos.set(id, task)
  return task
}

async function retryNode (id: string) {
  const node = activeProject.value?.nodes.find(item => item.id === id)
  if (!node?.jobId) return
  if (node.kind === 'image') {
    if (props.tasks.some(task => task.id === node.jobId)) emit('retry-image', node.jobId)
    else await openImage(id)
  } else if (node.kind === 'audio') {
    openAudio(id)
  } else if (node.kind === 'video') {
    await retryVideoTask(node.jobId).catch(() => undefined)
  }
}

watch(() => [props.tasksLoaded, props.tasks.map(task => [task.id, task.status, task.error])], syncImageJobs, { immediate: true })
watch(activeId, () => {
  selectMany([])
  nodeAnchor.value = null
  assetPickerOpen.value = false
  director.value = null
  videoForm.value = null
  closeInspector()
}, { flush: 'sync' })
watch([libraryView, assetPickerOpen, () => props.queueOpen], ([view, picking, queueOpen]) => {
  if (view !== 'quick') quickPickerOpen.value = false
  else void refreshQuickPreviewLibrary()
  if (view !== 'projects' || picking || queueOpen) { void pollVideo(true); void refreshAudio(true) }
})

watch(() => props.tasks.map(task => [task.id, task.status, task.entries.map(entry => entry.id)]), () => {
  if (libraryView.value === 'quick' && props.tasks.some(task => task.entries.length)) void refreshQuickPreviewLibrary()
})

onMounted(async () => {
  timer = setInterval(() => { void pollVideo(); void refreshAudio() }, 2400)
  void pollVideo(true)
  void refreshAudio(true)
  try {
    const stored = await listCanvasResources()
    if (workbenchDisposed) return
    const added = new Set(resources.value.map(resource => resource.id))
    resources.value.push(...stored.filter(resource => !added.has(resource.id)).map(resource => ({ ...resource, src: URL.createObjectURL(resource.blob) })))
  } catch {
    alert.value = say('无法读取本地资源库。', 'Could not open local resources.')
  }
})

onActivated(() => { void pollVideo(true); void refreshAudio(true) })

onUnmounted(() => {
  workbenchDisposed = true
  for (const projectId of workflowControllers.keys()) stopWorkflow(projectId)
  clearInterval(timer)
  for (const resource of resources.value) URL.revokeObjectURL(resource.src)
})

defineExpose({ hasOpenProject, addMaterial, openImage, trackImage, canSubmitImage, getProjectFolder })
</script>

<template>
  <div class="canvas-workbench">
    <header class="canvas-header ui-window-drag">
      <div class="canvas-project-title">
        <UiButton v-if="activeProject" variant="ghost" size="sm" type="button" class="canvas-back" @click="closeProject">
          <UiIcon name="arrow-left" /> {{ say('返回项目库', 'Back to projects') }}
        </UiButton>
        <UiIcon v-else name="palette" />
        <strong>{{ activeProject?.title ?? say('创作工作台', 'Creative Workbench') }}</strong>
      </div>
      <UiButtonGroup v-if="!activeProject" variant="segmented" class="studio-tabs" :aria-label="say('工作台视图', 'Workbench view')">
        <UiButton v-for="item in [
          { key: 'projects', title: say('项目库', 'Projects') },
          { key: 'materials', title: say('素材库', 'Assets') },
          { key: 'quick', title: say('快速生成', 'Quick Generate') },
        ] as const" :key="item.key" variant="ghost" size="row" :aria-pressed="libraryView === item.key" :class="{ 'view-active': libraryView === item.key }" :data-view="item.key"
          @click="libraryView = item.key">{{ item.title }}</UiButton>
      </UiButtonGroup>
      <div class="canvas-header-tools">
        <slot v-if="activeProject" name="workspace-tools" />
        <slot name="queue" :media-tasks="mediaTasks" :retry-video="retryVideoTask" />
      </div>
    </header>
    <div v-if="alert" class="canvas-alert" role="alert">
      <span>{{ alert }}</span><UiButton as-child variant="custom"><button type="button" :aria-label="say('关闭', 'Dismiss')" @click="alert = ''">×</button></UiButton>
    </div>
    <div class="canvas-body">
    <div class="canvas-layout">
    <section v-if="activeProject" ref="stage" class="canvas-stage" @pointerdown="closeNextMenuOnOutside" @keydown.esc="nextNodeMenu = null">
      <CreativeCanvasViewport :key="activeProject.id" ref="viewport" :nodes="canvasNodes" :edges="activeProject.edges" :selected-id="selectedId" :selected-ids="selectedIds"
        @select="selectNode" @select-many="selectMany" @move="moveNode" @move-many="moveNodes" @group="changeGroup"
      @node-click="activateCanvasNode" @dismiss-node-chat="nodeAgentId = null" @focus-agent="focusMainAgent" @open="focusAndEditNode"
        @video-playback-error="alert = say('视频无法播放，请确认素材格式并检查本机解码支持。', 'Video playback failed. Check its format and local decoder support.')"
        @remove-selection="removeSelectedNodes" @undo="restoreHistory('undo')" @redo="restoreHistory('redo')"
        @remove-edge="removeEdge" @connect="connectPorts" @next-node="openNextNode" @anchor="nodeAnchor = $event" />
      <div v-if="!activeProject.nodes.length" class="canvas-empty">
        <p>{{ say('从一个节点开始', 'Start with a node') }}</p>
        <UiButton variant="default" size="sm" @click="newNode('image')">{{ say('生成图片', 'Generate image') }}</UiButton>
        <UiButton variant="secondary" size="sm" @click="assetPickerOpen = true">{{ say('从素材库添加', 'Add from assets') }}</UiButton>
        <UiButton variant="ghost" size="sm" @click="pickLocalAssets">{{ say('导入文件', 'Import files') }}</UiButton>
        <UiButton variant="ghost" size="sm" class="canvas-example-button" @click="createConnectedExample">{{ say('添加连线示例', 'Add connected example') }}</UiButton>
      </div>
      <section class="canvas-project-agent" :aria-label="say('项目级创作 Agent', 'Project creative Agent')">
        <CreativeCanvasAgent :key="activeProject.id" ref="mainAgent" dialog-mode="main" :project="activeProject" :selected-id="selectedId" :selected-ids="selectedIds"
          :workflow="activeWorkflow"
          :language-model="agentLanguageModelValue" :language-models="agentLanguageModels" :image-models="agentImageModels" :video-models="videoOptions" :audio-models="audioOptions"
          :load-vision-images="loadAgentVisionImages"
          @select="selectNode($event, true)"
          @language-model="agentLanguageModelValue = $event"
          @run-agent="runAgent" @agent-permission="setAgentPermission" @stop-workflow="stopWorkflow()"
          @approve-workflow="approveWorkflow" @skip-workflow="skipWorkflow" />
      </section>
      <section v-if="nodeAgentNode" v-show="nodeAgentPosition" class="canvas-node-agent" :style="nodeAgentPosition ?? undefined" :aria-label="say('节点创作子对话', 'Node creative subdialog')">
        <CreativeCanvasAgent ref="nodeAgent" :key="`${activeProject.id}:${nodeAgentNode.id}`" dialog-mode="node" :project="activeProject"
          :selected-id="nodeAgentNode.id" :selected-ids="[nodeAgentNode.id]" :language-model="agentLanguageModelValue"
          :workflow="activeWorkflow"
          :image-references="nodeAgentReferences"
          :image-edit-models="imageEditModels"
          :language-models="agentLanguageModels" :image-models="agentImageModels" :video-models="videoOptions" :audio-models="audioOptions"
          :load-vision-images="loadAgentVisionImages"
          @select="selectNode($event, true)"
          @add-image-reference="addNodeImageReference"
          @run-agent="runAgent" @agent-permission="setAgentPermission" @stop-workflow="stopWorkflow()"
          @approve-workflow="approveWorkflow" @skip-workflow="skipWorkflow" />
      </section>
    </section>
    <CreativeCanvasLibraries v-else-if="libraryView === 'projects'" view="projects" :projects="projectSummaries" :active-id="null" :resources="[]"
      @create-project="newProject" @rename-project="renameProject" @open-project="openProject" @delete-project="removeProject"
    />
    <div v-else-if="libraryView === 'materials'" class="canvas-assets">
      <slot name="materials" :assets="assetEntries" :picker="false" />
    </div>
    <section v-show="!activeProject && libraryView === 'quick'" class="canvas-quick-view">
      <div class="canvas-quick-form">
        <CreativeCanvasQuickGenerate ref="quickGenerate" :image-models="imageGenerationModels" :image-edit-models="imageEditModels"
          :video-models="videoOptions" :audio-models="audioOptions" :references="quickDraftReferences" :previews="quickPreviewAssets"
          :busy="quickBusy" :error="quickError" :notice="quickNotice" :load-image-sources="loadQuickImageSources"
          @pick-assets="quickPickerOpen = !quickPickerOpen" @remove-reference="removeQuickReference" @restore-references="restoreQuickReferences" @submit="submitQuickMedia" />
      </div>
      <aside v-if="quickPickerOpen" class="canvas-quick-picker" :aria-label="say('选择参考图', 'Choose reference images')"
        @keydown.esc.stop="quickPickerOpen = false">
        <slot name="materials" :assets="quickReferenceAssets" :picker="true" :reference-picker="true"
          :import-assets="pickLocalAssets" :use-asset="appendQuickReference" :use-image="addQuickLibraryImage" :load-image="selectQuickLibraryImage"
          :preview-asset="previewQuickAsset" :close="() => { quickPickerOpen = false }" />
      </aside>
    </section>
    <UiInput as-child><input ref="importInput" type="file" :accept="activeProject ? 'image/png,image/jpeg,image/webp,image/gif,image/avif,video/mp4,video/webm,video/quicktime,audio/*' : 'image/png,image/jpeg,image/webp,image/gif,image/avif'" multiple hidden @change="importResources"></UiInput>
      <div v-if="activeProject && nextNodeMenu" ref="nextNodePanel" class="canvas-next-menu" :class="{ 'next-node-targets': pickingLinkTarget }"
      role="group" :aria-label="pickingLinkTarget ? say('连接到节点', 'Connect to a node') : say('添加下一个节点', 'Add next node')"
      :style="{ '--next-node-x': `${nextNodeMenu.screen.x}px`, '--next-node-y': `${nextNodeMenu.screen.y}px` }"
      @keydown.esc.stop.prevent="pickingLinkTarget ? backFromLinkTargets() : closeNextNodeMenu(true)">
      <header>
        <UiButton v-if="pickingLinkTarget" variant="ghost" size="icon-xs" type="button" :aria-label="say('返回节点菜单', 'Back to node menu')" @click="backFromLinkTargets"><UiIcon name="arrow-left" /></UiButton>
        <span>{{ pickingLinkTarget ? say('连接到节点', 'Connect to a node') : say('添加下一个节点', 'Add next node') }}</span>
        <UiButton variant="ghost" size="icon-xs" type="button" :aria-label="say('关闭', 'Close')" @click="closeNextNodeMenu(true)"><UiIcon name="x" /></UiButton>
      </header>
      <template v-if="pickingLinkTarget">
        <UiInput v-model="linkQuery" variant="search" class="next-node-search" :aria-label="say('搜索节点', 'Search nodes')"
          :placeholder="say('搜索节点', 'Search nodes')" @keydown.enter="connectOnlySearchResult" />
        <UiNativeSelect v-model="linkRole" class="next-node-role" :aria-label="say('连接类型', 'Connection type')">
          <option v-for="role in linkRoles" :key="role.value" :value="role.value">{{ role.title }}</option>
        </UiNativeSelect>
        <div class="next-node-list">
          <UiButton v-for="node in linkTargets" :key="node.id" variant="ghost" size="row" type="button" class="next-node-target" :title="node.title" @click="submitNodeLink(node.id)">
            <span>{{ node.title }}</span><small>{{ labels[node.kind] }}</small>
          </UiButton>
          <p v-if="!linkTargets.length" class="next-node-empty">{{ linkQuery.trim() ? say('没有匹配的节点', 'No matching nodes') : say('没有可连接的其他节点', 'No other nodes to connect') }}</p>
        </div>
      </template>
      <div v-else class="next-node-list">
        <UiButton v-for="kind in (['image', 'video', 'audio', 'note', 'director', 'sequence'] as const)" :key="kind" variant="ghost" size="row" type="button" class="next-node-option" :data-kind="kind" @click="addNextNode(kind)">{{ labels[kind] }}</UiButton>
        <UiButton variant="ghost" size="row" type="button" class="next-node-option next-node-link" @click="showLinkTargets">
          <UiIcon name="link" /><span>{{ say('连接到…', 'Connect to…') }}</span><UiIcon name="chevron-right" />
        </UiButton>
      </div>
    </div>
    <div v-if="activeProject" class="canvas-overlay" @pointerdown="closeNextMenuOnOutside" @keydown.esc="nextNodeMenu = null">
      <div ref="toolbar" class="canvas-creation">
        <CreativeCanvasActions :selected="canvasNodes.find(node => node.id === selectedId) ?? null" :selected-count="selectedIds.length"
          @add="newNode" @edit="editNode" @remove="removeSelectedNodes" @duplicate="duplicateNode"
          @image-to-video="imageToVideo" @retry="retryNode" @preview="previewNode">
          <template #assets>
            <UiButton variant="secondary" size="xs" type="button" class="canvas-materials-button" :title="say('从素材库添加', 'Add from assets')"
              :aria-expanded="assetPickerOpen" :aria-controls="assetPickerOpen ? 'canvas-asset-picker' : undefined" @click="assetPickerOpen = !assetPickerOpen">
              <UiIcon name="layers" /> {{ say('素材库', 'Assets') }}
            </UiButton>
          </template>
          <template #tools>
            <div class="canvas-history" role="group" :aria-label="say('编辑历史', 'Edit history')">
              <span :title="say('撤销 (⌘/Ctrl+Z)', 'Undo (⌘/Ctrl+Z)')">
                <UiButton variant="ghost" size="icon-xs" type="button" class="canvas-undo" :disabled="busy || !activeHistory?.undo.length"
                  :aria-label="say('撤销', 'Undo')" @click="restoreHistory('undo')"><UiIcon name="undo" /></UiButton>
              </span>
              <span :title="say('前进 (⌘/Ctrl+Shift+Z)', 'Redo (⌘/Ctrl+Shift+Z)')">
                <UiButton variant="ghost" size="icon-xs" type="button" class="canvas-redo" :disabled="busy || !activeHistory?.redo.length"
                  :aria-label="say('前进', 'Redo')" @click="restoreHistory('redo')"><UiIcon name="redo" /></UiButton>
              </span>
            </div>
            <UiButton v-if="canGroup" variant="secondary" size="xs" :title="say('编组 (⌘/Ctrl+G)', 'Group (⌘/Ctrl+G)')" @click="changeGroup(false)">{{ say(`编组 · ${selectedIds.length}`, `Group · ${selectedIds.length}`) }}</UiButton>
            <UiButton v-if="canUngroup" variant="secondary" size="xs" :title="say('解组 (⌘/Ctrl+Shift+G)', 'Ungroup (⌘/Ctrl+Shift+G)')" @click="changeGroup(true)">{{ say('解组', 'Ungroup') }}</UiButton>
          </template>
        </CreativeCanvasActions>
      </div>
      <div class="canvas-panels">
        <aside v-if="assetPickerOpen" id="canvas-asset-picker" ref="assetPicker" class="canvas-asset-picker" :aria-label="say('画布素材库', 'Canvas assets')" @keydown.esc.stop="closeAssetPicker">
          <slot name="materials" :assets="assetEntries" :picker="true" :import-assets="pickLocalAssets" :use-asset="useAsset"
            :remove-asset="(asset: StudioMediaAsset) => removeResource(asset.id)" :close="closeAssetPicker" />
        </aside>
        <aside v-if="imageSettingsOpen || videoForm || audioForm || editor || storyboard || preview" ref="inspector" class="canvas-inspector"
          :class="{ 'canvas-rich-inspector': videoForm || storyboard }" :aria-label="say('节点参数', 'Node properties')" @keydown.esc.stop="closeInspector">
    <slot v-if="imageSettingsOpen" name="image-settings" />
    <CreativeCanvasStoryboard v-else-if="storyboard && storyboardNode" :sequence="storyboardNode" :items="storyboardItems" :candidates="storyboardCandidates"
      @add="addStoryboardClip" @create="createStoryboardClip" @move="editStoryboardClip" @remove="editStoryboardClip"
      @edit="openVideo" @preview="previewNode" @close="storyboard = null" />
    <template v-else-if="editor">
      <form class="canvas-dialog" @submit.prevent="saveEditor">
        <header><strong>{{ say('编辑节点', 'Edit node') }}</strong><UiButton as-child variant="custom"><button type="button" @click="editor = null">×</button></UiButton></header>
        <label>{{ say('标题', 'Title') }}<UiInput as-child><input v-model="editor.title" maxlength="160" required></UiInput></label>
        <label>{{ say('内容', 'Content') }}<UiTextarea as-child><textarea v-model="editor.text" rows="5" maxlength="4000" /></UiTextarea></label>
        <UiButton type="submit" variant="default" size="sm">{{ say('保存', 'Save') }}</UiButton>
      </form>
    </template>
    <CreativeCanvasVideoSettings v-else-if="videoForm" :key="`${videoForm.projectId}:${videoForm.nodeId}`"
      :form="videoForm" :nodes="videoSources" :models="videoOptions" :motion-references="videoMotionReferences" :reference-videos="videoReferenceVideos"
      :busy="busy || ['queued', 'running'].includes(findTarget(videoForm)?.node.status ?? '')"
      :error="alert || findTarget(videoForm)?.node.error" @save="saveVideoForm" @submit="submitManualVideo" @close="videoForm = null" />
    <form v-else-if="audioForm" class="canvas-dialog canvas-audio-settings" @submit.prevent="submitAudio()">
      <header><strong>{{ say('音频参数', 'Audio properties') }}</strong><UiButton as-child variant="custom"><button type="button" :aria-label="say('关闭', 'Close')" @click="audioForm = null">×</button></UiButton></header>
      <label>{{ say('朗读文本', 'Script') }}<UiTextarea as-child><textarea v-model="audioForm.text" rows="6" :maxlength="STUDIO_SPEECH_TEXT_LIMIT" required /></UiTextarea></label>
      <label>{{ say('语音模型', 'Speech model') }}<UiNativeSelect as-child><select :value="audioForm.model" required @change="changeAudioModel">
        <option disabled value="">{{ say('在供应商 → 生成模型配置音频模型', 'Configure speech under Provider → Generation models') }}</option>
        <option v-for="option in audioOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select></UiNativeSelect></label>
      <p v-if="!audioOptions.length">{{ say('在「供应商 → 生成模型」为兼容语音模型启用音频生成。', 'Enable audio generation for a compatible speech model under Provider → Generation models.') }}</p>
      <label>{{ say('音色名称 / ID（可选）', 'Voice name / ID (optional)') }}<UiInput as-child><input v-model="audioForm.voice" maxlength="128" :placeholder="say('留空使用模型默认音色', 'Leave blank to use the model default')"></UiInput></label>
      <p>{{ say('不同模型的音色不通用；请按当前模型填写对应音色。', 'Voice IDs are model-specific. Enter a voice supported by the selected model.') }}</p>
      <p v-if="selected?.kind === 'audio' && selected.error" role="alert">{{ selected.error }}</p>
      <UiButton type="submit" variant="default" size="sm" :disabled="!audioOptions.length || !audioForm.text.trim() || selected?.status === 'running'">{{ say('生成配音', 'Generate narration') }}</UiButton>
    </form>
      <div v-else-if="preview" class="canvas-dialog canvas-preview">
        <header><strong>{{ preview.title }}</strong><UiButton as-child variant="custom"><button type="button" @click="preview = null">×</button></UiButton></header>
        <audio v-if="preview.kind === 'audio'" :src="preview.src" controls preload="metadata" :aria-label="preview.title" />
        <img v-if="preview.kind === 'image'" :src="preview.src" :alt="preview.title" @dblclick="editPreviewImage">
        <div class="canvas-preview-actions">
          <UiButton v-if="preview.kind === 'image'" variant="secondary" size="sm" @click="imageToVideo(preview.id); preview = null">{{ say('图生视频', 'Image to video') }}</UiButton>
          <UiButton as="a" variant="ghost" size="sm" :href="preview.src" :download="resources.find(resource => resource.id === preview?.assetId)?.title || (preview.kind === 'audio' && preview.src?.startsWith('creative-audio:') ? `${preview.title}.mp3` : preview.title)">{{ say('下载', 'Download') }}</UiButton>
        </div>
      </div>
        </aside>
      </div>
    </div>
    </div>
    <slot v-if="activeProject" name="workspace" />
    </div>
    <CreativeCanvasDirector v-if="director" :key="director.nodeId" :title="findTarget(director)?.node.title" :initial-state="directorState"
      @close="director = null" @save="saveDirector" @capture="captureDirector" @capture-video="(blob, state) => captureDirector(blob, state, 'current', 'video')" />
  </div>
</template>

<style scoped>
.canvas-workbench { display: flex; flex: 1; min-height: 0; flex-direction: column; color: var(--ui-ink); background: var(--ui-canvas); }
.canvas-header { display: grid; grid-template-columns: minmax(100px, 1fr) auto minmax(100px, 1fr); align-items: center; gap: 10px; padding: 7px 16px; background: var(--ui-surface); border-bottom: 1px solid var(--ui-stroke); }
.canvas-project-title, .canvas-header-tools { display: flex; min-width: 0; gap: 8px; align-items: center; }
.canvas-project-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.canvas-header-tools { grid-column: 3; justify-self: end; }
.view-active { color: var(--ui-accent-ink); background: var(--ui-field); }
.canvas-body, .canvas-layout { display: flex; flex: 1; min-height: 0; min-width: 0; }
.canvas-layout { position: relative; isolation: isolate; }
.canvas-stage { position: relative; isolation: isolate; flex: 1; min-width: 0; min-height: 0; overflow: hidden; container-type: inline-size; }
.canvas-assets { flex: 1; display: flex; min-width: 0; min-height: 0; padding: 14px 20px; }
.canvas-quick-view { flex: 1; display: flex; min-width: 0; min-height: 0; }
.canvas-quick-form { display: flex; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.canvas-quick-picker { display: flex; width: clamp(240px, 32%, 390px); min-height: 0; padding: 14px; border-inline-start: 1px solid var(--ui-stroke); background: var(--ui-surface); }
@media (max-width: 680px) {
  .canvas-quick-view { position: relative; }
  .canvas-quick-picker { position: absolute; z-index: 1; inset: 0 0 0 auto; width: min(320px, 85%); box-shadow: var(--ui-shadow-floating); }
}
.canvas-overlay { position: absolute; z-index: 5; inset: 14px 16px; display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 8px; pointer-events: none; }
.canvas-panels { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; min-height: 0; }
.canvas-panels > aside { min-width: 0; min-height: 0; pointer-events: auto; overflow: auto; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-panel); background: var(--ui-surface); box-shadow: var(--ui-shadow-floating); }
.canvas-asset-picker { grid-column: 1; display: flex; width: min(100%, clamp(230px, 24vw, 300px)); margin-bottom: 48px; padding: 12px; }
.canvas-inspector { grid-column: 2; justify-self: end; align-self: start; width: min(100%, clamp(230px, 30vw, 350px)); max-height: 100%; }
.canvas-rich-inspector { width: min(100%, clamp(280px, 40vw, 520px)); }
.canvas-inspector .canvas-dialog { width: auto; max-height: none; overflow: visible; border-radius: 0; padding: 16px; box-shadow: none; }
.canvas-next-menu { --next-node-width: min(178px, calc(100% - 16px)); --next-node-height: 270px; position: absolute; z-index: 6; left: clamp(8px, var(--next-node-x), calc(100% - var(--next-node-width) - 8px)); top: clamp(8px, var(--next-node-y), calc(100% - var(--next-node-height) - 8px)); display: flex; flex-direction: column; gap: 4px; width: var(--next-node-width); max-height: min(var(--next-node-height), calc(100% - 16px)); padding: 5px; background: var(--ui-floating); border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-control); box-shadow: var(--ui-shadow-floating); }
.canvas-next-menu.next-node-targets { --next-node-width: min(280px, calc(100% - 16px)); --next-node-height: 330px; }
.canvas-next-menu header { display: flex; align-items: center; gap: 4px; padding-inline-start: 5px; color: var(--ui-muted); font-size: 12px; }
.canvas-next-menu header span, .next-node-link span { flex: 1; }
.next-node-list { min-height: 0; overflow-y: auto; }
.next-node-option, .next-node-target { width: 100%; padding: 4px 8px; }
.next-node-link { border-top: 1px solid var(--ui-stroke); }
.next-node-target { justify-content: space-between; }
.next-node-target span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.next-node-target small { color: var(--ui-muted); white-space: nowrap; }
.next-node-empty { margin: 0; padding: 8px; color: var(--ui-muted); font-size: 12px; }
.canvas-next-menu :deep([data-slot='native-select-wrapper']), .canvas-next-menu :deep(.next-node-role) { width: 100%; }
.canvas-next-menu :deep(.next-node-role) { height: 30px; padding-block: 4px; }
.canvas-creation { justify-self: start; max-width: 100%; pointer-events: auto; }
.canvas-history { display: flex; align-items: center; gap: 2px; }
.canvas-history > span { display: flex; }
.canvas-materials-button[aria-expanded='true'] { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.canvas-project-agent { position: absolute; z-index: 2; left: 50%; bottom: 16px; width: min(560px, calc(100% - 32px)); transform: translateX(-50%); pointer-events: none; }
@container (max-width: 1080px) {
  .canvas-project-agent { bottom: 62px; }
}
.canvas-node-agent { position: absolute; z-index: 4; width: min(370px, calc(100% - 24px)); display: flex; }
.canvas-node-agent :deep(.creative-canvas-agent) { max-height: min(var(--node-agent-available-height), 54vh, 540px); padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
.canvas-empty { position: absolute; left: 50%; top: 32%; translate: -50% -50%; display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 6px; max-width: calc(100% - 32px); text-align: center; }
.canvas-empty p { flex: 0 0 100%; margin: 0 0 8px; color: var(--ui-muted); }
.canvas-alert { display: flex; justify-content: space-between; padding: 5px 14px; background: var(--ui-field); color: var(--ui-ink); }
.canvas-alert button, .canvas-dialog header button { border: 0; background: transparent; color: var(--ui-muted); padding: 1px 8px; cursor: pointer; }
.canvas-dialog { width: min(440px, 100%); display: grid; gap: 14px; max-height: 90vh; overflow: auto; padding: 20px; background: var(--ui-surface); border-radius: var(--ui-radius-panel); box-shadow: var(--ui-shadow-floating); }
.canvas-dialog header { display: flex; align-items: center; justify-content: space-between; }
.canvas-dialog label { display: grid; gap: 5px; }
.canvas-dialog :is(input, select, textarea), .canvas-dialog :deep([data-native-select-trigger]) { min-width: 0; padding: 7px 9px; background: var(--ui-field); color: var(--ui-ink); border: 1px solid var(--ui-stroke); border-radius: 10px; }
.canvas-dialog :is(img, video) { display: block; max-width: 100%; max-height: 64vh; margin: auto; }
.canvas-dialog audio { width: 100%; }
.canvas-preview { width: min(850px, 100%); }
.canvas-preview-actions { display: flex; justify-content: flex-end; gap: 6px; }
</style>

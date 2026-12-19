<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onActivated, onMounted, onUnmounted, reactive, ref, shallowReactive, watch } from 'vue'
import { Aperture, ArrowLeft, ChevronRight, Clapperboard, FolderOpen, Images, Pencil, GalleryHorizontalEnd, ImagePlus, Import, PanelsTopLeft, Scissors, ScrollText, Sparkles, Workflow } from '@lucide/vue'
import StudioTaskRecovery from './StudioTaskRecovery.vue'
import GuideComposer from './GuideComposer.vue'
import CanvasGuidePanel from './CanvasGuidePanel.vue'
import { addGuide, assembleGuide, retakeGuideNode, setGuideModel } from '../guide'
import type { GuideOptions, GuidePlan, GuideNodeDraft } from '../guide-ai'
import type { GuideStep } from '../document'
import CreativeCanvasReel from './CreativeCanvasReel.vue'
import { useI18n } from 'vue-i18n'
import { createNode, createProject, NODE_KINDS, readProjects, writeProjects } from '../document'
import type { CanvasConversationTurn, CanvasKind, CanvasNode, CanvasProject, CanvasWorkflowOperation } from '../document'
import { appendShot, DEFAULT_MIX, duplicateShot, insertNode, link, reorderShots, useDirectorFrame } from '../storyboard'
import type { ShotCut } from '../document'
import { expandCanvasSelection } from '../selection'
import { materialSourceUrl, type SaveMaterial } from '../contracts/material-collection'
import { addCollectedResource, deleteCanvasResource, listCanvasResources, saveCanvasResource, saveCanvasResources } from '../resources'
import type { CanvasResource } from '../resources'
import type { ImageLibraryEntry, ImageLibraryItem, ImageStudioGenerateRequest, ImageStudioTask, StudioMediaAsset, StudioMediaTask } from '../contracts/image-studio-types'
import { MAX_STUDIO_INPUT_IMAGES } from '../contracts/image-studio-types'
import type { NodeAnchor, Point } from './CreativeCanvasViewport.vue'
import { MAX_VIDEO_REFERENCE_IMAGES, QUICK_MEDIA_PROJECT_ID, maxVideoReferenceImages, maxVideoReferenceVideos, normalizeVideoSettings, videoModelIssue, videoModelsForInput } from '../contracts/creative-canvas-video'
import { enabledGenerationProviders, generationModels } from '../contracts/generation-models'
import type { CanvasVideoSettings, CreativeCanvasVideoJob } from '../contracts/creative-canvas-video'
import type { CanvasAgentPermission, CanvasAgentRequest, CanvasAgentToolName } from '../contracts/creative-canvas-agent'
import { DEFAULT_CANVAS_AGENT_PERMISSION } from '../contracts/creative-canvas-agent'
import { defaultStudioSpeechVoice, normalizeStudioSpeechVoice, STUDIO_SPEECH_TEXT_LIMIT } from '../contracts/creative-canvas-audio'
import type { CreativeCanvasAudioAsset, CreativeCanvasAudioJob, StudioSpeechVoice } from '../contracts/creative-canvas-audio'
import type { QuickMediaDraft, QuickMediaGeneration, QuickMediaPreview, QuickMediaReference } from '../contracts/creative-canvas-quick-generate'
import { canDrawFrame } from '../storyboard-ai'
import type { ShotDraft } from '../storyboard-ai'
import { buildCanvasLanguageModelOptions, RATIO_PRESETS } from './image-studio-utils'
import type { StudioModelOption } from './image-studio-utils'
import type { DirectorFrame } from '../director-scene'
import { executeCanvasTool } from '../canvas-tools'
import type { CanvasToolAsset } from '../canvas-tools'
import { canvasDraftStep, canvasImageReferences, canvasMotionReferences, canvasVideoInputs, canvasVideoSettings, executeCanvasSteps, orderStoryboardSteps } from '../workflow'
import type { CanvasGenerationStep, CanvasRuntimeStep, CanvasWorkflowRun } from '../workflow'
import { useCanvasHost } from '../host-ui'
import type { CanvasProvidersConfig as ProvidersConfig } from '../host-ui'
import CreativeCanvasActions from './CreativeCanvasActions.vue'
import CanvasNodeIcon from './CanvasNodeIcon.vue'
import CreativeCanvasAgent from './CreativeCanvasAgent.vue'
import CreativeCanvasLibraries from './CreativeCanvasLibraries.vue'
import StudioProjectDialog from './StudioProjectDialog.vue'
import { addProjectAssets, nextProjectTitle, summarizeProjects } from '../project-library'
import type { ProjectAsset, StudioAction, StudioProjectRequest } from '../project-library'
import { createStarterProject } from '../studio-starters'
import { boardPlacements, insertClips, movePlacement, playableMedia, splitClip, type Placement, type TrackTarget } from '../timeline'
import CreativeCanvasCut from './CreativeCanvasCut.vue'
import CreativeCanvasStoryboard from './CreativeCanvasStoryboard.vue'
import CreativeCanvasVideoSettings from './CreativeCanvasVideoSettings.vue'
import CreativeCanvasQuickGenerate from './CreativeCanvasQuickGenerate.vue'
import { fileToDataUrl } from './image-studio-utils'
import { applyVideoCorrection, applyVoiceCorrection } from './studio-auto-repair'

const CreativeCanvasViewport = defineAsyncComponent(() => import('./CreativeCanvasViewport.vue'))
const CreativeCanvasDirector = defineAsyncComponent(() => import('./CreativeCanvasDirector.vue'))

type LibrarySection = 'projects' | 'materials'
type LibraryView = LibrarySection | 'quick'
type HistoryDirection = 'undo' | 'redo'
type ImageTarget = { projectId: string; nodeId: string }
type VisibleResource = CanvasResource & { src: string }
type AudioForm = ImageTarget & { text: string; model: string; voice: StudioSpeechVoice; voices: Record<string, StudioSpeechVoice> }
type VideoForm = ImageTarget & { sourceId: string; lastFrameId: string; referenceIds: string[]; videoReferenceIds: string[]; prompt: string; model: string; settings: CanvasVideoSettings }

const props = defineProps<{
  providers: ProvidersConfig | null
  tasks: ImageStudioTask[]
  tasksLoaded: boolean
  isTaskDismissed?: (kind: StudioMediaTask['kind'], id: string) => boolean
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
  queue(props: { mediaTasks: StudioMediaTask[] }): unknown
  'workspace-tools'(): unknown
  workspace(): unknown
  materials(props: {
    assets: StudioMediaAsset[]
    picker: boolean
    referencePicker?: boolean
    collect?: (button: HTMLElement) => void
    revealCollection?: number
    collectionStatus?: string
    importAssets?: () => void
    useAsset?: (asset: StudioMediaAsset) => void
    useImage?: (image: ImageLibraryItem) => void
    sendImages?: (images: ImageLibraryItem[]) => void
    quickReference?: (image: ImageLibraryItem | StudioMediaAsset) => void
    quick?: (kind: QuickMediaDraft['kind']) => void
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
const projectSummaries = computed(() => activeProject.value ? [] : summarizeProjects(projects.value, resources.value))
const homeDialog = ref<StudioAction | null>(null)
const homeBusy = ref(false)
const homeError = ref('')
const homeVersion = ref(0)
const temporaryId = ref<string | null>(null)
const renaming = ref(false)
const titleField = ref<HTMLInputElement>()
const titleDraft = ref('')
const activeId = ref<string | null>(null)
watch(activeId, id => emit('active-project', id), { flush: 'sync' })
const activeProject = computed(() => projects.value.find(project => project.id === activeId.value) ?? null)
const hasOpenProject = computed(() => activeProject.value !== null)
const MaterialCollector = defineAsyncComponent(() => import('./MaterialCollector.vue'))
const libraryView = ref<LibraryView>('projects')
const collectionStatus = ref('')
const collectorOpen = ref(false)
const revealCollection = ref(0)
const collectorVisible = computed(() => collectorOpen.value && libraryView.value === 'materials' && !activeProject.value)
let collectionTrigger: HTMLElement | null = null

function openCollector (button: HTMLElement) {
  collectionTrigger = button
  collectorOpen.value = true
}
function closeCollector (reveal = false) {
  collectorOpen.value = false
  if (reveal) revealCollection.value++
  void nextTick(() => collectionTrigger?.focus({ preventScroll: true }))
}
watch(libraryView, () => { collectorOpen.value = false })
const quickOrigin = ref<LibrarySection>('projects')
const librarySection = computed(() => libraryView.value === 'quick' ? quickOrigin.value : libraryView.value)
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
const guideOpen = ref(false)
const guideComposer = ref(false)
const guide = computed(() => activeProject.value?.guide)
const guideVisible = computed(() => !!guide.value && guideOpen.value && !storyboardNode.value)
const workflowBusy = computed(() => ['planning', 'running', 'review'].includes(activeWorkflow.value?.state ?? ''))
const cutGuide = computed(() => {
  const timelineId = guide.value?.timelineId
  if (!timelineId || timelineId !== storyboardNode.value?.id) return
  return { brief: guide.value!.edit, exported: !!activeProject.value?.edges.some(edge => edge.role === 'render' && edge.from === timelineId) }
})
const stage = ref<HTMLElement | null>(null)
const toolbar = ref<HTMLElement | null>(null)
const projectAgent = ref<HTMLElement | null>(null)
const stageInsets = reactive({ top: 70, bottom: 72 })

// Keep floating panels clear of both rows as the toolbar wraps or the prompt grows.
watch([stage, toolbar, projectAgent], ([host, tools, agent], _, onCleanup) => {
  const dock = agent?.parentElement
  if (!host || !tools || !dock || typeof ResizeObserver === 'undefined') return
  const measure = () => {
    const bounds = host.getBoundingClientRect()
    if (!bounds.height) return
    stageInsets.top = Math.ceil(tools.getBoundingClientRect().bottom - bounds.top) + 10
    stageInsets.bottom = Math.ceil(bounds.bottom - dock.getBoundingClientRect().top) + 10
  }
  const observer = new ResizeObserver(measure)
  for (const element of [host, tools, dock]) observer.observe(element)
  onCleanup(() => observer.disconnect())
  measure()
}, { flush: 'post' })
const assetPicker = ref<HTMLElement | null>(null)
const inspector = ref<HTMLElement | null>(null)
// Keep the inspector mounted while browsing assets so its unsaved fields survive.
watch(inspector, panel => {
  if (panel && stage.value && stage.value.clientWidth <= 720) assetPickerOpen.value = false
})
const nodeAnchor = ref<NodeAnchor | null>(null)
const nextNodeMenu = ref<{ sourceId: string | null; point: Point; screen: Point; openLeft: boolean } | null>(null)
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
  if (!menu?.sourceId) return []
  const query = linkQuery.value.trim().toLocaleLowerCase()
  return (activeProject.value?.nodes ?? []).filter(node => node.id !== menu.sourceId && (!query ||
    [node.title, labels.value[node.kind]].some(text => text.toLocaleLowerCase().includes(query))))
})
const importInput = ref<HTMLInputElement | null>(null)
const alert = ref('')
const editor = ref<{ projectId: string; nodeId: string; title: string; text: string } | null>(null)
const preview = ref<CanvasNode | null>(null)
const director = ref<(ImageTarget & { shotId?: string }) | null>(null)
const directorShot = computed(() => activeProject.value?.nodes.find(node => node.id === director.value?.shotId && node.kind === 'video'))
const directorPrompt = computed(() => {
  const shot = directorShot.value
  if (!shot) return
  const duration = shot.video?.duration
  return [shot.prompt || shot.title, shot.video?.motion, duration && duration > 0 ? duration + 's' : ''].filter(Boolean).join(' · ')
})
const directorState = computed(() => director.value ? findTarget(director.value)?.node.directorState : undefined)
const storyboard = ref<ImageTarget | null>(null)
const storyboardNode = computed(() => storyboard.value ? findTarget(storyboard.value)?.node : undefined)
const sequences = computed(() => activeProject.value?.nodes.filter(node => node.kind === 'sequence' && !node.timeline) ?? [])
const timelines = computed(() => activeProject.value?.nodes.filter(node => node.timeline) ?? [])
const lastTimelineId = ref('')
const clipId = ref('')
const clip = computed(() => storyboardItems.value.find(item => item.edge.id === clipId.value) ?? storyboardItems.value[0])
const boardMedia = computed(() => boardPlacements(canvasNodes.value, activeProject.value?.edges ?? []))
const availableBoards = computed(() => sequences.value.filter(node => boardMedia.value.has(node.id)))
const selectedClips = computed(() => {
  const ids = new Set(selectedIds.value)
  return canvasNodes.value.filter(node => ids.has(node.id) && playableMedia(node)).sort((a, b) => a.x - b.x || a.y - b.y)
})
const editorDrop = ref<HTMLElement>()
const draggingMedia = ref(false)
const overEditor = ref(false)
const lastSequenceId = ref('')
const selectedMedia = computed(() => {
  const ids = new Set(selectedIds.value)
  return (activeProject.value?.nodes ?? []).filter(node => ids.has(node.id) && (node.kind === 'video' || node.kind === 'image'))
    .sort((a, b) => a.x - b.x || a.y - b.y)
})
const storyboardMode = ref<'board' | 'cut'>('board')
const shotId = ref('')
const scriptDrafts = reactive(new Map<string, string>())
const exporting = ref(false)
const storyboardImport = ref<HTMLInputElement | null>(null)
const connectedImages = computed(() => {
  const id = storyboardNode.value?.id
  if (!id) return []
  const images = new Set(canvasNodes.value.filter(node => node.kind === 'image').map(node => node.id))
  const existing = new Set(storyboardItems.value.map(item => item.first?.id))
  return (activeProject.value?.edges ?? []).flatMap(edge => edge.to === id && images.has(edge.from) && !existing.has(edge.from) ? [edge.from] : [])
})
const storyboardItems = computed(() => {
  const target = storyboard.value
  const project = activeProject.value
  if (!target || !project) return []
  const byId = new Map(canvasNodes.value.map(node => [node.id, node]))
  return project.edges.filter(edge => edge.role === 'sequence' && edge.to === target.nodeId).flatMap(edge => {
    const node = byId.get(edge.from)
    if (storyboardNode.value?.timeline && (node?.kind === 'image' || node?.kind === 'video' || node?.kind === 'audio')) {
      return [{ edge, node, first: undefined, last: undefined, references: [], videoReferences: [], motionReferences: [] }]
    }
    if (!node || node.kind !== 'video') return []
    const { sourceId, lastFrameId, referenceIds } = canvasVideoInputs(project, node)
    return [{ edge, node, first: byId.get(sourceId), last: byId.get(lastFrameId), references: referenceIds.flatMap(id => byId.get(id) ?? []), videoReferences: providerVideoReferencesFor(project, node.id), motionReferences: motionReferencesFor(node.id) }]
  })
})
const videoForm = ref<VideoForm | null>(null)
const audioForm = ref<AudioForm | null>(null)
const submittingVideos = reactive(new Set<string>())
const retryingVideos = new Map<string, Promise<void>>()
const submittedVideoSettings = new Map<string, CanvasVideoSettings>()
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
  if (resource) return { ...node, src: resource.src, mime: resource.mime }
  // The project file keeps library IDs and omits ephemeral blob/data URLs.
  if (node.kind === 'image' && node.mime === 'image/*') {
    return { ...node, src: `studio-img://i/${encodeURIComponent(node.assetId)}/full` }
  }
  return node
}))
const assetEntries = computed<StudioMediaAsset[]>(() => [
  ...resources.value.map(resource => ({ id: resource.id, title: resource.title, src: resource.src, kind: resourceKind(resource.mime), origin: 'imported' as const, webSource: resource.webSource })),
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
  // Failed media jobs also appear in Quick Generate. Keep actual library
  // assets available even when the user clears their queue history.
  return [...imageTasks, ...libraryImages, ...videos, ...audio].filter(preview =>
    preview.kind === 'image' || !preview.status || preview.status === 'success' || !props.isTaskDismissed?.(preview.kind, preview.id))
})
const enabledProviders = computed(() => enabledGenerationProviders(props.providers))
const videoOptions = computed(() => generationModels(enabledProviders.value, 'videoGeneration'))
const defaultShotDuration = computed(() => 5)
const videoSources = computed(() => canvasNodes.value.filter(node => node.kind === 'image'))
const videoMotionReferences = computed(() => videoForm.value ? motionReferencesFor(videoForm.value.nodeId) : [])
const videoReferenceVideos = computed(() => videoForm.value ? referenceVideoNodesFor(videoForm.value.nodeId) : [])
const audioOptions = computed(() => generationModels(enabledProviders.value, 'audioGeneration'))
const imageGenerationModels = computed(() => generationModels(enabledProviders.value, 'imageGeneration'))
const imageEditModels = computed(() => generationModels(enabledProviders.value, 'imageEditing'))
const agentLanguageModels = computed(() => buildCanvasLanguageModelOptions(props.providers))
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
    return compactFrame(image, image.naturalWidth, image.naturalHeight)
  } catch { return null }
}

function compactFrame (image: HTMLVideoElement | HTMLImageElement, width: number, height: number) {
  if (!width || !height) return null
  try {
    const scale = Math.min(1, 1024 / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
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

const languageModel = computed(() => agentLanguageModels.value.find(option => option.value === agentLanguageModelValue.value) ?? agentLanguageModels.value[0])
async function guideFrame (node: CanvasNode, player?: HTMLVideoElement) {
  if (!languageModel.value?.supportsVision) return null
  if (node.kind === 'video' && player && !player.seeking && player.readyState >= 2 && player.getAttribute('src') === node.src) {
    player.pause()
    return compactFrame(player, player.videoWidth, player.videoHeight)
  }
  if (node.kind !== 'image') return null
  const data = await imageData(node)
  return data ? downscaleAgentImage(data) : null
}

async function askAI (instruction: string, input: string, frame?: string) {
  const option = languageModel.value
  if (!option) throw new Error(say('请先在设置的「供应商」中启用语言模型。', 'Enable a language model in provider settings.'))
  if (!services.requestCanvasText) throw new Error(say('当前环境无法调用语言模型。', 'Text generation is unavailable.'))
  if (frame && !option.supportsVision) throw new Error(say('请切换到视觉模型。', 'Choose a vision model.'))
  const result = await services.requestCanvasText({ providerId: option.providerId, model: option.model, instruction, input, ...(frame ? { frame } : {}) })
  if (!result.ok) throw new Error(result.error)
  return result.text
}

function readAgentLanguageModel (): string {
  try { return window.localStorage.getItem('creative-canvas:agent-language-model') ?? '' } catch { return '' }
}

watch(agentLanguageModelValue, value => {
  try { window.localStorage.setItem('creative-canvas:agent-language-model', value) } catch { /* keep session preference */ }
})

const nodeAgentNode = computed(() => activeProject.value?.nodes.find(node => node.id === nodeAgentId.value) ?? null)
const nodeVideoModels = computed(() => {
  const project = activeProject.value
  const node = nodeAgentNode.value
  if (!project || node?.kind !== 'video') return videoOptions.value
  const { mode } = canvasVideoSettings(project, node)
  const { lastFrameId } = canvasVideoInputs(project, node)
  const options = videoModelsForInput(videoOptions.value, mode, Boolean(lastFrameId))
  if (mode !== 'video-references') return options
  const references = providerVideoReferencesFor(project, node.id)
  return options.filter(option => references.every(reference => reference.providerId === option.providerId))
})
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
  const top = stageInsets.top
  const bottom = anchor.height - stageInsets.bottom
  const below = bottom - anchor.bottom - 10
  const above = anchor.top - top - 10
  if (above >= 150 && below < 150) {
    return { left, bottom: `${anchor.height - anchor.top + 10}px`, '--node-agent-available-height': `${above}px` }
  }
  const y = Math.max(top, Math.min(bottom - 158, anchor.bottom + 10))
  return { left, top: `${y}px`, '--node-agent-available-height': `${Math.max(0, bottom - y)}px` }
})

function save () {
  const temporary = temporaryId.value && projects.value.find(project => project.id === temporaryId.value)
  if (temporary && (temporary.revision > 1 || temporary.conversation?.length)) temporaryId.value = null
  const saved = temporaryId.value ? projects.value.filter(project => project.id !== temporaryId.value) : projects.value
  if (!writeProjects(saved)) {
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
  if (storyboard.value) {
    if (!storyboardNode.value) storyboard.value = null
    else if (storyboardNode.value.timeline) clipId.value = clip.value?.edge.id ?? ''
    else if (!storyboardItems.value.some(item => item.node.id === shotId.value)) selectShot(storyboardItems.value[0]?.node.id ?? '')
  }
  if (!storyboard.value) viewport.value?.focusCanvas()
}

function openProject (id: string, destination?: 'board' | 'cut') {
  if (!projects.value.some(project => project.id === id)) return
  activeId.value = id
  if (destination) {
    showStoryboard(destination)
    // The viewport has not been visible for this project yet.
    fitOnReturn = true
  } else void nextTick(() => viewport.value?.fit())
}

function closeProject () {
  const discard = temporaryId.value
  activeId.value = null
  libraryView.value = 'projects'
  if (discard) {
    temporaryId.value = null
    projects.value = projects.value.filter(project => project.id !== discard)
    historyByProject.delete(discard)
    emit('remove-project', discard)
  }
}

function keepBlankProject () {
  if (!temporaryId.value) return
  temporaryId.value = null
  save()
}

function pickLocalAssets () {
  if (activeProject.value) assetPickerOpen.value = true
  importInput.value?.click()
}

function closeAssetPicker () {
  assetPickerOpen.value = false
  toolbar.value?.querySelector<HTMLButtonElement>('.canvas-materials-button')?.focus()
}

// A one-click canvas is private to this view until the first edit. Queue
// refreshes and other projects' autosaves must never persist it by accident.
function newProject (title?: string, staging = false) {
  if (title !== undefined && !title.trim()) return
  const name = title?.trim() || nextProjectTitle(say('未命名项目', 'Untitled project'), projects.value)
  const project = createProject(name)
  if (!title) temporaryId.value = project.id
  if (staging) project.nodes.push(createNode('director', labels.value.director, { x: 0, y: 0 }))
  projects.value.unshift(project)
  if (title) save()
  openProject(project.id)
  if (staging) previewNode(project.nodes[0].id)
}

function startRename () {
  if (!activeProject.value || storyboardNode.value) return
  titleDraft.value = activeProject.value.title
  renaming.value = true
  void nextTick(() => titleField.value?.select())
}
function finishRename () {
  if (!renaming.value || !activeProject.value) return
  renaming.value = false
  const title = titleDraft.value.trim()
  if (title && title !== activeProject.value.title) renameProject(activeProject.value.id, title)
}

function switchLibraryByKey (event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  const group = event.currentTarget as HTMLElement
  const destination = event.key === 'Home' ? 'projects' : event.key === 'End' ? 'materials'
    : libraryView.value === 'materials' ? 'projects' : 'materials'
  event.preventDefault()
  libraryView.value = destination
  group.querySelector<HTMLButtonElement>('[data-view=' + destination + ']')?.focus()
}

function showQuick (kind: QuickMediaDraft['kind']) {
  quickOrigin.value = librarySection.value
  libraryView.value = 'quick'
  quickError.value = quickNotice.value = ''
  quickPickerOpen.value = false
  quickGenerate.value?.start(kind)
}

function leaveQuick () {
  quickPickerOpen.value = false
  libraryView.value = quickOrigin.value
}

function launchStudio (action: StudioAction) {
  if (activeProject.value || homeBusy.value || homeDialog.value) return
  if (action.kind === 'script') {
    newProject()
    const board = createNode('sequence', say('分镜 1', 'Storyboard 1'), { x: 460, y: 0 })
    activeProject.value!.nodes.push(board)
    showStoryboard('board', board.id)
    return
  }
  if (action.kind === 'canvas' || action.kind === 'director') {
    newProject(undefined, action.kind === 'director')
    return
  }
  homeError.value = ''
  homeDialog.value = action
}

function sendImagesToProject (images: (ImageLibraryItem | ImageLibraryEntry)[]) {
  const assets = images.map<ProjectAsset>(item => ({
    kind: 'image', assetId: item.id, src: item.fullUrl || item.thumbUrl || `studio-img://i/${encodeURIComponent(item.id)}/full`, mime: 'image/*', prompt: item.prompt,
    title: item.prompt.trim().slice(0, 72) || labels.value.image,
  }))
  if (assets.length) launchStudio({ kind: 'assets', assets })
}

function sendMediaToProject (asset: StudioMediaAsset) {
  if (asset.origin === 'imported') {
    const local = resources.value.find(item => item.id === asset.id)
    if (local) launchStudio({ kind: 'assets', assets: [{ kind: asset.kind, title: asset.title, assetId: local.id, mime: local.mime }] })
    return
  }
  const job = asset.kind === 'video' && videoJobs.value.find(item => item.id === asset.id)
  const source: ProjectAsset = job ? { kind: 'video', title: asset.title, src: asset.src, mime: 'video/mp4',
    jobId: job.id, model: job.model, providerId: job.providerId } :
    { kind: asset.kind, title: asset.title, src: asset.src, mime: 'audio/mpeg' }
  launchStudio({ kind: 'assets', assets: [source] })
}

const queueActionLabel = computed(() => {
  if (busy.value || exporting.value || homeBusy.value || director.value || homeDialog.value) return ''
  return activeProject.value ? say('添加到画布', 'Add to canvas') : say('加入项目', 'Add to project')
})
const canEditTaskImage = computed(() => Boolean(activeProject.value && !storyboard.value && queueActionLabel.value))

function useQueueResult (item: ImageLibraryEntry | StudioMediaTask) {
  if (!queueActionLabel.value) return
  if ('kind' in item) {
    const asset = assetEntries.value.find(asset => asset.id === item.id && asset.kind === item.kind)
    if (!asset || item.status !== 'success') return
    if (!activeProject.value) return sendMediaToProject(asset)
    if (storyboard.value) backToCanvas()
    useAsset(asset)
  } else {
    if (!activeProject.value) return sendImagesToProject([item])
    if (storyboard.value) backToCanvas()
    addMaterial(item)
  }
}

function sendPreviewToProject (preview: QuickMediaPreview) {
  const asset = assetEntries.value.find(item => item.kind === preview.kind && item.id === preview.id)
  if (asset) return sendMediaToProject(asset)
  if (preview.kind === 'image' && preview.src && !preview.src.startsWith('data:')) {
    launchStudio({ kind: 'assets', assets: [{ kind: 'image', title: preview.title, mime: 'image/*',
      assetId: preview.id, src: preview.src, prompt: preview.generation?.prompt }] })
  }
}

function quickWithReference (image: ImageLibraryItem | StudioMediaAsset) {
  showQuick('image')
  if ('origin' in image) appendQuickReference(image)
  else addQuickLibraryImage(image)
}

const saveCollected: SaveMaterial = async (hit, file) => {
  const id = 'collected-' + file.digest
  if (resources.value.some(entry => entry.id === id)) return { id, added: false }
  const asset: CanvasResource = {
    id, title: hit.title + (hit.rendition === 'sample' ? say(' · 试听版', ' · Sample') : hit.rendition === 'cover' ? say(' · 封面', ' · Cover') : ''),
    mime: file.mime, blob: new Blob([new Uint8Array(file.bytes)], { type: file.mime }),
    webSource: {
      url: materialSourceUrl(hit.url), platform: hit.platform, author: hit.author,
      license: hit.license, rendition: hit.rendition, published: hit.published, counts: { ...hit.counts },
      digest: file.digest, collectedAt: Date.now(),
    },
  }
  const existing = await addCollectedResource(asset)
  if (!workbenchDisposed && !resources.value.some(entry => entry.id === id)) {
    const resource = existing ?? asset
    resources.value.unshift({ ...resource, src: URL.createObjectURL(resource.blob) })
  }
  return { id, added: !existing }
}

async function importLocalMedia (files: File[]) {
  const batch = files.map(blob => ({ id: crypto.randomUUID(), title: blob.name, mime: blob.type, blob }))
  await saveCanvasResources(batch)
  if (workbenchDisposed) return []
  const imported = batch.map(resource => ({ ...resource, src: URL.createObjectURL(resource.blob) }))
  resources.value.unshift(...imported)
  return imported
}

async function confirmStudio (request: StudioProjectRequest) {
  const action = homeDialog.value
  if (!action || homeBusy.value || activeProject.value) return
  homeBusy.value = true
  homeError.value = ''
  try {
    if (action.kind === 'delete') removeProject(action.project.id)
    else if (action.kind === 'rename') renameProject(action.project.id, request.title)
    else {
      const target = request.targetId ? projects.value.find(project => project.id === request.targetId) : undefined
      if (request.targetId && !target) throw new Error(say('项目已不存在。', 'This project no longer exists.'))
      let project = target ?? createProject(request.title)
      let destination: 'board' | 'cut' | undefined
      let selection: string[] = []
      if (action.kind === 'template') {
        const response = await fetch(action.starter.image)
        if (!response.ok) throw new Error(say('无法读取模板画面。', 'Could not read the template image.'))
        const [asset] = await importLocalMedia([new File([await response.blob()], action.starter.title + '.jpg', { type: 'image/jpeg' })])
        if (!asset) return
        project = createStarterProject(action.starter, request.title, asset.id)
        destination = 'board'
      } else if (action.kind === 'edit') {
        if (!request.files?.length) return
        const timeline = createNode('sequence', say('剪辑 1', 'Edit 1'), { x: 460, y: 0 }, { timeline: true })
        project.nodes.push(timeline)
        const clips = await importLocalMedia(request.files)
        for (const asset of clips) {
          const clip = insertNode(project, createNode('video', asset.title, { x: 0, y: 0 }, { assetId: asset.id, mime: asset.mime }))
          project.edges.push(link(clip.id, timeline.id, 'sequence'))
        }
        destination = 'cut'
      } else if (action.kind === 'assets') {
        const add = () => { selection = addProjectAssets(project, action.assets).map(node => node.id) }
        if (target) mutate(target, add)
        else add()
      }
      if (workbenchDisposed) return
      if (!target) {
        projects.value.unshift(project)
        save()
      }
      if (!target) homeVersion.value++
      openProject(project.id, destination)
      if (selection.length) {
        selectMany(selection, selection[0])
        void nextTick(() => viewport.value?.frameNodes(selection, 100))
      }
    }
    homeDialog.value = null
  } catch {
    homeError.value = say('未能完成操作，请检查文件和本地存储空间。', 'Could not finish. Check the files and available local storage.')
  } finally {
    homeBusy.value = false
  }
}

function startGuide () {
  if (!activeProject.value) newProject()
  guideComposer.value = true
}

function toggleGuide () {
  if (!guide.value) return startGuide()
  guideOpen.value = !guideOpen.value
  if (guideOpen.value) focusGuide()
}

function focusGuide (id?: string) {
  const current = guide.value
  if (!current) return
  closeInspector()
  nodeAgentId.value = null
  assetPickerOpen.value = false
  selectNode(id ?? (activeProject.value?.nodes.some(node => node.id === current.noteId) ? current.noteId : null))
  void nextTick(() => {
    if (guide.value !== current || !guideVisible.value) return
    const step = current.steps.find(step => step.nodeId === id)
    const shot = step?.shot && current.steps.find(other => other.shot === step.shot && other.kind === 'video')
    if (shot) shotId.value = shot.nodeId
    const ids = step?.shot && (stage.value?.clientWidth ?? 0) > 540 ? current.steps.filter(other => other.shot === step.shot).map(other => other.nodeId)
      : id ? [id] : [current.noteId, ...current.steps.map(step => step.nodeId), current.boardId ?? '']
    viewport.value?.frameNodes(ids, stageInsets.bottom)
  })
}

function applyGuide (plan: GuidePlan, brief: string, options: GuideOptions) {
  const project = activeProject.value
  if (!project || !guideComposer.value || workflowBusy.value || busy.value) return
  mutate(project, () => {
    if (project.id === temporaryId.value) project.title = nextProjectTitle(plan.title, projects.value)
    addGuide(project, plan, brief, options, locale.value.startsWith('zh'), videoOptions.value)
  })
  lastSequenceId.value = project.guide?.boardId ?? ''
  guideComposer.value = false
  guideOpen.value = true
  focusGuide()
}

function updateGuideStep (step: GuideStep, patch: Partial<GuideNodeDraft> & { motion?: string; model?: StudioModelOption }) {
  const project = activeProject.value
  const node = project?.nodes.find(node => node.id === step.nodeId)
  if (!project?.guide?.steps.includes(step) || !node || workflowBusy.value || node.src || node.assetId ||
    node.status === 'running' || node.status === 'queued') return
  mutate(project, () => {
    // An edited draft is independent of the failed request. A later retry
    // from the queue must never overwrite the creator’s new version.
    if (node.status === 'error') Object.assign(node, { jobId: undefined, status: undefined, error: undefined })
    if (patch.model) setGuideModel(node, patch.model, project.guide!.aspect)
    if (patch.prompt !== undefined) node.prompt = patch.prompt.trim()
    if (patch.motion !== undefined && node.video) node.video.motion = patch.motion.trim()
    if (patch.why && patch.check) Object.assign(step, { why: patch.why, check: patch.check })
  })
}

function reviewGuideStep (step: GuideStep, nextId?: string) {
  const project = activeProject.value
  const node = project?.nodes.find(node => node.id === step.nodeId)
  if (!project?.guide?.steps.includes(step) || !node) return
  mutate(project, () => { step.reviewedJob = node.jobId || node.assetId }, false)
  focusGuide(nextId)
}

function retake (step: GuideStep, revision?: GuideNodeDraft & { motion?: string }) {
  const project = activeProject.value
  if (!project || workflowBusy.value) return
  mutate(project, () => {
    const copy = retakeGuideNode(project, step)
    if (!copy || !revision) return
    copy.prompt = revision.prompt
    if (copy.video && revision.motion) copy.video.motion = revision.motion
    Object.assign(step, { why: revision.why, check: revision.check })
  })
  focusGuide(step.nodeId)
}

function generateGuide (steps: CanvasRuntimeStep[]) {
  const project = activeProject.value
  if (!project?.guide || !steps.length || busy.value || workflowBusy.value || workflowControllers.has(project.id)) return
  const targets = steps.map(step => project.nodes.find(node => node.id === step.nodeId))
  for (const [index, step] of steps.entries()) {
    const node = targets[index]
    if (!node || node.src || node.assetId || (node.jobId && node.status !== 'error') ||
      !project.guide.steps.some(item => item.nodeId === step.nodeId) || step.issue ||
      JSON.stringify(canvasDraftStep(project, node, workflowModels)) !== JSON.stringify(step)) {
      alert.value = say('生成条件已变化，请检查后重试。', 'The draft or available models changed. Review the steps and try again.')
      return
    }
  }
  for (const node of targets) {
    if (node?.status === 'error') Object.assign(node, { jobId: undefined, status: undefined, error: undefined })
  }
  const label = steps.length === 1 ? targets[0]!.title : say(steps.length + ' 个节点', steps.length + ' nodes')
  startMediaRun(project, steps, say('AI 带做 · 生成', 'Guided creation · Generate ') + label, true)
}

function openGuideCut (fresh = false) {
  const project = activeProject.value
  if (!project?.guide || busy.value || exporting.value) return
  let timelineId = project.guide.timelineId
  if (fresh || !project.nodes.some(node => node.id === timelineId && node.timeline)) {
    const name = project.nodes.find(node => node.id === project.guide?.noteId)?.title ?? project.title
    const title = name + say(' · 粗剪 ', ' · Rough cut ') + (timelines.value.length + 1)
    mutate(project, () => { timelineId = assembleGuide(project, canvasNodes.value, title)?.id })
  }
  if (timelineId) showStoryboard('cut', timelineId)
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
  const sequence = createNode('sequence', say('产品短片节奏', 'Product film sequence'), { x: 1260, y: 0 }, {
    text: say('1. 由材质特写进入；2. 平稳推近；3. 落在完整产品主画面。', '1. Open on material detail; 2. push in steadily; 3. land on the full hero frame.'),
  })
  mutate(project, () => {
    project.nodes = [idea, detail, hero, sequence]
    project.edges = [
      { id: crypto.randomUUID(), from: idea.id, to: detail.id, role: 'style' },
      { id: crypto.randomUUID(), from: idea.id, to: hero.id, role: 'composition' },
    ]
    appendShot(project, sequence, detail.title, say('微距镜头，缓慢掠过材质表面', 'Glide across the surface in macro'), detail, defaultShotDuration.value)
    appendShot(project, sequence, hero.title, say('镜头缓缓拉远，展现完整产品', 'Slowly pull out to reveal the product'), hero, defaultShotDuration.value)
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
  for (const key of scriptDrafts.keys()) if (key.startsWith(id + '/')) scriptDrafts.delete(key)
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
  if (at && !source && viewport.value) {
    Object.assign(node, viewport.value.positionForNewNode(at, node))
  } else if (project.nodes.some(item => item.x < node.x + node.width + 20 && item.x + item.width + 20 > node.x &&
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
  if (!storyboard.value && nextId) {
    if (sequences.value.some(node => node.id === nextId)) lastSequenceId.value = nextId
    else if (reelItems.value.some(item => item.node.id === nextId)) shotId.value = nextId
  }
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
  if (stage.value && stage.value.clientWidth <= 720) assetPickerOpen.value = false
  if (id !== selectedId.value || selectedIds.value.length !== 1) selectNode(id)
  nodeAgentId.value = id
  focusNodeAgentOnReveal = focus
  if (!focus) return
  void nextTick(() => {
    if (id !== nodeAgentId.value) return
    viewport.value?.makeRoomBelowNode(id, 158, stageInsets.bottom, stageInsets.top)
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
    if (isProviderVideoReference(from) && supportsNodeVideoReference(from.providerId, target)) return 'video-reference'
    return 'motion-reference'
  }
  if (from.kind === 'image' && to === 'image' && (from.src || from.assetId)) return 'image-reference'
  return 'reference'
}

function connectPorts (fromId: string, toId: string) {
  const from = activeProject.value?.nodes.find(node => node.id === fromId)
  const to = activeProject.value?.nodes.find(node => node.id === toId)
  if (from && to?.timeline && ['image', 'video', 'audio'].includes(from.kind)) {
    const project = activeProject.value!
    if (!from.src && !from.assetId) {
      alert.value = say('请先生成素材，再加入剪辑。', 'Generate the media before adding it to the editor.')
      return
    }
    mutate(project, () => insertClips(project, to, [{ node: from }]))
    return
  }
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

function openNextNode (sourceId: string | null, point: Point, screen: Point) {
  pickingLinkTarget.value = false
  linkQuery.value = ''
  linkRole.value = 'auto'
  const width = stage.value?.clientWidth ?? 0
  const openLeft = screen.x > width / 2 && width - screen.x < 228
  nextNodeMenu.value = { sourceId, point, screen, openLeft }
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
  if (!restoreFocus) return
  if (!sourceId) return viewport.value?.focusCanvas()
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
  if (nextNodeMenu.value && event.target instanceof Element && !event.target.closest('.canvas-next-menu')) nextNodeMenu.value = null
}

function addNextNode (kind: CanvasKind) {
  const menu = nextNodeMenu.value
  if (!menu) return
  nextNodeMenu.value = null
  const source = activeProject.value?.nodes.find(node => node.id === menu.sourceId)
  if (menu.sourceId && !source) return
  const role = source ? edgeRole(source, kind) : undefined
  const node = addNode(kind, { sourceId: role === 'first-frame' || role === 'image-reference' ? source?.id : undefined }, source?.id, role, menu.point)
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
      !isProviderVideoReference(source) || !supportsNodeVideoReference(source.providerId, target))) {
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
  return kind === 'image' ? (editing ? imageEditModels.value : imageGenerationModels.value)
    : kind === 'video' ? videoOptions.value : audioOptions.value
}

function placeAgentNode (project: CanvasProject, center: Point, kind: CanvasKind, fields: Partial<CanvasNode>, sourceId?: string, role?: string) {
  const source = project.nodes.find(node => node.id === sourceId)
  const node = createNode(kind, fields.title || labels.value[kind], source
    ? { x: source.x + source.width + 105, y: source.y }
    : { x: center.x - 150, y: center.y - 100 }, fields)
  mutate(project, () => {
    insertNode(project, node)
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
            viewport.value?.frameNodes([...created].slice(-4), stageInsets.bottom)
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
    const guide = details.project.guide
    const preset = guide?.steps.some(item => item.nodeId === step.nodeId) && RATIO_PRESETS.find(item => item.label === guide.aspect)
    emit('queue-image', target, {
      providerId: option.providerId, model: option.model, prompt: step.prompt,
      mode: inputs.length ? 'edit' : 'generate', size: preset ? preset.defaultSize : '1024x1024', n: 1,
      ...(preset ? { aspectRatio: preset.label } : {}),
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
    // Follow a batch only while the creator stays on the overview. Selecting
    // another node leaves the camera under their control.
    if (workflow.guided && workflow.steps.length > 1 && state === 'running' && guideVisible.value &&
      activeId.value === projectId && selectedId.value === guide.value?.noteId) {
      viewport.value?.frameNodes([...running.keys()], stageInsets.bottom)
    }
  }, controller.signal)
  if (workflow.guided && workflow.steps.length > 1 && !workbenchDisposed && guideVisible.value && activeId.value === projectId &&
    selectedId.value === guide.value?.noteId && !controller.signal.aborted) focusGuide()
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
      if (node.mix?.musicId && ids.has(node.mix.musicId)) node.mix.musicId = undefined
    }
  })
  selectMany([])
  viewport.value?.focusCanvas()
}

function duplicateNode (id: string) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id)
  if (!project || !node) return
  if (node.kind === 'sequence') {
    const copy = createNode('sequence', `${node.title} ${say('副本', 'copy')}`, { x: node.x, y: node.y + node.height + 60 }, node)
    const links = project.edges.filter(edge => edge.to === id).map(edge => ({
      ...link(edge.from, copy.id, edge.role), ...(edge.cut ? { cut: { ...edge.cut } } : {}),
    }))
    mutate(project, () => {
      insertNode(project, copy)
      project.edges.push(...links)
    })
    if (storyboardNode.value) showStoryboard(storyboardMode.value, copy.id)
    else void nextTick(() => selectNode(copy.id, true))
    return
  }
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
  if (guideVisible.value && guide.value?.steps.some(step => step.nodeId === id)) {
    selectNode(id)
    return
  }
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
    const shotId = activeProject.value.edges.find(edge => edge.from === id && edge.role === 'staging')?.to
    director.value = { projectId: activeProject.value.id, nodeId: id, shotId }
  }
  else if (node?.kind === 'sequence' && activeProject.value) {
    showStoryboard(node.timeline ? 'cut' : 'board', id)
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

const reelOpen = ref(true)
let fitOnReturn = false
const reelSequence = computed(() => {
  if (storyboardNode.value || !sequences.value.length) return
  return sequences.value.find(node => node.id === lastSequenceId.value) ?? sequences.value[0]
})
const reelItems = computed(() => {
  const project = activeProject.value
  const sequence = reelSequence.value
  if (!sequence || !project) return []
  const byId = new Map(canvasNodes.value.map(node => [node.id, node]))
  const frames = new Map(project.edges.filter(edge => edge.role === 'first-frame').map(edge => [edge.to, edge.from]))
  return project.edges.flatMap(edge => {
    if (edge.role !== 'sequence' || edge.to !== sequence.id) return []
    const node = byId.get(edge.from)
    if (node?.kind !== 'video') return []
    return [{ node, edge, poster: byId.get(frames.get(node.id) ?? node.sourceId ?? '')?.src }]
  })
})
const reelSelection = computed(() => {
  const included = new Set(reelItems.value.map(item => item.node.id))
  return selectedMedia.value.filter(node => !included.has(node.id))
})
function chooseReelShot (id: string) {
  shotId.value = id
  selectNode(id)
  const sequence = reelSequence.value
  if (sequence) void nextTick(() => viewport.value?.frameNodes([id, sequence.id], 145))
}
function moveReelShot (id: string, offset: number) {
  const project = activeProject.value
  const sequence = reelSequence.value
  if (project && sequence) mutate(project, () => reorderShots(project, sequence.id, id, offset))
}
function openFromReel (id?: string) {
  const sequence = reelSequence.value
  if (id) shotId.value = id
  showStoryboard('board', sequence?.id)
}
function addToReel () {
  const sequence = reelSequence.value
  const project = activeProject.value
  if (!sequence || !project) return
  const selection = reelSelection.value
  let id = ''
  mutate(project, () => {
    if (!selection.length) {
      const number = reelItems.value.length + 1
      id = appendShot(project, sequence, say(`镜头 ${number}`, `Shot ${number}`), undefined, undefined, defaultShotDuration.value).id
    }
    for (const source of selection) {
      if (source.kind === 'image') id = appendShot(project, sequence, source.title, source.prompt, source, defaultShotDuration.value).id
      else {
        project.edges.push(link(source.id, sequence.id, 'sequence'))
        id = source.id
      }
    }
  })
  chooseReelShot(id)
  if (!selection.length) openVideo(id)
}
function leaveProduction () {
  backToCanvas()
}
function keyboardNavigation (event: KeyboardEvent) {
  if (props.queueOpen) return
  if (!activeProject.value && libraryView.value === 'quick' && event.key === 'Escape' && !event.defaultPrevented &&
    !event.isComposing && !homeDialog.value && !(event.target as HTMLElement)?.closest?.('[role=dialog], [aria-expanded=true]')) {
    if (quickPickerOpen.value) quickPickerOpen.value = false
    else leaveQuick()
    event.preventDefault()
    return
  }
  if (!storyboard.value || director.value || exporting.value || busy.value || event.isComposing || event.defaultPrevented) return
  if ((event.target as HTMLElement)?.closest?.('input, textarea, [contenteditable=true], [role=combobox], [role=dialog]')) return
  if (event.key === 'Escape') {
    if (videoForm.value) videoForm.value = null
    else leaveProduction()
    event.preventDefault()
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
    restoreHistory(event.shiftKey ? 'redo' : 'undo')
    event.preventDefault()
  }
}

function showStoryboard (mode: 'board' | 'cut', sequenceId?: string) {
  const project = activeProject.value
  if (!project || busy.value || exporting.value) return
  const current = storyboardNode.value
  if (current && mode === storyboardMode.value && (!sequenceId || sequenceId === current.id)) return
  const editing = mode === 'cut'
  const choices = editing ? timelines.value : sequences.value
  const selectedSequence = selected.value?.kind === 'sequence' && !!selected.value.timeline === editing ? selected.value.id
    : editing ? undefined : project.edges.find(edge => edge.role === 'sequence' && edge.from === selectedId.value && sequences.value.some(board => board.id === edge.to))?.to
  const preferred = sequenceId ?? selectedSequence ?? (editing ? lastTimelineId.value : lastSequenceId.value)
  const sequence = choices.find(node => node.id === preferred) ?? choices[0]
  if (!sequence) return newSequence(mode, !editing && selectedMedia.value.some(node => node.kind === 'video'))
  if (!current) fitOnReturn = project.nodes.length === 1 && project.nodes[0].id === sequence.id
  closeInspector()
  nodeAgentId.value = null
  nextNodeMenu.value = null
  assetPickerOpen.value = false
  storyboard.value = { projectId: project.id, nodeId: sequence.id }
  storyboardMode.value = mode
  if (editing) {
    if (lastTimelineId.value !== sequence.id) clipId.value = storyboardItems.value[0]?.edge.id ?? ''
    lastTimelineId.value = sequence.id
    return
  }
  if (!current && !sequenceId && selected.value?.kind === 'video') shotId.value = selected.value.id
  if (!storyboardItems.value.some(item => item.node.id === shotId.value)) shotId.value = storyboardItems.value[0]?.node.id ?? ''
  lastSequenceId.value = sequence.id
}

function newSequence (mode = storyboardMode.value, includeSelection = false) {
  const project = activeProject.value
  if (!project) return
  const center = viewport.value?.center() ?? { x: 0, y: 0 }
  const gap = includeSelection && selectedMedia.value.some(node => node.kind === 'image') ? 560 : 100
  const right = project.nodes.reduce((x, node) => Math.max(x, node.x + node.width + gap), center.x + 100)
  const editing = mode === 'cut'
  const number = (editing ? timelines : sequences).value.length + 1
  const title = editing ? say(`剪辑 ${number}`, `Edit ${number}`) : say(`分镜 ${number}`, `Storyboard ${number}`)
  const node = createNode('sequence', title, { x: right, y: center.y - 90 }, editing ? { timeline: true } : {})
  mutate(project, () => {
    project.nodes.push(node)
    if (includeSelection && editing) insertClips(project, node, selectedClips.value.map(node => ({ node })))
    else if (includeSelection) {
      for (const source of selectedMedia.value) {
        if (source.kind === 'image') appendShot(project, node, source.title, source.prompt, source, defaultShotDuration.value)
        else project.edges.push(link(source.id, node.id, 'sequence'))
      }
    }
  })
  showStoryboard(mode, node.id)
}

function backToCanvas (id?: string) {
  if (exporting.value || busy.value) return
  const focus = id ?? storyboardNode.value?.id
  if (!focus) return
  const related = activeProject.value?.edges.flatMap(edge => {
    if (edge.to === focus && edge.role === 'sequence') return [edge.from]
    if (edge.from === focus && edge.role === 'render') return [edge.to]
    return []
  }) ?? []
  // Include each shot's input media so the framing does not crop out the first frame on return.
  const shots = new Set(related)
  const sources = activeProject.value?.edges.filter(edge => shots.has(edge.to)).map(edge => edge.from) ?? []
  storyboard.value = null
  closeInspector()
  selectNode(id || (storyboardMode.value === 'cut' ? selectedId.value : shotId.value) || focus)
  void nextTick(() => {
    if (id) viewport.value?.focus(focus)
    else if (fitOnReturn) viewport.value?.frameNodes([focus, ...related, ...sources], 124)
    else viewport.value?.focusCanvas()
  })
}

function selectShot (id: string) {
  if (!busy.value) videoForm.value = null
  shotId.value = id
}

function dragToEditor (event: PointerEvent | null, drop = false) {
  const ready = Boolean(event && selectedClips.value.length && !busy.value)
  const box = ready && editorDrop.value?.getBoundingClientRect()
  const inside = !!(box && event && event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom)
  draggingMedia.value = ready && !drop
  overEditor.value = inside && !drop
  if (drop && inside) editSelection()
  return inside
}

function editSelection () {
  if (!selectedClips.value.length || busy.value || exporting.value) return
  if (!timelines.value.length) return newSequence('cut', true)
  const ids = selectedClips.value.map(node => node.id)
  showStoryboard('cut')
  addTimelineMedia(ids)
}

function addTimelineMedia (ids: string[], beforeEdgeId?: string, location?: TrackTarget) {
  const project = activeProject.value
  const timeline = storyboardNode.value
  if (!project || !timeline?.timeline || exporting.value) return
  const byId = new Map(canvasNodes.value.filter(playableMedia).map(node => [node.id, node]))
  const placements = ids.flatMap(id => {
    const node = byId.get(id)
    return node ? [{ node, cut: location && { track: location.track, offset: location.offset } }] : []
  })
  if (!placements.length) return
  mutate(project, () => { clipId.value = insertClips(project, timeline, placements, beforeEdgeId) ?? clipId.value })
}

function moveTimelineClip (id: string, target: TrackTarget) {
  const project = activeProject.value
  const timeline = storyboardNode.value
  if (!project || !timeline?.timeline || exporting.value) return
  mutate(project, () => {
    movePlacement(project, timeline, id, target)
    clipId.value = id
  })
}

function applyTimelinePlan (placements: Placement[]) {
  const project = activeProject.value
  const timeline = storyboardNode.value
  if (!project || !timeline?.timeline || exporting.value || !placements.length) return
  const available = new Set(canvasNodes.value.filter(playableMedia).map(node => node.id))
  if (placements.some(({ node }) => !available.has(node.id))) {
    alert.value = say('素材已变更，请重新生成方案。', 'Media changed. Please generate a new edit.')
    return
  }
  mutate(project, () => {
    project.edges = project.edges.filter(edge => edge.to !== timeline.id || edge.role !== 'sequence')
    // Keep lanes visible even after the last clip on a new AI-created track is moved.
    const mix = timeline.mix ?? DEFAULT_MIX
    const laneCount = (audio: boolean) => placements.reduce((count, { node, cut }) =>
      (node.kind === 'audio') === audio ? Math.max(count, (cut?.track ?? 0) + 1) : count,
    (audio ? mix.audioTracks : mix.videoTracks) ?? 1)
    timeline.mix = { ...mix, videoTracks: laneCount(false), audioTracks: laneCount(true), disabledTracks: [] }
    clipId.value = insertClips(project, timeline, placements) ?? ''
  })
}

function appendBoard (boardId: string) {
  const project = activeProject.value
  const timeline = storyboardNode.value
  const board = sequences.value.find(node => node.id === boardId)
  const placements = boardMedia.value.get(boardId)
  if (!project || !timeline?.timeline || !board || !placements?.length || exporting.value) return
  mutate(project, () => {
    if (!storyboardItems.value.length && !timeline.mix && board.mix) timeline.mix = { ...board.mix }
    clipId.value = insertClips(project, timeline, placements) ?? clipId.value
  })
}

function addStoryboardClips (ids: string[]) {
  const project = activeProject.value
  const sequence = storyboardNode.value
  if (!project || !sequence) return
  const existing = new Set(storyboardItems.value.map(item => item.node.id))
  const nodes = [...new Set(ids)].flatMap(id => project.nodes.find(node => node.id === id &&
    (node.kind === 'image' || (node.kind === 'video' && !existing.has(id)))) ?? [])
  if (!nodes.length) return
  mutate(project, () => {
    for (const node of nodes) {
      if (node.kind === 'image') {
        const shot = appendShot(project, sequence, node.title, node.prompt, node, defaultShotDuration.value)
        selectShot(shot.id)
      } else {
        project.edges.push(link(node.id, sequence.id, 'sequence'))
        selectShot(node.id)
      }
    }
  })
}

function createStoryboardClips (lines: (string | ShotDraft)[] = ['']) {
  const sequence = storyboardNode.value
  const project = activeProject.value
  if (!sequence || !project || !lines.length) return
  const first = storyboardItems.value.length + 1
  mutate(project, () => {
    for (const [index, draft] of lines.entries()) {
      const number = first + index
      const title = typeof draft === 'string' ? say(`镜头 ${number}`, `Shot ${number}`) : draft.title
      const prompt = typeof draft === 'string' ? draft : draft.prompt
      const shot = appendShot(project, sequence, title, prompt, undefined, typeof draft === 'string' ? defaultShotDuration.value : draft.duration)
      if (typeof draft !== 'string') shot.video!.motion = draft.motion
      if (!index) {
        selectShot(shot.id)
        if (temporaryId.value === project.id && prompt) {
          project.title = nextProjectTitle(typeof draft === 'string' ? prompt.slice(0, 28) : title, projects.value)
        }
      }
    }
  })
}

function editStoryboardClip (id: string, offset?: number) {
  const project = activeProject.value
  const sequence = storyboardNode.value
  const items = storyboardItems.value
  const index = items.findIndex(item => item.edge.id === id)
  if (!project || !sequence || index < 0) return
  if (offset !== undefined) {
    if (offset && items[index + offset]) mutate(project, () => reorderShots(project, sequence.id, id, offset))
    return
  }
  const next = items[index + 1] ?? items[index - 1]
  if (sequence.timeline) {
    if (clip.value?.edge.id === id) clipId.value = next?.edge.id ?? ''
  } else if (items[index].node.id === shotId.value) selectShot(next?.node.id ?? '')
  mutate(project, () => { project.edges = project.edges.filter(edge => edge.id !== id) })
}

function copyStoryboardClip (id: string, splitAt?: number) {
  const project = activeProject.value
  const item = storyboardItems.value.find(item => item.edge.id === id)
  if (!project || !item) return
  if (storyboardNode.value?.timeline) {
    if (splitAt !== undefined) mutate(project, () => { clipId.value = splitClip(project, item.edge, splitAt) ?? clipId.value })
    return
  }
  const title = item.node.title + (splitAt === undefined ? say(' 副本', ' copy') : ' · B')
  mutate(project, () => {
    const copy = duplicateShot(project, item.edge, title, splitAt)
    if (copy) selectShot(copy.id)
  })
}

function updateStoryboardNode (id: string, fields: Partial<Pick<CanvasNode, 'title' | 'text' | 'prompt' | 'video' | 'mix'>>) {
  const project = activeProject.value
  const node = project?.nodes.find(node => node.id === id)
  if (!project || !node || (node.kind !== 'sequence' && node.kind !== 'video')) return
  mutate(project, () => Object.assign(node, fields))
}

function trimStoryboardClip (id: string, cut: ShotCut) {
  const project = activeProject.value
  const edge = storyboardItems.value.find(item => item.edge.id === id)?.edge
  if (project && edge) mutate(project, () => { edge.cut = cut })
}

function openDirector (shotId?: string) {
  const project = activeProject.value
  if (!project || busy.value || exporting.value) return
  const shot = project.nodes.find(node => node.kind === 'video' && node.id === shotId)
  if (shot && !storyboard.value) selectNode(shot.id)
  const sceneId = shot ? project.edges.find(edge => edge.to === shot.id && edge.role === 'staging')?.from
    : selected.value?.kind === 'director' ? selected.value.id : undefined
  let scene = project.nodes.find(node => node.kind === 'director' && (!shot && !sceneId || node.id === sceneId))
  if (!scene) {
    const center = viewport.value?.center() ?? { x: 0, y: 0 }
    const node = createNode('director', shot ? `${shot.title} · ${labels.value.director}` : labels.value.director,
      shot ? { x: shot.x - 870, y: shot.y } : { x: center.x - 160, y: center.y - 130 })
    mutate(project, () => {
      insertNode(project, node)
      if (shot) project.edges.push(link(node.id, shot.id, 'staging'))
    })
    scene = node
  }
  closeInspector()
  nodeAgentId.value = null
  director.value = { projectId: project.id, nodeId: scene.id, shotId: shot?.id }
  if (!storyboard.value && !shot) selectNode(scene.id, true)
}

async function assignDirectorFrame (blob: Blob, state: string, frame: 'start' | 'end') {
  const target = director.value
  const shot = directorShot.value
  if (!target || !shot) return
  const title = shot.title + (frame === 'start' ? say(' · 首帧', ' · First frame') : say(' · 尾帧', ' · Last frame'))
  try {
    const resource = await storeDirectorCapture(blob, title)
    const binding = findTarget(target)
    if (!binding || workbenchDisposed || target !== director.value || shot !== directorShot.value) return
    const { project, node } = binding
    const image = createNode('image', title, { x: shot.x - 430, y: shot.y }, { assetId: resource.id, mime: resource.mime })
    mutate(project, () => {
      node.directorState = state
      insertNode(project, image)
      project.edges.push(link(node.id, image.id, 'camera-capture'))
      useDirectorFrame(project, shot, image.id, frame)
    })
    director.value = null
  } catch {
    alert.value = say('未能保存画面，请检查本地存储空间。', 'Could not save the frame. Check local storage.')
  }
}

async function saveRoughCut (blob: Blob) {
  const target = storyboard.value
  const sequence = storyboardNode.value
  if (!target || !sequence) return
  const title = sequence.title + say(' · 成片', ' · Final video')
  try {
    const resource = await storeDirectorCapture(blob, title, 'video')
    const binding = findTarget(target)
    if (!binding || workbenchDisposed) return
    placeAgentNode(binding.project, { x: 0, y: 0 }, 'video', { title, assetId: resource.id, mime: resource.mime }, sequence.id, 'render')
  } catch {
    alert.value = say('无法添加至画布，仍可直接下载成片。', 'Could not add to the canvas. You can still download the video.')
  }
}

const batchSteps = computed(() => {
  const project = activeProject.value
  if (!project) return []
  const ready = new Set(canvasNodes.value.filter(node => node.src || node.assetId).map(node => node.id))
  return storyboardItems.value.flatMap(({ node, edge }) => {
    if (edge.cut?.skipped) return []
    if (node.src || node.assetId || node.jobId || !node.prompt || node.status === 'running' || node.status === 'queued') return []
    const step = canvasDraftStep(project, node, workflowModels)
    return step && step.kind === 'video' && !step.issue && step.inputs.every(id => ready.has(id)) ? [step] : []
  })
})

function generateFrames (ids: string[], model: string) {
  const project = activeProject.value
  const option = imageGenerationModels.value.find(item => item.value === model)
  if (!project || storyboardMode.value !== 'board' || workflowControllers.has(project.id)) return
  if (!option || !services.generateStudioImage) {
    alert.value = say('图片生成不可用，请检查供应商设置。', 'Check your image generation provider.')
    return
  }
  const requested = new Set(ids)
  const shots = storyboardItems.value.filter(item => requested.has(item.node.id) && canDrawFrame(item))
  if (!shots.length) return
  const queue: { target: ImageTarget; request: ImageStudioGenerateRequest }[] = []
  mutate(project, () => {
    for (const { node: shot } of shots) {
      // Leave previously connected assets intact, including a failed frame
      // shared with a different shot. The new frame gets its own queue entry.
      const prompt = shot.prompt!.trim()
      const image = insertNode(project, createNode('image', shot.title + say(' · 首帧', ' · Opening frame'),
        { x: shot.x - 430, y: shot.y }, { prompt, providerId: option.providerId, model: option.model }))
      useDirectorFrame(project, shot, image.id, 'start')
      const preset = RATIO_PRESETS.find(item => item.label === shot.video?.ratio) ?? RATIO_PRESETS.find(item => item.label === '16:9')!
      queue.push({ target: { projectId: project.id, nodeId: image.id }, request: {
        mode: 'generate', prompt, providerId: option.providerId, model: option.model, n: 1,
        aspectRatio: preset.label, size: preset.defaultSize,
      } })
    }
  })
  for (const { target, request } of queue) emit('queue-image', target, request)
}

function generateStoryboard () {
  const project = activeProject.value
  const sequence = storyboardNode.value
  const steps = batchSteps.value
  if (!project || !sequence || !steps.length || workflowControllers.has(project.id)) return
  startMediaRun(project, steps, say(`批量生成「${sequence.title}」的 ${steps.length} 个镜头`, `Generate ${steps.length} shots for “${sequence.title}”`))
}

function startMediaRun (project: CanvasProject, steps: CanvasRuntimeStep[], prompt: string, guided = false) {
  const id = crypto.randomUUID()
  const controller = new AbortController()
  workflowControllers.set(project.id, controller)
  const workflow = reactive<CanvasWorkflowRun>({ id, scope: 'project', steps, guided, state: 'running', totalNodes: steps.length, completed: 0, failed: 0, unavailable: 0 })
  workflows.value.set(project.id, workflow)
  project.conversation ??= []
  project.conversation.push({ id, prompt })
  save()
  void generateWorkflow(project.id, project.conversation.at(-1)!, workflow, controller, 2)
}

function closeDirector () {
  const cancelledStart = director.value && temporaryId.value === director.value.projectId
  director.value = null
  if (cancelledStart) closeProject()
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

function supportsNodeVideoReference (providerId?: string, target?: CanvasNode) {
  if (!providerId || (target?.providerId && target.providerId !== providerId)) return false
  return videoModelsForInput(videoOptions.value, 'video-references').some(option =>
    option.providerId === providerId && (!target?.model || option.model === target.model))
}

function providerVideoReferencesFor (project: CanvasProject, nodeId: string) {
  const ids = new Set(project.edges.filter(edge => edge.to === nodeId && edge.role === 'video-reference').map(edge => edge.from))
  const generated = project.nodes.filter(node => ids.has(node.id) && node.kind === 'video' && isProviderVideoReference(node))
  return generated.map(node => ({ ...node, src: node.src }))
}

function referenceVideoNodesFor (nodeId: string) {
  const project = activeProject.value
  const target = project?.nodes.find(node => node.id === nodeId)
  return project && target?.kind === 'video' ? providerVideoReferencesFor(project, nodeId) : []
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
    const capture = placeAgentNode(latest.project, { x: 0, y: 0 }, kind, { title, assetId: resource.id, mime: resource.mime }, latest.node.id, 'camera-capture')
    if (kind === 'video' && target.shotId) connectInProject(latest.project, capture.id, target.shotId, 'motion-reference')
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
  const target = input === storyboardImport.value ? storyboard.value : null
  const quick = !activeProject.value && libraryView.value === 'quick'
  if (!activeProject.value && !quick && libraryView.value !== 'materials') return
  const accepted = files.filter(file => allowedMediaTypes.has(file.type) && (!quick || file.type.startsWith('image/')) &&
    file.size > 0 && file.size <= 100 * 1024 * 1024)
  alert.value = accepted.length === files.length ? '' : say('请选择受支持的图片、视频或音频，大小不超过 100 MB。', 'Choose a supported image, video or audio file up to 100 MB.')
  let imported: VisibleResource[]
  try {
    imported = await importLocalMedia(accepted)
  } catch {
    alert.value = say('导入失败。请检查本地存储空间。', 'Import failed. Check local storage.')
    return
  }
  if (quick) imported.forEach(appendQuickReference)
  const binding = target && findTarget(target)
  if (!binding || !imported.length || workbenchDisposed) return
  const { project, node: sequence } = binding
  mutate(project, () => {
    for (const file of imported) {
      const kind = resourceKind(file.mime)
      const node = insertNode(project, createNode(kind, file.title, { x: sequence.x - (kind === 'image' ? 890 : 460), y: sequence.y },
        { assetId: file.id, mime: file.mime }))
      if (sequence.timeline) {
        const added = insertClips(project, sequence, [{ node }])
        if (added && storyboard.value === target) clipId.value = added
        continue
      }
      if (kind === 'audio') {
        sequence.mix = { ...(sequence.mix ?? DEFAULT_MIX), musicId: node.id }
        continue
      }
      const shot = kind === 'image' ? appendShot(project, sequence, node.title, undefined, node, defaultShotDuration.value) : node
      if (kind === 'video') project.edges.push(link(node.id, sequence.id, 'sequence'))
      if (storyboard.value === target) selectShot(shot.id)
    }
  })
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
  if (kind === 'sequence') return newSequence('board', true)
  const node = addNode(kind)
  if (!node) return
  if (kind === 'director') return previewNode(node.id)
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
      if (node.kind !== 'image' || !node.jobId || (node.status === 'success' && node.assetId)) continue
      const task = jobs.get(node.jobId)
      if (!task) {
        if (props.tasksLoaded && (node.status === 'running' || node.status === 'queued')) {
          mutate(project, () => Object.assign(node, {
            status: 'error', error: say('原图片任务已中断。可从节点重试。', 'The original image job was interrupted. Retry from the node.')
          }), false)
        }
        continue
      }
      if (node.status === task.status && node.error === task.error && task.status !== 'success') continue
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
  selectAudioModel((event.target as HTMLSelectElement).value)
}

watch(audioOptions, options => {
  const form = audioForm.value
  if (form && !options.some(option => option.value === form.model)) selectAudioModel(options[0]?.value ?? '')
})

function selectAudioModel (modelValue: string) {
  const form = audioForm.value
  if (!form || form.model === modelValue) return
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
  const voice = form.voice
  requestedAudioJobs.add(id)
  mutate(binding.project, () => Object.assign(binding.node, {
    jobId: id, status: 'running', error: undefined, prompt: form.text.trim(), voice,
    providerId: option.providerId, model: option.model
  }), false)
  if (audioForm.value?.nodeId === form.nodeId) audioForm.value = null
  alert.value = ''
  try {
    const asset = await api.generateCreativeCanvasAudio({
      id, title: binding.node.title, folder: binding.project.title.trim().slice(0, 160) || undefined,
      text: form.text.trim(), voice, providerId: option.providerId, model: option.model
    })
    audioMaterials.value = [asset, ...audioMaterials.value.filter(item => item.id !== asset.id)]
    const latest = findTarget(form)
    if (latest?.node.jobId === id) mutate(latest.project, () => {
      applyVoiceCorrection(latest.node, voice, asset)
      applyAudioAsset(latest.node, asset)
    }, false)
  } catch (error) {
    const latest = findTarget(form)
    if (!latest || latest.node.jobId !== id) return
    const message = error instanceof Error ? error.message : String(error)
    mutate(latest.project, () => Object.assign(latest.node, { status: 'error', error: message }), false)
    if (latest.project.id === activeId.value) alert.value = message
  } finally {
    requestedAudioJobs.delete(id)
    if (!workbenchDisposed) void refreshAudio(true)
  }
}

async function retryAudioTask (id: string, repair = false) {
  const retry = services.retryCreativeCanvasAudio
  const job = audioJobs.value.find(item => item.id === id && item.status === 'error')
  if (!retry || !job?.canRetry || (repair && !job.repair) || requestedAudioJobs.has(id)) return
  const update = (edit: (node: CanvasNode) => void) => {
    for (const project of projects.value) {
      const nodes = project.nodes.filter(node => node.kind === 'audio' && node.jobId === id && !node.src)
      if (nodes.length) mutate(project, () => nodes.forEach(edit), false)
    }
  }
  const voices = new Map<CanvasNode, string | undefined>()
  requestedAudioJobs.add(id)
  update(node => {
    voices.set(node, node.voice)
    Object.assign(node, { status: 'running', error: undefined })
  })
  quickError.value = ''
  try {
    const asset = await retry(id, repair ? job.repair : undefined)
    if (workbenchDisposed) return
    audioMaterials.value = [asset, ...audioMaterials.value.filter(item => item.id !== asset.id)]
    audioJobs.value = audioJobs.value.map(item => item.id === id ? { id, title: asset.title, status: 'success', autoRepair: asset.autoRepair } : item)
    update(node => {
      if (asset.autoRepair && voices.has(node)) applyVoiceCorrection(node, voices.get(node), asset)
      else if (asset.generation && voices.has(node) && voices.get(node) === node.voice) node.voice = asset.generation.voice
      applyAudioAsset(node, asset)
    })
  } catch (error) {
    if (!workbenchDisposed) update(node => Object.assign(node, { status: 'error', error: error instanceof Error ? error.message : String(error) }))
    throw error
  } finally {
    requestedAudioJobs.delete(id)
    if (!workbenchDisposed) void refreshAudio(true)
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
    submittedVideoSettings.set(id, { ...settings })
    const job = await submit({
      id, projectId: form.projectId, nodeId: form.nodeId,
      providerId: option.providerId, model: option.model, title: binding.node.title.trim() || undefined,
      folder: binding.project.title.trim().slice(0, 160) || undefined, prompt, sourceDataUrl, lastFrameDataUrl, referenceImageDataUrls,
      referenceVideoJobIds: referenceVideoJobIds.length ? referenceVideoJobIds : undefined,
      duration: settings.duration, referenceTaskType: settings.referenceTaskType, ratio: settings.ratio, resolution: settings.resolution, seed: settings.seed, generateAudio: settings.generateAudio,
    }).catch(async error => {
      const recorded = await services.listCreativeCanvasVideos?.().then(jobs => jobs.find(job => job.id === id), () => undefined)
      if (recorded) return recorded
      submittedVideoSettings.delete(id)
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
    const submitted = submittedVideoSettings.get(job.id)
    if (job.status === 'success' || job.status === 'error') submittedVideoSettings.delete(job.id)
    const binding = findTarget(job)
    if (!binding || binding.node.kind !== 'video' || binding.node.jobId !== job.id) continue
    if (!submitted && !job.autoRepair && job.generation && (job.status === 'queued' || job.status === 'running')) {
      submittedVideoSettings.set(job.id, { ...job.generation.settings })
    }
    if (binding.node.status === job.status && binding.node.src === job.src && binding.node.error === job.error) continue
    mutate(binding.project, () => {
      applyVideoCorrection(binding.node, submitted, job)
      Object.assign(binding.node, { status: job.status, src: job.src, error: job.error })
    }, false)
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
  return {
    kind: 'image', providerId, model, prompt, mode, size, aspectRatio, quality, outputFormat, negativePrompt, n: 'n' in record ? record.n : undefined,
    ...('autoRepair' in record && record.autoRepair?.length ? { autoRepair: record.autoRepair } : {}),
  }
}

function quickImagePreview (image: ImageLibraryEntry | ImageLibraryItem, request?: ImageStudioGenerateRequest): QuickMediaPreview {
  return {
    id: image.id, title: quickTitle(image.prompt) || labels.value.image,
    src: image.fullUrl || image.thumbUrl || `studio-img://i/${encodeURIComponent(image.id)}/full`, thumbSrc: image.thumbUrl, kind: 'image', status: 'success',
    generation: quickImageGeneration(image.autoRepair?.length ? { ...image, n: request?.n } : request ?? image),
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

async function retryVideoTask (id: string, repair = false) {
  const retry = services.retryCreativeCanvasVideo
  const previous = videoJobs.value.find(job => job.id === id && job.status === 'error')
  const option = repair ? previous?.repair : undefined
  const submitted = previous?.generation?.settings
  const value = option && previous ? findTarget(previous)?.node.video?.[option] : undefined
  if (!retry || (repair && !option)) throw new Error(say('任务状态已变化，请重新检查。', 'The job changed. Check its status again.'))
  const pending = retryingVideos.get(id)
  if (pending) return pending
  const task = retry(id, option).then(job => {
    if (workbenchDisposed) return
    const binding = findTarget(job)
    if (binding?.node.jobId === id) mutate(binding.project, () => {
      binding.node.jobId = job.id
      if (submitted) submittedVideoSettings.set(job.id, { ...submitted })
      if (option && job.generation && binding.node.video && value === binding.node.video[option]) {
        binding.node.video = { ...binding.node.video, [option]: job.generation.settings[option] }
      }
    }, false)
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
  guideComposer.value = false
  guideOpen.value = !!guide.value
  renaming.value = false
  quickPickerOpen.value = false
  selectMany([])
  nodeAnchor.value = null
  assetPickerOpen.value = false
  director.value = null
  storyboard.value = null
  shotId.value = lastSequenceId.value = lastTimelineId.value = clipId.value = ''
  draggingMedia.value = overEditor.value = false
  reelOpen.value = true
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
    stored.sort((a, b) => (b.webSource?.collectedAt ?? 0) - (a.webSource?.collectedAt ?? 0))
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

defineExpose({ mediaTasks, retryAudioTask, retryVideoTask, languageModel, hasOpenProject, queueActionLabel, canEditTaskImage, useQueueResult, addMaterial, openImage, trackImage, canSubmitImage, getProjectFolder })
</script>

<template>
  <div class="canvas-workbench" :class="{ 'project-workspace': activeProject, 'studio-home': !activeProject }" @keydown="keyboardNavigation" @pointerdown="closeNextMenuOnOutside">
    <header class="canvas-header ui-window-drag" :class="{ 'project-header': activeProject, 'quick-page-header': !activeProject && libraryView === 'quick' }">
      <div v-if="activeProject" class="canvas-project-title">
        <UiButton variant="ghost" size="icon-sm" type="button" class="canvas-back" :disabled="exporting || busy"
          :aria-label="storyboard ? say('返回画布', 'Back to canvas') : say('返回项目库', 'Back to projects')"
          :title="storyboard ? say('返回画布 · Esc', 'Back to canvas · Esc') : say('返回项目库', 'Back to projects')"
          @click="storyboard ? leaveProduction() : closeProject()"><ArrowLeft /></UiButton>
        <span class="header-split" />
        <UiInput v-if="renaming" as-child><input ref="titleField" v-model="titleDraft" class="project-title-input" :aria-label="say('项目名称', 'Project name')" maxlength="160"
          @blur="finishRename" @keydown.enter="!$event.isComposing && finishRename()" @keydown.esc.stop="!$event.isComposing && (renaming = false)"></UiInput>
        <UiButton v-else variant="ghost" size="sm" data-view="canvas" class="breadcrumb project-title" :disabled="exporting || busy"
          :title="storyboard ? activeProject.title : say('点击重命名项目', 'Click to rename project')" @click="storyboard ? backToCanvas() : startRename()">
          <PanelsTopLeft /><strong>{{ activeProject.title }}</strong><Pencil v-if="!storyboard" class="rename-icon" />
        </UiButton>
        <small v-if="temporaryId && !renaming" class="draft-tip">{{ say('编辑后自动保存', 'Saves on first edit') }}</small>
        <template v-if="storyboardNode && storyboardMode === 'board'">
          <ChevronRight class="crumb-arrow" />
          <span class="crumb-current" data-view="board"><GalleryHorizontalEnd :size="15" />{{ say('分镜', 'Storyboard') }}</span>
        </template>
      </div>
      <nav v-else-if="collectorVisible" class="collection-nav">
        <UiButton variant="ghost" size="sm" class="quick-back collection-back" @click="closeCollector()">
          <ArrowLeft />{{ say('素材库', 'Assets') }}
        </UiButton>
        <ChevronRight :size="14" /><strong>{{ say('AI 素材搜集', 'AI discovery') }}</strong>
      </nav>
      <UiButton v-else-if="libraryView === 'quick'" variant="ghost" size="sm" type="button" class="quick-back" @click="leaveQuick">
        <ArrowLeft />{{ quickOrigin === 'projects' ? say('返回项目库', 'Back to projects') : say('返回素材库', 'Back to assets') }}
      </UiButton>
      <nav v-else class="studio-navigation" :aria-label="say('创作工作台', 'Creative Studio')">
        <div class="studio-identity"><Aperture /><strong>{{ say('创作工作台', 'Creative Studio') }}</strong></div>
        <UiButtonGroup variant="segmented" class="studio-tabs" @keydown="switchLibraryByKey" :aria-label="say('工作台视图', 'Workbench view')">
          <UiButton v-for="item in [
            { key: 'projects', icon: FolderOpen, title: say('项目库', 'Projects') },
            { key: 'materials', icon: Images, title: say('素材库', 'Assets') },
          ] as const" :key="item.key" variant="ghost" size="sm" :aria-pressed="libraryView === item.key" :class="{ 'view-active': libraryView === item.key }"
            :data-view="item.key" :tabindex="libraryView === item.key ? 0 : -1" @click="libraryView = item.key"><component :is="item.icon" /><span>{{ item.title }}</span></UiButton>
        </UiButtonGroup>
      </nav>
      <div class="canvas-header-tools">
        <template v-if="!activeProject && libraryView === 'quick'">
          <UiButton v-if="quickOrigin === 'projects'" variant="ghost" size="sm" data-view="materials" @click="libraryView = 'materials'">
            <Images />{{ say('素材库', 'Assets') }}
          </UiButton>
          <UiButton v-else variant="ghost" size="sm" data-view="projects" @click="libraryView = 'projects'">
            <FolderOpen />{{ say('项目库', 'Projects') }}
          </UiButton>
          <span class="header-split" />
        </template>
        <template v-if="activeProject">
          <UiButton v-if="!storyboardNode" class="guide-toggle" variant="ghost" size="sm" :aria-pressed="guideVisible"
            :disabled="busy || (!guide && workflowBusy)" @click="toggleGuide">
            <Sparkles />{{ guide && !guideVisible ? say('继续带做', 'Resume guide') : say('AI 带做', 'AI guide') }}
          </UiButton>
          <UiButton v-if="!storyboardNode && reelSequence" variant="ghost" size="sm" :aria-pressed="reelOpen"
            :title="say('展开或收起画布分镜带', 'Toggle shot strip')" @click="reelOpen = !reelOpen">
            <GalleryHorizontalEnd />{{ say('分镜带', 'Shot strip') }}
          </UiButton>
          <nav class="workspace-switch" :aria-label="say('项目视图', 'Project views')">
            <UiButton variant="ghost" size="sm" :aria-pressed="!storyboardNode || storyboardMode === 'board'" :disabled="exporting || busy" @click="backToCanvas()">
              <PanelsTopLeft />{{ say('画布', 'Canvas') }}
            </UiButton>
            <div ref="editorDrop" class="editor-drop" :class="{ dragging: draggingMedia, over: overEditor }">
              <UiButton variant="ghost" size="sm" data-view="cut" :aria-pressed="!!storyboardNode && storyboardMode === 'cut'" :disabled="busy || exporting"
                :title="say('拖入画布图片、视频或音频，或打开剪辑后从素材栏添加', 'Drop media here or add it from the editor shelf')" @click="showStoryboard('cut')">
                <Scissors />{{ say('剪辑', 'Edit') }}
              </UiButton>
            </div>
          </nav>
          <span class="header-split" />
        </template>
        <div v-if="activeProject" class="project-tools-slot" @click.capture="keepBlankProject"><slot name="workspace-tools" /></div>
        <slot name="queue" :media-tasks="mediaTasks" />
      </div>
    </header>
    <div v-if="alert" class="canvas-alert" role="alert">
      <span>{{ alert }}</span><UiButton as-child variant="custom"><button type="button" :aria-label="say('关闭', 'Dismiss')" @click="alert = ''">×</button></UiButton>
    </div>
    <div class="canvas-body">
    <div class="canvas-session">
    <div class="production-stack">
    <div class="canvas-layout">
    <section v-if="activeProject" v-show="!storyboardNode" ref="stage" class="canvas-stage" @dblclick="nextNodeMenu = null" @wheel.capture="nextNodeMenu = null" @keydown.esc="nextNodeMenu = null">
      <CreativeCanvasViewport :key="activeProject.id" ref="viewport" :node-menu-open="!!nextNodeMenu" :drag-to-editor="dragToEditor" :nodes="canvasNodes" :edges="activeProject.edges" :selected-id="selectedId" :selected-ids="selectedIds"
        @select="selectNode" @select-many="selectMany" @move="moveNode" @move-many="moveNodes" @group="changeGroup"
      @node-click="activateCanvasNode" @dismiss-node-chat="nodeAgentId = null" @focus-agent="focusMainAgent" @open="focusAndEditNode"
        @video-playback-error="alert = say('视频无法播放，请确认素材格式并检查本机解码支持。', 'Video playback failed. Check its format and local decoder support.')"
        @remove-selection="removeSelectedNodes" @undo="restoreHistory('undo')" @redo="restoreHistory('redo')"
        @remove-edge="removeEdge" @connect="connectPorts" @next-node="openNextNode" @anchor="nodeAnchor = $event">
        <template #empty>
          <div v-if="!activeProject.nodes.length && !assetPickerOpen" class="canvas-empty"
            :style="{ '--tools-height': `${stageInsets.top}px`, '--dock-height': `${stageInsets.bottom}px` }">
            <h2>{{ say('开始创作', 'Start creating') }}</h2>
            <small>{{ say('单击画布空白处，即可在原地新建节点', 'Click an empty spot on the canvas to add a node there') }}</small>
            <UiButton variant="default" size="sm" class="start-guide" :disabled="workflowBusy" @click="startGuide">
              <Sparkles />{{ say('让 AI 带我从想法做到成片', 'Make a film with AI, step by step') }}<ChevronRight />
            </UiButton>
            <div class="canvas-start">
              <UiButton variant="custom" data-view="board" @click="showStoryboard('board')"><ScrollText />{{ say('AI 分镜', 'AI storyboard') }}</UiButton>
              <UiButton variant="custom" @click="newNode('image')"><ImagePlus />{{ say('生成图片', 'Generate image') }}</UiButton>
              <UiButton variant="custom" @click="newNode('director')"><Clapperboard />{{ say('AI 导演', 'AI director') }}</UiButton>
              <UiButton variant="custom" @click="pickLocalAssets"><Import />{{ say('导入素材', 'Import media') }}</UiButton>
            </div>
            <UiButton variant="ghost" size="sm" class="canvas-example-button" @click="createConnectedExample"><Workflow />{{ say('试用产品短片示例', 'Try a product film example') }}</UiButton>
          </div>
        </template>
        <template #composer>
          <section ref="projectAgent" class="canvas-project-agent" :aria-label="say('项目级创作 Agent', 'Project creative Agent')">
            <CreativeCanvasAgent :key="activeProject.id" ref="mainAgent" dialog-mode="main" :project="activeProject" :selected-id="selectedId" :selected-ids="selectedIds"
              :workflow="activeWorkflow" :guided="guideVisible && activeWorkflow?.guided"
              :language-model="agentLanguageModelValue" :language-models="agentLanguageModels" :image-models="agentImageModels" :video-models="videoOptions" :audio-models="audioOptions"
              :load-vision-images="loadAgentVisionImages"
              @select="selectNode($event, true)"
              @language-model="agentLanguageModelValue = $event"
              @run-agent="runAgent" @agent-permission="setAgentPermission" @stop-workflow="stopWorkflow()"
              @approve-workflow="approveWorkflow" @skip-workflow="skipWorkflow" />
          </section>
        </template>
      </CreativeCanvasViewport>
      <section v-if="nodeAgentNode" v-show="nodeAgentPosition" class="canvas-node-agent" :style="nodeAgentPosition ?? undefined" :aria-label="say('节点创作子对话', 'Node creative subdialog')">
        <CreativeCanvasAgent ref="nodeAgent" :key="`${activeProject.id}:${nodeAgentNode.id}`" dialog-mode="node" :project="activeProject"
          :selected-id="nodeAgentNode.id" :selected-ids="[nodeAgentNode.id]" :language-model="agentLanguageModelValue"
          :workflow="activeWorkflow"
          :image-references="nodeAgentReferences"
          :image-edit-models="imageEditModels"
          :language-models="agentLanguageModels" :image-models="imageGenerationModels" :video-models="nodeVideoModels" :audio-models="audioOptions"
          :load-vision-images="loadAgentVisionImages"
          @select="selectNode($event, true)"
          @add-image-reference="addNodeImageReference"
          @run-agent="runAgent" @agent-permission="setAgentPermission" @stop-workflow="stopWorkflow()"
          @approve-workflow="approveWorkflow" @skip-workflow="skipWorkflow" />
      </section>
    </section>
    <CreativeCanvasLibraries :key="homeVersion" v-show="!activeProject && libraryView === 'projects'" :active="!activeProject && libraryView === 'projects'"
      :projects="projectSummaries" @guide="startGuide" @action="launchStudio" @open="openProject" @quick="showQuick" />
    <KeepAlive>
      <MaterialCollector v-if="collectorVisible" :ask-ai="languageModel && services.requestCanvasText ? askAI : undefined"
        :vision="!!languageModel?.supportsVision" :save="saveCollected" :assets="assetEntries" @back="closeCollector" @status="collectionStatus = $event" />
    </KeepAlive>
    <div v-if="!activeProject && libraryView === 'materials'" v-show="!collectorOpen" class="canvas-assets">
      <slot name="materials" :assets="assetEntries" :picker="false" :collect="services.collectMaterial ? openCollector : undefined" :reveal-collection="revealCollection"
        :collection-status="collectionStatus" :import-assets="pickLocalAssets" :use-asset="sendMediaToProject"
        :send-images="sendImagesToProject" :quick="showQuick" :quick-reference="quickWithReference"
        :load-image="(image: ImageLibraryItem) => { showQuick('image'); selectQuickLibraryImage(image) }"
        :remove-asset="(asset: StudioMediaAsset) => removeResource(asset.id)" />
    </div>
    <section v-show="!activeProject && libraryView === 'quick'" class="canvas-quick-view">
      <div class="canvas-quick-form">
        <CreativeCanvasQuickGenerate ref="quickGenerate" :image-models="imageGenerationModels" :image-edit-models="imageEditModels"
          :video-models="videoOptions" :audio-models="audioOptions" :references="quickDraftReferences" :previews="quickPreviewAssets"
          :busy="quickBusy" :error="quickError" :notice="quickNotice" :load-image-sources="loadQuickImageSources"
          :visible="!activeProject && libraryView === 'quick'" @project="sendPreviewToProject" @attach="appendQuickReference" @change-kind="quickPickerOpen = false; quickNotice = quickError = ''"
          @pick-assets="quickPickerOpen = !quickPickerOpen" @remove-reference="removeQuickReference" @restore-references="restoreQuickReferences" @submit="submitQuickMedia" />
      </div>
      <aside v-if="quickPickerOpen" class="canvas-quick-picker" :aria-label="say('选择参考图', 'Choose reference images')"
        @keydown.esc.stop="quickPickerOpen = false">
        <slot name="materials" :assets="quickReferenceAssets" :picker="true" :reference-picker="true"
          :import-assets="pickLocalAssets" :use-asset="appendQuickReference" :use-image="addQuickLibraryImage" :load-image="selectQuickLibraryImage"
          :preview-asset="previewQuickAsset" :close="() => { quickPickerOpen = false }" />
      </aside>
    </section>
    <UiInput as-child><input ref="importInput" type="file" :accept="activeProject || libraryView === 'materials' ? 'image/png,image/jpeg,image/webp,image/gif,image/avif,video/mp4,video/webm,video/quicktime,audio/*' : 'image/png,image/jpeg,image/webp,image/gif,image/avif'" multiple hidden @change="importResources"></UiInput>
    <div v-if="activeProject && nextNodeMenu" ref="nextNodePanel" class="canvas-next-menu"
      :class="{ 'next-node-targets': pickingLinkTarget, 'opens-left': nextNodeMenu.openLeft }"
      role="group" :aria-label="pickingLinkTarget ? say('连接到节点', 'Connect to a node') : say('新建节点', 'New node')"
      :style="{ '--next-node-x': `${nextNodeMenu.screen.x}px`, '--next-node-y': `${nextNodeMenu.screen.y}px` }"
      @keydown.esc.stop.prevent="pickingLinkTarget ? backFromLinkTargets() : closeNextNodeMenu(true)">
      <template v-if="pickingLinkTarget">
        <header>
          <UiButton variant="ghost" size="icon-xs" type="button" :aria-label="say('返回节点菜单', 'Back to node menu')" @click="backFromLinkTargets"><UiIcon name="arrow-left" /></UiButton>
          <span>{{ say('连接到节点', 'Connect to a node') }}</span>
          <UiButton variant="ghost" size="icon-xs" type="button" :aria-label="say('关闭', 'Close')" @click="closeNextNodeMenu(true)"><UiIcon name="x" /></UiButton>
        </header>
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
      <div v-else class="next-node-list next-node-kinds">
        <UiButton v-for="kind in NODE_KINDS" :key="kind" variant="ghost" size="row" type="button" class="next-node-option" :data-kind="kind" @click="addNextNode(kind)">
          <CanvasNodeIcon :kind="kind" />{{ labels[kind] }}
        </UiButton>
        <UiButton v-if="nextNodeMenu.sourceId" variant="ghost" size="row" type="button" class="next-node-link" @click="showLinkTargets">
          <UiIcon name="link" /><span>{{ say('连接到…', 'Connect to…') }}</span><UiIcon name="chevron-right" />
        </UiButton>
      </div>
    </div>
    <UiInput as-child><input ref="storyboardImport" hidden type="file" multiple accept="video/mp4,video/webm,video/quicktime,audio/*,image/png,image/jpeg,image/webp,image/avif,image/gif" @change="importResources"></UiInput>
    <CreativeCanvasCut v-if="storyboardNode?.timeline" :key="storyboardNode.id" :sequence="storyboardNode" :sequences="timelines"
      :guide="cutGuide" :ask-a-i="askAI" :language-model="languageModel?.label" @apply-plan="applyTimelinePlan" @place="moveTimelineClip"
      :boards="availableBoards" :items="storyboardItems" :selected="clip" :nodes="canvasNodes" :suspended="!!director" :busy="busy"
      :can-undo="!!activeHistory?.undo.length" :can-redo="!!activeHistory?.redo.length"
      @sequence="showStoryboard('cut', $event)" @new-sequence="newSequence('cut')" @copy-sequence="duplicateNode(storyboardNode.id)"
      @rename="updateStoryboardNode(storyboardNode.id, { title: $event })" @history="restoreHistory"
      @select="clipId = $event" @import="storyboardImport?.click()" @add="addTimelineMedia" @add-board="appendBoard"
      @move="editStoryboardClip" @remove="editStoryboardClip" @split="copyStoryboardClip" @trim="trimStoryboardClip"
      @mix="updateStoryboardNode(storyboardNode.id, { mix: $event })" @exporting="exporting = $event" @render="saveRoughCut" />
    <CreativeCanvasStoryboard v-else-if="storyboardNode" :key="storyboardNode.id" :sequence="storyboardNode" :items="storyboardItems" :connected-images="connectedImages"
      :script-draft="scriptDrafts.get(activeId + '/' + storyboardNode.id)" @script="scriptDrafts.set(activeId + '/' + storyboardNode.id, $event)"
      :nodes="canvasNodes" :ask-a-i="askAI" :language-model="languageModel?.label" :image-models="imageGenerationModels" :shot-id="shotId" :can-undo="!!activeHistory?.undo.length" :can-redo="!!activeHistory?.redo.length"
      :workflow="activeWorkflow" :steps="batchSteps" :settings-open="!!videoForm" :busy="busy" :suspended="!!director"
      @sequence="showStoryboard(storyboardMode, $event)" @new-sequence="newSequence()" @copy-sequence="duplicateNode(storyboardNode.id)" @select="selectShot" @focus="backToCanvas"
      @add="addStoryboardClips" @create="createStoryboardClips" @move="editStoryboardClip" @remove="editStoryboardClip"
      @copy="copyStoryboardClip" @update="updateStoryboardNode" @generate-frames="generateFrames" @director="openDirector" @edit="openVideo"
      @history="restoreHistory" @import="storyboardImport?.click()" @generate="generateStoryboard" @stop="stopWorkflow()">
      <CreativeCanvasVideoSettings v-if="videoForm" :key="videoForm.nodeId" :form="videoForm" :nodes="videoSources" :models="videoOptions"
        :motion-references="videoMotionReferences" :reference-videos="videoReferenceVideos"
        :busy="busy || ['queued', 'running'].includes(findTarget(videoForm)?.node.status ?? '')"
        :error="alert || findTarget(videoForm)?.node.error" @save="saveVideoForm" @submit="submitManualVideo" @close="videoForm = null" />
    </CreativeCanvasStoryboard>
    <div v-if="activeProject && !storyboardNode" class="canvas-overlay" @keydown.esc="nextNodeMenu = null">
      <div ref="toolbar" class="canvas-creation">
        <CreativeCanvasActions :selected="canvasNodes.find(node => node.id === selectedId) ?? null" :selected-count="selectedIds.length"
          @add="newNode" @edit="editNode" @remove="removeSelectedNodes" @duplicate="duplicateNode"
          @image-to-video="imageToVideo" @retry="retryNode" @preview="previewNode">
          <template #assets>
            <UiButton variant="secondary" size="xs" type="button" class="canvas-materials-button" :title="say('从素材库添加', 'Add from assets')"
              :aria-expanded="assetPickerOpen" :aria-controls="assetPickerOpen ? 'canvas-asset-picker' : undefined" @click="assetPickerOpen = !assetPickerOpen">
              <Images /> {{ say('素材库', 'Assets') }}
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
            <UiButton v-if="selected?.kind === 'video' && selectedIds.length === 1" variant="secondary" size="xs" @click="openDirector(selected.id)"><Clapperboard />{{ say('导演台', 'Director') }}</UiButton>
            <UiButton v-if="selected?.kind === 'video' && selectedIds.length === 1 && reelItems.some(item => item.node.id === selectedId)" variant="secondary" size="xs" @click="showStoryboard('board', reelSequence?.id)">{{ say('管理分镜', 'Storyboard') }}</UiButton>
            <UiButton v-else-if="selectedMedia.length" variant="secondary" size="xs" @click="newSequence('board', true)">{{ say('编成分镜', 'Make storyboard') }} · {{ selectedMedia.length }}</UiButton>
            <UiButton v-if="selectedClips.length" variant="secondary" size="xs" @click="editSelection"><Scissors />{{ say('加入剪辑', 'Add to edit') }} · {{ selectedClips.length }}</UiButton>
            <UiButton v-if="canGroup" variant="secondary" size="xs" :title="say('编组 (⌘/Ctrl+G)', 'Group (⌘/Ctrl+G)')" @click="changeGroup(false)">{{ say(`编组 · ${selectedIds.length}`, `Group · ${selectedIds.length}`) }}</UiButton>
            <UiButton v-if="canUngroup" variant="secondary" size="xs" :title="say('解组 (⌘/Ctrl+Shift+G)', 'Ungroup (⌘/Ctrl+Shift+G)')" @click="changeGroup(true)">{{ say('解组', 'Ungroup') }}</UiButton>
          </template>
        </CreativeCanvasActions>
      </div>
      <div class="canvas-panels" :style="{ '--dock-inset': `${stageInsets.bottom}px` }">
        <aside v-if="assetPickerOpen" id="canvas-asset-picker" ref="assetPicker" class="canvas-asset-picker" :aria-label="say('画布素材库', 'Canvas assets')" @keydown.esc.stop="closeAssetPicker">
          <slot name="materials" :assets="assetEntries" :picker="true" :import-assets="pickLocalAssets" :use-asset="useAsset"
            :remove-asset="(asset: StudioMediaAsset) => removeResource(asset.id)" :close="closeAssetPicker" />
        </aside>
        <aside v-if="imageSettingsOpen || videoForm || audioForm || editor || preview" ref="inspector" class="canvas-inspector"
          :class="{ 'canvas-rich-inspector': videoForm }" :aria-label="say('节点参数', 'Node properties')" @keydown.esc.stop="closeInspector">
    <slot v-if="imageSettingsOpen" name="image-settings" />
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
        <option disabled value="">{{ say('暂无语音模型', 'No speech models available') }}</option>
        <option v-for="option in audioOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select></UiNativeSelect></label>
      <p v-if="!audioOptions.length">{{ say('请在「设置 → 模型服务」中启用语音模型。', 'Enable a speech model in Settings → Model Providers.') }}</p>
      <label>{{ say('音色名称 / ID（可选）', 'Voice name / ID (optional)') }}<UiInput as-child><input v-model="audioForm.voice" maxlength="128" :placeholder="say('留空使用模型默认音色', 'Leave blank to use the model default')"></UiInput></label>
      <p>{{ say('不同模型的音色不通用；请按当前模型填写对应音色。', 'Voice IDs are model-specific. Enter a voice supported by the selected model.') }}</p>
      <StudioTaskRecovery v-if="selected?.kind === 'audio' && selected.error" kind="audio" guided
        :job-id="selected.jobId" :provider-id="selected.providerId" :error="selected.error" />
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
    <CreativeCanvasReel v-if="reelOpen && reelSequence && activeProject" :sequence="reelSequence" :sequences="sequences" :items="reelItems"
      :can-add="!!reelSelection.length" :active="shotId" @select="chooseReelShot" @sequence="lastSequenceId = $event; shotId = ''"
      @close="reelOpen = false" @open="openFromReel" @stage="openDirector" @move="moveReelShot" @add="addToReel" />
    </div>
    <CanvasGuidePanel v-if="guideVisible && activeProject && guide" :key="guide.noteId" :guide="guide" :project="activeProject"
      :nodes="canvasNodes" :selected-id="selectedId" :models-for="workflowModels" :language-model="languageModel"
      :load-frame="guideFrame"
      :ask-a-i="askAI" :workflow="activeWorkflow" :busy="busy || workflowBusy"
      @focus="focusGuide" @close="guideOpen = false" @plan="startGuide" @settings="focusAndEditNode"
      @update="updateGuideStep" @review="reviewGuideStep" @retake="retake" @generate="generateGuide" @stop="stopWorkflow()"
      @cut="openGuideCut" @preview="selectNode($event, true); previewNode($event)" />
    </div>
    <slot v-if="activeProject" name="workspace" />
    </div>
    <GuideComposer v-if="activeProject && guideComposer" :key="activeProject.id" :ask-a-i="askAI"
      :language-model="languageModel?.value" :language-models="agentLanguageModels" :video-models="videoOptions"
      :has-image="!!imageGenerationModels.length" :has-audio="!!audioOptions.length" :busy="busy || workflowBusy"
      :replacing="!!guide" :initial-brief="guide?.brief || selected?.text || selected?.prompt"
      @language-model="agentLanguageModelValue = $event" @close="guideComposer = false" @plan="applyGuide" />
    <StudioProjectDialog v-if="homeDialog" :action="homeDialog" :projects="projectSummaries" :busy="homeBusy" :error="homeError" @close="homeDialog = null" @confirm="confirmStudio" />
    <CreativeCanvasDirector v-if="director" :key="director.nodeId" :title="findTarget(director)?.node.title" :initial-state="directorState"
      :ask-a-i="askAI" :language-model="languageModel?.label" :shot-prompt="directorPrompt" :shot-title="directorShot?.title" :shot-aspect="directorShot?.video?.ratio && directorShot.video.ratio !== 'adaptive' ? directorShot.video.ratio : storyboardNode?.mix?.aspect" @assign-frame="assignDirectorFrame"
      @close="closeDirector" @save="saveDirector" @capture="captureDirector" @capture-video="(blob, state) => captureDirector(blob, state, 'current', 'video')" />
  </div>
</template>

<style src="./studio-project.css"></style>
<style src="./studio-home.css"></style>
<style scoped>
.canvas-workbench { display: flex; flex: 1; min-height: 0; flex-direction: column; color: var(--ui-ink); background: var(--ui-canvas); }
.canvas-header { display: flex; align-items: center; justify-content: space-between; flex: none; gap: 10px; }
.canvas-workbench { container-type: inline-size; min-width: 0; }
.canvas-header.project-header, .canvas-header.quick-page-header { min-height: 52px; padding: 8px 16px; background: var(--studio-header); border-bottom: 1px solid var(--ui-stroke); }
.project-header .canvas-project-title { gap: 3px; overflow: hidden; }
.project-header .canvas-header-tools { flex: none; }
.header-split { width: 1px; height: 16px; background: var(--ui-stroke); margin: 0 5px; flex: none; }
.header-split:last-child { display: none; }
.breadcrumb { min-width: 0; flex-shrink: 1; padding: 0 7px; }
.breadcrumb strong { font-weight: 550; }
.breadcrumb:last-child, .crumb-current { color: var(--ui-ink); }
.crumb-current { display: flex; gap: 6px; align-items: center; margin-left: 6px; white-space: nowrap; font-weight: 550; }
.crumb-arrow { flex: none; width: 13px; height: 13px; color: var(--ui-muted); }
.workspace-switch { display: flex; align-items: center; padding: 2px; background: var(--ui-field); border-radius: 9px; }
.workspace-switch button { height: 28px; color: var(--ui-muted); }
.project-header .workspace-switch [aria-pressed=true] { color: var(--ui-ink); background: var(--ui-surface); box-shadow: 0 1px 3px #1112; }
.editor-drop.dragging { outline: 2px dashed var(--ui-accent-ink); border-radius: 6px; }
.editor-drop.over button { background: var(--ui-primary); color: var(--app-on-accent); }
.project-header [aria-pressed=true] { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.canvas-session { display: flex; position: relative; flex: 1; min-width: 0; min-height: 0; container: session / inline-size; }
@container session (max-width: 635px) {
  .production-stack:has(.canvas-inspector) + .guide-panel { display: none; }
}
.guide-toggle { color: var(--ui-accent-ink); }
.start-guide { max-width: 100%; min-height: 36px; }
.production-stack { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; container-type: inline-size; }
@container (max-width: 850px) {
  .canvas-header.project-header { padding-inline: 7px; gap: 3px; }
  .project-header .canvas-header-tools { gap: 4px; }
  .project-header .breadcrumb { padding-inline: 3px; }
  .project-header .breadcrumb:not(:last-child) strong { max-width: 88px; }
}
@container (max-width: 675px) {
  .canvas-header.project-header { flex-wrap: wrap; }
  .project-header .canvas-header-tools { flex-wrap: wrap; max-width: 100%; }
}
.canvas-project-title, .canvas-header-tools { display: flex; min-width: 0; gap: 8px; align-items: center; }
.canvas-project-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.canvas-header-tools { -webkit-app-region: no-drag; white-space: nowrap; }
.canvas-body, .canvas-layout { display: flex; flex: 1; min-height: 0; min-width: 0; }
.canvas-layout { position: relative; isolation: isolate; }
.canvas-stage { position: relative; isolation: isolate; flex: 1; min-width: 0; min-height: 0; overflow: hidden; container-type: inline-size; }
.collection-nav { display: flex; align-items: center; gap: 6px; color: var(--ui-muted); font-size: 14px; }
.collection-nav strong { color: var(--ui-ink); font-weight: 600; white-space: nowrap; }
.canvas-assets { flex: 1; display: flex; min-width: 0; min-height: 0; padding: 4px var(--studio-gutter) 0; }
.project-title .rename-icon { width: 13px; height: 13px; color: var(--ui-muted); }
.project-title-input { height: 32px; width: min(290px, 34cqw); }
.project-tools-slot { display: contents; }
.draft-tip { font-size: 11px; color: var(--ui-muted); white-space: nowrap; }
@container (max-width: 815px) { .draft-tip { display: none; } }
.canvas-quick-view { flex: 1; display: flex; min-width: 0; min-height: 0; }
.canvas-quick-form { display: flex; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.canvas-quick-picker { display: flex; width: clamp(240px, 32%, 390px); min-height: 0; padding: 14px; border-inline-start: 1px solid var(--ui-stroke); background: var(--ui-surface); }
@container (max-width: 960px) {
  .canvas-quick-view { position: relative; }
  .canvas-quick-picker { position: absolute; z-index: 1; inset: 0 0 0 auto; width: min(320px, 85%); box-shadow: var(--ui-shadow-floating); }
}
.canvas-overlay { grid-template-columns: minmax(0, 1fr); position: absolute; z-index: 5; inset: 14px 16px; display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 8px; pointer-events: none; }
.canvas-panels { --panel-gap: max(0px, var(--dock-inset) - 10px); display: grid; grid-template: minmax(0, 1fr) / repeat(2, minmax(0, 1fr)); gap: 16px; min-height: 0; }
.canvas-panels > aside { min-width: 0; min-height: 0; pointer-events: auto; overflow: auto; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-panel); background: var(--ui-surface); box-shadow: var(--ui-shadow-floating); }
.canvas-asset-picker { grid-column: 1; display: flex; width: min(100%, clamp(230px, 24vw, 300px)); margin-bottom: var(--panel-gap); padding: 12px; }
.canvas-inspector { grid-column: 2; justify-self: end; align-self: start; width: min(100%, clamp(230px, 30vw, 350px)); max-height: calc(100% - var(--panel-gap)); }
.canvas-rich-inspector { width: min(100%, clamp(280px, 40vw, 520px)); }
@container (min-width: 1040px) {
  .canvas-layout:has(.canvas-inspector:not(.canvas-rich-inspector)) :deep(.cc-dock) { right: 380px; padding-inline-end: 0; }
  .canvas-inspector:not(.canvas-rich-inspector) { max-height: 100%; }
}
.canvas-inspector .canvas-dialog { width: auto; max-height: none; overflow: visible; border-radius: 0; padding: 16px; box-shadow: none; }
.canvas-next-menu {
  --next-node-width: min(208px, calc(100% - 16px));
  --next-node-height: 204px;
  --menu-offset: 12px;
  position: absolute;
  z-index: 6;
  left: clamp(8px, var(--next-node-x) + var(--menu-offset), 100% - var(--next-node-width) - 8px);
  top: clamp(8px, var(--next-node-y) - 38px, 100% - var(--next-node-height) - 8px);
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  gap: 4px;
  width: var(--next-node-width);
  max-height: min(var(--next-node-height), calc(100% - 16px));
  padding: 6px;
  background: var(--ui-floating);
  border: 1px solid var(--ui-stroke);
  border-radius: 14px;
  box-shadow: var(--ui-shadow-floating);
}
.canvas-next-menu.opens-left { --menu-offset: calc(-12px - var(--next-node-width)); }
.canvas-next-menu:has(.next-node-link) { --next-node-height: 242px; }
.canvas-next-menu.next-node-targets { --next-node-width: min(280px, calc(100% - 16px)); --next-node-height: 330px; }
.canvas-next-menu header { display: flex; align-items: center; gap: 4px; padding-inline-start: 5px; color: var(--ui-muted); font-size: 12px; }
.canvas-next-menu header span, .next-node-link span { flex: 1; }
.next-node-list { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.next-node-kinds { display: grid; gap: 2px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.next-node-option { flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 4px; min-height: 62px; border-radius: 9px; color: var(--ui-ink); font-size: 12px; line-height: 16px; }
.next-node-option:is(:hover, :focus-visible) { background: var(--ui-field-hover); }
.next-node-kinds button:focus-visible { outline-offset: -1px; }
.next-node-link { grid-column: 1 / -1; border-top: 1px solid var(--ui-stroke); border-radius: 0 0 9px 9px; padding: 4px 8px; min-height: 36px; }
.next-node-target { width: 100%; padding: 4px 8px; justify-content: space-between; }
.next-node-target span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.next-node-target small { color: var(--ui-muted); white-space: nowrap; }
.next-node-empty { margin: 0; padding: 8px; color: var(--ui-muted); font-size: 12px; }
.canvas-next-menu :deep([data-slot='native-select-wrapper']), .canvas-next-menu :deep(.next-node-role) { width: 100%; }
.canvas-next-menu :deep(.next-node-role) { height: 30px; padding-block: 4px; }
.canvas-creation { justify-self: start; max-width: 100%; pointer-events: auto; }
.canvas-history { display: flex; align-items: center; gap: 2px; }
.canvas-history > span { display: flex; }
.canvas-materials-button[aria-expanded='true'] { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.canvas-project-agent { flex: 1 1 380px; max-width: min(560px, 100%); min-width: 0; margin-inline: auto; container-type: inline-size; user-select: text; -webkit-user-select: text; }
@container (max-width: 720px) {
  .canvas-overlay { inset: 10px; }
  .canvas-panels { gap: 8px; }
  .canvas-panels > aside { grid-column: 1 / -1; }
  .canvas-asset-picker ~ .canvas-inspector { display: none; }
  .canvas-asset-picker { width: min(100%, 300px); }
  .canvas-inspector { width: min(100%, 350px); }
  .canvas-rich-inspector { width: min(100%, 440px); }
}
.canvas-node-agent { position: absolute; z-index: 4; width: min(370px, calc(100% - 24px)); display: flex; }
.canvas-node-agent :deep(.creative-canvas-agent) { overflow: auto; max-height: min(var(--node-agent-available-height), 54vh, 540px); padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
.canvas-empty { position: absolute; left: 50%; top: calc((100% + var(--tools-height) - var(--dock-height)) / 2); translate: -50% -50%; display: grid; justify-items: center; gap: 18px; width: min(480px, 95%); max-height: calc(100% - var(--tools-height) - var(--dock-height)); overflow-y: auto; }
.canvas-empty { pointer-events: none; }
.canvas-empty button { pointer-events: auto; }
.canvas-empty h2 { font-size: 20px; font-weight: 550; letter-spacing: .04em; margin: 0; }
.canvas-empty small { margin-top: -12px; color: var(--ui-muted); font-size: 12px; }
.canvas-start { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); width: 100%; gap: 9px; }
.canvas-start button { display: grid; gap: 12px; align-content: center; justify-items: center; min-height: 100px; background: var(--ui-surface); color: var(--ui-ink); font-size: 13px; border-radius: 12px; border: 1px solid var(--ui-stroke); cursor: pointer; transition: border-color .15s, background .15s; }
.canvas-start button:hover { border-color: var(--ui-accent-ink); background: var(--studio-selection); }
.canvas-start svg { color: var(--ui-accent-ink); width: 24px; height: 24px; }
@container (max-width: 500px) {
  .canvas-empty { gap: 12px; }
  .canvas-start { grid-template-columns: repeat(2, minmax(0, 1fr)); max-width: 304px; }
  .canvas-start button { font-size: 12px; min-height: 60px; gap: 6px; }
  .canvas-start svg { width: 20px; height: 20px; }
}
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

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, shallowReactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { createNode, createProject, readProjects, writeProjects } from '../../../../../../packages/creative-canvas/src/document'
import type { CanvasKind, CanvasNode, CanvasProject } from '../../../../../../packages/creative-canvas/src/document'
import { expandCanvasSelection } from '../../../../../../packages/creative-canvas/src/selection'
import { deleteCanvasResource, listCanvasResources, saveCanvasResource } from '../../../../../../packages/creative-canvas/src/resources'
import type { CanvasResource } from '../../../../../../packages/creative-canvas/src/resources'
import type { ImageLibraryEntry, ImageLibraryItem, ImageStudioGenerateRequest, ImageStudioTask, StudioMediaAsset } from '../../../shared/image-studio-types'
import { MAX_STUDIO_INPUT_IMAGES } from '../../../shared/image-studio-types'
import type { NodeAnchor, Point } from './CreativeCanvasViewport.vue'
import type { CreativeCanvasVideoJob } from '../../../shared/creative-canvas-video'
import { STUDIO_SPEECH_TEXT_LIMIT, STUDIO_SPEECH_VOICES } from '../../../shared/creative-canvas-audio'
import { generationModels } from '../../../shared/generation-models'
import type { CreativeCanvasAudioAsset, StudioSpeechVoice } from '../../../shared/creative-canvas-audio'
import { buildCanvasLanguageModelOptions } from './image-studio-utils'
import type { StudioModelOption } from './image-studio-utils'
import type { AgentConnection, AgentResponseV1 } from '../../../../../../packages/creative-canvas/src/agent'
import { buildCanvasWorkflow, canvasImageReferences } from './creative-canvas-workflow'
import type { CanvasGenerationStep, CanvasWorkflowRun } from './creative-canvas-workflow'
import type { ProvidersConfig } from '../chat/panel/types'
import UiButton from '../ui/button/Button.vue'
import UiButtonGroup from '../ui/button-group/ButtonGroup.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import CreativeCanvasActions from './CreativeCanvasActions.vue'
import CreativeCanvasAgent from './CreativeCanvasAgent.vue'
import CreativeCanvasLibraries from './CreativeCanvasLibraries.vue'
import { fileToDataUrl } from './image-studio-utils'

const CreativeCanvasViewport = defineAsyncComponent(() => import('./CreativeCanvasViewport.vue'))
const CreativeCanvasDirector = defineAsyncComponent(() => import('./CreativeCanvasDirector.vue'))

type LibraryView = 'projects' | 'materials'
type HistoryDirection = 'undo' | 'redo'
type ImageTarget = { projectId: string; nodeId: string }
type VisibleResource = CanvasResource & { src: string }
type AudioForm = ImageTarget & { text: string; model: string; voice: StudioSpeechVoice }

const props = defineProps<{
  providers: ProvidersConfig | null
  tasks: ImageStudioTask[]
  tasksLoaded: boolean
  imageSettingsOpen: boolean
}>()
const emit = defineEmits<{
  (event: 'image-settings', target: ImageTarget, node: CanvasNode, inputs: string[]): void
  (event: 'retry-image', id: string): void
  (event: 'queue-image', target: ImageTarget, request: ImageStudioGenerateRequest): void
  (event: 'close-image-settings'): void
}>()
defineSlots<{
  queue(): unknown
  materials(props: {
    assets: StudioMediaAsset[]
    picker: boolean
    importAssets?: () => void
    useAsset?: (asset: StudioMediaAsset) => void
    removeAsset?: (asset: StudioMediaAsset) => void
    close?: () => void
  }): unknown
  'image-settings'(): unknown
}>()
const { locale } = useI18n()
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
const activeProject = computed(() => projects.value.find(project => project.id === activeId.value) ?? null)
const hasOpenProject = computed(() => activeProject.value !== null)
const libraryView = ref<LibraryView>('projects')
const assetPickerOpen = ref(false)
const videoMaterials = ref<CreativeCanvasVideoJob[]>([])
const audioMaterials = ref<CreativeCanvasAudioAsset[]>([])
const selectedIds = ref<string[]>([])
const selectedId = ref<string | null>(null)
const selected = computed(() => activeProject.value?.nodes.find(node => node.id === selectedId.value) ?? null)
const canUngroup = computed(() => activeProject.value?.nodes.some(node => node.groupId && selectedIds.value.includes(node.id)))
const canGroup = computed(() => selectedIds.value.length > 1 && (!selected.value?.groupId || activeProject.value?.nodes.some(node => selectedIds.value.includes(node.id) && node.groupId !== selected.value?.groupId)))
const resources = ref<VisibleResource[]>([])
const viewport = ref<InstanceType<typeof CreativeCanvasViewport> | null>(null)
const mainAgent = ref<InstanceType<typeof CreativeCanvasAgent> | null>(null)
const mainAgentCollapsed = ref(false)
const workflows = ref(new Map<string, CanvasWorkflowRun>())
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
const storyboardCandidates = computed(() => canvasNodes.value.filter(node => node.kind === 'video' && node.src))
const storyboardItems = computed(() => {
  const target = storyboard.value
  if (!target) return []
  return activeProject.value?.edges.filter(edge => edge.role === 'sequence' && edge.to === target.nodeId).flatMap(edge => {
    const node = canvasNodes.value.find(item => item.id === edge.from)
    return node ? [{ edge, node }] : []
  }) ?? []
})
const storyboardSelection = ref('')
const videoForm = ref<{ projectId: string; nodeId: string; sourceId: string; prompt: string; model: string; duration: number } | null>(null)
const audioForm = ref<AudioForm | null>(null)
const busy = ref(false)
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
  ...videoMaterials.value.flatMap(job => job.src ? [{ id: job.id, title: videoMaterialTitle(job), src: job.src, kind: 'video' as const, origin: 'generated' as const }] : []),
  ...audioMaterials.value.map(asset => ({ ...asset, title: asset.title || say('生成音频', 'Generated audio'), kind: 'audio' as const, origin: 'generated' as const }))
])
const enabledProviders = computed(() => {
  const config = props.providers
  if (!config) return []
  const ids = new Set(config.enabledProviderIds.length ? config.enabledProviderIds : [config.activeProviderId])
  const providers = config.providers.filter(provider => ids.has(provider.id))
  return providers.length ? providers : config.providers
})
const videoOptions = computed(() => generationModels(enabledProviders.value, 'videoGeneration'))
const videoSources = computed(() => canvasNodes.value.filter(node => node.kind === 'image' && (node.src || node.assetId)))
const videoSourcePreview = computed(() => videoSources.value.find(node => node.id === videoForm.value?.sourceId)?.src)
const audioOptions = computed(() => generationModels(enabledProviders.value, 'audioGeneration'))
const agentLanguageModels = computed(() => {
  const config = props.providers
  return buildCanvasLanguageModelOptions(config ? { ...config, providers: enabledProviders.value } : null)
})
const agentImageModels = computed<StudioModelOption[]>(() => {
  const generated = generationModels(enabledProviders.value, 'imageGeneration')
  const editable = generationModels(enabledProviders.value, 'imageEditing')
  const options = new Map<string, StudioModelOption>()
  for (const model of generated) options.set(model.value, { ...model, label: `${model.label} · ${say('生成', 'generate')}` })
  for (const model of editable) {
    if (!options.has(model.value)) options.set(model.value, { ...model, label: `${model.label} · ${say('编辑', 'edit')}` })
  }
  return [...options.values()]
})
const imageEditModels = computed(() => generationModels(enabledProviders.value, 'imageEditing'))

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
  return [...stack.slice(-19), JSON.parse(JSON.stringify(project)) as CanvasProject]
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
  if (busy.value) return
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
  if (!activeProject.value) return
  assetPickerOpen.value = true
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
  if (activeId.value === id) closeProject()
  projects.value = projects.value.filter(project => project.id !== id)
  historyByProject.delete(id)
  workflows.value.delete(id)
  save()
}

function addNode (kind: CanvasKind, fields: Partial<CanvasNode> = {}, sourceId?: string, role = 'reference', at?: Point, connections?: AgentConnection[]): CanvasNode | undefined {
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
    for (const connection of connections ?? []) {
      if (project.edges.some(edge => edge.from === connection.sourceId && edge.to === node.id && edge.role === connection.role)) continue
      if (connection.role === 'first-frame') project.edges = project.edges.filter(edge => edge.role !== connection.role || edge.to !== node.id)
      project.edges.push({ id: crypto.randomUUID(), from: connection.sourceId, to: node.id, role: connection.role })
      if ((connection.role === 'first-frame' || connection.role === 'image-reference') && !node.sourceId) node.sourceId = connection.sourceId
    }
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
  editor.value = null
  storyboard.value = null
  preview.value = null
  audioForm.value = null
  if (!busy.value) videoForm.value = null
  emit('close-image-settings')
}

function toggleMainAgent () {
  mainAgentCollapsed.value = !mainAgentCollapsed.value
  if (!mainAgentCollapsed.value) mainAgent.value?.focusInput()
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

function edgeRole (from: CanvasNode, to: CanvasKind) {
  if (from.kind === 'audio' && (to === 'video' || to === 'sequence')) return 'narration'
  if (from.kind === 'image' && to === 'video' && (from.src || from.assetId)) return 'first-frame'
  if (from.kind === 'video' && to === 'sequence') return 'sequence'
  if (from.kind === 'image' && to === 'image' && (from.src || from.assetId)) return 'image-reference'
  return 'reference'
}

function connectPorts (fromId: string, toId: string) {
  const from = activeProject.value?.nodes.find(node => node.id === fromId)
  const to = activeProject.value?.nodes.find(node => node.id === toId)
  if (from && to) connect(from.id, to.id, edgeRole(from, to.kind))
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
  if (!project || from === to || ![from, to].every(id => project.nodes.some(node => node.id === id))) return
  if (project.edges.some(edge => edge.from === from && edge.to === to && edge.role === role)) return
  mutate(project, () => {
    if (role === 'first-frame') project.edges = project.edges.filter(edge => edge.role !== role || edge.to !== to)
    project.edges.push({ id: crypto.randomUUID(), from, to, role })
    if (role === 'first-frame' || role === 'image-reference') {
      const target = project.nodes.find(node => node.id === to)!
      if (role === 'first-frame') {
        target.sourceId = from
        if (videoForm.value?.nodeId === to) videoForm.value.sourceId = from
      } else target.sourceId ??= from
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
  })
}

function canApplyAgentConnections (connections: AgentConnection[]): boolean {
  if (connections.some(connection => !activeProject.value?.nodes.some(node => node.id === connection.sourceId))) {
    alert.value = say('连线来源已不存在，请重新请求 Agent。', 'A connection source no longer exists. Ask the Agent again.')
    return false
  }
  if (connections.filter(connection => connection.role === 'first-frame').length > 1) {
    alert.value = say('一条视频只能有一个首帧来源；请重新请求 Agent 并为其余来源选择参考关系。', 'A video can have only one first-frame source. Ask the Agent to use reference links for the other sources.')
    return false
  }
  return true
}

function positionForAgentTarget (connections: AgentConnection[], sourceId?: string): Point | undefined {
  const project = activeProject.value
  const sourceIds = [...new Set([...connections.map(connection => connection.sourceId), ...(sourceId ? [sourceId] : [])])]
  const sources = project?.nodes.filter(node => sourceIds.includes(node.id)) ?? []
  if (!sources.length) return undefined
  return {
    x: Math.max(...sources.map(node => node.x + node.width)) + 96,
    y: sources.reduce((sum, node) => sum + node.y + node.height / 2, 0) / sources.length - 90,
  }
}

function agentCreate (kind: CanvasKind, title: string, text: string, sourceId?: string, connections?: AgentConnection[]) {
  const links = connections?.length ? connections : []
  if (links.length && !canApplyAgentConnections(links)) return
  if (links.filter(connection => connection.role === 'first-frame').length > 1) {
    alert.value = say('一条视频只能有一个首帧来源；请重新请求 Agent 并为其余来源选择参考关系。', 'A video can have only one first-frame source. Ask the Agent to use reference links for the other sources.')
    return
  }
  const legacySource = links.length ? undefined : sourceId
  const source = legacySource ? activeProject.value?.nodes.find(node => node.id === legacySource) : undefined
  const role = source ? edgeRole(source, kind) : 'reference'
  const node = addNode(
    kind,
    { title, text, sourceId: source && (role === 'first-frame' || role === 'image-reference') ? source.id : undefined },
    source?.id,
    role,
    links.length ? positionForAgentTarget(links) : undefined,
    links,
  )
  if (node && links.length) void nextTick(() => viewport.value?.focus(node.id))
}

function workflowModels (kind: CanvasGenerationStep['kind'], editing: boolean) {
  return kind === 'image' ? generationModels(enabledProviders.value, editing ? 'imageEditing' : 'imageGeneration')
    : kind === 'video' ? videoOptions.value : audioOptions.value
}

function stageWorkflow (response: AgentResponseV1) {
  const project = activeProject.value
  if (!project || project.id !== response.projectId || activeWorkflow.value?.state === 'running' || activeWorkflow.value?.state === 'review') return
  try {
    const center = viewport.value?.center() ?? { x: 0, y: 0 }
    const plan = buildCanvasWorkflow(project, response.actions, center, labels.value, workflowModels)
    if (!plan.nodes.length) {
      const selection = response.actions.find(action => action.type === 'select')
      if (selection) selectNode(selection.id, true)
      return
    }
    mutate(project, () => {
      project.nodes.push(...plan.nodes)
      project.edges.push(...plan.edges)
    })
    workflows.value.set(project.id, {
      state: plan.unavailable.length ? 'blocked' : plan.steps.length ? 'review' : 'done',
      steps: plan.steps, totalNodes: plan.nodes.length, unavailable: plan.unavailable.length, completed: 0, failed: 0,
    })
    const stagedIds = plan.nodes.map(node => node.id)
    selectMany(stagedIds)
    void nextTick(() => {
      if (activeProject.value?.id !== project.id) return
      const dock = stage.value?.querySelector<HTMLElement>('.canvas-project-agent')
      viewport.value?.frameNodes(stagedIds, (dock?.offsetHeight ?? 0) + 32)
    })
  } catch (error) {
    alert.value = error instanceof Error ? error.message : String(error)
  }
}

function workflowStepDetails (projectId: string, step: CanvasGenerationStep) {
  const binding = findTarget({ projectId, nodeId: step.nodeId })
  const option = workflowModels(step.kind, step.inputs.length > 0).find(model => model.value === step.model)
  if (!binding || !option || binding.node.kind !== step.kind || binding.node.prompt !== step.prompt ||
      binding.node.providerId !== option.providerId || binding.node.model !== option.model || binding.node.jobId ||
      binding.node.status === 'running' || binding.node.status === 'queued') return
  const incoming = canvasImageReferences(binding.project, binding.node)
  if (incoming.length !== step.inputs.length || incoming.some((source, index) => source.id !== step.inputs[index])) return
  return { ...binding, option }
}

async function waitForWorkflowJob (target: ImageTarget, jobId: string) {
  const deadline = Date.now() + 30 * 60_000
  while (!workbenchDisposed && Date.now() < deadline) {
    const node = findTarget(target)?.node
    if (!node || node.jobId !== jobId || node.status === 'error') return false
    if (node.status === 'success') return Boolean(node.src || node.assetId)
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return false
}

async function runWorkflowStep (projectId: string, step: CanvasGenerationStep): Promise<boolean> {
  const details = workflowStepDetails(projectId, step)
  if (!details) return false
  const target = { projectId, nodeId: step.nodeId }
  const api = window.electronAPI
  if (step.kind === 'image') {
    if (!api?.generateStudioImage) return false
    const inputs: string[] = []
    for (const id of step.inputs) {
      const source = details.project.nodes.find(node => node.id === id)
      const data = source && await imageData(source)
      if (!data) return false
      inputs.push(data)
    }
    if (!workflowStepDetails(projectId, step) || workbenchDisposed) return false
    emit('queue-image', target, {
      providerId: details.option.providerId, model: details.option.model, prompt: step.prompt,
      mode: inputs.length ? 'edit' : 'generate', size: '1024x1024', n: 1,
      ...(inputs.length ? { inputImages: inputs } : {}),
    })
  } else if (step.kind === 'video') {
    await submitVideo({ ...target, sourceId: step.inputs[0], prompt: step.prompt, model: step.model, duration: 5 },
      () => Boolean(!workbenchDisposed && workflowStepDetails(projectId, step)))
  } else {
    await submitAudio({ ...target, text: step.prompt, model: step.model, voice: STUDIO_SPEECH_VOICES[0] })
  }
  const jobId = findTarget(target)?.node.jobId
  return jobId ? waitForWorkflowJob(target, jobId) : false
}

async function approveWorkflow () {
  const project = activeProject.value
  const workflow = activeWorkflow.value
  if (!project || !workflow || workflow.state !== 'review') return
  if (workflow.steps.some(step => !workflowStepDetails(project.id, step))) {
    workflow.state = 'blocked'
    return
  }
  workflow.state = 'running'
  const failed = new Set<string>()
  for (const step of workflow.steps) {
    if (workbenchDisposed || workflows.value.get(project.id) !== workflow) break
    workflow.current = findTarget({ projectId: project.id, nodeId: step.nodeId })?.node.title ?? labels.value[step.kind]
    const succeeded = !step.inputs.some(id => failed.has(id)) && await runWorkflowStep(project.id, step).catch(() => false)
    if (succeeded) workflow.completed += 1
    else {
      failed.add(step.nodeId)
      workflow.failed += 1
    }
  }
  workflow.current = undefined
  workflow.state = 'done'
}

function skipWorkflow () {
  if (activeWorkflow.value?.state === 'review') activeWorkflow.value.state = 'skipped'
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
  const { kind, title, text, prompt, mime, assetId, src, directorState, voice } = node
  addNode(kind, { title: `${title} ${say('副本', 'copy')}`, text, prompt, mime, assetId, src, directorState, voice }, id, 'variant')
}

function editNode (id: string) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id)
  if (!project || !node) return
  nodeAgentId.value = null
  if (node.kind === 'image') return openImage(id)
  if (node.kind === 'video') { openVideo(id); return }
  if (node.kind === 'audio') { openAudio(id); return }
  closeInspector()
  editor.value = { projectId: project.id, nodeId: id, title: node.title, text: node.text ?? '' }
}

async function focusAndEditNode (id: string) {
  const projectId = activeId.value
  selectNode(id)
  await editNode(id)
  await nextTick()
  if (activeId.value !== projectId || selectedId.value !== id) return
  viewport.value?.focus(id, {
    left: assetPicker.value ? assetPicker.value.offsetWidth + 32 : undefined,
    right: inspector.value ? inspector.value.offsetWidth + 32 : undefined,
  })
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
  if (node?.kind === 'director' && activeProject.value) director.value = { projectId: activeProject.value.id, nodeId: id }
  else if (node?.kind === 'sequence' && activeProject.value) {
    closeInspector()
    storyboardSelection.value = ''
    storyboard.value = { projectId: activeProject.value.id, nodeId: id }
  }
  else if (node?.src) { closeInspector(); preview.value = node }
  else editNode(id)
}

function editPreviewImage () {
  const node = preview.value
  if (!node || node.kind !== 'image') return
  preview.value = null
  void nextTick(() => editNode(node.id))
}

function addStoryboardClip () {
  if (!storyboard.value || !storyboardSelection.value) return
  connect(storyboardSelection.value, storyboard.value.nodeId, 'sequence')
  storyboardSelection.value = ''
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

async function captureDirector (blob: Blob, state: string) {
  const target = director.value
  const binding = target ? findTarget(target) : null
  if (!binding) return
  const resource = { id: crypto.randomUUID(), title: `${binding.node.title}.png`, mime: 'image/png', blob }
  try {
    await saveCanvasResource(resource)
    resources.value.push({ ...resource, src: URL.createObjectURL(blob) })
    if (director.value !== target || activeProject.value?.id !== binding.project.id) return
    saveDirector(state)
    addNode('image', { title: `${binding.node.title} · ${say('截图', 'capture')}`, assetId: resource.id, mime: resource.mime }, binding.node.id, 'camera-capture')
  } catch {
    alert.value = say('无法保存构图截图。', 'Could not save the director frame.')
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
  return findTarget(job)?.node.title || `${say('生成视频', 'Generated video')} · ${job.id.slice(0, 8)}`
}

function addVideoMaterial (job: CreativeCanvasVideoJob) {
  if (job.src && job.status === 'success') addNode('video', { title: videoMaterialTitle(job), src: job.src, mime: 'video/mp4' })
}

function useAsset (asset: StudioMediaAsset) {
  if (asset.origin === 'imported') useResource(asset.id)
  else if (asset.kind === 'audio') addNode('audio', { title: asset.title, src: asset.src, mime: 'audio/mpeg' })
  else {
    const job = videoMaterials.value.find(item => item.id === asset.id)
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
  if (!activeProject.value) return
  alert.value = ''
  for (const file of files) {
    if (!allowedMediaTypes.has(file.type) || file.size > 100 * 1024 * 1024 || !file.size) {
      alert.value = say('请选择受支持的图片、视频或音频，大小不超过 100 MB。', 'Choose a supported image, video or audio file up to 100 MB.')
      continue
    }
    const resource = { id: crypto.randomUUID(), title: file.name, mime: file.type, blob: file }
    try {
      await saveCanvasResource(resource)
      resources.value.push({ ...resource, src: URL.createObjectURL(file) })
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
  } catch {
    alert.value = say('无法删除资源。', 'Could not remove the resource.')
  }
}

async function imageData (node: CanvasNode): Promise<string | undefined> {
  const resource = resources.value.find(item => item.id === node.assetId && item.mime.startsWith('image/'))
  if (resource) return fileToDataUrl(new File([resource.blob], resource.title, { type: resource.mime }), say('无法读取图片', 'Unable to read image'))
  if (node.src?.startsWith('data:image/')) return node.src
  if (node.assetId) return (await window.electronAPI?.getImageLibraryData(node.assetId))?.dataUrl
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
    projectId: project.id, nodeId: id,
    sourceId: canvasImageReferences(project, node)[0]?.id ?? (videoSources.value.length === 1 ? videoSources.value[0].id : ''),
    prompt: node.prompt ?? '', model: videoOptions.value.find(option => option.providerId === node.providerId && option.model === node.model)?.value ?? videoOptions.value[0]?.value ?? '', duration: 5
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
  const model = audioOptions.value.find(option => option.providerId === node.providerId && option.model === node.model) ?? audioOptions.value[0]
  const voice = STUDIO_SPEECH_VOICES.find(item => item === node.voice) ?? STUDIO_SPEECH_VOICES[0]
  const source = project.nodes.find(item => item.id === node.sourceId && item.kind === 'note')
  audioForm.value = { projectId: project.id, nodeId: id, text: node.prompt ?? node.text ?? source?.text ?? '', model: model?.value ?? '', voice }
}

function applyAudioAsset (node: CanvasNode, asset: CreativeCanvasAudioAsset) {
  Object.assign(node, { src: asset.src, mime: 'audio/mpeg', status: 'success', error: undefined })
}

async function submitAudio (form = audioForm.value) {
  const api = window.electronAPI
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
      id, title: binding.node.title, text: form.text.trim(), voice: form.voice, providerId: option.providerId, model: option.model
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
  const api = window.electronAPI
  if (!api?.listCreativeCanvasAudio || audioPollActive) return
  if (!force && !projects.value.some(project => project.nodes.some(node => node.kind === 'audio' && node.status === 'running'))) return
  audioPollActive = true
  try {
    const { assets, runningIds } = await api.listCreativeCanvasAudio()
    audioMaterials.value = assets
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

async function submitVideo (form = videoForm.value, stillApproved?: () => boolean) {
  const api = window.electronAPI
  if (!form || busy.value || !form.prompt.trim() || !api?.submitCreativeCanvasVideo) return
  const binding = findTarget(form)
  const source = binding?.project.nodes.find(node => node.id === form.sourceId && node.kind === 'image')
  const option = videoOptions.value.find(item => item.value === form.model)
  if (!binding || !source || !option || binding.node.status === 'queued' || binding.node.status === 'running') return
  busy.value = true
  alert.value = ''
  try {
    const sourceDataUrl = await imageData(source)
    if (!sourceDataUrl) throw new Error(say('首帧图片不可用。', 'The first-frame image is unavailable.'))
    if (stillApproved && !stillApproved()) return
    const id = crypto.randomUUID()
    const previousJobId = binding.node.jobId
    mutate(binding.project, () => Object.assign(binding.node, { jobId: id, status: 'queued', error: undefined }), false)
    const job = await api.submitCreativeCanvasVideo({
      id, projectId: form.projectId, nodeId: form.nodeId,
      providerId: option.providerId, model: option.model, prompt: form.prompt.trim(), sourceDataUrl, duration: form.duration
    }).catch(async error => {
      const recorded = await api.listCreativeCanvasVideos().then(jobs => jobs.find(job => job.id === id), () => undefined)
      if (recorded) return recorded
      if (binding.node.jobId === id) {
        mutate(binding.project, () => Object.assign(binding.node, {
          jobId: previousJobId, status: 'error', error: error instanceof Error ? error.message : String(error)
        }), false)
      }
      throw error
    })
    mutate(binding.project, () => {
      Object.assign(binding.node, {
        jobId: job.id, status: job.status, sourceId: source.id, prompt: form.prompt.trim(),
        providerId: option.providerId, model: option.model, mime: 'video/mp4'
      })
      if (!binding.project.edges.some(edge => edge.from === source.id && edge.to === binding.node.id && edge.role === 'first-frame')) {
        binding.project.edges = binding.project.edges.filter(edge => edge.to !== binding.node.id || edge.role !== 'first-frame')
        binding.project.edges.push({ id: crypto.randomUUID(), from: source.id, to: binding.node.id, role: 'first-frame' })
      }
    }, false)
    applyVideoJobs([job])
    if (videoForm.value?.nodeId === form.nodeId) videoForm.value = null
  } catch (error) {
    alert.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = false
  }
}

function applyVideoJobs (jobs: CreativeCanvasVideoJob[]) {
  for (const job of jobs) {
    const binding = findTarget(job)
    if (!binding || binding.node.kind !== 'video' || binding.node.jobId !== job.id) continue
    if (binding.node.status === job.status && binding.node.src === job.src && binding.node.error === job.error) continue
    mutate(binding.project, () => Object.assign(binding.node, { status: job.status, src: job.src, error: job.error }), false)
  }
}

async function pollVideo (refresh = false) {
  if (videoPollActive || !window.electronAPI?.listCreativeCanvasVideos) return
  if (!refresh && !projects.value.some(project => project.nodes.some(node => node.kind === 'video' && node.jobId && ['queued', 'running'].includes(node.status ?? '')))) return
  videoPollActive = true
  try {
    const jobs = await window.electronAPI.listCreativeCanvasVideos()
    videoMaterials.value = jobs.filter(job => job.status === 'success' && job.src)
    applyVideoJobs(jobs)
  } catch {
    return
  } finally {
    videoPollActive = false
  }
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
    try {
      const previousId = node.jobId
      const job = await window.electronAPI?.retryCreativeCanvasVideo(node.jobId)
      const binding = job ? findTarget(job) : null
      if (job && binding?.node.jobId === previousId) {
        mutate(binding.project, () => { binding.node.jobId = job.id }, false)
        applyVideoJobs([job])
      }
    } catch (error) {
      alert.value = error instanceof Error ? error.message : String(error)
    }
  }
}

function agentDraft (kind: 'image' | 'video' | 'audio', prompt: string, sourceId?: string, targetId?: string, modelValue?: string, connections?: AgentConnection[]) {
  const links = connections ? [...connections] : []
  const project = activeProject.value
  const current = project?.nodes.find(node => node.id === targetId)
  if (kind === 'image' && project && current?.kind === 'image') {
    if (sourceId && sourceId !== current.id && !links.some(link => link.sourceId === sourceId)) links.push({ sourceId, role: 'image-reference' })
    if ((current.src || current.assetId) && !links.some(link => link.sourceId === current.id)) links.unshift({ sourceId: current.id, role: 'image-reference' })
    for (const reference of canvasImageReferences(project, current)) {
      if (reference.id !== current.id && !links.some(link => link.sourceId === reference.id) &&
        links.filter(link => project.nodes.some(node => node.id === link.sourceId && node.kind === 'image')).length < MAX_STUDIO_INPUT_IMAGES) {
        links.push({ sourceId: reference.id, role: 'image-reference' })
      }
    }
  }
  const referenceImageCount = links.filter(link => project?.nodes.some(node => node.id === link.sourceId && node.kind === 'image')).length
  if (kind === 'image' && referenceImageCount > MAX_STUDIO_INPUT_IMAGES) {
    alert.value = say(`最多使用 ${MAX_STUDIO_INPUT_IMAGES} 张参考图，请减少连线。`, `Use no more than ${MAX_STUDIO_INPUT_IMAGES} image references.`)
    return
  }
  if (links.length && !canApplyAgentConnections(links)) return
  if (links.filter(connection => connection.role === 'first-frame').length > 1) {
    alert.value = say('一条视频只能有一个首帧来源；请重新请求 Agent 并为其余来源选择参考关系。', 'A video can have only one first-frame source. Ask the Agent to use reference links for the other sources.')
    return
  }
  const modelOptions = kind === 'image' ? agentImageModels.value : kind === 'video' ? videoOptions.value : audioOptions.value
  const preferredModel = modelOptions.find(model => model.value === modelValue)
  if (modelValue && !preferredModel) {
    alert.value = say('生成模型已不可用，请重新选择。', 'The generation model is no longer available. Choose another model.')
    return
  }
  const useCurrent = current?.kind === kind && !current.src && !current.assetId && !current.jobId && current.id !== sourceId && !links.some(link => link.sourceId === current.id)
  const source = project?.nodes.find(node => node.id === (sourceId ?? (!links.length ? current?.sourceId : undefined))) ??
    (kind === 'audio' && current?.kind === 'note' ? current : current?.kind === 'image' && (current.src || current.assetId) ? current : undefined)
  const modelFields = preferredModel ? { providerId: preferredModel.providerId, model: preferredModel.model } : {}
  const node = useCurrent
    ? current
    : addNode(
      kind,
      { prompt, sourceId: links.length ? undefined : source?.id, ...modelFields },
      links.length ? undefined : source?.id,
      source && !links.length ? edgeRole(source, kind) : 'reference',
      links.length ? positionForAgentTarget(links) : undefined,
      links,
    )
  if (!node) return
  if (useCurrent && activeProject.value) {
    mutate(activeProject.value, () => Object.assign(node, { prompt, ...modelFields }))
    if (source) connect(source.id, node.id, edgeRole(source, kind))
    for (const link of links) connect(link.sourceId, node.id, link.role)
  }
  if (links.length) {
    void nextTick(() => viewport.value?.focus(node.id))
  }
  if (kind === 'image') void openImage(node.id)
  else if (kind === 'audio') openAudio(node.id)
  else openVideo(node.id)
}

function applyAgentEdit (id: string, changes: { title?: string; text?: string }) {
  const project = activeProject.value
  const node = project?.nodes.find(item => item.id === id)
  if (!project || !node) return
  mutate(project, () => {
    if (changes.title !== undefined) node.title = changes.title
    if (changes.text !== undefined) node.text = changes.text
  })
  if (editor.value?.nodeId === id) editor.value = { projectId: project.id, nodeId: id, title: node.title, text: node.text ?? '' }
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
watch(() => libraryView.value === 'materials' || assetPickerOpen.value, visible => {
  if (visible) { void pollVideo(true); void refreshAudio(true) }
})

onMounted(async () => {
  timer = setInterval(() => { void pollVideo(); void refreshAudio() }, 2400)
  void pollVideo()
  void refreshAudio(true)
  try {
    resources.value = (await listCanvasResources()).map(resource => ({ ...resource, src: URL.createObjectURL(resource.blob) }))
  } catch {
    alert.value = say('无法读取本地资源库。', 'Could not open local resources.')
  }
})

onUnmounted(() => {
  workbenchDisposed = true
  clearInterval(timer)
  for (const resource of resources.value) URL.revokeObjectURL(resource.src)
})

defineExpose({ hasOpenProject, addMaterial, openImage, trackImage, canSubmitImage })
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
          { key: 'materials', title: say('素材库', 'Assets') }
        ] as const" :key="item.key" variant="ghost" size="row" :aria-pressed="libraryView === item.key" :class="{ 'view-active': libraryView === item.key }" :data-view="item.key"
          @click="libraryView = item.key">{{ item.title }}</UiButton>
      </UiButtonGroup>
      <div class="canvas-header-tools"><slot name="queue" /></div>
    </header>
    <div v-if="alert" class="canvas-alert" role="alert">
      <span>{{ alert }}</span><button type="button" :aria-label="say('关闭', 'Dismiss')" @click="alert = ''">×</button>
    </div>
    <div class="canvas-layout">
    <section v-if="activeProject" ref="stage" class="canvas-stage" @pointerdown="closeNextMenuOnOutside" @keydown.esc="nextNodeMenu = null">
      <CreativeCanvasViewport :key="activeProject.id" ref="viewport" :nodes="canvasNodes" :edges="activeProject.edges" :selected-id="selectedId" :selected-ids="selectedIds"
        @select="selectNode" @select-many="selectMany" @move="moveNode" @move-many="moveNodes" @group="changeGroup"
        @node-click="openNodeAgent" @dismiss-node-chat="nodeAgentId = null" @toggle-agent="toggleMainAgent" @open="focusAndEditNode"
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
        <CreativeCanvasAgent :key="activeProject.id" ref="mainAgent" dialog-mode="main" :project="activeProject" :selected-id="selectedId" :selected-ids="selectedIds" :collapsed="mainAgentCollapsed"
          :workflow="activeWorkflow"
          :language-model="agentLanguageModelValue" :language-models="agentLanguageModels" :image-models="agentImageModels" :video-models="videoOptions" :audio-models="audioOptions"
          :load-vision-images="loadAgentVisionImages"
          @language-model="agentLanguageModelValue = $event"
          @toggle-collapse="toggleMainAgent"
          @stage-workflow="stageWorkflow" @approve-workflow="approveWorkflow" @skip-workflow="skipWorkflow" />
      </section>
      <section v-if="nodeAgentNode" v-show="nodeAgentPosition" class="canvas-node-agent" :style="nodeAgentPosition ?? undefined" :aria-label="say('节点创作子对话', 'Node creative subdialog')">
        <CreativeCanvasAgent ref="nodeAgent" :key="`${activeProject.id}:${nodeAgentNode.id}`" dialog-mode="node" :project="activeProject"
          :selected-id="nodeAgentNode.id" :selected-ids="[nodeAgentNode.id]" :language-model="agentLanguageModelValue"
          :image-references="nodeAgentReferences"
          :image-edit-models="imageEditModels"
          :language-models="agentLanguageModels" :image-models="agentImageModels" :video-models="videoOptions" :audio-models="audioOptions"
          :load-vision-images="loadAgentVisionImages"
          @select="selectNode($event, true)"
          @add-image-reference="addNodeImageReference"
          @create="agentCreate"
          @draft="agentDraft" @update-node="applyAgentEdit" />
      </section>
    </section>
    <CreativeCanvasLibraries v-else-if="libraryView === 'projects'" view="projects" :projects="projectSummaries" :active-id="null" :resources="[]"
      @create-project="newProject" @rename-project="renameProject" @open-project="openProject" @delete-project="removeProject"
    />
    <div v-else class="canvas-assets">
      <slot name="materials" :assets="assetEntries" :picker="false" />
    </div>
    <input v-if="activeProject" ref="importInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif,video/mp4,video/webm,video/quicktime,audio/*" multiple hidden @change="importResources">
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
        <aside v-if="imageSettingsOpen || videoForm || audioForm || editor || storyboard || preview" ref="inspector" class="canvas-inspector" :aria-label="say('节点参数', 'Node properties')" @keydown.esc.stop="closeInspector">
    <slot v-if="imageSettingsOpen" name="image-settings" />
    <template v-else-if="storyboard && storyboardNode">
      <section class="canvas-dialog" @keydown.esc="storyboard = null">
        <header><strong>{{ storyboardNode.title }}</strong><button type="button" :aria-label="say('关闭', 'Close')" @click="storyboard = null">×</button></header>
        <p v-if="!storyboardItems.length">{{ say('选择视频节点加入分镜。', 'Add video nodes to this storyboard.') }}</p>
        <ol v-else class="storyboard-clips">
          <li v-for="(item, index) in storyboardItems" :key="item.edge.id">
            <button type="button" @click="storyboard = null; previewNode(item.node.id)">{{ item.node.title }}</button>
            <button type="button" :disabled="!index" :aria-label="say('上移', 'Move up')" @click="editStoryboardClip(item.edge.id, -1)">↑</button>
            <button type="button" :disabled="index === storyboardItems.length - 1" :aria-label="say('下移', 'Move down')" @click="editStoryboardClip(item.edge.id, 1)">↓</button>
            <button type="button" :aria-label="say('移除片段', 'Remove clip')" @click="editStoryboardClip(item.edge.id)">×</button>
          </li>
        </ol>
        <label>{{ say('视频片段', 'Video clip') }}<select v-model="storyboardSelection">
          <option disabled value="">{{ say('选择视频', 'Select a video') }}</option>
          <option v-for="clip in storyboardCandidates.filter(node => !storyboardItems.some(item => item.node.id === node.id))" :key="clip.id" :value="clip.id">{{ clip.title }}</option>
        </select></label>
        <UiButton variant="default" size="sm" :disabled="!storyboardSelection" @click="addStoryboardClip">{{ say('加入分镜', 'Add clip') }}</UiButton>
      </section>
    </template>
    <template v-else-if="editor">
      <form class="canvas-dialog" @submit.prevent="saveEditor">
        <header><strong>{{ say('编辑节点', 'Edit node') }}</strong><button type="button" @click="editor = null">×</button></header>
        <label>{{ say('标题', 'Title') }}<input v-model="editor.title" maxlength="160" required></label>
        <label>{{ say('内容', 'Content') }}<textarea v-model="editor.text" rows="5" maxlength="4000" /></label>
        <UiButton type="submit" variant="default" size="sm">{{ say('保存', 'Save') }}</UiButton>
      </form>
    </template>
    <form v-else-if="videoForm" class="canvas-dialog" @submit.prevent="submitVideo()">
        <header><strong>{{ say('视频参数', 'Video properties') }}</strong><button type="button" :disabled="busy" :aria-label="say('关闭', 'Close')" @click="videoForm = null">×</button></header>
        <label>{{ say('首帧', 'First frame') }}<select v-model="videoForm.sourceId" required>
          <option disabled value="">{{ say('请选择图片节点', 'Choose an image node') }}</option>
          <option v-for="item in videoSources" :key="item.id" :value="item.id">{{ item.title }}</option>
        </select></label>
        <img v-if="videoSourcePreview" class="video-source-preview" :src="videoSourcePreview" :alt="say('首帧预览', 'First-frame preview')">
        <label>{{ say('模型', 'Model') }}<select v-model="videoForm.model" required>
          <option disabled value="">{{ say('在供应商 → 生成模型配置视频模型', 'Configure video under Provider → Generation models') }}</option>
          <option v-for="item in videoOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select></label>
        <label>{{ say('运镜提示词', 'Motion prompt') }}<textarea v-model="videoForm.prompt" rows="4" required maxlength="2000" /></label>
        <label>{{ say('时长（秒）', 'Duration (seconds)') }}<input v-model.number="videoForm.duration" type="number" min="4" max="12" required></label>
        <p v-if="alert" role="alert">{{ alert }}</p>
        <UiButton type="submit" variant="default" size="sm" :disabled="busy || !videoOptions.length || !videoSources.length">{{ say('提交生成', 'Submit generation') }}</UiButton>
    </form>
    <form v-else-if="audioForm" class="canvas-dialog canvas-audio-settings" @submit.prevent="submitAudio()">
      <header><strong>{{ say('音频参数', 'Audio properties') }}</strong><button type="button" :aria-label="say('关闭', 'Close')" @click="audioForm = null">×</button></header>
      <label>{{ say('朗读文本', 'Script') }}<textarea v-model="audioForm.text" rows="6" :maxlength="STUDIO_SPEECH_TEXT_LIMIT" required /></label>
      <label>{{ say('语音模型', 'Speech model') }}<select v-model="audioForm.model" required>
        <option disabled value="">{{ say('在供应商 → 生成模型配置音频模型', 'Configure speech under Provider → Generation models') }}</option>
        <option v-for="option in audioOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select></label>
      <p v-if="!audioOptions.length">{{ say('在「供应商 → 生成模型」为兼容语音模型启用音频生成。', 'Enable audio generation for a compatible speech model under Provider → Generation models.') }}</p>
      <label>{{ say('音色', 'Voice') }}<select v-model="audioForm.voice">
        <option v-for="voice in STUDIO_SPEECH_VOICES" :key="voice" :value="voice">{{ voice }}</option>
      </select></label>
      <p v-if="selected?.kind === 'audio' && selected.error" role="alert">{{ selected.error }}</p>
      <UiButton type="submit" variant="default" size="sm" :disabled="!audioOptions.length || !audioForm.text.trim() || selected?.status === 'running'">{{ say('生成配音', 'Generate narration') }}</UiButton>
    </form>
      <div v-else-if="preview" class="canvas-dialog canvas-preview">
        <header><strong>{{ preview.title }}</strong><button type="button" @click="preview = null">×</button></header>
        <video v-if="preview.kind === 'video'" :src="preview.src" controls playsinline />
        <audio v-else-if="preview.kind === 'audio'" :src="preview.src" controls preload="metadata" :aria-label="preview.title" />
        <img v-else :src="preview.src" :alt="preview.title" @dblclick="editPreviewImage">
        <div class="canvas-preview-actions">
          <UiButton v-if="preview.kind === 'image'" variant="secondary" size="sm" @click="imageToVideo(preview.id); preview = null">{{ say('图生视频', 'Image to video') }}</UiButton>
          <UiButton as="a" variant="ghost" size="sm" :href="preview.src" :download="preview.kind === 'audio' && preview.src?.startsWith('creative-audio:') ? `${preview.title}.mp3` : preview.title">{{ say('下载', 'Download') }}</UiButton>
        </div>
      </div>
        </aside>
      </div>
    </div>
    </div>
    <CreativeCanvasDirector v-if="director" :initial-state="directorState" @close="director = null" @save="saveDirector" @capture="captureDirector" />
  </div>
</template>

<style scoped>
.canvas-workbench { display: flex; flex: 1; min-height: 0; flex-direction: column; color: var(--ui-ink); background: var(--ui-canvas); }
.canvas-header { display: grid; grid-template-columns: minmax(100px, 1fr) auto minmax(100px, 1fr); align-items: center; gap: 10px; padding: 7px 16px; background: var(--ui-surface); border-bottom: 1px solid var(--ui-stroke); }
.canvas-project-title, .canvas-header-tools { display: flex; min-width: 0; gap: 8px; align-items: center; }
.canvas-project-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.canvas-header-tools { grid-column: 3; justify-self: end; }
.view-active { color: var(--ui-accent-ink); background: var(--ui-field); }
.canvas-layout { position: relative; isolation: isolate; display: flex; flex: 1; min-height: 0; min-width: 0; }
.canvas-stage { position: relative; isolation: isolate; flex: 1; min-width: 0; min-height: 0; overflow: hidden; container-type: inline-size; }
.canvas-assets { flex: 1; display: flex; min-width: 0; min-height: 0; padding: 14px 20px; }
.canvas-overlay { position: absolute; z-index: 5; inset: 14px 16px; display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 8px; pointer-events: none; }
.canvas-panels { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; min-height: 0; }
.canvas-panels > aside { min-width: 0; min-height: 0; pointer-events: auto; overflow: auto; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-panel); background: var(--ui-surface); box-shadow: var(--ui-shadow-floating); }
.canvas-asset-picker { grid-column: 1; display: flex; width: min(100%, clamp(230px, 24vw, 300px)); margin-bottom: 48px; padding: 12px; }
.canvas-inspector { grid-column: 2; justify-self: end; align-self: start; width: min(100%, clamp(230px, 30vw, 350px)); max-height: 100%; }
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
.canvas-dialog :is(input, select, textarea) { min-width: 0; padding: 7px 9px; background: var(--ui-field); color: var(--ui-ink); border: 1px solid var(--ui-stroke); border-radius: 10px; }
.canvas-dialog :is(img, video) { display: block; max-width: 100%; max-height: 64vh; margin: auto; }
.canvas-dialog audio { width: 100%; }
.canvas-dialog .video-source-preview { width: 100%; max-height: 144px; object-fit: contain; border-radius: var(--ui-radius-sm); background: var(--ui-field); }
.canvas-preview { width: min(850px, 100%); }
.canvas-preview-actions { display: flex; justify-content: flex-end; gap: 6px; }
.storyboard-clips { margin-block: 0; padding-inline-start: 19px; }
.storyboard-clips li { margin-block: 3px; }
.storyboard-clips button { padding: 4px 6px; border: 0; border-radius: 6px; color: var(--ui-muted); background: var(--ui-field); cursor: pointer; margin-inline: 2px; }
.storyboard-clips button:disabled { opacity: .4; cursor: default; }
</style>

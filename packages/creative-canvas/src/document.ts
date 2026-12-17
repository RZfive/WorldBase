import { normalizeVideoSettings } from './contracts/creative-canvas-video.ts'
import type { CanvasVideoSettings } from './contracts/creative-canvas-video.ts'
import { DIRECTOR_FRAMES, MAX_DIRECTOR_STATE_LENGTH } from './director-scene.ts'
import type { DirectorFrame } from './director-scene.ts'

export const NODE_KINDS = ['image', 'video', 'audio', 'note', 'director', 'sequence'] as const
export type CanvasKind = typeof NODE_KINDS[number]

export type CanvasNodeStatus = 'queued' | 'running' | 'success' | 'error'

export interface CanvasNode {
  id: string
  kind: CanvasKind
  title: string
  x: number
  y: number
  width: number
  height: number
  text?: string
  assetId?: string
  src?: string
  mime?: string
  sourceId?: string
  status?: CanvasNodeStatus
  error?: string
  prompt?: string
  model?: string
  providerId?: string
  jobId?: string
  directorState?: string
  directorFrame?: DirectorFrame
  directorMotion?: true
  video?: CanvasVideoSettings
  timeline?: true
  mix?: SequenceMix
  groupId?: string
  voice?: string
}

export interface CanvasEdge {
  id: string
  from: string
  to: string
  role: string
  cut?: ShotCut
}

// Cuts belong to sequence membership, so two edits can share the same source.
export interface ShotCut {
  start?: number
  end?: number
  muted?: boolean
  skipped?: boolean
  /** Zero-based within video or audio. Absent offset follows the previous clip on that track. */
  track?: number
  offset?: number
  volume?: number
  scale?: number
  x?: number
  y?: number
  opacity?: number
}

export const MAX_EDIT_TRACKS = 8
export const MAX_CLIP_SCALE = 3
export interface SequenceMix {
  aspect: '16:9' | '9:16' | '1:1'
  musicId?: string
  volume: number
  videoTracks?: number
  audioTracks?: number
  disabledTracks?: string[]
}

export interface CanvasProject {
  id: string
  title: string
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  updatedAt: string
  revision: number
  conversation?: CanvasConversationTurn[]
  agentPermission?: 'review' | 'auto'
  guide?: CanvasGuide
}

// Keep the teaching notes alongside references to real, editable canvas nodes.
// Job status, prompts and the exported video remain owned by the graph.
export interface CanvasGuide {
  brief: string
  concept: string
  edit: string
  aspect: '16:9' | '9:16'
  noteId: string
  boardId?: string
  timelineId?: string
  steps: GuideStep[]
}

export interface GuideStep {
  nodeId: string
  kind: 'image' | 'video' | 'audio'
  shot: number
  duration: number
  why: string
  check: string
  reviewedJob?: string
}

export interface CanvasConversationTurn {
  id: string
  prompt: string
  reply?: string
  scope?: string
  operations?: CanvasWorkflowOperation[]
  error?: string
}

export interface CanvasWorkflowOperation {
  id: string
  label: string
  state: 'running' | 'done' | 'error'
  nodeId?: string
  detail?: string
  startedAt?: number
  endedAt?: number
}

export const CANVAS_PROJECTS_STORAGE_VERSION = 1
export const CANVAS_PROJECTS_STORAGE_KEY =
  `worldbase.creative-canvas.projects.v${CANVAS_PROJECTS_STORAGE_VERSION}`

const CANVAS_NODE_STATUSES = new Set<CanvasNodeStatus>([
  'queued',
  'running',
  'success',
  'error',
])
const DEFAULT_NODE_SIZES: Record<CanvasKind, { width: number; height: number }> = {
  note: { width: 260, height: 160 },
  image: { width: 320, height: 220 },
  video: { width: 360, height: 220 },
  audio: { width: 320, height: 94 },
  director: { width: 320, height: 260 },
  sequence: { width: 320, height: 180 },
}
const DEFAULT_NODE_TITLES: Record<CanvasKind, string> = {
  note: '未命名便签',
  image: '未命名图片',
  video: '未命名视频',
  audio: '未命名音频',
  director: '未命名导演构图',
  sequence: '未命名分镜',
}

const UNTITLED_PROJECT = '未命名画布'
const MAX_TITLE_LENGTH = 160
const MAX_ID_LENGTH = 256
const MAX_ROLE_LENGTH = 256
const MAX_TEXT_LENGTH = 20_000
const MAX_PROMPT_LENGTH = 20_000
const MAX_ERROR_LENGTH = 4_000
const MAX_SHORT_STRING_LENGTH = 2_048
const MAX_SRC_LENGTH = 8_192
const MIN_NODE_WIDTH = 80
const MIN_NODE_HEIGHT = 60
const MAX_NODE_DIMENSION = 10_000
const MAX_COORDINATE = 1_000_000_000
const ALLOWED_SRC_PROTOCOLS = new Set([
  'http:',
  'https:',
  'file:',
  'studio-img:',
  'creative-video:',
  'creative-audio:',
])
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

type UnknownRecord = Record<string, unknown>

let fallbackIdCounter = 0

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCanvasKind(value: unknown): value is CanvasKind {
  return typeof value === 'string' && NODE_KINDS.includes(value as CanvasKind)
}

function isCanvasNodeStatus(value: unknown): value is CanvasNodeStatus {
  return typeof value === 'string' && CANVAS_NODE_STATUSES.has(value as CanvasNodeStatus)
}

function createId(prefix: 'project' | 'node'): string {
  try {
    const randomUUID = globalThis.crypto?.randomUUID
    if (typeof randomUUID === 'function') {
      return `${prefix}-${randomUUID.call(globalThis.crypto)}`
    }
  } catch {
    // Fall through to the dependency-free counter when Web Crypto is unavailable.
  }

  fallbackIdCounter += 1
  const timestamp = Date.now().toString(36)
  const counter = fallbackIdCounter.toString(36)
  const random = Math.random().toString(36).slice(2, 10) || '0'
  return `${prefix}-${timestamp}-${counter}-${random}`
}

function shortString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLength) : undefined
}

function audioVoiceString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length > 128 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined
  return trimmed
}

function requiredId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) return undefined
  return trimmed
}

function titleString(value: unknown, fallback?: string): string | undefined {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return trimmed.slice(0, MAX_TITLE_LENGTH)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function coordinate(value: unknown): number | undefined {
  const number = finiteNumber(value)
  if (number === undefined) return undefined
  return Math.max(-MAX_COORDINATE, Math.min(MAX_COORDINATE, number))
}

function factoryCoordinate(value: unknown): number {
  const normalized = coordinate(value)
  return normalized === undefined ? 0 : Math.round(normalized)
}

function dimension(value: unknown): number | undefined {
  const number = finiteNumber(value)
  if (number === undefined || number < 0) return undefined
  return Math.max(MIN_NODE_WIDTH, Math.min(MAX_NODE_DIMENSION, number))
}

function nodeHeight(value: unknown): number | undefined {
  const number = finiteNumber(value)
  if (number === undefined || number < 0) return undefined
  return Math.max(MIN_NODE_HEIGHT, Math.min(MAX_NODE_DIMENSION, number))
}

function normalizedTimestamp(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (
      ISO_TIMESTAMP_PATTERN.test(trimmed) &&
      !Number.isNaN(Date.parse(trimmed))
    ) {
      try {
        return new Date(trimmed).toISOString()
      } catch {
        // Use the current timestamp below.
      }
    }
  }
  return new Date().toISOString()
}

function normalizedRevision(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1
}

function normalizedSrc(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const src = value.trim()
  if (!src || src.length > MAX_SRC_LENGTH || /\s/.test(src)) return undefined

  try {
    const parsed = new URL(src)
    return ALLOWED_SRC_PROTOCOLS.has(parsed.protocol) ? src : undefined
  } catch {
    return undefined
  }
}

function normalizedEdge(value: unknown): CanvasEdge | null {
  if (!isRecord(value)) return null

  const id = requiredId(value.id)
  const from = requiredId(value.from)
  const to = requiredId(value.to)
  const role = shortString(value.role, MAX_ROLE_LENGTH)
  if (!id || !from || !to || !role) return null

  const edge: CanvasEdge = { id, from, to, role }
  if (role === 'sequence' && isRecord(value.cut)) {
    const { start, end, muted, skipped } = value.cut
    const cut: ShotCut = {}
    if (typeof start === 'number' && Number.isFinite(start) && start > 0) cut.start = start
    if (typeof end === 'number' && Number.isFinite(end) && end > (cut.start ?? 0)) cut.end = end
    if (muted === true) cut.muted = true
    if (skipped === true) cut.skipped = true
    const { track, offset } = value.cut
    if (typeof track === 'number' && Number.isInteger(track) && track >= 0 && track < MAX_EDIT_TRACKS) cut.track = track
    if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0) cut.offset = offset
    for (const key of ['volume', 'scale', 'x', 'y', 'opacity'] as const) {
      const field = value.cut[key]
      if (typeof field === 'number' && Number.isFinite(field)) {
        cut[key] = key === 'scale' ? Math.max(.1, Math.min(MAX_CLIP_SCALE, field)) : Math.max(0, Math.min(1, field))
      }
    }
    if (Object.keys(cut).length) edge.cut = cut
  }
  return edge
}

function normalizedNode(value: unknown): CanvasNode | null {
  if (!isRecord(value)) return null

  const id = requiredId(value.id)
  const kind = isCanvasKind(value.kind) ? value.kind : undefined
  const rawTitle =
    typeof value.title === 'string' && value.title.trim() ? value.title : undefined
  const title = titleString(rawTitle)
  const x = coordinate(value.x)
  const y = coordinate(value.y)
  const width = dimension(value.width)
  const height = nodeHeight(value.height)
  if (!id || !kind || !title || x === undefined || y === undefined ||
      width === undefined || height === undefined) {
    return null
  }

  const node: CanvasNode = { id, kind, title, x, y, width, height }

  const text = shortString(value.text, MAX_TEXT_LENGTH)
  if (text !== undefined) node.text = text

  const assetId = shortString(value.assetId, MAX_ID_LENGTH)
  if (assetId !== undefined) node.assetId = assetId

  const src = normalizedSrc(value.src)
  if (src !== undefined) node.src = src

  const mime = shortString(value.mime, MAX_SHORT_STRING_LENGTH)
  if (mime !== undefined) node.mime = mime

  const sourceId = shortString(value.sourceId, MAX_ID_LENGTH)
  if (sourceId !== undefined) node.sourceId = sourceId

  if (isCanvasNodeStatus(value.status)) node.status = value.status

  const error = shortString(value.error, MAX_ERROR_LENGTH)
  if (error !== undefined) node.error = error

  const prompt = shortString(value.prompt, MAX_PROMPT_LENGTH)
  if (prompt !== undefined) node.prompt = prompt

  const model = shortString(value.model, MAX_SHORT_STRING_LENGTH)
  if (model !== undefined) node.model = model

  const providerId = shortString(value.providerId, MAX_ID_LENGTH)
  if (providerId !== undefined) node.providerId = providerId

  const jobId = shortString(value.jobId, MAX_ID_LENGTH)
  if (jobId !== undefined) node.jobId = jobId
  const directorState = value.directorState
  if (node.kind === 'director' && typeof directorState === 'string' && directorState.length <= MAX_DIRECTOR_STATE_LENGTH) node.directorState = directorState
  const groupId = requiredId(value.groupId)
  if (groupId) node.groupId = groupId
  const voice = audioVoiceString(value.voice)
  if (node.kind === 'audio' && voice !== undefined) node.voice = voice
  applyMediaSettings(node, value)

  return node
}

function applyMediaSettings (node: CanvasNode, value: UnknownRecord | Partial<CanvasNode>) {
  if (node.kind === 'sequence' && value.timeline === true) node.timeline = true
  if (node.kind === 'sequence' && isRecord(value.mix)) {
    const { aspect, musicId, volume } = value.mix
    node.mix = {
      aspect: aspect === '9:16' || aspect === '1:1' ? aspect : '16:9',
      musicId: requiredId(musicId),
      volume: typeof volume === 'number' && Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : .35,
    }
    if (node.timeline) {
      for (const key of ['videoTracks', 'audioTracks'] as const) {
        const count = value.mix[key]
        if (typeof count === 'number' && Number.isInteger(count)) node.mix[key] = Math.max(1, Math.min(MAX_EDIT_TRACKS, count))
      }
      const disabled = value.mix.disabledTracks
      if (Array.isArray(disabled)) node.mix.disabledTracks = [...new Set(disabled.filter((key): key is string =>
        typeof key === 'string' && /^[VA][1-8]$/.test(key)))]
    }
  }
  if (node.kind === 'video') {
    const video = normalizeVideoSettings(value.video)
    if (video) node.video = video
    if (value.directorMotion === true) node.directorMotion = true
  }
  if (node.kind === 'image' && DIRECTOR_FRAMES.includes(value.directorFrame as DirectorFrame)) {
    node.directorFrame = value.directorFrame as DirectorFrame
  }
}

function normalizedGuide (value: unknown, nodes: CanvasNode[]): CanvasGuide | undefined {
  if (!isRecord(value) || !Array.isArray(value.steps) || value.steps.length > 17) return
  const brief = shortString(value.brief, MAX_TEXT_LENGTH)
  const concept = shortString(value.concept, 800)
  const edit = shortString(value.edit, 2000)
  const noteId = requiredId(value.noteId)
  if (!brief || !concept || !edit || !noteId) return
  const byId = new Map(nodes.map(node => [node.id, node]))
  const seen = new Set<string>()
  const steps: GuideStep[] = []
  for (const item of value.steps) {
    if (!isRecord(item)) return
    const { shot, duration, kind } = item
    const nodeId = requiredId(item.nodeId)
    const why = shortString(item.why, 400)
    const check = shortString(item.check, 400)
    if (!nodeId || seen.has(nodeId) || !why || !check ||
      (kind !== 'image' && kind !== 'video' && kind !== 'audio') ||
      (byId.has(nodeId) && byId.get(nodeId)?.kind !== kind) ||
      typeof shot !== 'number' || !Number.isInteger(shot) || shot < 0 || shot > 8 ||
      typeof duration !== 'number' || !Number.isInteger(duration) || duration < 0 || duration > 60) return
    seen.add(nodeId)
    steps.push({ nodeId, kind, shot, duration, why, check, reviewedJob: requiredId(item.reviewedJob) })
  }
  // A removed step must stay visible as missing, never silently become a new job.
  if (!steps.some(step => byId.has(step.nodeId))) return
  const board = byId.get(requiredId(value.boardId) ?? '')
  const timeline = byId.get(requiredId(value.timelineId) ?? '')
  return { brief, concept, edit, noteId, steps, aspect: value.aspect === '9:16' ? '9:16' : '16:9',
    boardId: board?.kind === 'sequence' && !board.timeline ? board.id : undefined,
    timelineId: timeline?.timeline ? timeline.id : undefined }
}

function normalizedProject(value: unknown): CanvasProject | null {
  if (!isRecord(value)) return null

  const id = requiredId(value.id)
  if (!id || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) return null

  const title = titleString(value.title, UNTITLED_PROJECT) ?? UNTITLED_PROJECT
  const nodes: CanvasNode[] = []
  const nodeIds = new Set<string>()
  for (const candidate of value.nodes) {
    const node = normalizedNode(candidate)
    if (!node || nodeIds.has(node.id)) continue
    nodeIds.add(node.id)
    nodes.push(node)
  }

  const edges: CanvasEdge[] = []
  const edgeIds = new Set<string>()
  const timelines = new Set(nodes.filter(node => node.timeline).map(node => node.id))
  const relations = new Set<string>()
  for (const candidate of value.edges) {
    const edge = normalizedEdge(candidate)
    if (
      !edge ||
      edgeIds.has(edge.id) ||
      edge.from === edge.to ||
      !nodeIds.has(edge.from) ||
      !nodeIds.has(edge.to)
    ) {
      continue
    }

    const relation = JSON.stringify([edge.from, edge.to, edge.role])
    // Repeated placements of a clip have distinct edge IDs and independent trim ranges.
    if (relations.has(relation) && !(edge.role === 'sequence' && timelines.has(edge.to))) continue

    edgeIds.add(edge.id)
    relations.add(relation)
    edges.push(edge)
  }

  const project: CanvasProject = {
    id,
    title,
    nodes,
    edges,
    updatedAt: normalizedTimestamp(value.updatedAt),
    revision: normalizedRevision(value.revision),
  }
  if (value.agentPermission === 'auto' || value.agentPermission === 'review') project.agentPermission = value.agentPermission
  const guide = normalizedGuide(value.guide, nodes)
  if (guide) project.guide = guide
  if (Array.isArray(value.conversation)) {
    const seen = new Set<string>()
    project.conversation = value.conversation.flatMap(turn => {
      if (!isRecord(turn)) return []
      const id = requiredId(turn.id)
      const prompt = shortString(turn.prompt, MAX_TEXT_LENGTH)
      if (!id || !prompt || seen.has(id)) return []
      seen.add(id)
      const operations = normalizedOperations(turn.operations)
      return [{
        id, prompt, reply: shortString(turn.reply, MAX_TEXT_LENGTH), scope: shortString(turn.scope, MAX_TITLE_LENGTH),
        error: shortString(turn.error, MAX_ERROR_LENGTH), ...(operations.length ? { operations } : {}),
      }]
    })
  }
  return project
}

function normalizedOperations (value: unknown): CanvasWorkflowOperation[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.slice(0, 256).flatMap(operation => {
    if (!isRecord(operation)) return []
    const id = requiredId(operation.id)
    const label = shortString(operation.label, 512)
    const { state } = operation
    if (!id || !label || seen.has(id) || (state !== 'running' && state !== 'done' && state !== 'error')) return []
    seen.add(id)
    return [{ id, label, state, nodeId: requiredId(operation.nodeId), detail: shortString(operation.detail, MAX_ERROR_LENGTH),
      startedAt: finiteNumber(operation.startedAt), endedAt: finiteNumber(operation.endedAt) }]
  })
}

function normalizedProjects(value: unknown): CanvasProject[] {
  if (!Array.isArray(value)) return []

  const projects: CanvasProject[] = []
  const projectIds = new Set<string>()
  for (const candidate of value) {
    const project = normalizedProject(candidate)
    if (!project || projectIds.has(project.id)) continue
    projectIds.add(project.id)
    projects.push(project)
  }
  return projects
}

function getStorage(): Storage | undefined {
  try {
    const storage = globalThis.localStorage
    if (
      !storage ||
      typeof storage.getItem !== 'function' ||
      typeof storage.setItem !== 'function'
    ) {
      return undefined
    }
    return storage
  } catch {
    return undefined
  }
}

export function readProjects(): CanvasProject[] {
  const storage = getStorage()
  if (!storage) return []

  let raw: string | null
  try {
    raw = storage.getItem(CANVAS_PROJECTS_STORAGE_KEY)
  } catch {
    return []
  }
  if (!raw || !raw.trim()) return []

  let stored: unknown
  try {
    stored = JSON.parse(raw)
  } catch {
    return []
  }

  if (Array.isArray(stored)) return normalizedProjects(stored)
  if (!isRecord(stored) || stored.version !== CANVAS_PROJECTS_STORAGE_VERSION) {
    return []
  }
  return normalizedProjects(stored.projects)
}

export function writeProjects(projects: CanvasProject[]): boolean {
  const storage = getStorage()
  if (!storage) return false

  try {
    const payload = JSON.stringify({
      version: CANVAS_PROJECTS_STORAGE_VERSION,
      projects: normalizedProjects(projects),
    })
    storage.setItem(CANVAS_PROJECTS_STORAGE_KEY, payload)
    return true
  } catch {
    return false
  }
}

export function createProject(title: string): CanvasProject {
  return {
    id: createId('project'),
    title: titleString(title, UNTITLED_PROJECT) ?? UNTITLED_PROJECT,
    nodes: [],
    edges: [],
    updatedAt: new Date().toISOString(),
    revision: 1,
  }
}

export function createNode(
  kind: CanvasKind,
  title: string,
  position: { x: number; y: number },
  fields?: Partial<CanvasNode>,
): CanvasNode {
  const safeKind = isCanvasKind(kind) ? kind : 'note'
  const safeFields: Partial<CanvasNode> =
    fields && typeof fields === 'object' ? fields : {}
  const defaults = DEFAULT_NODE_SIZES[safeKind]
  const suppliedWidth =
    typeof safeFields.width === 'number' && Number.isFinite(safeFields.width) &&
      safeFields.width >= 0
      ? Math.round(safeFields.width)
      : defaults.width
  const suppliedHeight =
    typeof safeFields.height === 'number' && Number.isFinite(safeFields.height) &&
      safeFields.height >= 0
      ? Math.round(safeFields.height)
      : defaults.height

  const node: CanvasNode = {
    id: createId('node'),
    kind: safeKind,
    title: titleString(title, DEFAULT_NODE_TITLES[safeKind]) ??
      DEFAULT_NODE_TITLES[safeKind],
    x: factoryCoordinate(position?.x),
    y: factoryCoordinate(position?.y),
    width: Math.max(MIN_NODE_WIDTH, Math.min(MAX_NODE_DIMENSION, suppliedWidth)),
    height: Math.max(MIN_NODE_HEIGHT, Math.min(MAX_NODE_DIMENSION, suppliedHeight)),
  }

  const text = shortString(safeFields.text, MAX_TEXT_LENGTH)
  if (text !== undefined) node.text = text

  const assetId = shortString(safeFields.assetId, MAX_ID_LENGTH)
  if (assetId !== undefined) node.assetId = assetId

  const src = normalizedSrc(safeFields.src)
  if (src !== undefined) node.src = src

  const mime = shortString(safeFields.mime, MAX_SHORT_STRING_LENGTH)
  if (mime !== undefined) node.mime = mime

  const sourceId = shortString(safeFields.sourceId, MAX_ID_LENGTH)
  if (sourceId !== undefined) node.sourceId = sourceId

  if (isCanvasNodeStatus(safeFields.status)) node.status = safeFields.status

  const error = shortString(safeFields.error, MAX_ERROR_LENGTH)
  if (error !== undefined) node.error = error

  const prompt = shortString(safeFields.prompt, MAX_PROMPT_LENGTH)
  if (prompt !== undefined) node.prompt = prompt

  const model = shortString(safeFields.model, MAX_SHORT_STRING_LENGTH)
  if (model !== undefined) node.model = model

  const providerId = shortString(safeFields.providerId, MAX_ID_LENGTH)
  if (providerId !== undefined) node.providerId = providerId

  const jobId = shortString(safeFields.jobId, MAX_ID_LENGTH)
  if (jobId !== undefined) node.jobId = jobId
  const directorState = safeFields.directorState
  if (node.kind === 'director' && typeof directorState === 'string' && directorState.length <= MAX_DIRECTOR_STATE_LENGTH) node.directorState = directorState
  const voice = audioVoiceString(safeFields.voice)
  if (node.kind === 'audio' && voice !== undefined) node.voice = voice
  applyMediaSettings(node, safeFields)

  return node
}

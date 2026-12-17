import { createNode } from './document.js'
import type { CanvasEdge, CanvasKind, CanvasNode, CanvasProject } from './document.js'
import type { AgentAction, AgentDraftAction } from './agent.js'
import type { StudioModelOption } from './ui/image-studio-utils.js'
import { MAX_STUDIO_INPUT_IMAGES } from './contracts/image-studio-types.js'
import { OPENAI_VIDEO_DURATIONS, maxVideoReferenceImages, maxVideoReferenceVideos, videoModelIssue } from './contracts/creative-canvas-video.js'
import type { CanvasVideoSettings } from './contracts/creative-canvas-video.js'
import { readDirectorScene } from './director-scene.js'
import type { DirectorFrame } from './director-scene.js'

const IMAGE_REFERENCE_ROLES = new Set(['image-reference', 'reference', 'style', 'composition', 'variant'])

export function isImageReferenceRole (role: string) {
  return IMAGE_REFERENCE_ROLES.has(role)
}

export function canvasImageReferences (project: Pick<CanvasProject, 'nodes' | 'edges'>, node: CanvasNode): CanvasNode[] {
  if (node.kind !== 'image' && node.kind !== 'video') return []
  const images = new Map(project.nodes.filter(source => source.kind === 'image' && source.id !== node.id).map(source => [source.id, source]))
  const references = new Map<string, CanvasNode>()
  for (const edge of project.edges) {
    if (edge.to !== node.id || !(node.kind === 'video' ? edge.role === 'first-frame' : isImageReferenceRole(edge.role))) continue
    const source = images.get(edge.from)
    if (source) references.set(source.id, source)
  }
  if ((node.kind === 'image' || !references.size) && node.sourceId && !references.has(node.sourceId)) {
    const source = images.get(node.sourceId)
    if (source) references.set(source.id, source)
  }
  return [...references.values()]
}

export interface CanvasGenerationStep {
  nodeId: string
  kind: AgentDraftAction['kind']
  model: string
  inputs: string[]
  prompt: string
}

export interface CanvasWorkflowRun {
  state: 'planning' | 'review' | 'running' | 'done' | 'skipped' | 'blocked'
  steps: CanvasRuntimeStep[]
  guided?: boolean
  totalNodes: number
  unavailable: number
  completed: number
  failed: number
  current?: string
  id?: string
  scope?: 'project' | 'node'
  selectedId?: string
  todos?: import('./contracts/creative-canvas-agent.ts').CanvasAgentTodo[]
}

export interface CanvasRuntimeStep extends Omit<CanvasGenerationStep, 'kind'> {
  kind: CanvasGenerationStep['kind'] | 'capture'
  issue?: 'model' | 'inputs' | 'prompt'
  issueDetail?: string
  video?: CanvasVideoSettings & { sourceId: string; lastFrameId: string; referenceIds: string[]; videoReferenceIds: string[] }
  capture?: { frame: DirectorFrame | 'motion'; state?: string }
}

export function canvasVideoInputs (project: Pick<CanvasProject, 'nodes' | 'edges'>, node: CanvasNode) {
  const images = new Set(project.nodes.filter(source => source.kind === 'image').map(source => source.id))
  const incoming = project.edges.filter(edge => edge.to === node.id && images.has(edge.from))
  const sourceId = incoming.find(edge => edge.role === 'first-frame')?.from ?? (images.has(node.sourceId ?? '') ? node.sourceId : '') ?? ''
  const lastFrameId = incoming.find(edge => edge.role === 'last-frame')?.from ?? ''
  const referenceIds = [...new Set(incoming.filter(edge => edge.role === 'image-reference').map(edge => edge.from))]
  const videoIds = new Set(project.nodes.filter(source => source.kind === 'video').map(source => source.id))
  const videoReferenceIds = [...new Set(project.edges.filter(edge => edge.to === node.id && edge.role === 'video-reference' && videoIds.has(edge.from)).map(edge => edge.from))]
  return { sourceId, lastFrameId, referenceIds, videoReferenceIds }
}

export function canvasMotionReferences (project: Pick<CanvasProject, 'nodes' | 'edges'>, nodeId: string): CanvasNode[] {
  const ids = new Set(project.edges.filter(edge => edge.to === nodeId && edge.role === 'motion-reference').map(edge => edge.from))
  if (!ids.size) return []
  const videos = new Map(project.nodes.filter(node => ids.has(node.id) && node.kind === 'video' && node.id !== nodeId).map(node => [node.id, node]))
  return [...ids].flatMap(id => videos.get(id) ?? [])
}

export function canvasVideoSettings (project: Pick<CanvasProject, 'nodes' | 'edges'>, node: CanvasNode): CanvasVideoSettings {
  const inputs = canvasVideoInputs(project, node)
  if (node.video) {
    if (inputs.videoReferenceIds.length) return { ...node.video, mode: 'video-references' }
    if (node.video.mode === 'video-references') {
      return { ...node.video, mode: inputs.sourceId || inputs.lastFrameId ? 'frames' : inputs.referenceIds.length ? 'references' : 'text' }
    }
    if (inputs.sourceId || inputs.lastFrameId) return { ...node.video, mode: 'frames' }
    if (inputs.referenceIds.length) return { ...node.video, mode: 'references' }
    return node.video
  }
  return { mode: inputs.sourceId || inputs.lastFrameId ? 'frames'
    : inputs.videoReferenceIds.length ? 'video-references'
      : inputs.referenceIds.length ? 'references' : 'text', duration: 5 }
}

export function canvasGenerationInputs (project: Pick<CanvasProject, 'nodes' | 'edges'>, node: CanvasNode): string[] {
  if (node.directorFrame || node.directorMotion) return project.edges.filter(edge => edge.to === node.id && edge.role === 'camera-capture').map(edge => edge.from)
  if (node.kind === 'image') return canvasImageReferences(project, node).map(source => source.id)
  if (node.kind !== 'video') return []
  const { sourceId, lastFrameId, referenceIds } = canvasVideoInputs(project, node)
  const { mode } = canvasVideoSettings(project, node)
  return mode === 'frames' ? [...new Set([sourceId, lastFrameId].filter(Boolean))]
    : mode === 'references' ? referenceIds
      : mode === 'video-references' ? [...new Set([...referenceIds, ...canvasVideoInputs(project, node).videoReferenceIds])] : []
}

export function canvasDraftStep (
  project: CanvasProject,
  node: CanvasNode,
  modelsFor: (kind: CanvasGenerationStep['kind'], editing: boolean) => StudioModelOption[],
): CanvasRuntimeStep | undefined {
  const inputs = canvasGenerationInputs(project, node)
  const frame = node.directorMotion ? 'motion' : node.directorFrame
  if (frame) {
    const director = project.nodes.find(source => source.id === inputs[0] && source.kind === 'director')
    const scene = frame === 'motion' ? readDirectorScene(director?.directorState) : undefined
    const hasMotion = !scene || Boolean(scene.keyframes?.length || (scene.start && scene.end))
    return { nodeId: node.id, kind: 'capture', model: '', inputs, prompt: '', capture: { frame, state: director?.directorState },
      ...(!director || inputs.length !== 1 || !hasMotion ? { issue: 'inputs' as const } : {}) }
  }
  if (node.kind !== 'image' && node.kind !== 'video' && node.kind !== 'audio') return
  if (!node.prompt?.trim()) return
  const video = node.kind === 'video' ? { ...canvasVideoSettings(project, node), ...canvasVideoInputs(project, node) } : undefined
  const options = modelsFor(node.kind, inputs.length > 0)
  const optionFor = (model: string, providerId?: string) => options.find(option => option.model === model && (!providerId || option.providerId === providerId))
  const videoFor = (option?: StudioModelOption) => video && !node.video && option?.videoAdapter === 'openai-compatible'
    ? { ...video, duration: OPENAI_VIDEO_DURATIONS[0] }
    : video
  const modelIssue = (option: StudioModelOption) => {
    const settings = videoFor(option)
    return settings && videoModelIssue(option.model, {
      ...settings,
      hasLastFrame: Boolean(settings.lastFrameId),
      referenceImageCount: settings.referenceIds.length,
      referenceVideoCount: settings.videoReferenceIds.length,
      supportsVideoReferenceInput: option.videoReferenceInput,
      videoAdapter: option.videoAdapter
    })
  }
  const pinned = node.model ? optionFor(node.model, node.providerId) : undefined
  const model = pinned ?? options.find(option => !modelIssue(option))
  const step: CanvasRuntimeStep = { nodeId: node.id, kind: node.kind, inputs, model: model?.value ?? '', prompt: node.prompt }
  if (!model || modelIssue(model)) {
    step.issue = 'model'
    step.issueDetail = model ? modelIssue(model) : undefined
  }
  if (node.kind === 'image' && inputs.length > MAX_STUDIO_INPUT_IMAGES) step.issue = 'inputs'
  if (video) {
    const modelForLimits = model?.model ?? node.model ?? ''
    step.video = videoFor(model)
    if ((video.mode === 'frames' && (!video.sourceId || video.referenceIds.length > 0 || video.videoReferenceIds.length > 0)) ||
      (video.mode === 'references' && (video.sourceId || video.lastFrameId || !video.referenceIds.length || video.referenceIds.length > maxVideoReferenceImages(modelForLimits) || video.videoReferenceIds.length > 0)) ||
      (video.mode === 'video-references' && (video.sourceId || video.lastFrameId || video.referenceIds.length > maxVideoReferenceImages(modelForLimits) || !video.videoReferenceIds.length || video.videoReferenceIds.length > maxVideoReferenceVideos(modelForLimits))) ||
      (video.mode === 'text' && (video.sourceId || video.lastFrameId || video.referenceIds.length || video.videoReferenceIds.length))) step.issue = 'inputs'
    const prompt = video.motion ? `${node.prompt}\nCamera: ${video.motion}` : node.prompt
    if (Array.from(prompt).length > 2000) step.issue = 'prompt'
  }
  return step
}

export type CanvasStepState = 'running' | 'done' | 'failed' | 'skipped'

export function orderStoryboardSteps (project: CanvasProject, steps: CanvasRuntimeStep[]): CanvasRuntimeStep[] {
  const ordered = [...steps]
  const byId = new Map(steps.map(step => [step.nodeId, step]))
  const sequences = new Map<string, CanvasRuntimeStep[]>()
  const sequenceIds = new Set(project.nodes.filter(node => node.kind === 'sequence' && !node.timeline).map(node => node.id))
  for (const edge of project.edges) {
    const step = byId.get(edge.from)
    if (edge.role !== 'sequence' || step?.kind !== 'video' || !sequenceIds.has(edge.to)) continue
    const sequence = sequences.get(edge.to) ?? []
    sequence.push(step)
    sequences.set(edge.to, sequence)
  }
  const orderedIds = new Set<string>()
  for (const sequence of sequences.values()) {
    const shots = sequence.filter(step => !orderedIds.has(step.nodeId))
    if (shots.length < 2) continue
    const ids = new Set(shots.map(step => step.nodeId))
    let shotIndex = 0
    for (const [index, step] of ordered.entries()) {
      if (ids.has(step.nodeId)) ordered[index] = shots[shotIndex++]
    }
    for (const id of ids) orderedIds.add(id)
  }
  return ordered
}

export async function executeCanvasSteps (
  steps: readonly CanvasRuntimeStep[],
  concurrency: number,
  execute: (step: CanvasRuntimeStep) => Promise<void>,
  report: (step: CanvasRuntimeStep, state: CanvasStepState, error?: string) => void,
  signal: AbortSignal,
) {
  const pending = new Map(steps.map(step => [step.nodeId, step]))
  const allIds = new Set(pending.keys())
  const states = new Map<string, CanvasStepState>()
  const jobs = new Map<string, Promise<void>>()
  const limit = Math.max(1, Math.trunc(concurrency) || 1)
  while (pending.size || jobs.size) {
    const sizeBefore = pending.size
    for (const [id, step] of pending) {
      const dependencies = step.inputs.filter(input => allIds.has(input))
      if (signal.aborted || dependencies.some(input => states.get(input) === 'failed' || states.get(input) === 'skipped')) {
        pending.delete(id)
        states.set(id, 'skipped')
        report(step, 'skipped')
        continue
      }
      if (jobs.size >= limit || dependencies.some(input => states.get(input) !== 'done')) continue
      pending.delete(id)
      states.set(id, 'running')
      report(step, 'running')
      jobs.set(id, Promise.resolve().then(() => execute(step)).then(() => {
        states.set(id, 'done')
        report(step, 'done')
      }, error => {
        const state = signal.aborted ? 'skipped' : 'failed'
        states.set(id, state)
        report(step, state, error instanceof Error ? error.message : String(error))
      }).finally(() => jobs.delete(id)))
    }
    if (jobs.size) await Promise.race(jobs.values())
    else if (pending.size === sizeBefore) {
      for (const step of pending.values()) report(step, 'skipped', 'The media dependencies contain a cycle.')
      pending.clear()
    }
  }
}

export function buildCanvasWorkflow (
  project: CanvasProject,
  actions: readonly AgentAction[],
  center: { x: number; y: number },
  labels: Record<CanvasKind, string>,
  modelsFor: (kind: AgentDraftAction['kind'], editing: boolean) => StudioModelOption[],
) {
  const present = new Map(project.nodes.map(node => [node.id, node]))
  const aliases = new Map<string, string>()
  const nodes: CanvasNode[] = []
  const edges: CanvasEdge[] = []
  const steps: CanvasGenerationStep[] = []
  const unavailable: string[] = []
  const plannedOutputs = new Set<string>()
  for (const action of actions) {
    if (action.type !== 'create' && action.type !== 'draft') continue
    const links = action.connections?.map(link => ({ ...link, sourceId: aliases.get(link.sourceId) ?? link.sourceId })) ?? []
    if (action.sourceId) links.push({ sourceId: action.sourceId, role: action.kind === 'video' ? 'first-frame' : action.kind === 'image' ? 'image-reference' : 'reference' })
    const sources = links.map(link => present.get(link.sourceId))
    if (sources.some(source => !source)) throw new Error('A workflow source was removed from the canvas.')
    const linked = sources.filter((source): source is CanvasNode => Boolean(source))
    const imageInputs = links.filter(link => action.kind === 'video' ? link.role === 'first-frame'
      : action.kind === 'image' && (link.role === 'image-reference' || (isImageReferenceRole(link.role) && present.get(link.sourceId)?.kind === 'image')))
      .map(link => link.sourceId)
    if (action.kind === 'video' && imageInputs.length > 1) throw new Error('A video can have only one first frame.')
    if (imageInputs.some(id => present.get(id)?.kind !== 'image')) throw new Error('A media input must refer to an image node.')
    const options = action.type === 'draft' ? modelsFor(action.kind, imageInputs.length > 0) : []
    const option = action.type === 'draft' ? options.find(model => model.value === action.model) ?? options[0] : undefined
    const title = action.type === 'create' ? action.title : labels[action.kind]
    const defaultPosition = { x: center.x - 140, y: center.y - 100 + nodes.length * 38 }
    const node = createNode(action.kind, title, linked.length ? {
      x: Math.max(...linked.map(source => source.x + source.width)) + 105,
      y: linked.reduce((sum, source) => sum + source.y + source.height / 2, 0) / linked.length - 100,
    } : defaultPosition, action.type === 'create' ? { text: action.text } : {
      prompt: action.prompt, sourceId: imageInputs[0], providerId: option?.providerId, model: option?.model,
    })
    for (const other of [...present.values()].sort((first, second) => first.y - second.y)) {
      if (node.x + node.width + 36 > other.x && node.x < other.x + other.width + 36 &&
        node.y + node.height + 36 > other.y && node.y < other.y + other.height + 36) {
        node.y = other.y + other.height + 36
      }
    }
    if (action.type === 'draft') {
      const inputsAvailable = imageInputs.every(id => {
        const source = present.get(id)
        return Boolean(source?.assetId || source?.src?.startsWith('data:image/') || plannedOutputs.has(id))
      })
      if (option && inputsAvailable && imageInputs.length <= MAX_STUDIO_INPUT_IMAGES && (action.kind !== 'video' || imageInputs.length === 1)) {
        steps.push({ nodeId: node.id, kind: action.kind, model: option.value, inputs: imageInputs, prompt: action.prompt })
        plannedOutputs.add(node.id)
      } else unavailable.push(node.id)
    }
    present.set(node.id, node)
    if (action.key) aliases.set(action.key, node.id)
    nodes.push(node)
    for (const link of links) edges.push({ id: crypto.randomUUID(), from: link.sourceId, to: node.id, role: link.role })
  }
  return { nodes, edges, steps, unavailable }
}

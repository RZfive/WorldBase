import { createNode } from '../../../../../../packages/creative-canvas/src/document'
import type { CanvasEdge, CanvasKind, CanvasNode, CanvasProject } from '../../../../../../packages/creative-canvas/src/document'
import type { AgentAction, AgentDraftAction } from '../../../../../../packages/creative-canvas/src/agent'
import type { StudioModelOption } from './image-studio-utils'
import { MAX_STUDIO_INPUT_IMAGES } from '../../../shared/image-studio-types'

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
  state: 'review' | 'running' | 'done' | 'skipped' | 'blocked'
  steps: CanvasGenerationStep[]
  totalNodes: number
  unavailable: number
  completed: number
  failed: number
  current?: string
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

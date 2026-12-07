import type { CanvasEdge, CanvasNode, CanvasProject } from './document.ts'

export type EdgeDirection = 'in' | 'out' | 'both' | 'incoming' | 'outgoing'

export interface EdgeIssue {
  edgeId: string
  message: string
}

export interface ValidateEdgesResult {
  edges: CanvasEdge[]
  issues: EdgeIssue[]
}

export interface AddEdgeInput {
  id?: string
  from: string
  to: string
  role: string
}

let fallbackEdgeIdCounter = 0

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function normalizeEdge(value: unknown): CanvasEdge | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Record<string, unknown>
  const id = nonEmptyString(candidate.id)
  const from = nonEmptyString(candidate.from)
  const to = nonEmptyString(candidate.to)
  const role = nonEmptyString(candidate.role)
  if (!id || !from || !to || !role) return null
  return { id, from, to, role }
}

function sameRelation(edge: CanvasEdge, other: CanvasEdge): boolean {
  return edge.from === other.from && edge.to === other.to && edge.role === other.role
}

function makeEdgeId(existingEdges: readonly CanvasEdge[]): string {
  const used = new Set(existingEdges.map(edge => edge.id))
  for (;;) {
    let candidate: string
    try {
      const randomUUID = globalThis.crypto?.randomUUID
      candidate = typeof randomUUID === 'function'
        ? `edge-${randomUUID.call(globalThis.crypto)}`
        : ''
    } catch {
      candidate = ''
    }

    if (!candidate) {
      fallbackEdgeIdCounter += 1
      candidate =
        `edge-${Date.now().toString(36)}-${fallbackEdgeIdCounter.toString(36)}-` +
        (Math.random().toString(36).slice(2, 10) || '0')
    }
    if (!used.has(candidate)) return candidate
  }
}

function cloneNode(node: CanvasNode): CanvasNode {
  return { ...node }
}

function cloneEdge(edge: CanvasEdge): CanvasEdge {
  return { ...edge }
}

function cloneProject(project: CanvasProject): CanvasProject {
  return {
    ...project,
    nodes: project.nodes.map(cloneNode),
    edges: project.edges.map(cloneEdge),
  }
}

export function validateEdge(
  edge: CanvasEdge,
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[] = [],
): string | null {
  const candidate = normalizeEdge(edge)
  if (!candidate) return 'Edge id, from, to, and role must be non-empty strings'

  const nodeIds = new Set(nodes.map(node => node.id))
  if (!nodeIds.has(candidate.from)) return `Source node "${candidate.from}" does not exist`
  if (!nodeIds.has(candidate.to)) return `Target node "${candidate.to}" does not exist`
  if (candidate.from === candidate.to) return 'Self-loop edges are not allowed'
  if (edges.some(existing => existing.id === candidate.id)) {
    return `Edge id "${candidate.id}" already exists`
  }
  if (edges.some(existing => sameRelation(candidate, existing))) {
    return `Duplicate edge "${candidate.from}" -> "${candidate.to}" (${candidate.role})`
  }
  return null
}

export function validateEdges(
  edges: readonly CanvasEdge[],
  nodes: readonly CanvasNode[],
  existingEdges: readonly CanvasEdge[] = [],
): ValidateEdgesResult {
  const accepted: CanvasEdge[] = []
  const issues: EdgeIssue[] = []

  for (const rawEdge of edges) {
    const edge = normalizeEdge(rawEdge)
    if (!edge) {
      issues.push({
        edgeId: '',
        message: 'Edge id, from, to, and role must be non-empty strings',
      })
      continue
    }

    const issue = validateEdge(edge, nodes, [...existingEdges, ...accepted])
    if (issue) {
      issues.push({ edgeId: edge.id, message: issue })
      continue
    }
    accepted.push(edge)
  }

  return { edges: accepted, issues }
}

export function adjacentNodes(
  project: CanvasProject,
  nodeId: string,
  direction: EdgeDirection = 'both',
): CanvasNode[] {
  if (!nonEmptyString(nodeId)) return []

  const includeIncoming = direction === 'in' ||
    direction === 'incoming' ||
    direction === 'both'
  const includeOutgoing = direction === 'out' ||
    direction === 'outgoing' ||
    direction === 'both'
  const nodesById = new Map(project.nodes.map(node => [node.id, node]))
  if (!nodesById.has(nodeId)) return []

  const result: CanvasNode[] = []
  const seen = new Set<string>()

  const append = (id: string): void => {
    if (seen.has(id)) return
    const node = nodesById.get(id)
    if (!node) return
    seen.add(id)
    result.push(node)
  }

  for (const edge of project.edges) {
    if (
      edge.from === edge.to ||
      !nodesById.has(edge.from) ||
      !nodesById.has(edge.to)
    ) {
      continue
    }
    if (includeIncoming && edge.to === nodeId) append(edge.from)
    if (includeOutgoing && edge.from === nodeId) append(edge.to)
  }
  return result
}

export function addEdge(project: CanvasProject, input: AddEdgeInput): CanvasProject {
  const id = nonEmptyString(input?.id)
  const from = nonEmptyString(input?.from)
  const to = nonEmptyString(input?.to)
  const role = nonEmptyString(input?.role)
  if (!from || !to || !role) {
    throw new TypeError('Edge id, from, to, and role must be non-empty strings')
  }

  const next = cloneProject(project)
  const edge: CanvasEdge = id
    ? { id, from, to, role }
    : {
        id: makeEdgeId(next.edges),
        from,
        to,
        role,
      }

  const issue = validateEdge(edge, next.nodes, next.edges)
  if (issue) throw new RangeError(issue)

  next.edges.push(edge)
  return next
}

export function removeEdge(project: CanvasProject, edgeId: string): CanvasProject {
  const next = cloneProject(project)
  next.edges = next.edges.filter(edge => edge.id !== edgeId)
  return next
}

export function removeNode(project: CanvasProject, nodeId: string): CanvasProject {
  const next = cloneProject(project)
  next.nodes = next.nodes.filter(node => node.id !== nodeId)
  next.edges = next.edges.filter(
    edge => edge.from !== nodeId && edge.to !== nodeId,
  )
  return next
}

export function duplicateNode(
  project: CanvasProject,
  nodeId: string,
  offset: { x: number; y: number } = { x: 24, y: 24 },
): CanvasProject {
  const next = cloneProject(project)
  const sourceIndex = next.nodes.findIndex(node => node.id === nodeId)
  if (sourceIndex === -1) return next

  const source = next.nodes[sourceIndex]
  const usedIds = new Set(next.nodes.map(node => node.id))
  let id: string
  do {
    let suffix = ''
    try {
      const randomUUID = globalThis.crypto?.randomUUID
      suffix = typeof randomUUID === 'function'
        ? randomUUID.call(globalThis.crypto)
        : ''
    } catch {
      suffix = ''
    }
    if (!suffix) {
      fallbackEdgeIdCounter += 1
      suffix =
        `${Date.now().toString(36)}-${fallbackEdgeIdCounter.toString(36)}-` +
        (Math.random().toString(36).slice(2, 10) || '0')
    }
    id = `node-${suffix}`
  } while (usedIds.has(id))

  const deltaX = Number.isFinite(offset.x) ? offset.x : 24
  const deltaY = Number.isFinite(offset.y) ? offset.y : 24
  const copy: CanvasNode = {
    ...source,
    id,
    x: Math.round(source.x + deltaX),
    y: Math.round(source.y + deltaY),
  }

  next.nodes.splice(sourceIndex + 1, 0, copy)
  return next
}

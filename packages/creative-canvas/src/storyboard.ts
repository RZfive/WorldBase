import { createNode } from './document.ts'
import type { CanvasProject, CanvasNode, CanvasEdge, ShotCut, SequenceMix } from './document.ts'

export interface StoryboardItem {
  edge: CanvasEdge
  node: CanvasNode
  first?: CanvasNode
  last?: CanvasNode
  references: CanvasNode[]
  motionReferences: CanvasNode[]
  videoReferences: CanvasNode[]
}

export const DEFAULT_MIX: SequenceMix = { aspect: '16:9', volume: .35 }
export const MIN_CUT = .1

export function cutBounds (duration: number, cut?: ShotCut) {
  if (!Number.isFinite(duration) || duration <= 0) return
  const end = Math.min(cut?.end ?? duration, duration)
  const start = cut?.start ?? 0
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return
  return { start, end, length: end - start }
}

export function splitScript (text: string) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
}

export function insertNode (project: CanvasProject, node: CanvasNode) {
  // New shots form a column upstream of their sequence. Keep existing layout intact.
  for (const other of [...project.nodes].sort((a, b) => a.y - b.y)) {
    if (other.x < node.x + node.width + 36 && other.x + other.width + 36 > node.x &&
      other.y < node.y + node.height + 36 && other.y + other.height + 36 > node.y) node.y = other.y + other.height + 36
  }
  project.nodes.push(node)
  return node
}

export function link (from: string, to: string, role: string): CanvasEdge {
  return { id: crypto.randomUUID(), from, to, role }
}

export function appendShot (project: CanvasProject, sequence: CanvasNode, title: string, prompt?: string, image?: CanvasNode, duration = 5) {
  const node = insertNode(project, createNode('video', title, { x: sequence.x - 460, y: sequence.y }, {
    prompt, sourceId: image?.id, video: { mode: image ? 'frames' : 'text', duration },
  }))
  if (image) project.edges.push(link(image.id, node.id, 'first-frame'))
  project.edges.push(link(node.id, sequence.id, 'sequence'))
  return node
}

// Move only the slots that represent shots. Other edges (including image inputs)
// retain their positions and relative order, even for a long-distance drag.
export function reorderShots (project: CanvasProject, sequenceId: string, id: string, offset: number) {
  const timeline = project.nodes.find(node => node.id === sequenceId)?.timeline
  const source = project.edges.find(edge => edge.id === id)
  const kind = project.nodes.find(node => node.id === source?.from)?.kind
  const members = new Set(project.nodes.filter(node => timeline && kind === 'audio'
    ? node.kind === 'audio' : node.kind === 'video' || (timeline && node.kind === 'image')).map(node => node.id))
  const slots = project.edges.flatMap((edge, index) =>
    edge.to === sequenceId && edge.role === 'sequence' && members.has(edge.from) &&
    (!timeline || (edge.cut?.track ?? 0) === (source?.cut?.track ?? 0)) ? [index] : [])
  const ordered = slots.map(index => project.edges[index])
  const from = ordered.findIndex(edge => edge.id === id)
  const to = from + offset
  if (from < 0 || !ordered[to]) return
  if (timeline) {
    // A deliberate reorder closes gaps between the moved clips, preserving
    // the start of this range and the timings of the other tracks.
    const first = Math.min(from, to)
    const anchor = ordered[first].cut?.offset
    for (const edge of ordered.slice(first, Math.max(from, to) + 1)) if (edge.cut) delete edge.cut.offset
    ordered.splice(to, 0, ...ordered.splice(from, 1))
    if (anchor != null) ordered[first].cut = { ...ordered[first].cut, offset: anchor }
  } else ordered.splice(to, 0, ...ordered.splice(from, 1))
  slots.forEach((slot, index) => { project.edges[slot] = ordered[index] })
}

export function duplicateShot (project: CanvasProject, edge: CanvasEdge, title: string, splitAt?: number) {
  const source = project.nodes.find(node => node.id === edge.from && node.kind === 'video')
  const index = project.edges.findIndex(item => item.id === edge.id)
  if (!source || index < 0 || edge.role !== 'sequence') return
  const { prompt, video, providerId, model, text, mime, assetId, src, sourceId } = source
  const node = insertNode(project, createNode('video', title, { x: source.x, y: source.y + source.height + 36 },
    { prompt, video, providerId, model, text, mime, assetId, src, sourceId }))
  const copy = link(node.id, edge.to, 'sequence')
  if (edge.cut) copy.cut = { ...edge.cut }
  if (splitAt !== undefined) {
    copy.cut = { ...edge.cut, start: splitAt }
    edge.cut = { ...edge.cut, end: splitAt }
  }
  project.edges.splice(index + 1, 0, copy)
  for (const input of project.edges.filter(input => input.to === source.id)) {
    project.edges.push(link(input.from, node.id, input.role))
  }
  return node
}

export function useDirectorFrame (project: CanvasProject, shot: CanvasNode, imageId: string, frame: 'start' | 'end') {
  const role = frame === 'start' ? 'first-frame' : 'last-frame'
  project.edges = project.edges.filter(edge => edge.to !== shot.id ||
    (edge.role !== role && edge.role !== 'image-reference' && edge.role !== 'video-reference'))
  project.edges.push(link(imageId, shot.id, role))
  if (frame === 'start') shot.sourceId = imageId
  const { referenceTaskType: _type, ...settings } = shot.video ?? { duration: 5 }
  shot.video = { ...settings, mode: 'frames', duration: settings.duration === -1 ? 5 : settings.duration }
}

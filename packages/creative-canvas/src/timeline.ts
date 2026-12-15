import type { CanvasEdge, CanvasNode, CanvasProject, SequenceMix, ShotCut } from './document.ts'
import { cutBounds, link } from './storyboard.ts'
import type { StoryboardItem } from './storyboard.ts'

export const DEFAULT_STILL_SECONDS = 5
export const MAX_STILL_SECONDS = 60

export interface Placement {
  node: CanvasNode
  cut?: ShotCut
}

export function playableMedia (node: CanvasNode) {
  return !!node.src && (node.kind === 'image' || node.kind === 'video' || node.kind === 'audio')
}

// Only resolve media at import time. Editing a storyboard later must never
// change the order, trims or stills already chosen for a timeline.
export function boardPlacements (nodes: CanvasNode[], edges: CanvasEdge[]) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const boards = new Set(nodes.filter(node => node.kind === 'sequence' && !node.timeline).map(node => node.id))
  const frames = new Map(edges.filter(edge => edge.role === 'first-frame').map(edge => [edge.to, edge.from]))
  const clips = new Map<string, Placement[]>()
  for (const edge of edges) {
    if (edge.role !== 'sequence' || !boards.has(edge.to) || edge.cut?.skipped) continue
    const shot = byId.get(edge.from)
    if (shot?.kind !== 'video') continue
    const node = shot.src ? shot : byId.get(frames.get(shot.id) ?? shot.sourceId ?? '')
    if (!node?.src || (node !== shot && node.kind !== 'image')) continue
    const placements = clips.get(edge.to) ?? []
    const duration = shot.video?.duration
    const end = duration && duration > 0 ? Math.min(duration, MAX_STILL_SECONDS) : DEFAULT_STILL_SECONDS
    placements.push({ node, cut: node === shot ? edge.cut : { end } })
    clips.set(edge.to, placements)
  }
  return clips
}

export function insertClips (project: CanvasProject, timeline: CanvasNode, placements: Placement[], beforeEdgeId?: string) {
  if (!timeline.timeline) return
  const additions: CanvasEdge[] = []
  for (const { node, cut } of placements) {
    if (node.kind === 'image' || node.kind === 'video' || node.kind === 'audio') {
      const edge = link(node.id, timeline.id, 'sequence')
      if (cut) edge.cut = { ...cut }
      if (node.kind === 'image') edge.cut = { end: DEFAULT_STILL_SECONDS, ...edge.cut }
      additions.push(edge)
    }
  }
  const before = beforeEdgeId ? project.edges.findIndex(edge => edge.id === beforeEdgeId && edge.to === timeline.id) : -1
  project.edges.splice(before < 0 ? project.edges.length : before, 0, ...additions)
  return additions[0]?.id
}

export function splitClip (project: CanvasProject, edge: CanvasEdge, time: number) {
  const index = project.edges.findIndex(other => other.id === edge.id)
  if (index < 0 || !Number.isFinite(time) || time <= (edge.cut?.start ?? 0) || time >= (edge.cut?.end ?? Infinity)) return
  const second = link(edge.from, edge.to, 'sequence')
  second.cut = { ...edge.cut, start: time }
  if (edge.cut?.offset != null) second.cut.offset = edge.cut.offset + time - (edge.cut.start ?? 0)
  edge.cut = { ...edge.cut, end: time }
  project.edges.splice(index + 1, 0, second)
  return second.id
}

/** Stills have no source duration. Split stills retain their own source interval. */
export function clipRange ({ node, edge }: StoryboardItem, durations: ReadonlyMap<string, number>) {
  if (!node.src) return
  if (node.kind === 'image') return cutBounds(MAX_STILL_SECONDS, { ...edge.cut, end: edge.cut?.end ?? DEFAULT_STILL_SECONDS })
  return cutBounds(durations.get(node.src) ?? 0, edge.cut)
}

export function trackKey (audio: boolean, track = 0) {
  return (audio ? 'A' : 'V') + (track + 1)
}

export interface TrackTarget {
  track: number
  offset?: number
  beforeEdgeId?: string
}

export function trackCount (items: StoryboardItem[], mix: SequenceMix, audio: boolean) {
  return items.reduce((n, { node, edge }) => (node.kind === 'audio') === audio
    ? Math.max(n, (edge.cut?.track ?? 0) + 1) : n, (audio ? mix.audioTracks : mix.videoTracks) ?? 1)
}

/** Edge order resolves collisions on one track, without shifting any other track.
 * Old edits have no offsets and continue to play back-to-back on V1. */
export function buildTimeline (items: StoryboardItem[], durations: ReadonlyMap<string, number>, mix?: SequenceMix) {
  const tails = new Map<string, number>()
  let total = 0
  let missing = 0
  const inactive: StoryboardItem[] = []
  const clips = items.flatMap((item, index) => {
    const { node, edge } = item
    const range = clipRange(item, durations)
    if (!node.src || !range || edge.cut?.skipped) {
      if (!edge.cut?.skipped) missing++
      inactive.push(item)
      return []
    }
    // A source can be placed any number of times. Each placement has its own cut.
    const { track = 0, offset = 0, volume = 1, scale = 1, x = .5, y = .5, opacity = 1 } = edge.cut ?? {}
    const audioOnly = node.kind === 'audio'
    const key = trackKey(audioOnly, track)
    const disabled = !!mix?.disabledTracks?.includes(key)
    const clip = {
      ...range, offset: Math.max(offset, tails.get(key) ?? 0), index, id: edge.id, title: node.title, src: node.src,
      muted: disabled || !!edge.cut?.muted, still: node.kind === 'image', assetId: node.assetId,
      audioOnly, track, volume, scale, x, y, opacity: disabled ? 0 : opacity, disabled,
    }
    const end = clip.offset + clip.length
    tails.set(key, end)
    total = Math.max(total, end)
    return [clip]
  })
  return { clips, total, missing, inactive }
}

export type TimelineClip = ReturnType<typeof buildTimeline>['clips'][number]

/** Drop on the nearest clip boundary, including after the final clip. */
export function insertionTarget (clips: TimelineClip[], time: number) {
  return clips.find(clip => time < clip.offset + clip.length / 2)
}


/** Resolve a drop against this lane only. In a gap, keep the exact drop
 * time. Within a clip, insert at its nearest cut and ripple later clips. */
export function trackTarget (clips: TimelineClip[], audio: boolean, track: number, time: number, exclude?: string): TrackTarget {
  const lane = clips.filter(c => c.audioOnly === audio && c.track === track && c.id !== exclude)
  const offset = Math.max(0, Math.round(time * 1000) / 1000)
  const before = insertionTarget(lane, offset)
  const previous = before ? lane[lane.indexOf(before) - 1] : lane.at(-1)
  const tail = previous ? previous.offset + previous.length : 0
  return { track, offset: Math.max(tail, Math.min(offset, before?.offset ?? Infinity)), beforeEdgeId: before?.id }
}

/** Keep the edge identity for clip selection, history and split metadata. */
export function movePlacement (project: CanvasProject, timeline: CanvasNode, id: string, target: TrackTarget) {
  const index = project.edges.findIndex(edge => edge.to === timeline.id && edge.role === 'sequence' && edge.id === id)
  if (!timeline.timeline || index < 0 || id === target.beforeEdgeId) return
  const [edge] = project.edges.splice(index, 1)
  edge.cut = { ...edge.cut, track: target.track, offset: target.offset }
  const before = project.edges.findIndex(item => item.id === target.beforeEdgeId && item.to === timeline.id && item.role === 'sequence')
  project.edges.splice(before < 0 ? project.edges.length : before, 0, edge)
}

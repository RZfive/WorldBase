import type { CanvasEdge, CanvasNode, CanvasNodeStatus } from './document.ts'
import { DEFAULT_DIRECTOR_DURATION_SECONDS, readDirectorScene } from './director-scene.ts'
import type { DirectorState } from './director-scene.ts'

interface ShotPreview {
  title: string
  status: CanvasNodeStatus | 'draft'
  media?: CanvasNode
}

export interface DraftPreview {
  kind: 'draft'
  mediaKind: 'image' | 'video' | 'audio'
  title: string
  status: CanvasNodeStatus | 'draft'
  prompt: string
  motion?: string
  duration?: number
  media?: CanvasNode
  firstFrame: boolean
}

interface SequencePreview {
  kind: 'sequence'
  timeline?: true
  shots: ShotPreview[]
  total: number
  ready: number
  failed: number
  pending: number
}

interface DirectorPreview {
  kind: 'director'
  scene: DirectorState
  capture?: CanvasNode
}

export type ProductionPreview = SequencePreview | DirectorPreview

/** Keep the same edge order as the storyboard. Only resolve posters for the visible strip. */
export function productionPreviews (nodes: CanvasNode[], edges: CanvasEdge[]) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const cards = new Map<string, ProductionPreview>()
  const shotNumbers = new Map<string, number>()
  const drafts = new Map<string, DraftPreview>()
  const firstFrames = new Map<string, CanvasNode>()
  const references = new Map<string, CanvasNode>()
  for (const node of nodes) {
    if (node.kind === 'sequence') {
      cards.set(node.id, { kind: 'sequence', ...(node.timeline && { timeline: node.timeline }), shots: [], total: 0, ready: 0, failed: 0, pending: 0 })
    } else if (node.kind === 'director') {
      cards.set(node.id, { kind: 'director', scene: readDirectorScene(node.directorState) })
    }
  }
  for (const edge of edges) {
    const source = byId.get(edge.from)
    if (source?.kind === 'image' && source.src) {
      if (edge.role === 'first-frame' && !firstFrames.has(edge.to)) firstFrames.set(edge.to, source)
      if ((edge.role === 'image-reference' || edge.role === 'last-frame') && !references.has(edge.to)) references.set(edge.to, source)
    }
    if (edge.role !== 'camera-capture') continue
    const card = cards.get(edge.from)
    const target = byId.get(edge.to)
    if (card?.kind === 'director' && target?.src && (target.kind === 'image' || target.kind === 'video')) card.capture = target
  }
  // A poster is a visual aid only. Giving the video node an image src would
  // incorrectly enable playback, count it as complete and allow it in a cut.
  for (const node of nodes) {
    if (node.src) continue
    if ((node.kind === 'image' || node.kind === 'audio') && node.prompt?.trim()) {
      drafts.set(node.id, {
        kind: 'draft', mediaKind: node.kind, title: node.title, prompt: node.prompt.trim(), firstFrame: false,
        status: node.status && node.status !== 'success' ? node.status : 'draft',
      })
    }
    if (node.kind !== 'video') continue
    const source = node.sourceId ? byId.get(node.sourceId) : undefined
    const first = firstFrames.get(node.id) ?? (source?.kind === 'image' && source.src ? source : undefined)
    drafts.set(node.id, {
      kind: 'draft', mediaKind: 'video', title: node.title, prompt: node.prompt?.trim() ?? '',
      status: node.status && node.status !== 'success' ? node.status : 'draft',
      duration: node.video?.duration, motion: node.video?.motion,
      media: first ?? references.get(node.id), firstFrame: !!first,
    })
  }
  for (const edge of edges) {
    if (edge.role !== 'sequence') continue
    const card = cards.get(edge.to)
    const shot = byId.get(edge.from)
    if (card?.kind !== 'sequence' || !shot || (shot.kind !== 'video' && !(card.timeline && shot.kind === 'image'))) continue
    const status = shot.status && shot.status !== 'success' ? shot.status : shot.src ? 'success' : 'draft'
    card.total += 1
    shotNumbers.set(edge.id, card.total)
    if (status === 'success') card.ready += 1
    if (status === 'error') card.failed += 1
    if (status === 'queued' || status === 'running') card.pending += 1
    if (card.shots.length >= 3) continue
    card.shots.push({ title: shot.title, status, media: shot.src ? shot : drafts.get(shot.id)?.media })
  }
  return { cards, drafts, shotNumbers }
}

export function productionCaption (card: ProductionPreview, zh: boolean) {
  if (card.kind === 'director') {
    const { objects, pose, keyframes, duration } = card.scene
    const count = keyframes?.length ?? 0
    const timing = `${Math.round(pose.fov)}° · ${Number((duration ?? DEFAULT_DIRECTOR_DURATION_SECONDS).toFixed(2))}s`
    return zh
      ? `${objects.length} 个物体 · ${count} 个关键帧 · ${timing}`
      : `${objects.length} object${objects.length === 1 ? '' : 's'} · ${count} keyframe${count === 1 ? '' : 's'} · ${timing}`
  }
  if (!card.total && card.timeline) return zh ? '双击打开剪辑，拖入图片或视频' : 'Double-click to edit with images or video'
  if (!card.total) return zh ? '将视频节点连到这里，或双击新建镜头' : 'Connect a video or double-click to add shots'
  const counts = [`${card.ready}/${card.total} ${zh ? '已就绪' : 'ready'}`]
  if (card.pending) counts.push(`${card.pending} ${zh ? '生成中' : 'pending'}`)
  if (card.failed) counts.push(`${card.failed} ${zh ? '失败' : 'failed'}`)
  return counts.join(' · ')
}

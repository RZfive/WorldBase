<script lang="ts">
import type { Renderer } from 'pixi.js'
import type {
  CanvasEdge,
  CanvasKind,
  CanvasNode,
  CanvasNodeStatus,
} from '../document'

export interface Camera {
  x: number
  y: number
  zoom: number
}

export interface Point {
  x: number
  y: number
}

interface MediaSize {
  width: number
  height: number
}

// The host can expand while Pixi initializes asynchronously. Check the
// actual drawing buffer against the current layout on the first frame too.
export function syncCanvasRendererSize (
  renderer: Pick<Renderer, 'canvas' | 'resolution' | 'resize'>,
  { width, height }: MediaSize,
  dpr: number,
): void {
  if (width < 1 || height < 1) return
  if (renderer.canvas.width !== Math.round(width * dpr) ||
      renderer.canvas.height !== Math.round(height * dpr) ||
      renderer.resolution !== dpr) {
    renderer.resize(width, height, dpr)
  }
}

export interface NodeRect extends MediaSize {
  x: number
  y: number
}

interface NodeEntryAppearance extends Point {
  scale: number
  alpha: number
}

export interface NodeAnchor {
  id: string
  left: number
  right: number
  x: number
  top: number
  bottom: number
}

export interface WorldRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface EdgeCurve {
  start: Point
  c1: Point
  c2: Point
  end: Point
}

export interface Padding {
  top: number
  right: number
  bottom: number
  left: number
}

export const GRID_WORLD = 28
export const NUDGE_STEP = GRID_WORLD
export const MIN_NODE_WIDTH = 96
export const MIN_NODE_HEIGHT = 64
export const FOCUS_PADDING = 140
export const MIN_LABEL_ZOOM = 0.62
export const NODE_ENTRY_DURATION = 210

const GRID_DOT_SPACING = 22
const FALLBACK_BASE_URL = 'https://creative-canvas.invalid/'
const TAU = Math.PI * 2

export function finite (value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function positiveZoom (value: unknown, fallback = 1): number {
  const candidate = finite(value, fallback)
  if (candidate > 0) return candidate
  return fallback > 0 && Number.isFinite(fallback) ? fallback : 1
}

export function clampNumber (value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function updateNodeEntries (
  entries: Map<string, number>,
  previousIds: readonly string[] | undefined,
  ids: readonly string[],
  time: number,
  reducedMotion: boolean,
): void {
  if (!previousIds || reducedMotion) {
    entries.clear()
    return
  }
  const previous = new Set(previousIds)
  const current = new Set(ids)
  for (const id of entries.keys()) if (!current.has(id)) entries.delete(id)
  for (const id of ids) if (!previous.has(id)) entries.set(id, time)
}

export function nodeEntryAppearance (rect: NodeRect, elapsed: number): NodeEntryAppearance {
  const remaining = (1 - clampNumber(elapsed / NODE_ENTRY_DURATION, 0, 1)) ** 3
  const scale = 1 - 0.06 * remaining
  return {
    x: rect.x + rect.width * (1 - scale) / 2,
    y: rect.y + rect.height * (1 - scale) / 2,
    scale,
    alpha: 1 - 0.7 * remaining,
  }
}

export function nodeRect (node: CanvasNode, media?: MediaSize): NodeRect {
  const width = Math.max(MIN_NODE_WIDTH, finite(node.width, MIN_NODE_WIDTH))
  const height = Math.max(MIN_NODE_HEIGHT, finite(node.height, MIN_NODE_HEIGHT))
  if ((node.kind === 'image' || node.kind === 'video') && media &&
    finite(media.width, 0) > 0 && finite(media.height, 0) > 0) {
    const scale = Math.min(width / media.width, height / media.height)
    return { x: finite(node.x, 0), y: finite(node.y, 0), width: media.width * scale, height: media.height * scale }
  }
  return {
    x: finite(node.x, 0),
    y: finite(node.y, 0),
    width,
    height,
  }
}

export function mediaNodeTitle (value: string): string {
  return shortLabel(value, 18)
}

function shortLabel (value: string, limit: number): string {
  const text = value.replace(/\s+/g, ' ').trim()
  const characters = Array.from(text)
  return characters.length > limit
    ? `${characters.slice(0, Math.max(1, limit - 1)).join('')}…`
    : text
}

export function fitCanvasText (value: string, maxWidth: number, measure: (text: string) => number, appendEllipsis = false): string {
  const text = value.replace(/\s+/g, ' ').trim()
  if (maxWidth <= 0 || (!text && !appendEllipsis)) return ''
  if (!appendEllipsis && measure(text) <= maxWidth) return text
  const ellipsis = '…'
  if (measure(ellipsis) > maxWidth) return ''
  const characters = Array.from(text)
  let low = 0
  let high = characters.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (measure(`${characters.slice(0, middle).join('')}${ellipsis}`) <= maxWidth) low = middle
    else high = middle - 1
  }
  return `${characters.slice(0, low).join('').trimEnd()}${ellipsis}`
}

export function wrapCanvasNote (value: string, maxWidth: number, maxLines: number, measure: (text: string) => number): string[] {
  if (maxWidth <= 0 || maxLines < 1) return []
  const paragraphs = value.trim().split(/\r?\n/)
  const lines: string[] = []
  for (const paragraph of paragraphs) {
    let line = ''
    for (const character of paragraph.replace(/\s+/g, ' ').trim()) {
      const next = line + character
      if (measure(next) <= maxWidth) {
        line = next
      } else {
        if (line.trim()) lines.push(line.trimEnd())
        if (lines.length >= maxLines || measure(character) > maxWidth) {
          const last = Math.max(0, lines.length - 1)
          lines[last] = fitCanvasText(lines[last] ?? '', maxWidth, measure, true)
          return lines
        }
        line = character === ' ' ? '' : character
      }
    }
    if (lines.length === maxLines) {
      const last = lines.length - 1
      lines[last] = fitCanvasText(lines[last], maxWidth, measure, true)
      return lines
    }
    lines.push(line.trimEnd())
  }
  return lines.every(line => !line) ? [] : lines
}

export function rectBounds (rect: NodeRect): WorldRect {
  return {
    left: rect.x,
    top: rect.y,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
  }
}

export function contentBounds (nodes: readonly CanvasNode[], getRect = nodeRect): WorldRect | null {
  if (!nodes.length) return null
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const node of nodes) {
    const bounds = rectBounds(getRect(node))
    left = Math.min(left, bounds.left)
    top = Math.min(top, bounds.top)
    right = Math.max(right, bounds.right)
    bottom = Math.max(bottom, bounds.bottom)
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null
  return { left, top, right, bottom }
}

export function worldToScreen (camera: Camera, x: number, y: number): Point {
  return {
    x: x * camera.zoom + camera.x,
    y: y * camera.zoom + camera.y,
  }
}

export function nodePlaybackScreenRect (camera: Camera, rect: NodeRect): { left: number; top: number; width: number; height: number } {
  const zoom = positiveZoom(camera.zoom)
  return {
    left: camera.x + rect.x * zoom,
    top: camera.y + rect.y * zoom,
    width: rect.width * zoom,
    height: rect.height * zoom,
  }
}

export function gridPatternForCamera (camera: Camera): { spacing: number; offset: Point } | null {
  const spacing = GRID_DOT_SPACING * camera.zoom
  if (spacing < 1 || !Number.isFinite(spacing)) return null
  return {
    spacing,
    offset: {
      x: camera.x % spacing - spacing / 2,
      y: camera.y % spacing - spacing / 2,
    },
  }
}

export function screenToWorld (camera: Camera, x: number, y: number): Point {
  const zoom = positiveZoom(camera.zoom)
  return {
    x: (x - camera.x) / zoom,
    y: (y - camera.y) / zoom,
  }
}

// Keep the click inside the new card, even when another card is close by.
export function nodePositionAt (point: Point, size: MediaSize, occupied: NodeRect[]): Point {
  const { width, height } = size
  const center = { x: point.x - width / 2, y: point.y - height / 2 }
  const offsets = [0, -.5, .5]
  const candidates = offsets.flatMap(dx => offsets.map(dy => ({
    x: center.x + dx * width, y: center.y + dy * height,
  })))
  const distance = (p: Point) => Math.hypot(p.x - center.x, p.y - center.y)
  return candidates.sort((a, b) => distance(a) - distance(b)).find(({ x, y }) => !occupied.some(rect =>
    rect.x < x + width + 20 && rect.x + rect.width + 20 > x &&
    rect.y < y + height + 20 && rect.y + rect.height + 20 > y)) ?? center
}

export function zoomCameraAt (
  camera: Camera,
  screenX: number,
  screenY: number,
  nextZoom: number,
): Camera {
  const zoom = positiveZoom(nextZoom, positiveZoom(camera.zoom))
  const currentZoom = positiveZoom(camera.zoom)
  const worldX = (screenX - camera.x) / currentZoom
  const worldY = (screenY - camera.y) / currentZoom
  return {
    x: screenX - worldX * zoom,
    y: screenY - worldY * zoom,
    zoom,
  }
}

export function wheelZoomFactor (deltaY: number, deltaMode: number, pinch: boolean, pageHeight: number): number {
  const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? pageHeight : 1)
  return Math.exp(clampNumber(-pixels * (pinch ? 0.008 : 0.0035), -1, 1))
}

export function visibleWorldRect (
  camera: Camera,
  width: number,
  height: number,
  padding = 0,
): WorldRect {
  const zoom = positiveZoom(camera.zoom)
  const inset = finite(padding, 0)
  return {
    left: (-inset - camera.x) / zoom,
    top: (-inset - camera.y) / zoom,
    right: (width + inset - camera.x) / zoom,
    bottom: (height + inset - camera.y) / zoom,
  }
}

export function rectsIntersect (a: WorldRect, b: WorldRect): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top
}

export function marqueeSelection (
  nodes: readonly CanvasNode[], bounds: WorldRect, initialIds: readonly string[], getRect = nodeRect,
): string[] {
  const ids = new Set(initialIds)
  for (const node of nodes) {
    if (rectsIntersect(rectBounds(getRect(node)), bounds)) ids.add(node.id)
  }
  return [...ids]
}

function rectContainsPoint (rect: NodeRect, x: number, y: number, paddingX = 0): boolean {
  return x >= rect.x - paddingX && x <= rect.x + rect.width + paddingX &&
    y >= rect.y && y <= rect.y + rect.height
}

export function hitTestNodes (
  nodes: readonly CanvasNode[],
  worldX: number,
  worldY: number,
  getRect = nodeRect,
): CanvasNode | null {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]
    if (!node) continue
    if (rectContainsPoint(getRect(node), worldX, worldY)) return node
  }
  return null
}

function normalizedPadding (padding: number | Padding, width: number, height: number): Padding {
  const input = typeof padding === 'number'
    ? { top: padding, right: padding, bottom: padding, left: padding }
    : padding
  const limitX = Math.max(0, width / 2 - 1)
  const limitY = Math.max(0, height / 2 - 1)
  return {
    top: clampNumber(finite(input.top, 0), 0, limitY),
    right: clampNumber(finite(input.right, 0), 0, limitX),
    bottom: clampNumber(finite(input.bottom, 0), 0, limitY),
    left: clampNumber(finite(input.left, 0), 0, limitX),
  }
}

export function cameraForBounds (
  bounds: WorldRect | null,
  width: number,
  height: number,
  padding: number | Padding = 56,
): Camera | null {
  if (!bounds || !(width > 0) || !(height > 0)) return null
  const pad = normalizedPadding(padding, width, height)
  const availableWidth = Math.max(1, width - pad.left - pad.right)
  const availableHeight = Math.max(1, height - pad.top - pad.bottom)
  const left = Math.min(bounds.left, bounds.right)
  const right = Math.max(bounds.left, bounds.right)
  const top = Math.min(bounds.top, bounds.bottom)
  const bottom = Math.max(bounds.top, bounds.bottom)
  const contentWidth = Math.max(1, right - left)
  const contentHeight = Math.max(1, bottom - top)
  const requestedZoom = Math.min(availableWidth / contentWidth, availableHeight / contentHeight)
  const zoom = positiveZoom(requestedZoom)
  const centerX = pad.left + availableWidth / 2
  const centerY = pad.top + availableHeight / 2
  return {
    x: centerX - ((left + right) / 2) * zoom,
    y: centerY - ((top + bottom) / 2) * zoom,
    zoom,
  }
}

export function focusCameraOnNode (
  node: CanvasNode,
  width: number,
  height: number,
  padding: number | Padding = FOCUS_PADDING,
): Camera | null {
  return cameraForBounds(rectBounds(nodeRect(node)), width, height, padding)
}

export function resetCamera (width: number, height: number): Camera {
  return { x: width / 2, y: height / 2, zoom: 1 }
}

export function edgeCurve (source: NodeRect, target: NodeRect): EdgeCurve {
  const sourceCenterX = source.x + source.width / 2
  const sourceCenterY = source.y + source.height / 2
  const targetCenterX = target.x + target.width / 2
  const targetCenterY = target.y + target.height / 2
  const rightGap = target.x - (source.x + source.width)
  const leftGap = source.x - (target.x + target.width)

  if (rightGap >= 0) {
    const bend = Math.max(28, Math.min(220, rightGap * 0.5))
    const start = { x: source.x + source.width, y: sourceCenterY }
    const end = { x: target.x, y: targetCenterY }
    return {
      start,
      c1: { x: start.x + bend, y: start.y },
      c2: { x: end.x - bend, y: end.y },
      end,
    }
  }

  if (leftGap >= 0) {
    const bend = Math.max(28, Math.min(220, leftGap * 0.5))
    const start = { x: source.x, y: sourceCenterY }
    const end = { x: target.x + target.width, y: targetCenterY }
    return {
      start,
      c1: { x: start.x - bend, y: start.y },
      c2: { x: end.x + bend, y: end.y },
      end,
    }
  }

  const downward = targetCenterY >= sourceCenterY
  const start = downward
    ? { x: sourceCenterX, y: source.y + source.height }
    : { x: sourceCenterX, y: source.y }
  const end = downward
    ? { x: targetCenterX, y: target.y }
    : { x: targetCenterX, y: target.y + target.height }
  const verticalGap = downward
    ? target.y - (source.y + source.height)
    : source.y - (target.y + target.height)
  const bend = Math.max(28, Math.min(220, Math.abs(verticalGap) * 0.55 + 10))
  const direction = downward ? 1 : -1
  return {
    start,
    c1: { x: start.x, y: start.y + bend * direction },
    c2: { x: end.x, y: end.y - bend * direction },
    end,
  }
}

export function bezierPoint (curve: EdgeCurve, t: number): Point {
  const clamped = clampNumber(t, 0, 1)
  const inverse = 1 - clamped
  const a = inverse * inverse * inverse
  const b = 3 * inverse * inverse * clamped
  const c = 3 * inverse * clamped * clamped
  const d = clamped * clamped * clamped
  return {
    x: a * curve.start.x + b * curve.c1.x + c * curve.c2.x + d * curve.end.x,
    y: a * curve.start.y + b * curve.c1.y + c * curve.c2.y + d * curve.end.y,
  }
}

export function hitTestCanvasEdges (
  edges: readonly CanvasEdge[],
  nodes: readonly CanvasNode[],
  x: number,
  y: number,
  tolerance: number,
  getRect = nodeRect,
): CanvasEdge | null {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const limit = Math.max(0, tolerance) ** 2
  for (let index = edges.length - 1; index >= 0; index -= 1) {
    const edge = edges[index]
    const source = edge ? byId.get(edge.from) : undefined
    const target = edge ? byId.get(edge.to) : undefined
    if (!edge || !source || !target) continue
    const curve = edgeCurve(getRect(source), getRect(target))
    let previous = curve.start
    for (let sample = 1; sample <= 40; sample += 1) {
      const next = bezierPoint(curve, sample / 40)
      const dx = next.x - previous.x
      const dy = next.y - previous.y
      const lengthSquared = dx * dx + dy * dy
      const projection = lengthSquared > 0 ? clampNumber(((x - previous.x) * dx + (y - previous.y) * dy) / lengthSquared, 0, 1) : 0
      const nearX = previous.x + dx * projection
      const nearY = previous.y + dy * projection
      if ((x - nearX) ** 2 + (y - nearY) ** 2 <= limit) return edge
      previous = next
    }
  }
  return null
}

export function bezierBounds (curve: EdgeCurve): WorldRect {
  const xs = [curve.start.x, curve.c1.x, curve.c2.x, curve.end.x]
  const ys = [curve.start.y, curve.c1.y, curve.c2.y, curve.end.y]
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  }
}

export function safeImageUrl (src: string | null | undefined, baseHref?: string): string | null {
  if (!src) return null
  const trimmed = src.trim()
  if (!trimmed) return null
  if (/^data:/i.test(trimmed)) {
    return /^data:image\/(?:png|jpe?g|webp|gif|avif)(?:[;,]|$)/i.test(trimmed) ? trimmed : null
  }
  const base = baseHref ?? (typeof window !== 'undefined'
    ? window.location.href
    : FALLBACK_BASE_URL)
  try {
    const url = new URL(trimmed, base)
    const protocol = url.protocol.toLowerCase()
    if (
      protocol === 'http:' ||
      protocol === 'https:' ||
      protocol === 'file:' ||
      protocol === 'app:' ||
      protocol === 'studio-img:' ||
      protocol === 'creative-video:' ||
      protocol === 'blob:'
    ) {
      return url.href
    }
    return null
  } catch {
    return null
  }
}

export function imageSourceForNode (node: CanvasNode, fullResolution = false): string | null {
  const src = node.src
  if (!src) return null
  const mime = (node.mime ?? '').toLowerCase()
  if (node.kind === 'image') {
    if (mime.startsWith('video/') || mime.startsWith('audio/')) return null
    const variant = fullResolution
      ? src.replace(/\/thumb(?=$|[?#])/, '/full')
      : src.replace(/\/full(?=$|[?#])/, '/thumb')
    return safeImageUrl(variant)
  }
  if (node.kind === 'video') {
    if (mime.startsWith('image/')) return safeImageUrl(src)
    if (mime.startsWith('video/') || mime.startsWith('audio/')) return null
    if (/^data:image\//i.test(src)) return safeImageUrl(src)
    if (/\.(?:png|jpe?g|webp|gif|avif)(?:[?#].*)?$/i.test(src)) return safeImageUrl(src)
  }
  return null
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Application, Container, Graphics, Sprite, Text, Texture } from 'pixi.js'
import { GripVertical, Hand, Keyboard, Minus, MousePointer2, Plus, Scan, X } from '@lucide/vue'
import { useCanvasHost } from '../host-ui'
import { productionCaption, productionPreviews } from '../production-preview'
import type { DraftPreview, ProductionPreview } from '../production-preview'
import type { XYZ } from '../director-scene'

const props = defineProps<{
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  selectedId: string | null
  selectedIds: string[]
  nodeMenuOpen?: boolean
  dragToEditor?: (event: PointerEvent | null, drop?: boolean) => boolean
}>()

const emit = defineEmits<{
  (event: 'select', id: string | null): void
  (event: 'move', id: string, x: number, y: number): void
  (event: 'select-many', ids: string[], primary?: string): void
  (event: 'move-many', positions: Array<{ id: string; x: number; y: number }>): void
  (event: 'group', ungroup: boolean): void
  (event: 'node-click', id: string): void
  (event: 'video-playback-error', id: string): void
  (event: 'remove-edge', id: string): void
  (event: 'focus-agent'): void
  (event: 'remove-selection'): void
  (event: 'undo'): void
  (event: 'redo'): void
  (event: 'open', id: string): void
  (event: 'connect', from: string, to: string): void
  (event: 'next-node', id: string | null, world: Point, screen: Point): void
  (event: 'anchor', value: NodeAnchor | null): void
}>()

const { locale } = useI18n()
const { ui: { UiButton } } = useCanvasHost()
const isZh = computed(() => locale.value.startsWith('zh'))
const production = computed(() => productionPreviews(props.nodes, props.edges))
const shortcutRows = computed(() => [
  { label: isZh.value ? '原地新建节点' : 'Add node here', keys: isZh.value ? '单击空白处' : 'Click blank space' },
  { label: isZh.value ? '打开选中节点' : 'Open selected node', keys: 'Enter' },
  { label: isZh.value ? '选择 / 平移' : 'Select / Pan', keys: 'V / H' },
  { label: isZh.value ? '临时平移' : 'Temporary pan', keys: isZh.value ? '空格' : 'Space' },
  { label: isZh.value ? '聚焦创作助手' : 'Focus creative assistant', keys: 'A' },
  { label: isZh.value ? '缩放 / 适应画布' : 'Zoom / Fit', keys: '+ / - / 0' },
  { label: isZh.value ? '恢复 100%' : 'Actual size', keys: '1' },
  { label: isZh.value ? '定位选中节点' : 'Focus selection', keys: 'F' },
  { label: isZh.value ? '编组 / 解组' : 'Group / Ungroup', keys: '⌘/Ctrl + G / ⇧G' },
  { label: isZh.value ? '删除选中的节点或连线' : 'Delete selected node or connection', keys: 'Delete' },
  { label: isZh.value ? '撤销 / 前进' : 'Undo / Redo', keys: '⌘/Ctrl + Z / ⇧Z' },
  { label: isZh.value ? '查看快捷键' : 'Show shortcuts', keys: '?' },
])
const relationNames: Record<string, string> = {
  reference: '参考', 'first-frame': '首帧', 'last-frame': '尾帧', 'image-reference': '参考图', style: '风格',
  continuation: '续接', sequence: '分镜', staging: '导演布景', render: '剪辑成片', 'camera-capture': '导演导出', 'motion-reference': '运镜参考', variant: '变体', narration: '配音'
}
function relationLabel (edge: CanvasEdge) {
  const shot = edge.role === 'sequence' && production.value.shotNumbers.get(edge.id)
  const target = shot && production.value.cards.get(edge.to)
  if (target && target.kind === 'sequence' && target.timeline) return (isZh.value ? '剪辑 ' : 'Clip ') + String(shot).padStart(2, '0')
  if (shot) return (isZh.value ? '分镜 ' : 'Shot ') + String(shot).padStart(2, '0')
  return (isZh.value && relationNames[edge.role]) || edge.role.replace(/[-_]+/g, ' ')
}

function openHint ({ kind, timeline }: CanvasNode) {
  if (timeline) return isZh.value ? '双击打开剪辑' : 'Double-click to edit'
  if (kind === 'director') return isZh.value ? '双击布景' : 'Double-click to stage'
  if (kind === 'sequence') return isZh.value ? '双击管理分镜' : 'Double-click to edit'
  return ''
}

interface Palette {
  canvas: string
  surface: string
  field: string
  outline: string
  ink: string
  muted: string
  primary: string
  edge: string
  accent: string
}

interface ThumbEntry {
  image: HTMLImageElement
  bytes: number
  state: 'loading' | 'ready' | 'error'
  lastUsed: number
  timer: number
}

interface PointerSession {
  pointerId: number
  button: number
  mode: 'node' | 'group' | 'edge' | 'pan' | 'marquee'
  nodeId: string | null
  movingIds: string[]
  initialSelection: string[]
  shift: boolean
  startX: number
  startY: number
  moved: boolean
  spacePan: boolean
  quickCreate?: boolean
  startCameraX: number
  startCameraY: number
}

const FONT_STACK = 'system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
const FIT_INSETS: Padding = { top: 94, right: 56, bottom: 104, left: 56 }
const FOCUS_INSETS: Padding = { top: 88, right: 120, bottom: 168, left: 120 }
const CULL_PADDING = 180
const DRAG_THRESHOLD = 3
const MAX_THUMB_LOADS = 4
const THUMB_CACHE_LIMIT = 96
const THUMB_CACHE_TARGET = 80
// A few full-resolution originals can dwarf dozens of gallery thumbnails.
// Estimate decoded RGBA + URL storage, keeping visible images pinned.
const THUMB_BYTES_LIMIT = 64 * 1024 * 1024
const THUMB_BYTES_TARGET = 48 * 1024 * 1024
const THUMB_TIMEOUT = 20_000
const MAX_RENDER_DPR = 3

const FALLBACK_PALETTE: Palette = {
  canvas: '#111214',
  surface: '#191a1e',
  field: '#24262b',
  outline: '#313339',
  ink: '#f1f2f4',
  muted: '#a0a4ae',
  primary: '#5262b3',
  edge: '#626570',
  accent: '#a1adeb',
}

const STATUS_META: Record<CanvasNodeStatus, { label: string; zh: string; color: string }> = {
  queued: { label: 'QUEUED', zh: '排队中', get color () { return paletteIsDark ? '#93a3b6' : '#596575' } },
  running: { label: 'RUNNING', zh: '生成中', get color () { return paletteIsDark ? '#d9a04f' : '#975507' } },
  success: { label: 'DONE', zh: '就绪', get color () { return palette.accent } },
  error: { label: 'ERROR', zh: '失败', get color () { return paletteIsDark ? '#f48989' : '#bc343e' } },
}

function statusText (status: CanvasNodeStatus) {
  return isZh.value ? STATUS_META[status].zh : STATUS_META[status].label
}

const hostRef = ref<HTMLElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const pixiHostRef = ref<HTMLElement | null>(null)
const playback = ref<HTMLVideoElement>()
const autoplay = ref(true)
const playingVideoId = ref<string | null>(null)
const videoPlaybackStyle = ref({ left: '0px', top: '0px', width: '0px', height: '0px' })
const zoomLabel = ref('100%')
const canvasTool = ref<'select' | 'pan'>('select')
const shortcutsOpen = ref(false)
const ports = ref<Array<{ id: string; x: number; y: number; side: 'in' | 'out' }>>([])
const edgeDeletePosition = ref<Point | null>(null)
const wire = ref<{ start: Point; end: Point } | null>(null)
const marquee = ref<{ left: number; top: number; width: number; height: number } | null>(null)
const groupFrames = ref<Array<{ id: string; left: number; top: number; width: number; height: number; selected: boolean }>>([])
let groupHitBoxes: Array<{ id: string; box: WorldRect; members: string[] }> = []
let portPointer: { id: number; node: string; side: 'in' | 'out'; start: Point; down: Point } | null = null
let anchorKey = ''

let context2d: CanvasRenderingContext2D | null = null
let palette: Palette = { ...FALLBACK_PALETTE }
let paletteIsDark = true
let viewport = { width: 0, height: 0 }
let renderDpr = 1
let camera: Camera = { x: 0, y: 0, zoom: 1 }
let gridCamera: Camera | null = null
let rafId = 0
let mounted = false
let hasFitProject = false
let initialReset = false
let hoverId: string | null = null
let spaceHeld = false
let dragPreview: { ids: Set<string>; dx: number; dy: number } | null = null
let selectedOnFrame = new Set<string>()
let selectedEdgeId: string | null = null
let pointer: PointerSession | null = null
let frameSequence = 0
let resizeObserver: ResizeObserver | null = null
let dprQuery: MediaQueryList | null = null
let themeObserver: MutationObserver | null = null
let colorSchemeQuery: MediaQueryList | null = null
let reducedMotionQuery: MediaQueryList | null = null
const nodeEntries = new Map<string, number>()

interface VisibleNode {
  node: CanvasNode
  rect: NodeRect
  entry?: NodeEntryAppearance
}

type PreviewCard = ProductionPreview | DraftPreview

interface PixiNodeView {
  root: Container
  card: Graphics
  thumb: Sprite
  icon: Graphics
  title: Text
  meta: Text
  status: Text
  preview?: {
    card: PreviewCard
    images: Array<HTMLImageElement | undefined>
    key: string
    texture: Texture
  }
  noteLayout?: { text: string; width: number; height: number; lines: string }
}

interface PixiEdgeView {
  root: Container
  line: Graphics
  label: Text
}

let pixiApp: Application | null = null
let pixiWorld: Container | null = null
let pixiEdgeLayer: Container | null = null
let pixiNodeLayer: Container | null = null
let pixiSelection: Graphics | null = null
let pixiActive = false
let pixiStarting = false
let pixiFailed = false
const pixiNodeViews = new Map<string, PixiNodeView>()
const pixiEdgeViews = new Map<string, PixiEdgeView>()
const pixiTextures = new Map<string, Texture>()

const thumbs = new Map<string, ThumbEntry>()
const loadingThumbs = new Set<string>()
let thumbBytes = 0
const mediaSources = computed(() => {
  const sources = new Map<string, { url: string; video: boolean }>()
  for (const node of props.nodes) {
    const image = imageSourceForNode(node)
    if (image) sources.set(node.id, { url: image, video: false })
    else if (node.kind === 'video') {
      const video = safeImageUrl(node.src)
      if (video) sources.set(node.id, { url: video, video: true })
    }
  }
  return sources
})
// Size hints must outlive thumbnail eviction to keep offscreen nodes in place,
// but never retain an old data URL after its last node changes or disappears.
const mediaSizes = computed<Map<string, MediaSize | undefined>>(previous => {
  const sizes = new Map<string, MediaSize | undefined>()
  for (const { url } of mediaSources.value.values()) sizes.set(url, previous?.get(url))
  return sizes
})

function measureSource (url: string, width: number, height: number) {
  const sizes = mediaSizes.value
  if (sizes.has(url) && !sizes.get(url)) sizes.set(url, { width, height })
}

const playingVideoNode = computed(() => props.nodes.find(node => (
  node.id === playingVideoId.value && node.kind === 'video' && Boolean(safeImageUrl(node.src))
)) ?? null)
const videoPosters = new Map<string, { src: string | null; seen: number }>()
let stopPoster: (() => void) | null = null

function parseRgb (color: string): [number, number, number] | null {
  const value = color.trim()
  const short = /^#([0-9a-f]{3})$/i.exec(value)
  if (short?.[1]) {
    const digits = short[1]
    return [
      Number.parseInt(digits[0] + digits[0], 16),
      Number.parseInt(digits[1] + digits[1], 16),
      Number.parseInt(digits[2] + digits[2], 16),
    ]
  }
  const long = /^#([0-9a-f]{6})$/i.exec(value)
  if (long?.[1]) {
    const digits = long[1]
    return [
      Number.parseInt(digits.slice(0, 2), 16),
      Number.parseInt(digits.slice(2, 4), 16),
      Number.parseInt(digits.slice(4, 6), 16),
    ]
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(value)
  if (rgb) {
    return [
      Number.parseFloat(rgb[1] ?? '0'),
      Number.parseFloat(rgb[2] ?? '0'),
      Number.parseFloat(rgb[3] ?? '0'),
    ]
  }
  return null
}

function toRgba (color: string, alpha: number): string {
  const rgb = parseRgb(color)
  if (!rgb) return `rgba(160, 172, 190, ${alpha})`
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`
}

function readPalette (): void {
  const host = hostRef.value ?? document.documentElement
  if (!host) return
  const styles = window.getComputedStyle(host)
  const read = (names: string[], fallback: string): string => {
    for (const name of names) {
      const value = styles.getPropertyValue(name).trim()
      if (value) return value
    }
    return fallback
  }
  palette = {
    canvas: read(['--cc-canvas', '--ui-canvas'], FALLBACK_PALETTE.canvas),
    surface: read(['--cc-surface', '--ui-surface'], FALLBACK_PALETTE.surface),
    field: read(['--cc-field', '--ui-field'], FALLBACK_PALETTE.field),
    outline: read(['--cc-outline', '--ui-outline'], FALLBACK_PALETTE.outline),
    ink: read(['--cc-ink', '--ui-ink'], FALLBACK_PALETTE.ink),
    muted: read(['--cc-muted', '--ui-muted'], FALLBACK_PALETTE.muted),
    primary: read(['--ui-primary'], FALLBACK_PALETTE.primary),
    edge: read(['--cc-edge', '--ui-edge'], FALLBACK_PALETTE.edge),
    accent: read(['--ui-accent-ink'], FALLBACK_PALETTE.accent),
  }
  const rgb = parseRgb(palette.canvas)
  const luminance = rgb
    ? (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255
    : 0
  paletteIsDark = luminance < 0.5
}

function updateZoomLabel (): void {
  const percent = camera.zoom * 100
  const next = Number.isFinite(percent) ? `${Math.round(percent)}%` : `${camera.zoom.toExponential(2)}×`
  if (zoomLabel.value !== next) zoomLabel.value = next
}

function updateGrid (): void {
  const host = hostRef.value
  if (!host || gridCamera === camera) return
  gridCamera = camera
  const pattern = gridPatternForCamera(camera)
  host.style.backgroundImage = pattern ? '' : 'none'
  if (!pattern) return
  host.style.setProperty('--cc-grid-spacing', `${pattern.spacing}px`)
  host.style.backgroundPosition = `${pattern.offset.x}px ${pattern.offset.y}px`
}

function schedule (): void {
  if (!mounted || rafId) return
  rafId = window.requestAnimationFrame(renderFrame)
}

function setCamera (next: Camera): void {
  const x = finite(next.x, camera.x)
  const y = finite(next.y, camera.y)
  const zoom = positiveZoom(next.zoom, positiveZoom(camera.zoom))
  if (x === camera.x && y === camera.y && zoom === camera.zoom) return
  camera = { x, y, zoom }
  updateZoomLabel()
  schedule()
}

function zoomAtCenter (factor: number): void {
  if (viewport.width < 1 || viewport.height < 1) return
  setCamera(zoomCameraAt(
    camera,
    viewport.width / 2,
    viewport.height / 2,
    camera.zoom * factor,
  ))
}

function fitInternal (): void {
  if (viewport.width < 2 || viewport.height < 2) return
  const bounds = contentBounds(props.nodes, mediaNodeRect)
  if (!bounds) {
    camera = resetCamera(viewport.width, viewport.height)
    initialReset = true
    updateZoomLabel()
    schedule()
    return
  }
  const next = cameraForBounds(bounds, viewport.width, viewport.height, FIT_INSETS)
  if (next) camera = next
  hasFitProject = true
  updateZoomLabel()
  schedule()
}

function fit (): void {
  syncSize(false)
  fitInternal()
}

function frameNodes (ids: string[], bottomInset: number): void {
  syncSize(false)
  const wanted = new Set(ids)
  const bounds = contentBounds(props.nodes.filter(node => wanted.has(node.id)), mediaNodeRect)
  const next = cameraForBounds(bounds, viewport.width, viewport.height, {
    ...FIT_INSETS, bottom: Math.min(viewport.height * 0.45, Math.max(FIT_INSETS.bottom, bottomInset)),
  })
  if (next) setCamera(next)
}

function focusNode (id: string, panels?: { left?: number; right?: number }): void {
  const node = props.nodes.find(item => item.id === id)
  if (!node) return
  syncSize(false)
  if (viewport.width < 2 || viewport.height < 2) return
  const next = cameraForBounds(
    rectBounds(mediaNodeRect(node)),
    viewport.width,
    viewport.height,
    {
      ...FOCUS_INSETS,
      left: Math.max(FOCUS_INSETS.left, panels?.left ?? 0),
      right: Math.max(FOCUS_INSETS.right, panels?.right ?? 0),
    },
  )
  if (next) camera = next
  hasFitProject = true
  updateZoomLabel()
  schedule()
}

function positionForNewNode (point: Point, size: MediaSize) {
  // A deliberate placement on an empty canvas should not trigger first-load auto-fit.
  hasFitProject = true
  return nodePositionAt(point, size, props.nodes.map(mediaNodeRect))
}

function center (): { x: number; y: number } {
  return screenToWorld(camera, viewport.width / 2, viewport.height / 2)
}

function ensureInitialView (): void {
  if (viewport.width < 2 || viewport.height < 2) return
  if (!props.nodes.length) {
    if (!initialReset) {
      camera = resetCamera(viewport.width, viewport.height)
      initialReset = true
      updateZoomLabel()
      schedule()
    }
    return
  }
  if (!hasFitProject) {
    hasFitProject = true
    fitInternal()
  }
}

function syncSize (render = true): boolean {
  const host = hostRef.value
  const canvas = canvasRef.value
  if (!host || !canvas) return false
  const rect = host.getBoundingClientRect()
  const width = Math.max(0, rect.width)
  const height = Math.max(0, rect.height)
  // v-show temporarily hides the canvas during editing. Keep the last visible
  // size so restoring it preserves the same world point under the center.
  if (width < 2 || height < 2) return false
  const nextDpr = Math.min(MAX_RENDER_DPR, Math.max(1, window.devicePixelRatio || 1))
  const backingWidth = Math.max(1, Math.round(width * nextDpr))
  const backingHeight = Math.max(1, Math.round(height * nextDpr))
  const changed = Math.abs(width - viewport.width) > 0.25 ||
    Math.abs(height - viewport.height) > 0.25 ||
    Math.abs(nextDpr - renderDpr) > 0.001 ||
    canvas.width !== backingWidth ||
    canvas.height !== backingHeight
  if (!changed) return false
  if (viewport.width >= 2 && viewport.height >= 2) {
    camera = { ...camera, x: camera.x + (width - viewport.width) / 2, y: camera.y + (height - viewport.height) / 2 }
  }
  viewport = { width, height }
  renderDpr = nextDpr
  canvas.width = backingWidth
  canvas.height = backingHeight
  ensureInitialView()
  if (render) schedule()
  return true
}

function roundRectPath (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const safeRadius = Math.max(0, Math.min(radius, width / 2, height / 2))
  context.beginPath()
  context.roundRect(x, y, width, height, safeRadius)
}

function setFont (context: CanvasRenderingContext2D, weight: number, size: number): void {
  context.font = `${weight} ${size}px ${FONT_STACK}`
}

function truncateText (
  context: CanvasRenderingContext2D,
  value: string,
  maxWidth: number,
): string {
  return fitCanvasText(value, maxWidth, text => canvasTextWidth(context, text))
}

function canvasTextWidth (context: CanvasRenderingContext2D, text: string): number {
  const metrics = context.measureText(text)
  return Math.max(metrics.width, metrics.actualBoundingBoxRight)
}

function mediaNodeRect (node: CanvasNode): NodeRect {
  const source = mediaSources.value.get(node.id)
  return nodeRect(node, source ? mediaSizes.value.get(source.url) : undefined)
}

function effectiveRect (node: CanvasNode): NodeRect {
  const rect = mediaNodeRect(node)
  if (dragPreview?.ids.has(node.id)) {
    return {
      x: rect.x + dragPreview.dx,
      y: rect.y + dragPreview.dy,
      width: rect.width,
      height: rect.height,
    }
  }
  return rect
}

function updateVideoPlaybackPosition (): void {
  const host = hostRef.value
  const node = playingVideoNode.value
  if (!host || !node) {
    if (playingVideoId.value) playingVideoId.value = null
    return
  }
  const rect = effectiveRect(node)
  const screenRect = nodePlaybackScreenRect(camera, rect)
  videoPlaybackStyle.value = {
    left: `${screenRect.left}px`,
    top: `${screenRect.top}px`,
    width: `${screenRect.width}px`,
    height: `${screenRect.height}px`,
  }
}

function playVideo (id: string, start = true): void {
  const node = props.nodes.find(item => item.id === id)
  if (node?.kind !== 'video' || !safeImageUrl(node.src)) return
  autoplay.value = start
  playingVideoId.value = id
  updateVideoPlaybackPosition()
  schedule()
}

// Reviewing an unplayed clip opens the very same canvas player, paused at frame zero.
async function pausedFrame (id: string) {
  if (playingVideoId.value !== id) {
    playVideo(id, false)
    await nextTick()
  }
  const player = playback.value
  if (playingVideoId.value !== id || !player) return
  player.pause()
  if (player.seeking || player.readyState < 2) {
    await new Promise<void>(resolve => {
      const events = ['loadeddata', 'seeked', 'error', 'emptied']
      const finish = () => {
        clearTimeout(timer)
        for (const event of events) player.removeEventListener(event, finish)
        resolve()
      }
      const timer = window.setTimeout(finish, 5000)
      for (const event of events) player.addEventListener(event, finish)
    })
  }
  if (playback.value === player && player.paused && !player.seeking && player.readyState >= 2) return player
}

function stopVideoPlayback (): void {
  playingVideoId.value = null
}

function marqueeIds (first: Point, last: Point, session: PointerSession): string[] {
  const start = screenToWorld(camera, first.x, first.y)
  const end = screenToWorld(camera, last.x, last.y)
  return marqueeSelection(props.nodes, {
    left: Math.min(start.x, end.x), top: Math.min(start.y, end.y),
    right: Math.max(start.x, end.x), bottom: Math.max(start.y, end.y),
  }, session.shift ? session.initialSelection : [], mediaNodeRect)
}

function nodeIsSelected (id: string): boolean {
  return selectedOnFrame.has(id) || Boolean(dragPreview?.ids.has(id))
}

function nodeEntry (id: string, rect: NodeRect, time: number): NodeEntryAppearance | undefined {
  const started = nodeEntries.get(id)
  return started === undefined ? undefined : nodeEntryAppearance(rect, time - started)
}

function outlineRadius (node: CanvasNode, outline: NodeRect): number {
  const media = (node.kind === 'image' || node.kind === 'video') && node.src
  const radius = media ? 3 / camera.zoom : (node.kind === 'director' || node.kind === 'sequence' ? 14 : 9) + 2 / camera.zoom
  return Math.min(radius, outline.width / 2, outline.height / 2)
}

function outlineRect (rect: NodeRect, entry?: NodeEntryAppearance): NodeRect {
  const inset = 2 / camera.zoom
  const scale = entry?.scale ?? 1
  return {
    x: (entry?.x ?? rect.x) - inset,
    y: (entry?.y ?? rect.y) - inset,
    width: rect.width * scale + inset * 2,
    height: rect.height * scale + inset * 2,
  }
}

function addArrowhead (
  path: Path2D,
  curve: EdgeCurve,
  size: number,
): void {
  let dx = curve.end.x - curve.c2.x
  let dy = curve.end.y - curve.c2.y
  if (dx === 0 && dy === 0) {
    dx = curve.end.x - curve.start.x
    dy = curve.end.y - curve.start.y
  }
  const length = Math.hypot(dx, dy) || 1
  const ux = dx / length
  const uy = dy / length
  const baseX = curve.end.x - ux * size
  const baseY = curve.end.y - uy * size
  const px = -uy * size * 0.48
  const py = ux * size * 0.48
  path.moveTo(curve.end.x, curve.end.y)
  path.lineTo(baseX + px, baseY + py)
  path.lineTo(baseX - px, baseY - py)
  path.closePath()
}

function drawEdgeLabel (
  context: CanvasRenderingContext2D,
  curve: EdgeCurve,
  edge: CanvasEdge,
  active: boolean,
  dimmed: boolean,
): void {
  const label = relationLabel(edge).trim()
  if (!label) return
  const chord = Math.hypot(curve.end.x - curve.start.x, curve.end.y - curve.start.y) * camera.zoom
  if (chord < 36) return
  setFont(context, 600, 8.5)
  const text = truncateText(context, label, 150)
  if (!text) return
  const middle = bezierPoint(curve, 0.5)
  context.save()
  if (edge.role === 'sequence') {
    const width = canvasTextWidth(context, text) + 10
    roundRectPath(context, middle.x - width / 2, middle.y - 8, width, 16, 5)
    context.fillStyle = palette.surface
    context.fill()
  }
  context.globalAlpha = dimmed ? 0.45 : 1
  context.textAlign = 'center'
  context.fillStyle = active ? palette.accent : palette.muted
  context.fillText(text, middle.x, edge.role === 'sequence' ? middle.y : middle.y - 9 / camera.zoom)
  context.restore()
}

function drawEdges (
  context: CanvasRenderingContext2D,
  nodeMap: Map<string, CanvasNode>,
  rects: Map<string, NodeRect>,
  cullRect: WorldRect,
): void {
  const selected = props.selectedId
  const zoom = camera.zoom
  const solid = new Path2D()
  const dashed = new Path2D()
  const solidActive = new Path2D()
  const dashedActive = new Path2D()
  const solidArrows = new Path2D()
  const dashedArrows = new Path2D()
  const solidActiveArrows = new Path2D()
  const dashedActiveArrows = new Path2D()
  const labels: Array<{ curve: EdgeCurve; edge: CanvasEdge; active: boolean; dimmed: boolean }> = []

  for (const edge of props.edges) {
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) continue
    const source = rects.get(edge.from)
    const target = rects.get(edge.to)
    if (!source || !target) continue
    const curve = edgeCurve(source, target)
    if (!rectsIntersect(bezierBounds(curve), cullRect)) continue
    const active = selectedEdgeId === edge.id || (selected !== null && (edge.from === selected || edge.to === selected))
    const dimmed = (selected !== null || selectedEdgeId !== null) && !active
    const isDashed = edge.role.toLowerCase().includes('continu')
    const path = active
      ? (isDashed ? dashedActive : solidActive)
      : (isDashed ? dashed : solid)
    path.moveTo(curve.start.x, curve.start.y)
    path.bezierCurveTo(
      curve.c1.x,
      curve.c1.y,
      curve.c2.x,
      curve.c2.y,
      curve.end.x,
      curve.end.y,
    )
    const arrows = active
      ? (isDashed ? dashedActiveArrows : solidActiveArrows)
      : (isDashed ? dashedArrows : solidArrows)
    addArrowhead(arrows, curve, 9 / zoom)
    if (zoom >= MIN_LABEL_ZOOM && edge.role.trim()) {
      labels.push({ curve, edge, active, dimmed })
    }
  }

  context.lineCap = 'round'
  context.lineJoin = 'round'
  context.lineWidth = 1.1 / zoom
  context.strokeStyle = palette.edge
  context.globalAlpha = selected || selectedEdgeId ? 0.38 : 0.82
  context.stroke(solid)
  context.setLineDash([5 / zoom, 4 / zoom])
  context.stroke(dashed)
  context.setLineDash([])
  context.fillStyle = palette.edge
  context.fill(solidArrows)
  context.fill(dashedArrows)
  context.globalAlpha = 1
  context.strokeStyle = palette.accent
  context.lineWidth = 1.5 / zoom
  context.stroke(solidActive)
  context.setLineDash([5 / zoom, 4 / zoom])
  context.stroke(dashedActive)
  context.setLineDash([])
  context.fillStyle = palette.accent
  context.fill(solidActiveArrows)
  context.fill(dashedActiveArrows)

  for (const label of labels) {
    drawEdgeLabel(context, label.curve, label.edge, label.active, label.dimmed)
  }
}

function drawKindIcon (
  context: CanvasRenderingContext2D,
  kind: CanvasKind,
  x: number,
  y: number,
  size: number,
  color: string,
  zoom: number,
): void {
  context.save()
  context.translate(x, y)
  context.scale(size / 16, size / 16)
  context.strokeStyle = color
  context.fillStyle = color
  context.lineWidth = 1.35 / zoom
  context.lineCap = 'round'
  context.lineJoin = 'round'
  if (kind === 'note') {
    context.beginPath()
    context.roundRect(1.5, 2.5, 13, 11, 2)
    context.stroke()
    context.beginPath()
    context.moveTo(4.5, 6)
    context.lineTo(11.5, 6)
    context.moveTo(4.5, 9)
    context.lineTo(9.5, 9)
    context.stroke()
  } else if (kind === 'image') {
    context.beginPath()
    context.roundRect(1.5, 2.5, 13, 11, 2)
    context.stroke()
    context.beginPath()
    context.arc(5.6, 5.8, 1.2, 0, TAU)
    context.fill()
    context.beginPath()
    context.moveTo(2.2, 12)
    context.lineTo(6.4, 8.2)
    context.lineTo(9, 10.6)
    context.lineTo(11.2, 8.6)
    context.lineTo(13.8, 11.2)
    context.stroke()
  } else if (kind === 'video') {
    context.beginPath()
    context.roundRect(1.5, 3, 13, 10, 2)
    context.stroke()
    context.beginPath()
    context.moveTo(6.8, 5.8)
    context.lineTo(10.6, 8)
    context.lineTo(6.8, 10.2)
    context.closePath()
    context.fill()
  } else if (kind === 'director') {
    context.beginPath()
    context.moveTo(2, 5)
    context.lineTo(2, 2)
    context.lineTo(5, 2)
    context.moveTo(11, 2)
    context.lineTo(14, 2)
    context.lineTo(14, 5)
    context.moveTo(14, 11)
    context.lineTo(14, 14)
    context.lineTo(11, 14)
    context.moveTo(5, 14)
    context.lineTo(2, 14)
    context.lineTo(2, 11)
    context.stroke()
    context.beginPath()
    context.arc(8, 8, 2.6, 0, TAU)
    context.stroke()
    context.beginPath()
    context.moveTo(8, 4.5)
    context.lineTo(8, 5.6)
    context.moveTo(8, 10.4)
    context.lineTo(8, 11.5)
    context.moveTo(4.5, 8)
    context.lineTo(5.6, 8)
    context.moveTo(10.4, 8)
    context.lineTo(11.5, 8)
    context.stroke()
  } else {
    context.beginPath()
    context.roundRect(1.5, 2.5, 9, 7, 1.5)
    context.stroke()
    context.beginPath()
    context.roundRect(4.5, 6, 10, 7, 1.5)
    context.stroke()
    context.beginPath()
    context.moveTo(7.3, 9)
    context.lineTo(11.5, 9)
    context.stroke()
  }
  context.restore()
}

function drawStatusChip (
  context: CanvasRenderingContext2D,
  status: { label: string; color: string },
  x: number,
  y: number,
  width: number,
  error: boolean,
): void {
  roundRectPath(context, x, y, width, 17, 5.5)
  context.fillStyle = status.color
  const alpha = context.globalAlpha
  context.globalAlpha = alpha * 0.16
  context.fill()
  context.globalAlpha = alpha
  context.beginPath()
  context.arc(x + 7.5, y + 8.5, 2.1, 0, TAU)
  context.fillStyle = status.color
  context.fill()
  setFont(context, 600, 8)
  context.fillStyle = error ? status.color : palette.muted
  context.fillText(status.label, x + 12.5, y + 9)
}

function drawPlayGlyph (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const radius = playGlyphRadius(width, height)
  const centerX = x + width / 2
  const centerY = y + height / 2
  context.beginPath()
  context.arc(centerX, centerY, radius, 0, TAU)
  context.fillStyle = 'rgba(7, 11, 16, 0.6)'
  context.fill()
  context.strokeStyle = 'rgba(255, 255, 255, 0.26)'
  context.lineWidth = Math.max(0.6, width * 0.003)
  context.stroke()
  context.beginPath()
  context.moveTo(centerX - radius * 0.28, centerY - radius * 0.42)
  context.lineTo(centerX + radius * 0.5, centerY)
  context.lineTo(centerX - radius * 0.28, centerY + radius * 0.42)
  context.closePath()
  context.fillStyle = 'rgba(245, 248, 252, 0.95)'
  context.fill()
}

function playGlyphRadius (width: number, height: number): number {
  return Math.min(16, Math.min(width, height) * 0.24)
}

function drawImageCover (
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const imageWidth = image.naturalWidth || image.width
  const imageHeight = image.naturalHeight || image.height
  if (!imageWidth || !imageHeight) return
  const scale = Math.max(width / imageWidth, height / imageHeight)
  const drawWidth = imageWidth * scale
  const drawHeight = imageHeight * scale
  context.drawImage(
    image,
    x + (width - drawWidth) / 2,
    y + (height - drawHeight) / 2,
    drawWidth,
    drawHeight,
  )
}

function cardMedia (card: PreviewCard) {
  if (card.kind === 'draft') return [card.media]
  return card.kind === 'director' ? [card.capture] : card.shots.map(shot => shot.media)
}

function cardImages (card: PreviewCard) {
  return cardMedia(card).map(node => {
    const url = node && visualSource(node)
    const entry = url ? thumbs.get(url) : undefined
    return entry?.state === 'ready' ? entry.image : undefined
  })
}

function drawStoryboardStrip (
  context: CanvasRenderingContext2D,
  card: Extract<ProductionPreview, { kind: 'sequence' }>,
  images: Array<HTMLImageElement | undefined>,
  width: number,
  height: number,
) {
  const zh = isZh.value
  const count = card.shots.length
  if (!count) {
    setFont(context, 500, 13)
    context.textAlign = 'center'
    context.fillStyle = palette.accent
    context.fillText(zh ? '暂无镜头' : 'No shots yet', width / 2, height / 2)
    return
  }
  const panel = (width - (count - 1) * 3) / count
  const labels = zh
    ? { draft: '草稿', running: '生成中', queued: '排队中', error: '失败', success: '就绪' }
    : { draft: 'Draft', running: 'Generating', queued: 'Queued', error: 'Failed', success: 'Ready' }
  card.shots.forEach((shot, index) => {
    const image = images[index]
    context.save()
    context.translate((panel + 3) * index, 0)
    roundRectPath(context, 0, 0, panel, height, 5)
    context.clip()
    context.fillStyle = palette.field
    context.fillRect(0, 0, panel, height)
    if (image) drawImageCover(context, image, 0, 0, panel, height)
    const shade = context.createLinearGradient(0, 0, 0, height)
    shade.addColorStop(0, 'rgba(7,12,25,.63)')
    shade.addColorStop(.36, 'rgba(7,12,25,.06)')
    shade.addColorStop(.7, 'rgba(7,12,25,.62)')
    shade.addColorStop(1, 'rgba(7,12,25,.87)')
    context.fillStyle = shade
    context.fillRect(0, 0, panel, height)
    if (panel > 27) {
      setFont(context, 600, 11)
      context.fillStyle = '#fff'
      context.fillText(String(index + 1).padStart(2, '0'), 7, 12)
      if (index === count - 1 && card.total > count && panel > 60) {
        context.textAlign = 'right'
        context.fillText('+' + (card.total - count), panel - 7, 12)
        context.textAlign = 'left'
      }
      if (height > 54) {
        setFont(context, 500, 11)
        context.fillText(truncateText(context, shot.title, panel - 14), 7, height - 31)
        const color = shot.status === 'draft' ? palette.muted : STATUS_META[shot.status].color
        context.fillStyle = color
        context.beginPath()
        context.arc(10, height - 13, 3, 0, TAU)
        context.fill()
        setFont(context, 500, 10)
        context.fillStyle = '#dce3f2'
        context.fillText(truncateText(context, labels[shot.status], panel - 22), 17, height - 13)
      }
    }
    context.restore()
  })
}

function drawDirectorPlan (
  context: CanvasRenderingContext2D,
  card: Extract<ProductionPreview, { kind: 'director' }>,
  capture: HTMLImageElement | undefined,
  width: number,
  height: number,
) {
  const zh = isZh.value
  const { objects, pose, keyframes = [], start, end } = card.scene
  if (capture && width > 190) {
    const inset = Math.round(width * .52)
    context.save()
    roundRectPath(context, 0, 0, inset, height, 0)
    context.clip()
    drawImageCover(context, capture, 0, 0, inset, height)
    context.fillStyle = 'rgba(9,17,28,.68)'
    context.fillRect(0, height - 22, inset, 22)
    context.fillStyle = '#fff'
    setFont(context, 500, 10)
    context.fillText(zh ? '最近导出' : 'Last capture', 8, height - 11)
    context.restore()
    context.translate(inset, 0)
    width -= inset
  }
  if (width < 60 || height < 56) return
  const route = keyframes.map(frame => frame.pose.position)
  if (keyframes[0]?.time !== 0) route.unshift((start ?? pose).position)
  if (end && keyframes.at(-1)?.time !== card.scene.duration) route.push(end.position)
  const positions = [...route, pose.position, pose.target, ...objects.map(object => object.position)]
  const xs = positions.map(point => point[0])
  const zs = positions.map(point => point[2])
  const left = Math.min(...xs)
  const top = Math.min(...zs)
  const spanX = Math.max(...xs) - left
  const spanZ = Math.max(...zs) - top
  const scale = Math.min((width - 32) / Math.max(1, spanX), (height - 44) / Math.max(1, spanZ))
  const project = ([x, , z]: XYZ) => ({
    x: width / 2 + (x - left - spanX / 2) * scale,
    y: height / 2 + 7 + (z - top - spanZ / 2) * scale,
  })
  context.beginPath()
  for (let x = 12; x < width; x += 16) {
    context.moveTo(x, 0)
    context.lineTo(x, height)
  }
  for (let y = 12; y < height; y += 16) {
    context.moveTo(0, y)
    context.lineTo(width, y)
  }
  context.lineWidth = .6
  context.strokeStyle = toRgba(palette.accent, .18)
  context.stroke()
  setFont(context, 600, 10)
  context.fillStyle = palette.accent
  context.fillText(zh ? '机位俯视图' : 'Top view', 9, 13)
  const cameraPoint = project(pose.position)
  const target = project(pose.target)
  context.lineWidth = 1.4
  context.strokeStyle = palette.accent
  context.beginPath()
  context.moveTo(cameraPoint.x, cameraPoint.y)
  context.lineTo(target.x, target.y)
  context.stroke()
  if (route.length > 1) {
    context.strokeStyle = '#ffbb77'
    context.beginPath()
    for (const position of route) {
      const point = project(position)
      context.lineTo(point.x, point.y)
    }
    context.setLineDash([4, 3])
    context.stroke()
    context.setLineDash([])
    context.fillStyle = '#ffbb77'
    for (const position of route) {
      const point = project(position)
      context.fillRect(point.x - 2, point.y - 2, 4, 4)
    }
  }
  for (const object of objects) {
    const point = project(object.position)
    context.beginPath()
    context.arc(point.x, point.y, 4, 0, TAU)
    context.fillStyle = palette.ink
    context.fill()
    context.strokeStyle = palette.canvas
    context.stroke()
  }
  context.translate(cameraPoint.x, cameraPoint.y)
  context.rotate(Math.atan2(target.y - cameraPoint.y, target.x - cameraPoint.x))
  context.beginPath()
  context.moveTo(8, 0)
  context.lineTo(-5, 5)
  context.lineTo(-3, 0)
  context.lineTo(-5, -5)
  context.closePath()
  context.fillStyle = palette.accent
  context.fill()
}

function visibleDraft (node: CanvasNode, width: number, height: number) {
  if (node.src || width < 190 || height < 116 || width * camera.zoom < 96 || height * camera.zoom < 56) return
  return production.value.drafts.get(node.id)
}

function drawDraft (
  context: CanvasRenderingContext2D, draft: DraftPreview, image: HTMLImageElement | undefined,
  width: number, height: number,
) {
  const zh = isZh.value
  const pad = 18
  const inner = width - pad * 2
  const detail = draft.status === 'draft' ? (zh ? '草稿' : 'Draft') : statusText(draft.status)
  const kind = draft.mediaKind === 'image' ? (zh ? '图片' : 'Image') : draft.mediaKind === 'audio' ? (zh ? '配音' : 'Voice') : (zh ? '视频' : 'Video')
  const label = !image ? kind + ' · ' + detail : detail + ' · ' + (draft.firstFrame ? (zh ? '首帧' : 'First frame') : (zh ? '参考图' : 'Reference'))
  const seconds = draft.duration && draft.duration > 0 ? draft.duration + 's' : ''
  const tone = draft.status === 'draft' ? palette.accent : STATUS_META[draft.status].color
  if (image) {
    drawImageCover(context, image, 0, 0, width, height)
    const shade = context.createLinearGradient(0, 0, 0, height)
    shade.addColorStop(0, '#0810247a')
    shade.addColorStop(.38, '#08102400')
    shade.addColorStop(1, '#081024d6')
    context.fillStyle = shade
  } else context.fillStyle = palette.surface
  context.fillRect(0, 0, width, height)
  setFont(context, 600, 15)
  const tag = truncateText(context, label, inner - (seconds ? 52 : 0) - 18)
  const tagWidth = canvasTextWidth(context, tag) + 18
  roundRectPath(context, pad, 14, tagWidth, 27, 6)
  context.fillStyle = image ? '#0a0f22aa' : toRgba(tone, .12)
  context.fill()
  context.fillStyle = image ? '#fff' : tone
  context.fillText(tag, pad + 9, 27.5)
  if (seconds) {
    context.fillStyle = image ? '#fff' : palette.muted
    context.fillText(seconds, width - pad - canvasTextWidth(context, seconds), 28)
  }
  const showMotion = !!draft.motion && height >= 162
  const titleY = image ? height - (showMotion ? 59 : 28) : 68
  setFont(context, 600, 20)
  context.fillStyle = image ? '#fff' : palette.ink
  context.fillText(truncateText(context, draft.title, inner), pad, titleY)
  if (!image) {
    const text = draft.prompt || (zh ? '双击编辑镜头' : 'Double-click to edit shot')
    const limit = Math.min(4, Math.floor((height - 86 - (showMotion ? 48 : 6)) / 25))
    setFont(context, 400, 16)
    context.fillStyle = palette.muted
    const lines = wrapCanvasNote(text, inner, limit, line => canvasTextWidth(context, line))
    lines.forEach((line, i) => context.fillText(line, pad, 101 + 25 * i))
  }
  if (showMotion) {
    setFont(context, 500, 15)
    context.fillStyle = image ? '#fff' : palette.accent
    context.fillText(truncateText(context, (zh ? '运镜 · ' : 'Camera · ') + draft.motion, inner), pad, height - 24)
  }
}

function drawProductionBody (
  context: CanvasRenderingContext2D,
  card: PreviewCard,
  images: Array<HTMLImageElement | undefined>,
  width: number,
  height: number,
) {
  context.save()
  context.textAlign = 'left'
  context.textBaseline = 'middle'
  roundRectPath(context, 0, 0, width, height, 7)
  context.clip()
  context.fillStyle = palette.canvas
  context.fillRect(0, 0, width, height)
  context.fillStyle = toRgba(palette.primary, card.kind === 'director' ? .17 : .06)
  context.fillRect(0, 0, width, height)
  if (card.kind === 'draft') drawDraft(context, card, images[0], width, height)
  else if (card.kind === 'sequence') drawStoryboardStrip(context, card, images, width, height)
  else drawDirectorPlan(context, card, images[0], width, height)
  context.restore()
}

function drawNoteBody (
  context: CanvasRenderingContext2D,
  node: CanvasNode,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const text = (node.text || node.prompt || '').trim()
  const alpha = context.globalAlpha
  if (!text) {
    context.fillStyle = palette.outline
    context.globalAlpha = alpha * 0.62
    const widths = [0.72, 0.54, 0.38]
    for (let index = 0; index < widths.length; index += 1) {
      if (y + index * 17 + 6 > y + height) break
      roundRectPath(
        context,
        x,
        y + index * 17 + 4,
        width * (widths[index] ?? 0.4),
        4,
        2,
      )
      context.fill()
    }
    context.globalAlpha = alpha
    return
  }
  setFont(context, 400, 11.5)
  const lineHeight = 17
  const maxLines = Math.min(6, Math.floor((height - 4) / lineHeight))
  const lines = wrapCanvasNote(text, width, maxLines, value => canvasTextWidth(context, value))
  context.fillStyle = palette.ink
  context.globalAlpha = alpha * 0.88
  let lineY = y + 2
  for (const line of lines) {
    context.fillText(line, x, lineY + lineHeight / 2)
    lineY += lineHeight
  }
  context.globalAlpha = alpha
}

function drawNode (
  context: CanvasRenderingContext2D,
  node: CanvasNode,
  rect: NodeRect,
  entry?: NodeEntryAppearance,
): void {
  const zoom = camera.zoom
  const width = rect.width
  const height = rect.height
  const screenWidth = width * zoom
  const screenHeight = height * zoom
  const selected = nodeIsSelected(node.id)
  const hovered = node.id === hoverId && !pointer
  context.save()
  context.translate(entry?.x ?? rect.x, entry?.y ?? rect.y)
  if (entry) {
    context.scale(entry.scale, entry.scale)
    context.globalAlpha *= entry.alpha
  }
  const alpha = context.globalAlpha
  const draft = visibleDraft(node, width, height)
  if (draft) {
    drawProductionBody(context, draft, cardImages(draft), width, height)
    roundRectPath(context, 0, 0, width, height, 7)
    context.lineWidth = 1 / zoom
    context.strokeStyle = hovered ? palette.muted : palette.outline
    context.stroke()
    context.restore()
    return
  }
  if (node.kind === 'image' || node.kind === 'video' || node.kind === 'audio') {
    const visual = node.kind !== 'audio'
    const src = visualSource(node)
    const entry = src ? thumbs.get(src) : undefined
    if (entry?.state === 'ready') {
      context.drawImage(entry.image, 0, 0, width, height)
    } else {
      roundRectPath(context, 0, 0, width, height, 9)
      context.fillStyle = palette.field
      context.fill()
      if (node.kind === 'audio') {
        for (const [index, bar] of [10, 22, 32, 18, 12].entries()) {
          roundRectPath(context, width / 2 - 20 + index * 9, (height - bar) / 2, 4, bar, 2)
          context.fillStyle = palette.muted
          context.fill()
        }
      } else {
        const iconSize = Math.min(26, width * 0.45, height * 0.45)
        drawKindIcon(context, node.kind, (width - iconSize) / 2, (height - iconSize) / 2, iconSize, palette.muted, zoom)
      }
    }
    if (node.kind === 'video' && node.src) drawPlayGlyph(context, 0, 0, width, height)
    if (hovered && !selected) {
      roundRectPath(context, 0, 0, width, height, entry?.state === 'ready' ? 0 : 9)
      context.strokeStyle = palette.muted
      context.lineWidth = 1.3 / zoom
      context.stroke()
    }
    if (screenWidth > 75) {
      setFont(context, 500, 12)
      context.fillStyle = selected ? palette.accent : hovered ? palette.ink : palette.muted
      const title = node.title.trim() || node.kind.toUpperCase()
      context.fillText(truncateText(context, visual ? mediaNodeTitle(title) : title, width), 0, -11)
      if (node.status && node.status !== 'success') {
        context.fillStyle = STATUS_META[node.status].color
        context.fillText(statusText(node.status), 4, height + 12)
      }
    }
    context.restore()
    return
  }
  const radius = Math.max(6, Math.min(13, Math.min(width, height) * 0.07))
  const accent = palette.accent
  if (screenWidth < 12 || screenHeight < 9) {
    roundRectPath(context, 0, 0, width, height, radius)
    context.fillStyle = accent
    context.globalAlpha = alpha * (selected ? 0.9 : 0.36)
    context.fill()
    context.restore()
    return
  }
  roundRectPath(context, 0, 0, width, height, radius)
  context.fillStyle = palette.surface
  context.fill()

  const card = production.value.cards.get(node.id)
  const compact = card ? screenWidth < 100 || screenHeight < 60 : screenWidth < 150 || screenHeight < 108
  if (compact) {
    const barWidth = Math.max(1.5, 3 / zoom)
    roundRectPath(context, 0, 10, barWidth, Math.max(4, height - 20), barWidth / 2)
    context.fillStyle = accent
    context.globalAlpha = alpha * 0.9
    context.fill()
    context.globalAlpha = alpha
    const iconSize = Math.max(12, Math.min(18, height - 24))
    drawKindIcon(context, node.kind, 12, height / 2 - iconSize / 2, iconSize, accent, zoom)
    if (screenWidth >= 96) {
      const statusSpace = node.status ? 12 : 0
      setFont(context, 600, 11)
      context.fillStyle = palette.ink
      context.fillText(
        truncateText(context, node.title.trim() || node.kind.toUpperCase(), width - 36 - statusSpace),
        34,
        height / 2 + 0.5,
      )
    }
    if (node.status) {
      const status = STATUS_META[node.status]
      context.beginPath()
      context.arc(width - 10, height / 2, 2.6, 0, TAU)
      context.fillStyle = status.color
      context.fill()
    }
    roundRectPath(context, 0, 0, width, height, radius)
    context.lineWidth = (hovered ? 1.2 : 1) / zoom
    context.strokeStyle = hovered ? palette.muted : palette.outline
    context.globalAlpha = alpha * (hovered && !selected ? 0.9 : 1)
    context.stroke()
    context.restore()
    return
  }

  const tile = 26
  const tileX = 10
  const tileY = 10
  roundRectPath(context, tileX, tileY, tile, tile, 7)
  context.fillStyle = accent
  context.globalAlpha = alpha * 0.13
  context.fill()
  context.globalAlpha = alpha
  drawKindIcon(context, node.kind, tileX + 5, tileY + 5, 16, accent, zoom)

  const status = node.status ? { label: statusText(node.status), color: STATUS_META[node.status].color } : card && width >= 200
    ? { label: openHint(node), color: accent } : null
  let chipWidth = 0
  if (status && screenWidth >= 150) {
    setFont(context, 600, 8)
    chipWidth = context.measureText(status.label).width + 19
    if (chipWidth > width * 0.55) chipWidth = 0
  }
  const statusDot = Boolean(status) && chipWidth === 0 && screenWidth >= 110
  const titleX = tileX + tile + 9
  const titleY = tileY + tile / 2 + 0.5
  const titleMax = width - 12 - titleX -
    (chipWidth ? chipWidth + 10 : statusDot ? 12 : 0)
  if (screenWidth >= 92 && titleMax > 14) {
    setFont(context, 600, 12.5)
    context.fillStyle = palette.ink
    context.fillText(
      truncateText(context, node.title.trim() || node.kind.toUpperCase(), titleMax),
      titleX,
      titleY,
    )
  }
  if (status && chipWidth) {
    const chipX = width - 10 - chipWidth
    const chipY = tileY + (tile - 17) / 2
    drawStatusChip(context, status, chipX, chipY, chipWidth, node.status === 'error')
  } else if (status && statusDot) {
    context.beginPath()
    context.arc(width - 14, titleY, 2.6, 0, TAU)
    context.fillStyle = status.color
    context.fill()
  }

  const footerText = card ? productionCaption(card, isZh.value) : ''
  const hasFooter = Boolean(footerText) && height >= 118 && width >= 140
  const bodyX = 10
  const bodyTop = 46
  const bodyBottom = height - (hasFooter ? 32 : 10)
  const bodyWidth = width - 20
  const bodyHeight = bodyBottom - bodyTop
  if (bodyWidth > 20 && bodyHeight > 12) {
    if (node.kind === 'note') {
      drawNoteBody(context, node, bodyX, bodyTop, bodyWidth, bodyHeight)
    } else if (card) {
      context.save()
      context.translate(bodyX, bodyTop)
      drawProductionBody(context, card, cardImages(card), bodyWidth, bodyHeight)
      context.restore()
    }
  }
  if (hasFooter) {
    context.strokeStyle = palette.outline
    context.globalAlpha = alpha * 0.5
    context.lineWidth = 1 / zoom
    context.beginPath()
    context.moveTo(10, height - 27)
    context.lineTo(width - 10, height - 27)
    context.stroke()
    setFont(context, 500, 11)
    context.fillStyle = palette.muted
    context.globalAlpha = alpha * 0.92
    context.fillText(
      truncateText(context, footerText.replace(/\s+/g, ' '), width - 22),
      11,
      height - 13,
    )
  }

  roundRectPath(context, 0, 0, width, height, radius)
  context.lineWidth = (hovered ? 1.2 : 1) / zoom
  context.strokeStyle = hovered ? palette.muted : palette.outline
  context.globalAlpha = alpha * (hovered && !selected ? 0.9 : 1)
  context.stroke()
  context.restore()
}

function stopThumb (url: string, entry: ThumbEntry): void {
  loadingThumbs.delete(url)
  window.clearTimeout(entry.timer)
  entry.timer = 0
  entry.image.onload = entry.image.onerror = null
}

function releaseThumb (url: string, entry: ThumbEntry): void {
  if (entry.state === 'loading') stopThumb(url, entry)
  thumbBytes -= entry.bytes
  thumbs.delete(url)
  const texture = pixiTextures.get(url)
  if (texture) {
    pixiTextures.delete(url)
    texture.destroy(true)
  }
  entry.image.removeAttribute('src')
}

function requestThumb (url: string, measureUrl: string | null): void {
  const existing = thumbs.get(url)
  if (existing) {
    if (measureUrl && existing.state === 'ready') {
      measureSource(measureUrl, existing.image.naturalWidth, existing.image.naturalHeight)
    }
    existing.lastUsed = frameSequence
    return
  }
  // Completion schedules a frame, which requests the next *currently* visible
  // image. Never allocate or queue an Image for every node crossed during a pan.
  if (loadingThumbs.size >= MAX_THUMB_LOADS) return
  const image = new Image()
  image.decoding = 'async'
  const entry: ThumbEntry = {
    image,
    bytes: url.length * 2,
    state: 'loading',
    lastUsed: frameSequence,
    timer: 0,
  }
  thumbs.set(url, entry)
  thumbBytes += entry.bytes
  loadingThumbs.add(url)
  const finish = (ready: boolean) => {
    if (thumbs.get(url) !== entry || entry.state !== 'loading') return
    stopThumb(url, entry)
    if (ready && image.naturalWidth && image.naturalHeight) {
      entry.state = 'ready'
      const bytes = image.naturalWidth * image.naturalHeight * 4
      thumbBytes += bytes
      entry.bytes += bytes
      if (measureUrl) measureSource(measureUrl, image.naturalWidth, image.naturalHeight)
    } else {
      entry.state = 'error'
      image.removeAttribute('src')
    }
    schedule()
  }
  image.onload = () => finish(true)
  image.onerror = () => finish(false)
  entry.timer = window.setTimeout(() => finish(false), THUMB_TIMEOUT)
  image.src = url
}

function evictThumbs (visible: ReadonlyMap<string, string | null>): void {
  if (!mediaSources.value.size) {
    clearMedia()
    return
  }
  if (thumbs.size <= THUMB_CACHE_LIMIT && thumbBytes <= THUMB_BYTES_LIMIT) return
  const candidates: [string, ThumbEntry][] = []
  for (const [url, entry] of thumbs) {
    if (!visible.has(url)) candidates.push([url, entry])
  }
  candidates.sort((a, b) => a[1].lastUsed - b[1].lastUsed)
  for (const [url, entry] of candidates) {
    if (thumbs.size <= THUMB_CACHE_TARGET && thumbBytes <= THUMB_BYTES_TARGET) break
    releaseThumb(url, entry)
  }
}

function clearMedia (): void {
  stopPoster?.()
  for (const poster of videoPosters.values()) if (poster.src) URL.revokeObjectURL(poster.src)
  videoPosters.clear()
  for (const [url, entry] of thumbs) releaseThumb(url, entry)
  mediaSizes.value.clear()
}

function visualSource (node: CanvasNode): string | null {
  const source = mediaSources.value.get(node.id)
  if (!source) return null
  if (source.video) return videoPosters.get(source.url)?.src ?? null
  const rect = effectiveRect(node)
  return Math.max(rect.width, rect.height) * camera.zoom >= 400
    ? imageSourceForNode(node, true) ?? source.url
    : source.url
}

function prepareVisualThumbs (visibleNodes: VisibleNode[]) {
  const visible = new Map<string, string | null>()
  const posters = new Set<string>()
  const request = (node: CanvasNode) => {
    const source = mediaSources.value.get(node.id)
    if (!source) return
    if (source.video) posters.add(source.url)
    else {
      const url = visualSource(node)
      if (url) visible.set(url, source.url)
    }
  }
  for (const { node, rect } of visibleNodes) {
    const card = production.value.cards.get(node.id) ?? visibleDraft(node, rect.width, rect.height)
    if (card && rect.width * camera.zoom >= 96) {
      for (const media of cardMedia(card)) if (media) request(media)
    }
    request(node)
  }
  // Pin visible posters during eviction. A large board must not decode the same
  // clips in a loop when more than the cache limit are on screen at once.
  for (const source of posters) {
    const url = loadVideoPoster(source, posters)
    if (url) visible.set(url, null)
  }
  for (const url of loadingThumbs) {
    if (!visible.has(url)) releaseThumb(url, thumbs.get(url)!)
  }
  for (const [url, measureUrl] of visible) requestThumb(url, measureUrl)
  return visible
}

function loadVideoPoster (source: string, visible: Set<string>): string | null {
  const cached = videoPosters.get(source)
  if (cached) { cached.seen = frameSequence; return cached.src }
  if (stopPoster) return null
  if (videoPosters.size >= 24) {
    const oldest = [...videoPosters.entries()].filter(([url]) => !visible.has(url))
      .sort(([, first], [, second]) => first.seen - second.seen)[0]
    if (!oldest) return null
    videoPosters.delete(oldest[0])
    const url = oldest[1].src
    if (url) {
      const thumb = thumbs.get(url)
      if (thumb) releaseThumb(url, thumb)
      URL.revokeObjectURL(url)
    }
  }
  const entry = { src: null as string | null, seen: frameSequence }
  videoPosters.set(source, entry)
  const video = document.createElement('video')
  video.crossOrigin = 'anonymous'
  video.preload = 'auto'
  video.muted = true
  const finish = () => {
    video.onloadedmetadata = null
    video.onloadeddata = null
    video.onerror = null
    video.removeAttribute('src')
    video.load()
    clearTimeout(timeout)
    stopPoster = null
    if (mounted) schedule()
  }
  const timeout = window.setTimeout(finish, 4500)
  stopPoster = finish
  video.onerror = finish
  video.onloadedmetadata = () => {
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      measureSource(source, video.videoWidth, video.videoHeight)
      schedule()
    }
  }
  video.onloadeddata = () => {
    const frame = document.createElement('canvas')
    const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight))
    frame.width = Math.max(1, Math.round(video.videoWidth * scale))
    frame.height = Math.max(1, Math.round(video.videoHeight * scale))
    try {
      frame.getContext('2d')?.drawImage(video, 0, 0, frame.width, frame.height)
      frame.toBlob(blob => {
        if (blob && mounted && videoPosters.get(source) === entry) {
          entry.src = URL.createObjectURL(blob)
          schedule()
        }
      }, 'image/jpeg', 0.8)
    } catch {
      entry.src = null
    } finally { finish() }
  }
  video.src = source
  return null
}

function pixiTextureFor (src: string | null): Texture | null {
  if (!src) return null
  const cached = pixiTextures.get(src)
  if (cached) return cached
  const entry = thumbs.get(src)
  if (!entry || entry.state !== 'ready' || !entry.image.complete || entry.image.naturalWidth < 1) {
    return null
  }
  try {
    const texture = Texture.from(entry.image, true)
    pixiTextures.set(src, texture)
    return texture
  } catch {
    return null
  }
}

function createPixiNodeView (): PixiNodeView {
  const root = new Container()
  const card = new Graphics()
  const icon = new Graphics()
  const thumb = new Sprite()
  thumb.visible = false
  const title = new Text({
    text: '',
    style: { fontFamily: FONT_STACK, fontSize: 12, fontWeight: '600', fill: palette.ink },
  })
  const meta = new Text({
    text: '',
    style: { fontFamily: FONT_STACK, fontSize: 9.5, fill: palette.muted },
  })
  const status = new Text({
    text: '',
    style: { fontFamily: FONT_STACK, fontSize: 8, fontWeight: '600', fill: palette.muted },
  })
  status.anchor.set(1, 0)
  root.addChild(card, thumb, icon, title, meta, status)
  return {
    root,
    card,
    thumb,
    icon,
    title,
    meta,
    status,
  }
}

function drawPixiNodeIcon (
  graphics: Graphics,
  kind: CanvasKind,
  color: string,
): void {
  graphics.clear()
  graphics.stroke({ width: 1.2, color, alpha: 0.95 })
  if (kind === 'note') {
    graphics.roundRect(0.5, 2, 11, 9, 2).stroke()
    graphics.moveTo(2.5, 5).lineTo(9.5, 5).moveTo(2.5, 7.5).lineTo(7, 7.5)
  } else if (kind === 'image') {
    graphics.roundRect(0.5, 1.5, 11, 10, 2).stroke()
    graphics.circle(8, 5, 1.2).fill({ color })
    graphics.moveTo(1.5, 9.5).lineTo(4.5, 6.5).lineTo(7, 9).lineTo(9, 7).lineTo(10.8, 9.5)
  } else if (kind === 'video') {
    graphics.roundRect(0.5, 1.5, 11, 10, 2).stroke()
    graphics.moveTo(4.5, 4).lineTo(9, 6.5).lineTo(4.5, 9).closePath().fill({ color, alpha: 0.9 })
  } else if (kind === 'director') {
    graphics.moveTo(6, 1).lineTo(11, 6).lineTo(6, 11).lineTo(1, 6).closePath().stroke()
    graphics.circle(6, 6, 2).stroke()
  } else {
    graphics.roundRect(0.5, 2, 3.2, 8, 1).stroke()
    graphics.roundRect(4.4, 2, 3.2, 8, 1).stroke()
    graphics.roundRect(8.3, 2, 3.2, 8, 1).stroke()
  }
  graphics.stroke({ width: 1.1, color, alpha: 0.85 })
}

// Keep the two renderers visually identical. Rasterise only the card body and
// reuse it until its data, available posters or resolution actually change.
function drawPixiPreview (view: PixiNodeView, card: PreviewCard, width: number, height: number) {
  const images = cardImages(card)
  const scale = Math.min(1024 / Math.max(width, height), camera.zoom * renderDpr > 1 ? 2 : 1)
  const key = [isZh.value, width, height, scale, palette.primary, palette.accent, palette.canvas,
    palette.surface, palette.field, palette.ink, palette.muted].join('|')
  const cached = view.preview
  if (!cached || cached.card !== card || cached.key !== key || images.some((image, i) => image !== cached.images[i])) {
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(width * scale)
    canvas.height = Math.ceil(height * scale)
    const context = canvas.getContext('2d')
    if (!context) return
    context.scale(canvas.width / width, canvas.height / height)
    drawProductionBody(context, card, images, width, height)
    const texture = Texture.from(canvas, true)
    view.thumb.texture = texture
    cached?.texture.destroy(true)
    view.preview = { card, images, key, texture }
  }
  view.thumb.width = width
  view.thumb.height = height
  if (card.kind === 'draft') view.thumb.position.set(0, 0)
  else view.thumb.position.set(12, 44)
  view.thumb.visible = true
}

function drawPixiNode (
  view: PixiNodeView,
  node: CanvasNode,
  rect: NodeRect,
  zoom: number,
): void {
  const { width, height } = rect
  const hovered = node.id === hoverId && !pointer
  const accent = palette.accent
  const measuredLabel = (value: string, maxWidth: number, weight = 600, size = 12) => {
    if (!context2d) return ''
    setFont(context2d, weight, size)
    return truncateText(context2d, value, maxWidth)
  }
  view.root.visible = true

  const draft = visibleDraft(node, width, height)
  if (draft) {
    view.card.clear().roundRect(0, 0, width, height, 7).stroke({ color: hovered ? palette.muted : palette.outline, width: 1.6 / zoom })
    view.icon.clear()
    view.title.visible = view.meta.visible = view.status.visible = false
    drawPixiPreview(view, draft, width, height)
    return
  }
  if (node.kind === 'image' || node.kind === 'video' || node.kind === 'audio') {
    const visual = node.kind !== 'audio'
    const source = visualSource(node)
    const texture = pixiTextureFor(source)
    view.card.clear()
    if (!texture) view.card.roundRect(0, 0, width, height, 9).fill(palette.field)
    view.icon.clear()
    view.thumb.visible = !!texture
    if (texture) {
      view.thumb.texture = texture
      view.thumb.width = width
      view.thumb.height = height
      view.thumb.position.set(0, 0)
    } else if (node.kind === 'audio') {
      view.icon.position.set(width / 2, height / 2)
      for (const [index, bar] of [10, 22, 32, 18, 12].entries()) {
        view.icon.roundRect(-20 + index * 9, -bar / 2, 4, bar, 2).fill(palette.muted)
      }
    } else {
      view.icon.position.set(width / 2 - 6, height / 2 - 6)
      drawPixiNodeIcon(view.icon, node.kind, palette.muted)
    }
    if (node.kind === 'video' && node.src) {
      const radius = playGlyphRadius(width, height)
      view.icon.position.set(width / 2, height / 2)
      view.icon.clear().circle(0, 0, radius).fill({ color: '#171c26', alpha: 0.72 })
        .moveTo(-radius * 0.28, -radius * 0.42).lineTo(radius * 0.5, 0)
        .lineTo(-radius * 0.28, radius * 0.42).closePath().fill('#ffffff')
    }
    if (hovered && !nodeIsSelected(node.id)) {
      view.icon.roundRect(-view.icon.x, -view.icon.y, width, height, texture ? 0 : 9)
        .stroke({ color: palette.muted, width: 1.3 / zoom })
    }
    view.title.visible = width * zoom >= 75
    if (view.title.visible) {
      const title = visual ? mediaNodeTitle(node.title.trim() || node.kind.toUpperCase()) : shortLabel(node.title, 40)
      view.title.text = measuredLabel(title, width, visual ? 500 : 600)
    }
    view.title.style.fontWeight = visual ? '500' : '600'
    view.title.style.fill = nodeIsSelected(node.id) ? palette.accent : hovered ? palette.ink : palette.muted
    view.title.position.set(0, -18)
    view.meta.visible = false
    view.status.visible = !!node.status && node.status !== 'success'
    view.status.text = node.status ? statusText(node.status) : ''
    view.status.style.fill = node.status ? STATUS_META[node.status].color : palette.muted
    view.status.position.set(width - 1, height + 5)
    return
  }

  if (node.kind === 'note') {
    view.card.clear().roundRect(0, 0, width, height, 10).fill(palette.surface)
    if (hovered) view.card.stroke({ color: palette.outline, width: 1.2 / zoom })
    view.icon.clear()
    view.thumb.visible = false
    view.title.visible = width * zoom >= 75
    view.title.style.fill = palette.ink
    view.title.text = view.title.visible ? measuredLabel(node.title || node.kind.toUpperCase(), width - 26) : ''
    view.title.position.set(13, 12)
    view.meta.visible = width * zoom >= 100 && height * zoom >= 60
    view.meta.style.fill = palette.muted
    view.meta.style.wordWrap = true
    view.meta.style.wordWrapWidth = Math.max(1, width - 30)
    view.meta.style.breakWords = true
    view.meta.style.lineHeight = 14
    if (view.meta.visible && context2d) {
      const text = node.text || node.prompt || ''
      if (!view.noteLayout || view.noteLayout.text !== text || view.noteLayout.width !== width || view.noteLayout.height !== height) {
        const context = context2d
        setFont(context, 400, 9.5)
        const lines = wrapCanvasNote(text, width - 30, Math.floor((height - 51) / 14), value => canvasTextWidth(context, value)).join('\n')
        view.noteLayout = { text, width, height, lines }
      }
      view.meta.text = view.noteLayout.lines
    }
    view.meta.position.set(13, 38)
    view.status.visible = false
    return
  }

  view.card.clear()
  view.card
    .roundRect(0, 0, width, height, 14)
    .fill({ color: palette.surface, alpha: paletteIsDark ? 0.98 : 0.99 })
    .stroke({
      color: hovered ? toRgba(palette.accent, 0.55) : palette.outline,
      width: 1 / zoom,
      alpha: paletteIsDark ? 0.9 : 0.7,
      alignment: 0.5,
    })
  view.card
    .roundRect(10, 12, 22, 22, 7)
    .fill({ color: toRgba(accent, paletteIsDark ? 0.16 : 0.12) })

  const card = production.value.cards.get(node.id)
  view.thumb.visible = false
  if (card && width * zoom >= 100 && height * zoom >= 60 && height >= 90) {
    drawPixiPreview(view, card, width - 24, height - (height >= 118 ? 76 : 54))
  }
  view.icon.position.set(15, 17)
  drawPixiNodeIcon(view.icon, node.kind, accent)

  view.title.visible = width * zoom >= 75
  const statusLabel = node.status ? statusText(node.status) : width >= 200 ? openHint(node) : ''
  let titleSpace = 0
  if (statusLabel && context2d) {
    setFont(context2d, 600, 8)
    titleSpace = canvasTextWidth(context2d, statusLabel) + 12
  }
  view.title.text = view.title.visible ? measuredLabel(node.title || node.kind.toUpperCase(), width - 52 - titleSpace) : ''
  view.title.position.set(40, 18)
  view.title.style.fill = palette.ink
  view.title.style.fontSize = 12
  view.meta.visible = width * zoom >= 100 && height >= 118
  view.meta.style.fontSize = 11
  view.meta.anchor.set(0, 1)
  view.meta.text = card && view.meta.visible ? measuredLabel(productionCaption(card, isZh.value), width - 24, 400, 11) : ''
  view.meta.position.set(12, height - 10)
  view.meta.style.fill = palette.muted
  view.status.visible = Boolean(statusLabel) && width * zoom >= 100
  view.status.text = statusLabel
  view.status.position.set(width - 12, 18)
  view.status.style.fill = node.status ? STATUS_META[node.status].color : palette.muted
}

function renderPixiEdges (
  nodeMap: Map<string, CanvasNode>,
  rects: Map<string, NodeRect>,
  cullRect: WorldRect,
): void {
  const layer = pixiEdgeLayer
  if (!layer) return
  const selected = props.selectedId
  const seen = new Set<string>()
  for (const edge of props.edges) {
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) continue
    const source = rects.get(edge.from)
    const target = rects.get(edge.to)
    if (!source || !target) continue
    const curve = edgeCurve(source, target)
    if (!rectsIntersect(bezierBounds(curve), cullRect)) continue
    let view = pixiEdgeViews.get(edge.id)
    if (!view) {
      const root = new Container()
      const line = new Graphics()
      const label = new Text({
        text: '',
        style: {
          fontFamily: FONT_STACK,
          fontSize: 8.5,
          fontWeight: '600',
          fill: palette.muted,
        },
      })
      label.anchor.set(0.5)
      root.addChild(line, label)
      layer.addChild(root)
      view = { root, line, label }
      pixiEdgeViews.set(edge.id, view)
    }
    const active = selectedEdgeId === edge.id || (selected !== null && (edge.from === selected || edge.to === selected))
    const dimmed = (selected !== null || selectedEdgeId !== null) && !active
    const dashed = edge.role.toLowerCase().includes('continu')
    view.line.clear()
    view.line.moveTo(curve.start.x, curve.start.y)
    view.line.bezierCurveTo(
      curve.c1.x,
      curve.c1.y,
      curve.c2.x,
      curve.c2.y,
      curve.end.x,
      curve.end.y,
    )
    view.line.stroke({
      width: (active ? 1.6 : 1.1) / camera.zoom,
      color: active ? palette.accent : palette.edge,
      alpha: dimmed ? 0.32 : active ? 0.95 : 0.8,
      cap: 'round',
    })
    if (dashed) {
      const segments = 18
      for (let index = 0; index < segments; index += 2) {
        const a = bezierPoint(curve, index / segments)
        const b = bezierPoint(curve, Math.min(1, (index + 1) / segments))
        view.line
          .moveTo(a.x, a.y)
          .lineTo(b.x, b.y)
      }
      view.line.stroke({
        width: (active ? 1.5 : 1) / camera.zoom,
        color: active ? palette.accent : palette.edge,
        alpha: dimmed ? 0.32 : 0.78,
      })
    }
    const length = Math.hypot(curve.end.x - curve.start.x, curve.end.y - curve.start.y)
    if (length > 1) {
      const dx = (curve.end.x - curve.c2.x) / Math.max(1, length)
      const dy = (curve.end.y - curve.c2.y) / Math.max(1, length)
      const size = 9
      const baseX = curve.end.x - dx * size
      const baseY = curve.end.y - dy * size
      const px = -dy * size * 0.42
      const py = dx * size * 0.42
      view.line
        .moveTo(curve.end.x, curve.end.y)
        .lineTo(baseX + px, baseY + py)
        .lineTo(baseX - px, baseY - py)
        .closePath()
        .fill({ color: active ? palette.accent : palette.edge, alpha: dimmed ? 0.32 : 0.9 })
    }
    const middle = bezierPoint(curve, 0.5)
    view.label.text = relationLabel(edge).trim()
    const numbered = edge.role === 'sequence'
    view.label.position.set(middle.x, numbered ? middle.y : middle.y - 10 / camera.zoom)
    view.label.style.fontSize = Math.max(6, 8.5 / camera.zoom)
    view.label.style.fill = active ? palette.accent : palette.muted
    view.label.alpha = dimmed ? 0.38 : 1
    view.label.visible = camera.zoom >= MIN_LABEL_ZOOM
    if (numbered && view.label.visible) {
      const size = view.label.style.fontSize
      const width = view.label.width + size
      view.line.roundRect(middle.x - width / 2, middle.y - size, width, size * 2, size * .6).fill(palette.surface)
    }
    view.root.visible = true
    seen.add(edge.id)
  }
  for (const [id, view] of pixiEdgeViews) {
    if (seen.has(id)) continue
    view.root.destroy({ children: true })
    pixiEdgeViews.delete(id)
  }
}

function renderPixiNodes (
  visibleNodes: VisibleNode[],
): void {
  const layer = pixiNodeLayer
  if (!layer) return
  const seen = new Set<string>()
  for (const { node, rect, entry } of visibleNodes) {
    let view = pixiNodeViews.get(node.id)
    if (!view) {
      view = createPixiNodeView()
      layer.addChild(view.root)
      pixiNodeViews.set(node.id, view)
    }
    view.root.position.set(entry?.x ?? rect.x, entry?.y ?? rect.y)
    view.root.scale.set(entry?.scale ?? 1)
    view.root.alpha = entry?.alpha ?? 1
    drawPixiNode(view, node, rect, camera.zoom)
    seen.add(node.id)
  }
  for (const [id, view] of pixiNodeViews) {
    if (seen.has(id)) continue
    view.root.destroy({ children: true })
    view.preview?.texture.destroy(true)
    pixiNodeViews.delete(id)
  }
}

function renderPixiFrame (time: number): boolean {
  const app = pixiApp
  const world = pixiWorld
  if (!app || !world) return false
  const width = viewport.width
  const height = viewport.height
  if (width < 1 || height < 1) return true
  try {
    syncCanvasRendererSize(app.renderer, viewport, renderDpr)
    world.position.set(camera.x, camera.y)
    world.scale.set(camera.zoom)
    const cullRect = visibleWorldRect(camera, width, height, CULL_PADDING)
    const nodeMap = new Map<string, CanvasNode>()
    const rects = new Map<string, NodeRect>()
    const visibleNodes: VisibleNode[] = []
    for (const node of props.nodes) {
      const rect = effectiveRect(node)
      nodeMap.set(node.id, node)
      rects.set(node.id, rect)
      if (rectsIntersect(rectBounds(rect), cullRect)) visibleNodes.push({ node, rect, entry: nodeEntry(node.id, rect, time) })
    }
    const visibleThumbs = prepareVisualThumbs(visibleNodes)
    renderPixiEdges(nodeMap, rects, cullRect)
    renderPixiNodes(visibleNodes)
    if (pixiSelection) {
      pixiSelection.clear()
      for (const { node, rect, entry } of visibleNodes) {
        if (!nodeIsSelected(node.id)) continue
        const outline = outlineRect(rect, entry)
        pixiSelection.roundRect(outline.x, outline.y, outline.width, outline.height, outlineRadius(node, outline))
          .stroke({ color: palette.accent, width: 1.8 / camera.zoom, alpha: entry?.alpha ?? 1 })
      }
    }
    evictThumbs(visibleThumbs)
    app.render()
    return true
  } catch {
    pixiFailed = true
    destroyPixi()
    return false
  }
}

function onPixiContextLost (event: Event): void {
  event.preventDefault()
  pixiFailed = true
  destroyPixi()
  schedule()
}

function destroyPixi (): void {
  const app = pixiApp
  pixiActive = false
  pixiApp = null
  pixiWorld = null
  pixiEdgeLayer = null
  pixiNodeLayer = null
  pixiSelection = null
  for (const view of pixiNodeViews.values()) {
    try {
      view.root.destroy({ children: true })
      view.preview?.texture.destroy(true)
    } catch {
      // Already released with the renderer.
    }
  }
  pixiNodeViews.clear()
  for (const view of pixiEdgeViews.values()) {
    try {
      view.root.destroy({ children: true })
    } catch {
      // Already released with the renderer.
    }
  }
  pixiEdgeViews.clear()
  for (const texture of pixiTextures.values()) {
    try {
      texture.destroy(true)
    } catch {
      // Texture may already be released with the renderer.
    }
  }
  pixiTextures.clear()
  if (app) {
    try {
      app.canvas.removeEventListener('webglcontextlost', onPixiContextLost)
      app.destroy(true, { children: true })
    } catch {
      // Renderer may already be gone after context loss.
    }
  }
  if (pixiHostRef.value) {
    pixiHostRef.value.replaceChildren()
    pixiHostRef.value.dataset.backend = 'canvas2d'
  }
  if (canvasRef.value) canvasRef.value.style.opacity = '1'
}

async function initPixi (): Promise<void> {
  if (pixiStarting || pixiActive || pixiFailed || !mounted) return
  const host = pixiHostRef.value
  if (!host) return
  if (typeof WebGL2RenderingContext === 'undefined') {
    pixiFailed = true
    if (pixiHostRef.value) pixiHostRef.value.dataset.backend = 'canvas2d'
    return
  }
  const probe = document.createElement('canvas')
  const probeContext = probe.getContext('webgl2')
  probe.width = 1
  probe.height = 1
  probeContext?.getExtension('WEBGL_lose_context')?.loseContext()
  if (!probeContext) {
    pixiFailed = true
    if (pixiHostRef.value) pixiHostRef.value.dataset.backend = 'canvas2d'
    return
  }
  pixiStarting = true
  let app: Application | null = null
  try {
    app = new Application()
    await app.init({
      width: Math.max(1, viewport.width),
      height: Math.max(1, viewport.height),
      backgroundAlpha: 0,
      antialias: true,
      resolution: renderDpr,
      // CSS keeps the WebGL and pointer canvases on the same 100% bounds.
      autoDensity: false,
      preference: 'webgl',
      autoStart: false,
      powerPreference: 'high-performance',
    })
    if (!mounted || !pixiHostRef.value) {
      app.destroy(true, { children: true })
      return
    }
    syncSize(false)
    const canvas = app.canvas as HTMLCanvasElement
    canvas.className = 'cc-pixi-canvas'
    canvas.setAttribute('aria-hidden', 'true')
    canvas.addEventListener('webglcontextlost', onPixiContextLost, false)
    pixiHostRef.value.appendChild(canvas)

    const world = new Container()
    const edgeLayer = new Container()
    const nodeLayer = new Container()
    pixiSelection = new Graphics()
    world.addChild(edgeLayer, nodeLayer, pixiSelection)
    app.stage.addChild(world)
    pixiApp = app
    pixiWorld = world
    pixiEdgeLayer = edgeLayer
    pixiNodeLayer = nodeLayer
    pixiActive = true
    if (canvasRef.value) canvasRef.value.style.opacity = '0'
    const rendererGl = (app.renderer as unknown as { gl?: WebGLRenderingContext }).gl
    if (pixiHostRef.value) {
      pixiHostRef.value.dataset.backend =
        rendererGl instanceof WebGL2RenderingContext ? 'pixi-webgl2' : 'pixi-webgl1'
    }
    schedule()
  } catch {
    pixiFailed = true
    if (app) {
      try {
        app.destroy(true, { children: true })
      } catch {
        // Ignore partial init teardown failures.
      }
    }
    destroyPixi()
  } finally {
    pixiStarting = false
  }
}

function renderFrame (time: number): void {
  rafId = 0
  if (!mounted) return
  const liveDpr = Math.min(MAX_RENDER_DPR, Math.max(1, window.devicePixelRatio || 1))
  if (Math.abs(liveDpr - renderDpr) > 0.001) syncSize(false)
  for (const [id, started] of nodeEntries) {
    if (time - started >= NODE_ENTRY_DURATION) nodeEntries.delete(id)
  }
  if (nodeEntries.size) schedule()
  updateGrid()
  const box = marquee.value
  selectedOnFrame = new Set(pointer?.mode === 'marquee' && box
    ? marqueeIds({ x: box.left, y: box.top }, { x: box.left + box.width, y: box.top + box.height }, pointer)
    : props.selectedIds)
  updateNodeOverlays()
  updateVideoPlaybackPosition()
  if (pixiActive && pixiApp) {
    frameSequence += 1
    if (renderPixiFrame(time)) {
      updateZoomLabel()
      return
    }
  }
  const canvas = canvasRef.value
  const context = context2d
  if (!canvas || !context) return
  const width = viewport.width
  const height = viewport.height
  if (width < 1 || height < 1) return
  frameSequence += 1
  context.setTransform(renderDpr, 0, 0, renderDpr, 0, 0)
  context.clearRect(0, 0, width, height)
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.textAlign = 'left'
  context.textBaseline = 'middle'
  if (!props.nodes.length) {
    clearMedia()
    updateZoomLabel()
    return
  }
  const cullRect = visibleWorldRect(camera, width, height, CULL_PADDING)
  const exactRect = visibleWorldRect(camera, width, height, 0)
  const nodeMap = new Map<string, CanvasNode>()
  const rects = new Map<string, NodeRect>()
  const visibleNodes: VisibleNode[] = []
  for (const node of props.nodes) {
    const rect = effectiveRect(node)
    nodeMap.set(node.id, node)
    rects.set(node.id, rect)
    if (rectsIntersect(rectBounds(rect), cullRect)) {
      visibleNodes.push({ node, rect, entry: nodeEntry(node.id, rect, time) })
    }
  }
  const visibleThumbs = prepareVisualThumbs(visibleNodes.filter(item => rectsIntersect(rectBounds(item.rect), exactRect)))
  context.save()
  context.translate(camera.x, camera.y)
  context.scale(camera.zoom, camera.zoom)
  drawEdges(context, nodeMap, rects, cullRect)
  for (const { node, rect, entry } of visibleNodes) drawNode(context, node, rect, entry)
  context.strokeStyle = palette.accent
  context.lineWidth = 1.8 / camera.zoom
  for (const { node, rect, entry } of visibleNodes) {
    if (!nodeIsSelected(node.id)) continue
    const outline = outlineRect(rect, entry)
    context.globalAlpha = entry?.alpha ?? 1
    roundRectPath(context, outline.x, outline.y, outline.width, outline.height, outlineRadius(node, outline))
    context.stroke()
  }
  context.restore()
  evictThumbs(visibleThumbs)
  updateZoomLabel()
}

function onWindowResize (): void {
  syncSize(true)
}

function onColorSchemeChange (): void {
  readPalette()
  schedule()
}

function onDprChange (): void {
  syncSize(true)
  attachDprWatcher()
  schedule()
}

function detachDprWatcher (): void {
  if (!dprQuery) return
  dprQuery.removeEventListener('change', onDprChange)
  dprQuery = null
}

function attachDprWatcher (): void {
  detachDprWatcher()
  if (typeof window.matchMedia !== 'function') return
  dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
  dprQuery.addEventListener('change', onDprChange)
}

function onReducedMotionChange (): void {
  if (!reducedMotionQuery?.matches || !nodeEntries.size) return
  nodeEntries.clear()
  schedule()
}

function attach (): void {
  const host = hostRef.value
  const canvas = canvasRef.value
  if (!host || !canvas) return
  canvas.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('resize', onWindowResize, { passive: true })
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('blur', onWindowBlur)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => { syncSize(true) })
    resizeObserver.observe(host)
  }
  attachDprWatcher()
  // Theme tokens can be scoped to the workspace or inherited from the app.
  // Observe ancestors only, since this viewport writes its own grid style on pan.
  themeObserver = new MutationObserver(onColorSchemeChange)
  for (let scope = host.parentElement; scope; scope = scope.parentElement) {
    themeObserver.observe(scope, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] })
  }
  colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)')
  colorSchemeQuery.addEventListener('change', onColorSchemeChange)
  reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  reducedMotionQuery.addEventListener('change', onReducedMotionChange)
}

function detach (): void {
  const canvas = canvasRef.value
  canvas?.removeEventListener('wheel', onWheel)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('keyup', onKeyUp)
  window.removeEventListener('blur', onWindowBlur)
  resizeObserver?.disconnect()
  resizeObserver = null
  detachDprWatcher()
  themeObserver?.disconnect()
  themeObserver = null
  colorSchemeQuery?.removeEventListener('change', onColorSchemeChange)
  colorSchemeQuery = null
  reducedMotionQuery?.removeEventListener('change', onReducedMotionChange)
  reducedMotionQuery = null
}

function eventPoint (event: MouseEvent): Point {
  // Playback controls and the drag handle have their own local coordinates.
  const canvas = canvasRef.value
  if (canvas && event.target !== canvas) {
    const rect = canvas.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }
  return { x: finite(event.offsetX, 0), y: finite(event.offsetY, 0) }
}

function releaseCapture (pointerId: number): void {
  const canvas = canvasRef.value
  if (!canvas) return
  try {
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId)
  } catch {}
}

function updateCursor (): void {
  const canvas = canvasRef.value
  if (!canvas) return
  if (pointer) {
    canvas.style.cursor = 'grabbing'
    return
  }
  canvas.style.cursor = spaceHeld || canvasTool.value === 'pan' ? 'grab' : hoverId ? 'pointer' : 'default'
}

function setCanvasTool (tool: 'select' | 'pan') {
  if (pointer) cancelPointer()
  canvasTool.value = tool
  if (tool === 'pan') hoverId = null
  hostRef.value?.focus({ preventScroll: true })
  updateCursor()
  schedule()
}

function updateHover (point: Point): void {
  const world = screenToWorld(camera, point.x, point.y)
  const padding = 20 / camera.zoom
  const node = hitTestNodes(props.nodes, world.x, world.y, mediaNodeRect) ?? props.nodes.find(item =>
    item.id === hoverId && rectContainsPoint(mediaNodeRect(item), world.x, world.y, padding))
  const nextHover = node?.id ?? null
  if (nextHover !== hoverId) {
    hoverId = nextHover
    schedule()
  }
  updateCursor()
}

function updateNodeOverlays () {
  const selected = props.selectedIds.length === 1 ? props.nodes.find(node => node.id === props.selectedId) : undefined
  const hovered = props.nodes.find(node => node.id === hoverId && node !== selected)
  const nextPorts: typeof ports.value = []
  if (!pointer && canvasTool.value === 'select' && !spaceHeld && camera.zoom >= .35) {
    for (const node of [hovered, selected]) {
      if (!node) continue
      const rect = effectiveRect(node)
      const midpoint = rect.y + rect.height / 2
      for (const side of ['in', 'out'] as const) {
        const point = worldToScreen(camera, rect.x + (side === 'out' ? rect.width : 0), midpoint)
        point.x += side === 'out' ? 12 : -12
        if (point.x > 8 && point.x < viewport.width - 8 && point.y > 8 && point.y < viewport.height - 8) {
          nextPorts.push({ ...point, id: node.id, side })
        }
      }
    }
  }
  ports.value = nextPorts
  const boxes = new Map<string, { box: WorldRect; members: string[] }>()
  for (const node of props.nodes) {
    if (!node.groupId) continue
    const bounds = rectBounds(effectiveRect(node))
    const group = boxes.get(node.groupId)
    if (!group) boxes.set(node.groupId, { box: bounds, members: [node.id] })
    else {
      group.members.push(node.id)
      group.box = {
        left: Math.min(group.box.left, bounds.left), top: Math.min(group.box.top, bounds.top),
        right: Math.max(group.box.right, bounds.right), bottom: Math.max(group.box.bottom, bounds.bottom)
      }
    }
  }
  const horizontal = 24 / camera.zoom
  groupHitBoxes = [...boxes].flatMap(([id, { box, members }]) => members.length > 1 ? [{ id, members, box: {
    left: box.left - horizontal, top: box.top - 42 / camera.zoom,
    right: box.right + horizontal, bottom: box.bottom + horizontal
  } }] : [])
  groupFrames.value = groupHitBoxes.map(({ id, box, members }) => {
    const start = worldToScreen(camera, box.left, box.top)
    const end = worldToScreen(camera, box.right, box.bottom)
    return { id, left: start.x, top: start.y, width: end.x - start.x, height: end.y - start.y, selected: members.every(id => selectedOnFrame.has(id)) }
  })
  const box = selected ? effectiveRect(selected) : null
  const top = box && worldToScreen(camera, box.x + box.width / 2, box.y)
  const bottom = box && worldToScreen(camera, box.x + box.width / 2, box.y + box.height)
  const anchor = selected && box && top && bottom && bottom.x > 0 && bottom.x < viewport.width && top.y < viewport.height && bottom.y > 0
    ? {
      id: selected.id, x: Math.round(bottom.x),
      left: Math.round(bottom.x - box.width * camera.zoom / 2), right: Math.round(bottom.x + box.width * camera.zoom / 2),
      top: Math.round(top.y), bottom: Math.round(bottom.y),
    } : null
  const key = JSON.stringify(anchor)
  if (key !== anchorKey) { anchorKey = key; emit('anchor', anchor) }
  if (selectedEdgeId && !props.edges.some(edge => edge.id === selectedEdgeId)) selectedEdgeId = null
  const edge = props.edges.find(item => item.id === selectedEdgeId)
  const source = edge && props.nodes.find(node => node.id === edge.from)
  const target = edge && props.nodes.find(node => node.id === edge.to)
  if (edge && source && target && !pointer) {
    const middle = bezierPoint(edgeCurve(effectiveRect(source), effectiveRect(target)), 0.5)
    const point = worldToScreen(camera, middle.x, middle.y)
    edgeDeletePosition.value = point.x > 15 && point.x < viewport.width - 15 && point.y > 15 && point.y < viewport.height - 15 ? point : null
  } else edgeDeletePosition.value = null
}

function portLocation (event: PointerEvent): Point {
  const rect = hostRef.value!.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

function pointerOnPort (event: PointerEvent, port: typeof ports.value[number]) {
  if (event.button !== 0 || portPointer) return
  const button = event.currentTarget as HTMLButtonElement
  button.setPointerCapture(event.pointerId)
  const start = { x: port.x, y: port.y }
  portPointer = { id: event.pointerId, node: port.id, side: port.side, start, down: portLocation(event) }
  wire.value = { start, end: start }
}

function movePort (event: PointerEvent) {
  if (portPointer?.id !== event.pointerId) return
  wire.value = { start: portPointer.start, end: portLocation(event) }
}

function cancelPort () {
  portPointer = null
  wire.value = null
}

function finishPort (event: PointerEvent) {
  const pending = portPointer
  if (!pending || pending.id !== event.pointerId) return
  const point = portLocation(event)
  cancelPort()
  if (point.x < 0 || point.y < 0 || point.x > viewport.width || point.y > viewport.height) return
  const moved = Math.hypot(point.x - pending.down.x, point.y - pending.down.y) >= DRAG_THRESHOLD
  const world = screenToWorld(camera, point.x, point.y)
  const padding = 22 / camera.zoom
  const target = moved ? [...props.nodes].reverse().find(node => node.id !== pending.node &&
    rectContainsPoint(mediaNodeRect(node), world.x, world.y, padding)) : null
  if (target) {
    if (pending.side === 'out') emit('connect', pending.node, target.id)
    else emit('connect', target.id, pending.node)
  } else if (pending.side === 'out' && (!moved || !hitTestNodes(props.nodes, world.x, world.y, mediaNodeRect))) {
    const origin = screenToWorld(camera, pending.start.x, pending.start.y)
    const position = moved ? world : { x: origin.x + 82, y: origin.y - 85 }
    emit('next-node', pending.node, position, point)
  }
}

function openPortFromKeyboard (event: MouseEvent, port: typeof ports.value[number]) {
  if (event.detail !== 0 || port.side !== 'out') return
  const world = screenToWorld(camera, port.x, port.y)
  emit('next-node', port.id, { x: world.x + 82, y: world.y - 85 }, port)
}

function cancelPointer (pointerId?: number): void {
  if (!pointer) return
  if (pointerId !== undefined && pointer.pointerId !== pointerId) return
  const activeId = pointer.pointerId
  if (dragPreview) props.dragToEditor?.(null)
  pointer = null
  dragPreview = null
  marquee.value = null
  releaseCapture(activeId)
  updateCursor()
  schedule()
}

function onPointerDown (event: PointerEvent, playback?: CanvasNode): void {
  if (!mounted || pointer) return
  const dismissing = shortcutsOpen.value || props.nodeMenuOpen || selectedEdgeId || props.selectedIds.length
  shortcutsOpen.value = false
  if (event.button !== 0 && event.button !== 1) return
  const canvas = canvasRef.value
  if (!canvas) return
  hostRef.value?.focus({ preventScroll: true })
  const point = eventPoint(event)
  const world = screenToWorld(camera, point.x, point.y)
  const spacePan = spaceHeld
  const panMode = event.button === 1 || spacePan || canvasTool.value === 'pan'
  const node = panMode ? null : playback ?? hitTestNodes(props.nodes, world.x, world.y, mediaNodeRect)
  const group = !panMode && !node ? [...groupHitBoxes].reverse().find(({ box }) => world.x >= box.left && world.x <= box.right && world.y >= box.top && world.y <= box.bottom) : null
  const edge = !panMode && !node && !group ? hitTestCanvasEdges(props.edges, props.nodes, world.x, world.y, 8 / camera.zoom, mediaNodeRect) : null
  if (panMode) event.preventDefault()
  if (edge) {
    selectedEdgeId = edge.id
    if (props.selectedIds.length) emit('select', null)
    pointer = {
      pointerId: event.pointerId, button: event.button, mode: 'edge', nodeId: null,
      movingIds: [], initialSelection: [...props.selectedIds], shift: event.shiftKey,
      startX: point.x, startY: point.y, moved: false, spacePan: false,
      startCameraX: camera.x, startCameraY: camera.y,
    }
    try { canvas.setPointerCapture(event.pointerId) } catch {}
    updateCursor()
    schedule()
    return
  }
  selectedEdgeId = null
  const initialSelection = [...props.selectedIds]
  const boxSelection = !node && !group && !panMode
  let movingIds: string[] = []
  if (node) {
    movingIds = event.shiftKey
      ? initialSelection.includes(node.id) ? initialSelection.filter(id => id !== node.id) : [...initialSelection, node.id]
      : !node.groupId && initialSelection.includes(node.id) ? initialSelection : [node.id]
    emit('select-many', movingIds, movingIds.includes(node.id) ? node.id : undefined)
  } else if (group) {
    movingIds = event.shiftKey
      ? group.members.every(id => initialSelection.includes(id)) ? initialSelection.filter(id => !group.members.includes(id)) : [...new Set([...initialSelection, ...group.members])]
      : [...group.members]
    emit('select-many', movingIds)
  }
  pointer = {
    pointerId: event.pointerId,
    button: event.button,
    mode: node ? 'node' : group ? 'group' : boxSelection ? 'marquee' : 'pan',
    quickCreate: boxSelection && !dismissing && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey,
    nodeId: node?.id ?? null,
    movingIds,
    initialSelection,
    shift: event.shiftKey,
    startX: point.x,
    startY: point.y,
    moved: false,
    spacePan: panMode,
    startCameraX: camera.x,
    startCameraY: camera.y,
  }
  dragPreview = null
  try {
    canvas.setPointerCapture(event.pointerId)
  } catch {}
  updateCursor()
  schedule()
}

function onPointerMove (event: PointerEvent): void {
  const point = eventPoint(event)
  if (!pointer) {
    updateHover(point)
    return
  }
  if (pointer.pointerId !== event.pointerId) return
  const session = pointer
  const deltaX = point.x - session.startX
  const deltaY = point.y - session.startY
  if (!session.moved && Math.hypot(deltaX, deltaY) >= DRAG_THRESHOLD) {
    session.moved = true
  }
  if (!session.moved) return
  if (session.mode === 'edge') return
  if (session.mode === 'node' || session.mode === 'group') {
    if (!session.movingIds.length || (session.nodeId && !session.movingIds.includes(session.nodeId))) return
    props.dragToEditor?.(event)
    dragPreview = { ids: dragPreview?.ids ?? new Set(session.movingIds), dx: deltaX / camera.zoom, dy: deltaY / camera.zoom }
    schedule()
    return
  }
  if (session.mode === 'marquee') {
    marquee.value = { left: Math.min(session.startX, point.x), top: Math.min(session.startY, point.y), width: Math.abs(deltaX), height: Math.abs(deltaY) }
    schedule()
    return
  }
  setCamera({
    x: session.startCameraX + deltaX,
    y: session.startCameraY + deltaY,
    zoom: camera.zoom,
  })
}

function onPointerUp (event: PointerEvent): void {
  if (!pointer || pointer.pointerId !== event.pointerId) return
  const session = pointer
  pointer = null
  releaseCapture(event.pointerId)
  if ((session.mode === 'node' || session.mode === 'group') && session.moved && dragPreview) {
    const preview = dragPreview
    if (!props.dragToEditor?.(event, true)) {
      emit('move-many', props.nodes.filter(node => preview.ids.has(node.id)).map(node => ({
        id: node.id, x: Math.round((node.x + preview.dx) * 100) / 100, y: Math.round((node.y + preview.dy) * 100) / 100
      })))
    }
  } else if (session.mode === 'marquee' && marquee.value) {
    emit('select-many', marqueeIds({ x: session.startX, y: session.startY }, eventPoint(event), session))
  } else if (session.mode === 'node' && session.nodeId && !session.moved && !session.shift) {
    if (session.nodeId !== playingVideoId.value) emit('node-click', session.nodeId)
  } else if (
    session.mode !== 'node' && session.mode !== 'group' && session.mode !== 'edge' &&
    !session.moved &&
    session.button === 0
  ) {
    if (!session.spacePan && !session.shift && props.selectedId !== null) emit('select', null)
    if (session.quickCreate) {
      const { startX: x, startY: y } = session
      emit('next-node', null, screenToWorld(camera, x, y), { x, y })
    }
  }
  dragPreview = null
  marquee.value = null
  updateHover(eventPoint(event))
  schedule()
}

function onPointerCancel (event: PointerEvent): void {
  cancelPointer(event.pointerId)
}

function onLostPointerCapture (event: PointerEvent): void {
  cancelPointer(event.pointerId)
}

function onPointerLeave (event: PointerEvent): void {
  if (pointer) return
  if (event.relatedTarget instanceof Element && event.relatedTarget.closest('.cc-port')) return
  if (hoverId !== null) {
    hoverId = null
    schedule()
  }
  updateCursor()
}

function onDoubleClick (event: MouseEvent): void {
  if (canvasTool.value === 'pan' || spaceHeld) return
  const point = eventPoint(event)
  const world = screenToWorld(camera, point.x, point.y)
  const node = hitTestNodes(props.nodes, world.x, world.y, mediaNodeRect)
  if (node) {
    emit('open', node.id)
  } else {
    fit()
  }
}

function onWheel (event: WheelEvent): void {
  if (!mounted) return
  event.preventDefault()
  if (pointer) return
  const point = eventPoint(event)
  if (!event.deltaY) return
  const factor = wheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey, viewport.height)
  setCamera(zoomCameraAt(camera, point.x, point.y, camera.zoom * factor))
}

function keyIsBlocked (active: Element | null): boolean {
  return active instanceof HTMLElement && Boolean(active.closest(
    'input, textarea, select, button, video, a, [contenteditable="true"], [role="textbox"]',
  ))
}

function onKeyDown (event: KeyboardEvent): void {
  if (event.isComposing || event.defaultPrevented) return
  const host = hostRef.value
  if (!host?.isConnected) return
  const active = document.activeElement
  const insideHost = active === host || (active instanceof Node && host.contains(active))
  const bodyActive = active === document.body || active === document.documentElement
  if (event.key === 'Escape') {
    if (shortcutsOpen.value) {
      shortcutsOpen.value = false
      event.preventDefault()
      return
    }
    if ((insideHost || bodyActive) && (selectedEdgeId || props.selectedId !== null)) {
      selectedEdgeId = null
      if (props.selectedId !== null) emit('select', null)
      schedule()
      event.preventDefault()
    }
    return
  }
  if (!insideHost || keyIsBlocked(active)) return
  if ((event.metaKey || event.ctrlKey) && !event.altKey) {
    const key = event.key.toLowerCase()
    if ((key === 'z' && event.shiftKey) || (event.ctrlKey && key === 'y' && !event.shiftKey)) {
      emit('redo')
      event.preventDefault()
      return
    }
    if (key === 'z') {
      emit('undo')
      event.preventDefault()
      return
    }
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'g') {
    emit('group', event.shiftKey)
    event.preventDefault()
    return
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return
  const key = event.key
  if (key === '?') {
    if (!event.repeat) shortcutsOpen.value = !shortcutsOpen.value
    event.preventDefault()
    return
  }
  if (key.toLowerCase() === 'a' && !event.shiftKey) {
    if (!event.repeat) emit('focus-agent')
    event.preventDefault()
    return
  }
  if (['v', 'h'].includes(key.toLowerCase())) {
    setCanvasTool(key.toLowerCase() === 'h' ? 'pan' : 'select')
    event.preventDefault()
    return
  }
  if (key === ' ') {
    if (!event.repeat) {
      spaceHeld = true
      updateCursor()
    }
    event.preventDefault()
    return
  }
  if (key === '+' || key === '=') {
    zoomAtCenter(1.25)
    event.preventDefault()
    return
  }
  if (key === '-' || key === '_') {
    zoomAtCenter(1 / 1.25)
    event.preventDefault()
    return
  }
  if (key === '1') {
    zoomAtCenter(1 / camera.zoom)
    event.preventDefault()
    return
  }
  if (key === '0') {
    fit()
    event.preventDefault()
    return
  }
  if (key === 'f' || key === 'F') {
    if (props.selectedId) focusNode(props.selectedId)
    event.preventDefault()
    return
  }
  if (key === 'Enter' && !selectedEdgeId && props.selectedId && props.selectedIds.length === 1 && !pointer) {
    if (!event.repeat) emit('open', props.selectedId)
    event.preventDefault()
    return
  }
  if (key === 'Delete' || key === 'Backspace') {
    if (!pointer && !event.repeat) {
      if (selectedEdgeId) {
        emit('remove-edge', selectedEdgeId)
        selectedEdgeId = null
      } else if (props.selectedIds.length) emit('remove-selection')
    }
    event.preventDefault()
    return
  }
  if (
    key !== 'ArrowLeft' &&
    key !== 'ArrowRight' &&
    key !== 'ArrowUp' &&
    key !== 'ArrowDown'
  ) {
    return
  }
  const node = props.nodes.find(item => item.id === props.selectedId)
  if (!node) return
  const originalX = finite(node.x, 0)
  const originalY = finite(node.y, 0)
  let x = originalX
  let y = originalY
  if (key === 'ArrowLeft') x -= NUDGE_STEP
  if (key === 'ArrowRight') x += NUDGE_STEP
  if (key === 'ArrowUp') y -= NUDGE_STEP
  if (key === 'ArrowDown') y += NUDGE_STEP
  const nextX = Math.round(x * 100) / 100
  const nextY = Math.round(y * 100) / 100
  if (nextX !== originalX || nextY !== originalY) {
    emit('move', node.id, nextX, nextY)
  }
  event.preventDefault()
}

function onKeyUp (event: KeyboardEvent): void {
  if (event.key !== ' ') return
  spaceHeld = false
  updateCursor()
}

function onWindowBlur (): void {
  spaceHeld = false
  if (pointer) cancelPointer()
  updateCursor()
}

onDeactivated(onWindowBlur)

onMounted(() => {
  mounted = true
  const canvas = canvasRef.value
  if (!canvas) return
  context2d = canvas.getContext('2d')
  if (!context2d) return
  readPalette()
  attach()
  syncSize(true)
  ensureInitialView()
  schedule()
  void initPixi()
})

onBeforeUnmount(() => {
  mounted = false
  if (rafId) {
    window.cancelAnimationFrame(rafId)
    rafId = 0
  }
  if (pointer) {
    releaseCapture(pointer.pointerId)
    pointer = null
  }
  dragPreview = null
  hoverId = null
  nodeEntries.clear()
  detach()
  destroyPixi()
  clearMedia()
  context2d = null
})

watch(
  () => props.nodes.length > 0,
  (hasNodes) => {
    if (hasNodes && !hasFitProject && viewport.width > 1 && viewport.height > 1) {
      fitInternal()
    }
    schedule()
  },
)

watch(locale, schedule)

watch(
  () => props.nodes.map(node => node.id),
  (ids, previousIds) => {
    updateNodeEntries(nodeEntries, previousIds, ids, performance.now(), !!reducedMotionQuery?.matches)
    schedule()
  },
  { immediate: true },
)

watch(
  [() => props.nodes, () => props.edges, () => props.selectedId, () => props.selectedIds],
  () => {
    if (props.selectedId !== null) selectedEdgeId = null
    if (hoverId && !props.nodes.some(node => node.id === hoverId)) hoverId = null
    schedule()
  },
  { deep: true },
)

defineExpose({
  fit,
  frameNodes,
  focus: focusNode,
  positionForNewNode,
  playVideo,
  pausedFrame,
  stopVideoPlayback,
  focusCanvas: () => hostRef.value?.focus({ preventScroll: true }),
  center,
})
</script>

<template>
  <div
    ref="hostRef"
    class="cc-viewport"
    role="region"
    aria-label="Creative canvas"
    tabindex="0"
  >
    <div v-for="frame in groupFrames" :key="frame.id" class="cc-group-frame" :class="{ selected: frame.selected }" aria-hidden="true"
      :style="{ left: `${frame.left}px`, top: `${frame.top}px`, width: `${frame.width}px`, height: `${frame.height}px` }">
      <span>{{ locale.startsWith('zh') ? '组' : 'Group' }}</span>
    </div>
    <canvas
      ref="canvasRef"
      class="cc-canvas"
      aria-hidden="true"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @lostpointercapture="onLostPointerCapture"
      @pointerleave="onPointerLeave"
      @dblclick="onDoubleClick"
    />
    <div ref="pixiHostRef" class="cc-pixi-host" aria-hidden="true" />
    <div v-if="playingVideoNode" class="cc-video-playback" :style="videoPlaybackStyle" role="group"
      :aria-label="isZh ? `正在画布中播放：${playingVideoNode.title}` : `Playing on canvas: ${playingVideoNode.title}`"
      @pointerdown.stop @pointermove.stop @pointerup.stop @pointercancel.stop @wheel.stop="onWheel"
      @keydown.esc.stop.prevent="stopVideoPlayback">
      <video ref="playback" :key="playingVideoNode.id" crossorigin="anonymous" :src="safeImageUrl(playingVideoNode.src) || undefined" controls :autoplay="autoplay" playsinline preload="auto"
        :aria-label="playingVideoNode.title" @error="emit('video-playback-error', playingVideoNode.id)" />
      <span class="cc-video-drag" :title="isZh ? '拖动视频或拖到剪辑' : 'Move video or drag to Edit'"
        @pointerdown.stop.prevent="onPointerDown($event, playingVideoNode)">
        <GripVertical :size="15" /><span>{{ playingVideoNode.title }}</span>
      </span>
      <UiButton as-child variant="custom"><button type="button" class="cc-video-playback-close" :aria-label="isZh ? '停止并关闭视频播放' : 'Stop and close video playback'"
        @pointerdown.stop @click.stop="stopVideoPlayback">×</button></UiButton>
    </div>
    <div v-if="marquee" class="cc-marquee" aria-hidden="true"
      :style="{ left: `${marquee.left}px`, top: `${marquee.top}px`, width: `${marquee.width}px`, height: `${marquee.height}px` }" />
    <svg v-if="wire" class="cc-wire" aria-hidden="true">
      <path :d="`M ${wire.start.x},${wire.start.y} C ${wire.start.x + 48},${wire.start.y} ${wire.end.x - 48},${wire.end.y} ${wire.end.x},${wire.end.y}`" />
    </svg>
    <UiButton v-for="port in ports" :key="`${port.id}:${port.side}`" as-child variant="custom"><button type="button" class="cc-port"
      :class="`cc-port-${port.side}`" :data-node-id="port.id" :style="{ left: `${port.x}px`, top: `${port.y}px` }"
      :aria-label="port.side === 'out' ? (isZh ? '连接或新建节点' : 'Connect or add node') : (isZh ? '连接输入节点' : 'Connect input')"
      :title="port.side === 'out' ? (isZh ? '拖动连线，点击添加节点' : 'Drag to connect or click to add') : (isZh ? '拖动连接输入' : 'Drag to connect input')"
      @pointerdown.stop="pointerOnPort($event, port)" @pointermove.stop="movePort" @pointerup.stop="finishPort"
      @pointercancel="cancelPort" @lostpointercapture="cancelPort" @click.stop="openPortFromKeyboard($event, port)">
      <Plus v-if="port.side === 'out'" :size="14" aria-hidden="true" /><span v-else />
    </button></UiButton>
    <UiButton v-if="edgeDeletePosition" as-child variant="custom"><button type="button" class="cc-edge-delete"
      :style="{ left: `${edgeDeletePosition.x}px`, top: `${edgeDeletePosition.y}px` }"
      :aria-label="isZh ? '删除这条连线' : 'Delete connection'"
      :title="isZh ? '删除连线 · Delete' : 'Delete connection · Delete'"
      @pointerdown.stop @dblclick.stop @click.stop="selectedEdgeId && emit('remove-edge', selectedEdgeId); selectedEdgeId = null; schedule()">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3h6M6 3V2h4v1m-6 2 .6 8.2h4.8L10 5M7 7v4m2-4v4" /></svg>
    </button></UiButton>
    <slot name="empty" />
    <div class="cc-dock">
      <div class="cc-hud" role="group" :aria-label="isZh ? '画布工具' : 'Canvas tools'" @dblclick.stop>
        <UiButton as-child variant="custom"><button type="button" class="cc-hud-button" :aria-pressed="canvasTool === 'select'"
          :aria-label="isZh ? '选择工具' : 'Select tool'" :data-tip="isZh ? '选择 · V' : 'Select · V'" @click="setCanvasTool('select')">
          <MousePointer2 aria-hidden="true" />
        </button></UiButton>
        <UiButton as-child variant="custom"><button type="button" class="cc-hud-button" :aria-pressed="canvasTool === 'pan'"
          :aria-label="isZh ? '平移工具' : 'Pan tool'" :data-tip="isZh ? '平移 · H' : 'Pan · H'" @click="setCanvasTool('pan')">
          <Hand aria-hidden="true" />
        </button></UiButton>
        <span class="cc-hud-divider" aria-hidden="true" />
        <UiButton as-child variant="custom"><button type="button" class="cc-hud-button" aria-label="Zoom out"
          :data-tip="isZh ? '缩小 · −' : 'Zoom out · −'" @click="zoomAtCenter(1 / 1.25)">
          <Minus aria-hidden="true" />
        </button></UiButton>
        <UiButton as-child variant="custom"><button type="button" class="cc-zoom-value"
          :aria-label="isZh ? '实际大小 ' + zoomLabel : 'Actual size ' + zoomLabel" :data-tip="isZh ? '恢复 100% · 1' : 'Actual size · 1'"
          @click="zoomAtCenter(1 / camera.zoom)">{{ zoomLabel }}</button></UiButton>
        <UiButton as-child variant="custom"><button type="button" class="cc-hud-button" aria-label="Zoom in"
          :data-tip="isZh ? '放大 · +' : 'Zoom in · +'" @click="zoomAtCenter(1.25)">
          <Plus aria-hidden="true" />
        </button></UiButton>
        <UiButton as-child variant="custom"><button type="button" class="cc-hud-button cc-fit-button" aria-label="Fit canvas to content"
          :data-tip="isZh ? '适应画布 · 0' : 'Fit all · 0'" @click="fit()">
          <Scan aria-hidden="true" />
        </button></UiButton>
        <span class="cc-hud-divider" aria-hidden="true" />
        <UiButton as-child variant="custom"><button type="button" class="cc-hud-button" :aria-expanded="shortcutsOpen" :aria-label="isZh ? '快捷键' : 'Keyboard shortcuts'"
          :data-tip="isZh ? '快捷键 · ?' : 'Shortcuts · ?'" @click="shortcutsOpen = !shortcutsOpen">
          <Keyboard aria-hidden="true" />
        </button></UiButton>
        <section v-if="shortcutsOpen" class="cc-shortcut-menu">
          <header><strong>{{ isZh ? '画布快捷键' : 'Canvas shortcuts' }}</strong>
            <UiButton as-child variant="custom"><button type="button" class="cc-hud-button" :aria-label="isZh ? '关闭' : 'Close'" @click="shortcutsOpen = false"><X aria-hidden="true" /></button></UiButton>
          </header>
          <dl class="cc-shortcuts">
            <div v-for="shortcut in shortcutRows" :key="shortcut.keys">
              <dt>{{ shortcut.label }}</dt><dd><kbd>{{ shortcut.keys }}</kbd></dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
    <p class="cc-sr-only">
      Creative canvas. V selects nodes by default; H enables the optional continuous pan fallback.
      Hold Space or use the middle mouse button to pan temporarily. Scroll to zoom.
      Shift-click to toggle selection. Ctrl or Command G groups; add Shift to ungroup.
      Double-click a node or press Enter to open it. Click a connection and press Delete to remove it. Press 0 to fit, F to focus the selected node, arrow keys to nudge it,
      and Escape to clear the selection.
    </p>
  </div>
</template>

<style scoped>
.cc-viewport {
  --cc-grid-spacing: 22px;
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--ui-canvas, #111214);
  background-image: radial-gradient(circle, color-mix(in srgb, var(--ui-muted, #a0a4ae) 22%, transparent) min(1px, calc(var(--cc-grid-spacing) * .75 / 22)), transparent min(1.3px, calc(var(--cc-grid-spacing) / 22)));
  background-size: var(--cc-grid-spacing) var(--cc-grid-spacing);
  color: var(--ui-ink, #f1f2f4);
  outline: none;
  user-select: none;
  -webkit-user-select: none;
  isolation: isolate;
  contain: layout paint;
}

.cc-wire { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.cc-wire path { fill: none; stroke: var(--ui-accent-ink, #a1adeb); stroke-width: 1.6; }
.cc-group-frame, .cc-marquee { position: absolute; pointer-events: none; border: 1px solid var(--ui-accent-ink, #a1adeb); }
.cc-group-frame { z-index: 0; border-radius: var(--ui-radius-control); border-color: color-mix(in srgb, var(--ui-muted) 24%, transparent); background: color-mix(in srgb, var(--ui-field) 68%, transparent); }
.cc-group-frame.selected { border-color: var(--ui-accent-ink, #a1adeb); }
.cc-group-frame span { display: block; padding: 5px 8px; color: var(--ui-muted); font: 600 12px/18px var(--font-ui); }
.cc-marquee { background: var(--app-accent-soft, color-mix(in srgb, var(--ui-primary, #5262b3) 16%, transparent)); }
.cc-port {
  position: absolute;
  z-index: 1;
  display: grid;
  place-items: center;
  transform: translate(-50%, -50%);
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--app-border-strong);
  border-radius: 50%;
  box-shadow: 0 2px 6px #0003;
  color: var(--ui-ink, #f1f2f4);
  background: var(--ui-field, #24262b);
  cursor: crosshair;
  touch-action: none;
  transition: background .14s, color .14s, border-color .14s;
}
.cc-port > * { pointer-events: none; }
.cc-port-in span { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.cc-port-out { border-color: color-mix(in srgb, var(--ui-accent-ink, #a1adeb) 55%, transparent); color: var(--ui-accent-ink, #a1adeb); }
.cc-port:hover, .cc-port:focus-visible { border-color: transparent; background: var(--ui-primary, #5262b3); color: var(--app-on-accent, #fff); }
.cc-edge-delete { position: absolute; z-index: 2; display: grid; place-items: center; width: 23px; height: 23px; padding: 0; transform: translate(-50%, -50%); border: 1px solid var(--ui-stroke); border-radius: 50%; background: var(--ui-floating); color: var(--ui-danger, #d65b5b); box-shadow: var(--ui-shadow-floating); cursor: pointer; }
.cc-edge-delete svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }

.cc-viewport:focus-visible {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-accent-ink, #a1adeb) 20%, transparent);
}

.cc-canvas {
  position: relative;
  z-index: 0;
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
  touch-action: none;
}

.cc-pixi-host {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.cc-pixi-host :deep(canvas) {
  display: block;
  width: 100%;
  height: 100%;
}

.cc-video-playback {
  position: absolute;
  z-index: 2;
  overflow: hidden;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: #05080d;
  box-shadow: var(--ui-shadow-floating);
}
.cc-video-playback video { display: block; width: 100%; height: 100%; object-fit: contain; }
.cc-video-drag {
  position: absolute;
  top: 6px;
  left: 6px;
  display: flex;
  align-items: center;
  gap: 3px;
  max-width: calc(100% - 44px);
  height: 24px;
  padding: 0 8px 0 4px;
  border-radius: 6px;
  background: #080b10bf;
  color: white;
  cursor: grab;
  touch-action: none;
  overflow: hidden;
  font-size: 12px;
}
.cc-video-drag svg { flex: none; }
.cc-video-drag span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cc-video-playback-close {
  position: absolute;
  top: 6px;
  right: 6px;
  display: grid;
  width: 24px;
  height: 24px;
  place-items: center;
  border: 1px solid color-mix(in srgb, white 35%, transparent);
  border-radius: 50%;
  color: white;
  background: color-mix(in srgb, #080b10 76%, transparent);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}

.cc-dock {
  position: absolute;
  inset: auto 16px 16px;
  z-index: 2;
  display: flex;
  pointer-events: none;
}
.cc-hud {
  position: relative;
  flex: none;
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 4px;
  color: var(--ui-muted, #a0a4ae);
  font: 12px/1.25 var(--font-ui, system-ui);
}
.cc-hud, .cc-shortcut-menu {
  border: 1px solid var(--ui-stroke, #313339);
  border-radius: 12px;
  background: color-mix(in srgb, var(--ui-surface, #191a1e) 96%, transparent);
  box-shadow: var(--ui-shadow-floating);
  backdrop-filter: blur(16px);
}
.cc-hud-button, .cc-zoom-value {
  position: relative;
  display: grid;
  place-items: center;
  width: 27px;
  height: 29px;
  border: 0;
  padding: 0;
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  transition: background-color .14s, color .14s;
}
.cc-zoom-value { width: auto; min-width: 43px; padding-inline: 3px; font-weight: 550; font-variant-numeric: tabular-nums; color: var(--ui-ink, #f1f2f4); }
.cc-hud-button svg { width: 16px; height: 16px; stroke-width: 1.8; }
.cc-hud-button:hover, .cc-zoom-value:hover { color: var(--ui-ink, #f1f2f4); background: var(--ui-field, #24262b); }
.cc-hud-button[aria-pressed=true], .cc-hud-button[aria-expanded=true] { background: var(--app-accent-soft, color-mix(in srgb, var(--ui-primary, #5262b3) 16%, transparent)); color: var(--ui-accent-ink, #a1adeb); }
.cc-hud-button:focus-visible, .cc-zoom-value:focus-visible { outline: 1px solid var(--ui-accent-ink, #a1adeb); outline-offset: 1px; }
.cc-hud-divider { width: 1px; height: 16px; margin: 0 3px; background: var(--ui-stroke, #313339); }
.cc-hud [data-tip]::after {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 11px);
  transform: translateX(-50%);
  content: attr(data-tip);
  pointer-events: none;
  white-space: nowrap;
  opacity: 0;
  padding: 6px 9px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--ui-stroke, #313339);
  border-radius: 7px;
  box-shadow: 0 3px 8px #0003;
  color: var(--ui-ink, #f1f2f4);
  background: var(--ui-field, #24262b);
}
.cc-hud [data-tip]:first-child::after { left: 0; transform: none; }
.cc-hud:not(:has(.cc-shortcut-menu)) [data-tip]:is(:hover, :focus-visible)::after { opacity: 1; transition: opacity .12s .32s; }
.cc-shortcut-menu { position: absolute; left: 0; bottom: calc(100% + 9px); width: min(282px, 90cqw); max-height: min(62vh, 390px); overflow: auto; padding: 9px 12px 12px; }
.cc-shortcut-menu header { display: flex; justify-content: space-between; align-items: center; color: var(--ui-ink, #f1f2f4); }
.cc-shortcuts { display: grid; gap: 8px; margin: 6px 0 0; padding: 10px 0 0; border-top: 1px solid var(--ui-stroke, #313339); }
.cc-shortcuts > div { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.cc-shortcuts dd { margin: 0; }
.cc-shortcuts kbd { display: block; padding: 2px 6px; border-radius: 5px; background: var(--ui-field, #24262b); color: var(--ui-ink, #f1f2f4); font: 11px/1.25 var(--font-ui, system-ui); white-space: nowrap; }

.cc-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@container (max-width: 520px) {
  .cc-dock { inset: auto 10px 10px; gap: 8px; }
  .cc-hud { margin-inline: auto; }
  .cc-zoom-value { max-width: 76px; overflow: clip; text-overflow: ellipsis; }
}
.cc-dock:has(.cc-shortcut-menu) .cc-hud { z-index: 1; }
</style>

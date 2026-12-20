import type { NodeAnchor, Point } from './CreativeCanvasViewport.vue'

export interface AssistantSpace {
  width: number
  height: number
  toolbar: number
  hud: { right: number; bottom: number } | null
  panel: boolean
}

export function assistantPosition (space: AssistantSpace, cardHeight: number, collapsed: boolean, pinned: Point | null, anchor?: NodeAnchor | null) {
  const { width, height, hud } = space
  const margin = Math.min(width <= 720 ? 10 : 16, width / 4, height / 4)
  const top = Math.max(margin, Math.min(space.toolbar, height / 2))
  const left = hud ? hud.right + 12 : margin
  const beside = width - left - margin >= (collapsed ? 220 : 380)
  const bottom = height - (hud && !beside ? hud.bottom : margin)
  const available = Math.max(0, bottom - top)
  const w = Math.max(0, Math.min(collapsed ? 272 : 480, width - margin - (beside ? left : margin)))
  const h = Math.min(cardHeight, available)
  const maxX = width - margin - w
  const maxY = bottom - h
  const clampX = (x: number) => Math.max(margin, Math.min(maxX, x))
  const clampY = (y: number) => Math.max(top, Math.min(maxY, y))
  let x = Math.max(beside ? left : margin, (width - w) / 2)
  let y = maxY
  if (pinned) {
    x = clampX(pinned.x)
    y = clampY(pinned.y)
  } else if (anchor && !space.panel) {
    x = clampX(anchor.x - w / 2)
    const below = anchor.bottom + 12
    const above = anchor.top - h - 12
    if (below <= maxY) y = below
    else if (above >= top) y = above
    else if (anchor.right + 12 <= maxX || anchor.left - w - 12 >= margin) {
      x = anchor.right + 12 <= maxX ? anchor.right + 12 : anchor.left - w - 12
      y = clampY((anchor.top + anchor.bottom - h) / 2)
    } else if (anchor.top - top > bottom - anchor.bottom) y = top
  }
  if (hud && x < left && y + h > height - hud.bottom) {
    if (beside && (!pinned || h > height - hud.bottom - top)) x = left
    else y = Math.max(top, height - hud.bottom - h)
  }
  return {
    x: Math.round(x), y: Math.round(y), width: Math.floor(w), available: Math.floor(available),
    inset: Math.ceil(Math.max(hud?.bottom ?? 0, !pinned && (!anchor || space.panel) ? height - y + 10 : 0)),
  }
}

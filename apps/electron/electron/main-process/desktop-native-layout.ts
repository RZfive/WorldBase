import type { Rectangle } from 'electron'

const gap = 8
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max))

export function desktopPanelHeight (height: number): number {
  return Number.isFinite(height) ? clamp(Math.ceil(height), 216, 540) : 520
}

/** Everything here is in Electron's device-independent screen coordinates. */
export function desktopPanelBounds (area: Rectangle, icon: Rectangle | undefined, requestedHeight: number): Rectangle {
  const inset = Math.min(gap, Math.floor(Math.min(area.width, area.height) / 4))
  const width = Math.min(368, area.width - 2 * inset)
  const height = Math.min(desktopPanelHeight(requestedHeight), area.height - 2 * inset)
  const left = area.x + inset
  const top = area.y + inset
  const right = area.x + area.width - inset - width
  const bottom = area.y + area.height - inset - height
  if (!icon || icon.width <= 0 || icon.height <= 0) return { x: right, y: top, width, height }

  const cx = icon.x + icon.width / 2
  const cy = icon.y + icon.height / 2
  const sideBar = cy > area.y && cy < area.y + area.height && (cx < area.x || cx > area.x + area.width)
  const x = sideBar ? (cx < area.x ? left : right) : cx - width / 2
  const y = sideBar ? cy - height / 2
    : cy < area.y + area.height / 2 ? icon.y + icon.height + gap : icon.y - height - gap
  return { x: clamp(Math.round(x), left, right), y: clamp(Math.round(y), top, bottom), width, height }
}

export function desktopBadge (count: number) {
  const total = Number.isSafeInteger(count) && count > 0 ? count : 0
  return {
    total,
    dock: total > 99 ? '99+' : total ? String(total) : '',
    // The Windows sprite has one 16-point cell for each digit and a final 9+.
    overlay: total ? { x: (Math.min(10, total) - 1) * 16, y: 0, width: 16, height: 16 } : null
  }
}

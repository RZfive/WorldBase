export interface DiagramView { zoom: number; x: number; y: number }
export const MIN_DIAGRAM_ZOOM = 0.05
export const MAX_DIAGRAM_ZOOM = 4

/** Keep the diagram point underneath the gesture origin stationary. */
export function zoomDiagramAt(view: DiagramView, zoom: number, anchor = {x: 0, y: 0}): DiagramView {
  const next = Math.min(MAX_DIAGRAM_ZOOM, Math.max(MIN_DIAGRAM_ZOOM, zoom))
  const ratio = next / view.zoom
  return {zoom: next, x: anchor.x - (anchor.x - view.x) * ratio, y: anchor.y - (anchor.y - view.y) * ratio}
}

export function diagramWheelDelta(event: {deltaX: number; deltaY: number; deltaMode: number; shiftKey: boolean}, pageHeight: number) {
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1
  const x = event.shiftKey && event.deltaX === 0 ? event.deltaY : event.deltaX
  const y = event.shiftKey && event.deltaX === 0 ? 0 : event.deltaY
  return {x: x * unit, y: y * unit}
}

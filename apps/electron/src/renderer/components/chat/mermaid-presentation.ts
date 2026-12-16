import { superellipseRectPath } from '../../lib/superellipse-icon'

/** Restyle default flowchart rectangles after layout, leaving their bounds and
 * edge attachment points intact. Decisions, circles and other semantic shapes
 * retain Mermaid's own geometry. Explicit node attributes/styles are preserved. */
export function presentMermaidSvg(svg: string): string {
  // Sequence, pie and other non-flowchart diagrams usually need no rewriting.
  if (!svg.includes('label-container') || !svg.includes('<rect')) return svg
  // Mermaid's foreignObject labels contain HTML void tags such as <br>.
  // XML parsing rejects those otherwise-valid diagrams; the browser's HTML
  // parser correctly switches namespaces inside SVG foreignObject content.
  const doc = new DOMParser().parseFromString(svg, 'text/html')
  const root = doc.querySelector('svg')
  if (!root) return svg
  let origin = true
  for (const rect of root.querySelectorAll<SVGRectElement>('.node > rect.basic.label-container')) {
    if (Number(rect.getAttribute('rx') || 0) > 0) continue
    const x = Number(rect.getAttribute('x') || 0)
    const y = Number(rect.getAttribute('y') || 0)
    const width = Number(rect.getAttribute('width'))
    const height = Number(rect.getAttribute('height'))
    if (![x,y,width,height].every(Number.isFinite) || width <= 0 || height <= 0) continue
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
    for (const attribute of rect.attributes) {
      if (!['x','y','width','height','rx','ry'].includes(attribute.name)) path.setAttribute(attribute.name, attribute.value)
    }
    path.classList.add('md-node-surface')
    path.setAttribute('d', superellipseRectPath(x,y,width,height,12))
    path.setAttribute('data-node-width',String(width))
    path.setAttribute('data-node-height',String(height))
    if (origin) {
      rect.parentElement?.classList.add('md-node-origin')
      origin = false
    }
    rect.replaceWith(path)
  }
  return origin ? svg : new XMLSerializer().serializeToString(root)
}

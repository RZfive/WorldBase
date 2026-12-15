import type { NormalizedDocumentRect } from './document-edit-types.js'

export const PDF_EDIT_LIMIT = 1000

// The PDF.js viewport uses the intersection of CropBox and MediaBox, then
// applies /Rotate. Convert the displayed bottom-left axes to PDF user space.
export function pdfViewport (media: NormalizedDocumentRect, crop: NormalizedDocumentRect, angle: number) {
  let x = Math.max(media.x, crop.x)
  let y = Math.max(media.y, crop.y)
  let w = Math.min(media.x + media.width, crop.x + crop.width) - x
  let h = Math.min(media.y + media.height, crop.y + crop.height) - y
  if (w <= 0 || h <= 0) ({ x, y, width: w, height: h } = media)
  const turn = ((angle % 360) + 360) % 360
  const matrices: Record<number, [number, number, number, number, number, number]> = {
    0: [1, 0, 0, 1, x, y],
    90: [0, 1, -1, 0, x + w, y],
    180: [-1, 0, 0, -1, x + w, y + h],
    270: [0, -1, 1, 0, x, y + h]
  }
  if (!matrices[turn]) throw new Error('Invalid PDF page rotation')
  return { width: turn % 180 ? h : w, height: turn % 180 ? w : h, matrix: matrices[turn] }
}

export function pdfRect ({ width, height }: { width: number; height: number }, r: NormalizedDocumentRect) {
  if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
    r.x < 0 || r.y < 0 || r.width <= 0 || r.height <= 0 ||
    r.x + r.width > 1.000001 || r.y + r.height > 1.000001) throw new Error('Invalid PDF edit bounds')
  return { x: r.x * width, y: (1 - r.y - r.height) * height, width: r.width * width, height: r.height * height }
}

// Preserve explicit line breaks and shrink to fit rather than dropping the last lines.
export function pdfTextLayout (text: string, fontSize: number, width: number, height: number, measure: (line: string) => number) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n')
  const widest = lines.reduce((max, line) => Math.max(max, measure(line)), 1)
  const size = Math.min(fontSize, width / widest, height / (lines.length * 1.2))
  return { lines, size, lineHeight: size * 1.2 }
}

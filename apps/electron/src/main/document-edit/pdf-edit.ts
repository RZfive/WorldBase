import fs from 'node:fs/promises'
import path from 'node:path'
import fontkit from '@pdf-lib/fontkit'
import {
  PDFDocument, StandardFonts, concatTransformationMatrix, degrees, popGraphicsState,
  pushGraphicsState, rgb, type PDFFont
} from 'pdf-lib'
import type { PdfEditOperation } from '../../shared/document-edit-types.js'
import { PDF_EDIT_LIMIT, pdfRect, pdfTextLayout, pdfViewport } from '../../shared/pdf-layout.js'

function color (value: string) {
  if (!/^#[a-f0-9]{6}$/i.test(value)) throw new Error('Invalid PDF color')
  const channel = (i: number) => parseInt(value.slice(i, i + 2), 16) / 255
  return rgb(channel(1), channel(3), channel(5))
}

function fontResolver (doc: PDFDocument) {
  doc.registerFontkit(fontkit)
  const windows = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts')
  // pdf-lib expects individual fonts, not macOS/Linux TrueType collections.
  const paths = process.platform === 'win32'
    ? ['Deng.ttf', 'simhei.ttf', 'arial.ttf'].map(file => path.join(windows, file))
    : process.platform === 'darwin'
      ? ['/System/Library/Fonts/Supplemental/Arial Unicode.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf']
      : ['/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']
  let latin: PDFFont | undefined
  const fonts: { font: PDFFont; supported: Set<number> }[] = []
  return async (text: string): Promise<PDFFont> => {
    if (/^[\t\r\n\x20-\x7e]*$/.test(text)) return latin ??= await doc.embedFont(StandardFonts.Helvetica)
    const points = Array.from(text.replace(/[\t\r\n]/g, ''), char => char.codePointAt(0)!)
    for (;;) {
      const matching = fonts.find(({ supported }) => points.every(p => supported.has(p)))
      if (matching) return matching.font
      const candidate = paths.shift()
      if (!candidate) throw new Error('PDF_FONT_UNAVAILABLE')
      const bytes = await fs.readFile(candidate).catch(() => null)
      if (!bytes) continue
      const font = await doc.embedFont(bytes, { subset: true })
      fonts.push({ font, supported: new Set(font.getCharacterSet()) })
    }
  }
}

export async function editPdf (source: Uint8Array, operations: PdfEditOperation[]) {
  if (operations.length > PDF_EDIT_LIMIT) throw new Error('PDF_EDIT_LIMIT')
  const doc = await PDFDocument.load(source, { updateMetadata: false })
  const fontFor = fontResolver(doc)
  for (const operation of operations) {
    if (!Number.isInteger(operation.pageIndex) || operation.pageIndex < 1 || operation.pageIndex > doc.getPageCount()) {
      throw new Error('Invalid PDF page number')
    }
    const page = doc.getPage(operation.pageIndex - 1)
    const angle = page.getRotation().angle
    if (operation.type === 'pdf_rotate_page') {
      page.setRotation(degrees((angle + 450) % 360))
      continue
    }

    const viewport = pdfViewport(page.getMediaBox(), page.getCropBox(), angle)
    const rect = pdfRect(viewport, operation.rect)
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...viewport.matrix))
    if (operation.type === 'pdf_mark') {
      if (operation.kind === 'highlight') page.drawRectangle({ ...rect, color: color(operation.color), opacity: 0.36 })
      else if (operation.kind === 'frame') page.drawRectangle({ ...rect, borderColor: color(operation.color), borderWidth: 1.5 })
      else throw new Error('Unsupported PDF mark')
    } else if (operation.type === 'pdf_replace_text') {
      if (typeof operation.afterText !== 'string' || !operation.afterText.trim() || operation.afterText.length > 4000 ||
        !Number.isFinite(operation.fontSize) || operation.fontSize < 4 || operation.fontSize > 144) throw new Error('Invalid PDF text')
      const font = await fontFor(operation.afterText)
      const layout = pdfTextLayout(operation.afterText, operation.fontSize, rect.width, rect.height, line => font.widthOfTextAtSize(line, 1))
      if (layout.size < 2) throw new Error('PDF_TEXT_OVERFLOW')
      if (operation.backgroundColor !== 'transparent') {
        page.drawRectangle({ ...rect, color: color(operation.backgroundColor) })
      }
      layout.lines.forEach((line, index) => {
        if (line) page.drawText(line, {
          x: rect.x, y: rect.y + rect.height - layout.size * 0.94 - index * layout.lineHeight,
          size: layout.size, font, color: color(operation.color)
        })
      })
    } else if (operation.type === 'pdf_insert_image') {
      const { mimeType, bytes } = operation.image
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.byteLength > 32 * 1024 * 1024 ||
        !['image/png', 'image/jpeg'].includes(mimeType)) throw new Error('Invalid PDF image')
      const embedded = mimeType === 'image/png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes)
      page.drawImage(embedded, rect)
    } else throw new Error('Unsupported PDF operation')
    page.pushOperators(popGraphicsState())
  }
  const bytes = await doc.save({ updateFieldAppearances: false })
  const checked = await PDFDocument.load(bytes, { updateMetadata: false })
  if (checked.getPageCount() !== doc.getPageCount()) throw new Error('Invalid PDF output')
  return bytes
}

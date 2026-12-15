import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PDFDocument, degrees } from 'pdf-lib'
import sharp from 'sharp'
import { pdfViewport, pdfRect, pdfTextLayout } from '../src/shared/pdf-layout.ts'
import { exportDocumentCopy, readDocumentEditImage } from '../src/main/document-edit/document-edit-service.ts'

const box = { x: 20, y: 40, width: 250, height: 400 }
const area = { x: 0.2, y: 0.25, width: 0.5, height: 0.125 }
const mark = { type: 'pdf_mark', pageIndex: 1, kind: 'highlight', rect: area, color: '#ffbd12' }
const text = { type: 'pdf_replace_text', beforeText: '', afterText: 'Spring\nLibrary', pageIndex: 1, rect: area, color: '#127248', fontSize: 14, backgroundColor: 'transparent' }
const rotate = { type: 'pdf_rotate_page', pageIndex: 1 }
async function fixture (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-pdf-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const doc = await PDFDocument.create()
  const page = doc.addPage([320, 480])
  page.setCropBox(20, 40, 250, 400)
  page.setRotation(degrees(90))
  page.drawText('Keep this line', { x: 30, y: 160 })
  doc.addPage()
  const bytes = Buffer.from(await doc.save())
  const source = path.join(root, 'source.pdf'), output = path.join(root, 'copy.pdf')
  await fs.writeFile(source, bytes)
  return { root, source, output, bytes, sha: createHash('sha256').update(bytes).digest('hex') }
}

test('PDF editor maps visual coordinates through all four rotations and intersects crop and media', () => {
  const media = { x: 0, y: 0, width: 270, height: 440 }
  const crop = { ...box, width: 300, height: 490 }
  for (const [angle, matrix, w, h] of [
    [0, [1, 0, 0, 1, 20, 40], 250, 400], [90, [0, 1, -1, 0, 270, 40], 400, 250],
    [180, [-1, 0, 0, -1, 270, 440], 250, 400], [-90, [0, -1, 1, 0, 20, 440], 400, 250]
  ]) {
    const actual = pdfViewport(media, crop, angle)
    assert.deepEqual(actual, { matrix, width: w, height: h })
    assert.deepEqual(pdfRect(actual, area), { x: 0.2 * w, y: 0.625 * h, width: w / 2, height: h / 8 })
  }
  assert.throws(() => pdfRect(box, { ...area, x: Number.NaN }))
  assert.throws(() => pdfRect(box, { ...area, y: 1 }))
  const layout = pdfTextLayout('One\r\nTwo\nThree', 16, 40, 30, line => line.length)
  assert.deepEqual(layout.lines, ['One', 'Two', 'Three'])
  assert.ok(layout.lineHeight * 3 <= 30 && layout.size * 5 <= 40)
})

test('a saved PDF keeps both pages, original text, crop and image, with searchable multi-line additions', async t => {
  const { root, source, output, sha, bytes } = await fixture(t)
  const file = path.join(root, 'test.png')
  await sharp({ create: { width: 10, height: 5, channels: 3, background: '#637ace' } }).png().toFile(file)
  const image = await readDocumentEditImage(file)
  assert.equal(image.width, 10)
  await exportDocumentCopy(source, output, 'pdf', [
    mark, text, rotate, { ...mark, kind: 'frame' }, { type: 'pdf_insert_image', rect: area, pageIndex: 2, image }
  ], { sourceSha256: sha, exclusive: true })
  assert.deepEqual(await fs.readFile(source), bytes)
  const saved = await fs.readFile(output)
  const doc = await PDFDocument.load(saved)
  assert.equal(doc.getPageCount(), 2)
  assert.equal(doc.getPage(0).getRotation().angle, 180)
  assert.deepEqual(doc.getPage(0).getCropBox(), box)
  assert.match(doc.getPage(1).node.Resources().toString(), /Image/)
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({ data: new Uint8Array(saved), useSystemFonts: true })
  try {
    const page = await (await task.promise).getPage(1)
    const parts = (await page.getTextContent()).items.map(item => item.str).join('')
    assert.match(parts, /Keep this line/)
    assert.match(parts, /Spring/)
    assert.match(parts, /Library/)
  } finally { await task.destroy() }
})

test('source aliases, changed originals, existing destinations and bad edits fail without touching either file', async t => {
  const { source, output, sha, bytes } = await fixture(t)
  await fs.link(source, output)
  await assert.rejects(exportDocumentCopy(source, output, 'pdf', [mark]), /copy/)
  await fs.unlink(output)
  await fs.writeFile(output, 'other')
  await assert.rejects(exportDocumentCopy(source, output, 'pdf', [mark], { sourceSha256: 'stale' }), /DOCUMENT_SOURCE_CHANGED/)
  await assert.rejects(exportDocumentCopy(source, output, 'pdf', [mark], { sourceSha256: sha, exclusive: true }), /EEXIST/)
  for (const op of [{ ...mark, pageIndex: 3 }, { ...mark, kind: 'other' }, { ...mark, rect: { ...area, x: -1 } },
    { ...text, afterText: 'abc'.repeat(1000) }, { ...mark, type: 'pdf_unknown' }]) {
    await assert.rejects(exportDocumentCopy(source, output, 'pdf', [op]))
  }
  assert.equal(await fs.readFile(output, 'utf8'), 'other')
  assert.deepEqual(await fs.readFile(source), bytes)
})

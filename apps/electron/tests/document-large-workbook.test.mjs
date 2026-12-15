import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { parseDocument, parseDocumentBuffer } from '../src/main/document-workbench/document-parser.ts'
import { DocumentStore } from '../src/main/document-workbench/document-store.ts'
import { loadWorkbookPage } from '../src/main/document-workbench/workbook-client.ts'
import { readDocumentRenderAsset } from '../src/main/document-preview/document-render-service.ts'

async function fixture (t, rows, extra = '', compression = 'DEFLATE') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-workbook-test-'))
  t.after(() => fs.rm(dir, { force: true, recursive: true }))
  const file = path.join(dir, 'data.xlsx')
  const wb = new ExcelJS.Workbook()
  wb.addWorksheet('Sales').addRow(['Orders'])
  wb.addWorksheet('Hidden', { state: 'veryHidden' }).addRow(['not for preview'])
  wb.addWorksheet('Detail').addRow(['Second sheet'])
  const zip = await JSZip.loadAsync(await wb.xlsx.writeBuffer())
  zip.file('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    rows + '</sheetData>' + extra + '</worksheet>')
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression })
  await fs.writeFile(file, bytes)
  return { file, bytes }
}

test('sparse sheets use real coordinates, skip hidden sheets and never read the SQLite file as an HTML asset', async t => {
  const xml = '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="X1"><v>24</v></c><c r="Y1"><v>25</v></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><r><t>A &amp; </t></r><r><t>B</t></r></is></c>' +
    '<c r="B2" t="b"><v>0</v></c><c r="C2"><f>B2+0</f><v>0</v></c><c r="D2" t="e"><v>#N/A</v></c></row>' +
    '<row r="3"><c r="B3" t="inlineStr"><is><t>' + '长'.repeat(4000) + '</t></is></c></row>' +
    '<row r="1048576"><c r="XFD1048576"><v>99</v></c></row>'
  const { file, bytes } = await fixture(t, xml, '', 'STORE')
  assert.ok(bytes.length < 50_000)
  const artifact = await parseDocument(file)
  const { render } = artifact
  const store = new DocumentStore()
  store.addArtifact(artifact)
  t.after(() => store.removeArtifact(artifact.id))
  assert.equal(render.kind, 'workbook')
  assert.deepEqual(render.sheets, [
    { name: 'Sales', rowCount: 1048576, columnCount: 16384 },
    { name: 'Detail', rowCount: 1, columnCount: 1 }
  ])
  assert.ok(artifact.excerptOnly)
  assert.match(store.buildFileContextPrompt([artifact.id]), /节选/)
  assert.doesNotMatch(artifact.plainText, /not for preview/)
  assert.equal(await readDocumentRenderAsset({ ...render, mimeType: 'text/html' }), null)
  const first = await loadWorkbookPage(render, 0, 1, 1)
  assert.equal(first.rows.length, 100)
  assert.equal(first.rows[0].length, 24)
  assert.equal(first.rows[0][0], 'Orders')
  assert.deepEqual(first.rows[1].slice(0, 4), ['A & B', 'false', '0 (=B2+0)', '#N/A'])
  assert.equal(first.truncated, true)
  assert.equal(first.rows[2][1].length, 2048)
  assert.ok(first.rows[2][1].endsWith('…'))
  assert.deepEqual((await loadWorkbookPage(render, 0, 1, 24)).rows[0].slice(0, 2), ['24', '25'])
  assert.deepEqual((await loadWorkbookPage(render, 0, 1048576, 16384)).rows, [['99']])
  assert.deepEqual((await loadWorkbookPage(render, 1, 1, 1)).rows, [['Second sheet']])
  for (const args of [[-1, 1, 1], [2, 1, 1], [1, 2, 1], [1, 1, 2], [0, 0, 1], [0, 1.5, 1], [0, 1, NaN]]) {
    await assert.rejects(loadWorkbookPage(render, ...args), /Invalid workbook page/)
  }
  await assert.rejects(loadWorkbookPage({ ...render, assetPath: file }, 0, 1, 1), /Invalid workbook page/)
  store.removeArtifact(artifact.id)
  await assert.rejects(loadWorkbookPage(render, 0, 1, 1))
  await assert.rejects(fs.access(render.assetPath))
  assert.deepEqual(await fs.readFile(file), bytes)
})

test('compressed dense sheets keep the event loop running and bound both artifact and attachment samples', async t => {
  const rows = Array.from({ length: 3001 }, (_, n) => '<row r="' + (n + 1) + '">' +
    Array.from('ABCDEFGHIJKL', col => '<c r="' + col + (n + 1) + '"><v>' + (n + 1) + '</v></c>').join('') + '</row>').join('')
  const { file, bytes } = await fixture(t, rows)
  let ticks = 0
  const timer = setInterval(() => ticks++, 5)
  const artifact = await parseDocument(file).finally(() => clearInterval(timer))
  assert.ok(ticks > 2)
  assert.equal(artifact.render.kind, 'workbook')
  assert.equal(artifact.nodes[0].children.length, 100)
  assert.ok(JSON.stringify(artifact).length < 100_000)
  const last = await loadWorkbookPage(artifact.render, 0, 3001, 1)
  assert.deepEqual(last.rows, [Array(12).fill('3001')])
  assert.equal(last.truncated, false)
  for (const sample of [await parseDocument(file, { excerpt: true }), await parseDocumentBuffer(bytes, { fileName: 'sample.xlsx' })]) {
    assert.equal(sample.render, undefined)
    assert.equal(sample.excerptOnly, true)
    assert.equal(sample.nodes[0].children.length, 100)
    assert.match(sample.plainText, /Second sheet/)
  }
})

test('huge merges and repeated shared text bypass dense rendering even on a small archive', async t => {
  const { file } = await fixture(t, '<row r="1"><c r="A1"><v>1</v></c></row>',
    '<mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells>')
  assert.equal((await parseDocument(file)).render.kind, 'workbook')
  const book = new ExcelJS.Workbook()
  const sheet = book.addWorksheet('Repeated')
  sheet.addRow(['x'.repeat(10000)])
  for (let i = 0; i < 80; ++i) sheet.addRow([i])
  await book.xlsx.writeFile(file)
  const repeated = await parseDocument(file)
  assert.equal(repeated.render.kind, 'workbook')
  assert.ok(repeated.plainText.length < 2000)
})

test('failed workbooks do not stall subsequent imports and ordinary files keep editable HTML with a source hash', async t => {
  const { file } = await fixture(t, '<row r="1"><c r="A1"><v>42</v></c></row>')
  const broken = parseDocumentBuffer(Buffer.from('not a ZIP'), { fileName: 'bad.xlsx' })
  const good = parseDocument(file)
  await assert.rejects(broken)
  const artifact = await good
  assert.equal(artifact.render.kind, 'html')
  assert.match(artifact.sourceSha256, /^[a-f0-9]{64}$/)
  assert.match(await fs.readFile(artifact.render.assetPath, 'utf8'), /data-office-cell="A1"/)
  assert.equal(artifact.excerptOnly, undefined)
})

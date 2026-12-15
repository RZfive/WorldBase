import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import ExcelJS from 'exceljs'
import { readUploadedAttachmentFromBuffer } from '../electron/main-process/media/attachments.ts'
import { buildExcelHtmlPreview } from '../src/main/document-preview/excel-html-preview.ts'
import { parseExcelToNodes } from '../src/main/document-workbench/document-parser-excel.ts'
import { readExcelFile } from '../src/main/document-workbench/office-utils.ts'

test('Excel attachment and file summaries retain formulas, cached zero/false and rich text', async t => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Revenue')
  sheet.addRow(['Month', 'Actual', 'Forecast', 'Flag', 'Class', 'Total', 'Error'])
  sheet.addRow([
    'May', 35, { formula: 'B2-35', result: 0 }, { formula: 'B2<0', result: false },
    { richText: [{ text: 'New ', font: { bold: true } }, { text: 'client' }] },
    { formula: 'SUM(B2:C2)' }, { error: '#N/A' }
  ])
  sheet.addRow(['Jun', 10, { formula: 'B3+5', result: 15 }, true, '001', { formula: 'SUM(B3:C3)', result: 25 }])
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  const [node] = await parseExcelToNodes(bytes)
  assert.deepEqual(node.children[1].meta.cells,
    ['May', '35', '0 (=B2-35)', 'false (=B2<0)', 'New client', '=SUM(B2:C2)', '#N/A'])
  const upload = await readUploadedAttachmentFromBuffer(bytes, { fileName: 'sales.xlsx' })
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-sales-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'sales.xlsx')
  await fs.writeFile(file, bytes)
  const html = await fs.readFile(await buildExcelHtmlPreview(file), 'utf8')
  assert.match(html, /data-office-cell="C2"[^>]*data-office-text="=B2-35"[^>]*>0<\/td>/)
  assert.match(html, /data-office-cell="D2"[^>]*data-office-text="=B2&lt;0"[^>]*>false<\/td>/)
  assert.match(html, /data-office-cell="F2"[^>]*>=SUM\(B2:C2\)<\/td>/)
  for (const text of [upload.content, await readExcelFile(file)]) {
    for (const value of ['0 (=B2-35)', 'false (=B2<0)', 'New client', '=SUM(B2:C2)', '#N/A', '15 (=B3+5)', '001']) {
      assert.ok(text.includes(value), `missing ${value} in ${text}`)
    }
    assert.doesNotMatch(text, /"richText"|"formula"/)
  }
})

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import type { WorkbookJob } from './workbook-client.js'
import { openArchive, sheetsFor, canUseOfficeGrid } from './workbook-archive.js'
import { indexWorkbook, readPage } from './workbook-pages.js'
import { nodesFromWorkbook, WorkbookRequiresPaging } from './excel-values.js'

async function parse (job: Extract<WorkbookJob, { type: 'parse' }>) {
  const { input, indexPath, htmlPath, labels } = job
  const source = typeof input === 'string' ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  const book = await openArchive(source)
  try {
    const parts = await sheetsFor(book)
    const size = typeof source === 'string' ? (await fs.stat(source)).size : source.byteLength
    if (size <= 8 * 1024 * 1024 && await canUseOfficeGrid(book, parts)) {
      const bytes = typeof source === 'string' ? await fs.readFile(source) : source
      const { default: ExcelJS } = await import('exceljs')
      const workbook = new ExcelJS.Workbook()
      await workbook.xlsx.load(bytes as never)
      try {
        const nodes = nodesFromWorkbook(workbook)
        if (htmlPath && typeof source === 'string' && !(await fs.stat(htmlPath).catch(() => null))) {
          const { renderWorkbookHtml } = await import('../document-preview/excel-html-renderer.js')
          const html = await renderWorkbookHtml(workbook, bytes, source, labels)
          if (html.length > 8 * 1024 * 1024) throw new WorkbookRequiresPaging()
          await fs.mkdir(path.dirname(htmlPath), { recursive: true })
          const temp = htmlPath + '.' + randomUUID()
          try {
            await fs.writeFile(temp, html, { flag: 'wx' })
            await fs.rename(temp, htmlPath)
          } finally { await fs.rm(temp, { force: true }) }
        }
        return { nodes, sourceSha256: createHash('sha256').update(bytes).digest('hex') }
      } catch (error) {
        if (!(error instanceof WorkbookRequiresPaging)) throw error
      }
    }
    return { ...await indexWorkbook(book, parts, indexPath), excerptOnly: true }
  } finally { book.zip.close() }
}

async function execute (job: WorkbookJob) {
  if (job.type === 'page') return readPage(job.indexPath, job.sheet, job.size, job.rowStart, job.columnStart)
  return parse(job)
}

void execute(workerData).then(
  result => parentPort!.postMessage({ result }),
  error => parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) })
)

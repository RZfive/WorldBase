import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { WorkbookPage, WorkbookSheet } from '../../shared/workbook-page.js'
import type { DocumentNode, DocumentRenderPreview } from './document-types.js'
import { resolveHtmlPreviewCachePath } from '../document-preview/preview-cache.js'
import { t } from '../i18n/main-i18n.js'

export type WorkbookJob =
  | { type: 'parse'; input: string | Uint8Array; htmlPath?: string; indexPath?: string; labels: { notice: string; empty: string } }
  | { type: 'page'; indexPath: string; sheet: number; size: WorkbookSheet; rowStart: number; columnStart: number }
interface WorkbookResult {
  nodes: DocumentNode[]
  sourceSha256?: string
  excerptOnly?: boolean
  render?: DocumentRenderPreview
}

// Indexing and reading have separate queues: opening another file should never
// block page turns. Limit simultaneous decompression, including attachment reads.
const pending = { parse: Promise.resolve(), page: Promise.resolve() }
function run<T> (job: WorkbookJob): Promise<T> {
  const next = pending[job.type].then(() => new Promise<T>((resolve, reject) => {
    const fromSource = import.meta.url.endsWith('.ts')
    const url = new URL(fromSource ? './workbook-worker.ts' : './workbook-worker.cjs', import.meta.url)
    const worker = new Worker(url, {
      workerData: job,
      execArgv: fromSource
        ? ['--experimental-strip-types', '--import', new URL('../../../tests/register-ts-hooks.mjs', import.meta.url).href]
        : [],
      resourceLimits: { maxOldGenerationSizeMb: 256 }
    })
    const timer = setTimeout(() => {
      void worker.terminate()
      reject(new Error('Workbook processing timed out'))
    }, job.type === 'page' ? 15_000 : 180_000)
    worker.once('message', ({ result, error }) => {
      clearTimeout(timer)
      if (error) reject(new Error(error))
      else resolve(result)
    })
    worker.once('error', reject)
    worker.once('exit', code => {
      clearTimeout(timer)
      reject(new Error('Workbook worker exited before replying (' + code + ')'))
    })
  }))
  pending[job.type] = next.then(() => {}, () => {})
  return next
}

let sessionDir: string | undefined
function newIndexPath () {
  if (!sessionDir) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'worldbase-workbook-'))
    sessionDir = dir
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  }
  return path.join(sessionDir, randomUUID() + '.sqlite')
}

function indexFor (render?: DocumentRenderPreview) {
  if (render?.kind !== 'workbook' || !render.assetPath || !sessionDir ||
    path.dirname(render.assetPath) !== sessionDir || !render.assetPath.endsWith('.sqlite')) return
  return render.assetPath
}

export function releaseWorkbookIndex (render?: DocumentRenderPreview) {
  const file = indexFor(render)
  if (file) void fs.rm(file, { force: true }).catch(() => {})
}

export async function readWorkbook (input: string | Buffer, excerpt = false): Promise<WorkbookResult> {
  const file = typeof input === 'string' ? input : undefined
  const before = file && await fs.stat(file)
  const htmlPath = file && !excerpt ? (await resolveHtmlPreviewCachePath(file)) + '.grid-v5.html' : undefined
  const indexPath = htmlPath ? newIndexPath() : undefined
  try {
    const { sheets, ...result } = await run<WorkbookResult & { sheets?: WorkbookSheet[] }>({
      type: 'parse', input, htmlPath, indexPath,
      labels: { notice: t('mainDialog.excelPreviewTruncated'), empty: t('mainDialog.emptyDocumentPreviewText') }
    })
    if (file && before) {
      const after = await fs.stat(file)
      if (before.mtimeMs !== after.mtimeMs || before.size !== after.size || before.ino !== after.ino) {
        throw new Error('Workbook changed while reading')
      }
    }
    if (htmlPath) {
      result.render = {
        ...(sheets ? { kind: 'workbook', sheets, assetPath: indexPath }
          : { kind: 'html', mimeType: 'text/html; charset=utf-8', assetPath: htmlPath }),
        status: 'ready', source: 'generated', generatedAt: new Date().toISOString()
      }
    }
    return result
  } catch (error) {
    if (indexPath) await fs.rm(indexPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function loadWorkbookPage (
  render: DocumentRenderPreview | undefined, sheet: number, rowStart: number, columnStart: number
): Promise<WorkbookPage> {
  const indexPath = indexFor(render)
  const size = render?.sheets?.[sheet]
  if (!indexPath || !size || ![sheet, rowStart, columnStart].every(Number.isSafeInteger) ||
    sheet < 0 || rowStart < 1 || rowStart > size.rowCount || columnStart < 1 || columnStart > size.columnCount) {
    throw new Error('Invalid workbook page')
  }
  return run({ type: 'page', indexPath, sheet, size, rowStart, columnStart })
}

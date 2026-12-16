import hljs from 'highlight.js'

// Folder views live in KeepAlive and can also be mounted by the canvas. Share
// one lazy worker across them. A failed load (e.g. file URL policy) falls back
// to the same local renderer used for languages outside the worker's subset.
let worker: Worker | null | undefined
let nextId = 0
const pending = new Map<number, (html: string | null) => void>()

function stopWorker () {
  worker?.terminate()
  worker = null
  for (const resolve of pending.values()) resolve(null)
  pending.clear()
}

function highlightInWorker (code: string, language: string): Promise<string | null> | null {
  if (worker === null || typeof Worker === 'undefined') return null
  if (!worker) {
    try {
      worker = new Worker(new URL('./code-highlight.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data: { id, html } }) => {
        pending.get(id)?.(html)
        pending.delete(id)
      }
      worker.onerror = stopWorker
      worker.onmessageerror = stopWorker
    } catch {
      stopWorker()
      return null
    }
  }
  const id = ++nextId
  return new Promise(resolve => {
    pending.set(id, resolve)
    try { worker!.postMessage({ id, code, language }) } catch { stopWorker() }
  })
}

/** A multi-line token may span several virtual rows. Close and reopen nested
 * highlighting spans so each individual row is valid, independent HTML. */
export async function highlightCodeBlock (code: string, language: string): Promise<string[]> {
  let html = await highlightInWorker(code, language)
  if (html === null) {
    await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    html = hljs.highlight(code, { language, ignoreIllegals: true }).value
  }
  const spans: string[] = []
  return html.split('\n').map(line => {
    const prefix = spans.join('')
    for (const [tag] of line.matchAll(/<span [^>]*>|<\/span>/g)) {
      if (tag === '</span>') spans.pop()
      else spans.push(tag)
    }
    return prefix + line + '</span>'.repeat(spans.length)
  })
}

import { MAX_RICH_MARKDOWN_LENGTH } from '../../../../shared/text-document.js'

// Textareas use LF internally. Preserve the original BOM and newline convention
// on export, including byte-for-byte round trips for untouched mixed line ends.
export function editableText (source: string): string {
  return source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

export function textForCopy (source: string, body: string): string {
  if (body === editableText(source)) return source
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : ''
  const lineBreak = source.match(/\r\n?|\n/)?.[0] ?? '\n'
  return bom + (lineBreak === '\n' ? body : body.replace(/\n/g, lineBreak))
}

// Like the Office editor, keep unsaved typing only in this renderer window and
// restore it only when the exact same source revision is opened again.
const drafts = new Map<string, { source: string; body: string }>()

export function rememberTextDraft (id: string, source: string, body?: string): void {
  if (body === undefined) drafts.delete(id)
  else drafts.set(id, { source, body })
}

export function readTextDraft (id: string, source: string): string | undefined {
  const entry = drafts.get(id)
  return entry?.source === source ? entry.body : undefined
}

export interface DelimitedPreview {
  rows: string[][]
  columns: number
  truncated: boolean
}

// Parse only the on-screen preview. The editor and export always use the entire
// source, preserving empty cells, quoted newlines and formula-like text.
export function delimitedPreview (source: string, delimiter: ',' | '\t'): DelimitedPreview | undefined {
  const rows: string[][] = []
  let columns = 0
  let offset = 0
  let truncated = false
  while (offset < source.length) {
    if (rows.length >= 500 || offset >= MAX_RICH_MARKDOWN_LENGTH) {
      truncated = true
      break
    }
    const row: string[] = []
    while (true) {
      const start = offset
      let value: string
      if (source[offset] === '"') {
        offset++
        while (true) {
          const quote = source.indexOf('"', offset)
          if (quote === -1) return undefined
          offset = quote + 1
          if (source[offset] !== '"') break
          offset++
        }
        value = source.slice(start + 1, offset - 1).replace(/""/g, '"')
        if (offset < source.length && source[offset] !== delimiter && source[offset] !== '\n') return undefined
      } else {
        while (offset < source.length && source[offset] !== delimiter && source[offset] !== '\n') offset++
        value = source.slice(start, offset)
      }
      if (row.length < 64) row.push(value)
      else truncated = true
      if (offset === source.length || source[offset++] === '\n') break
    }
    columns = Math.max(columns, row.length)
    rows.push(row)
  }
  return { rows, columns, truncated }
}

export function columnName (column: number): string {
  let name = ''
  for (let index = column; index > 0; index = Math.floor((index - 1) / 26)) {
    name = String.fromCharCode(65 + (index - 1) % 26) + name
  }
  return name
}

export function countLines (body: string): number {
  let lines = 1
  for (let i = body.indexOf('\n'); i !== -1; i = body.indexOf('\n', i + 1)) lines++
  return lines
}

export const MAX_TEXT_MATCHES = 1000

export function searchOffsets (source: string, query: string, limit = MAX_TEXT_MATCHES): number[] {
  const offsets: number[] = []
  if (!query) return offsets
  const search = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  for (const match of source.matchAll(search)) {
    offsets.push(match.index)
    if (offsets.length >= limit) break
  }
  return offsets
}

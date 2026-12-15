import type { OfficeEditOperation } from './document-edit-types.js'

export type OfficeTarget =
  | { kind: 'word'; paragraph: number }
  | { kind: 'slides'; paragraph: number; slide: number }
  | { kind: 'workbook'; sheet: string; address: string }
  | { kind: 'addParagraph'; paragraph: number; style: 'plain' | 'heading' | 'bold' }
  | { kind: 'addSlide'; slide: number }

export interface OfficeChange {
  target: OfficeTarget
  before: string
  text: string
}

export function columnLabel (index: number): string {
  let label = ''
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label
  }
  return label
}

export function offsetCell (address: string, rows: number, columns: number): string {
  const match = /^([A-Z]+)(\d+)$/.exec(address)
  if (!match) return ''
  const col = Array.from(match[1]).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) + columns
  const row = Number(match[2]) + rows
  return row > 0 && col > 0 ? columnLabel(col) + row : ''
}

/** Excel quotes fields with embedded tabs/newlines and doubles literal quotes.
 * Reject an incomplete range as a unit so it cannot spill into adjacent cells.
 */
export function parseOfficeClipboard (value: string, limit = 2000): string[][] | null {
  const text = value.replace(/\r\n?/g, '\n')
  const rows: string[][] = []
  let row: string[] = []
  let count = 0
  let pos = 0
  while (pos <= text.length) {
    if (++count > limit) return null
    let field = ''
    if (text[pos] === '"') {
      pos++
      while (true) {
        const end = text.indexOf('"', pos)
        if (end === -1) return null
        field += text.slice(pos, end)
        pos = end + 1
        if (text[pos] !== '"') break
        field += '"'
        pos++
      }
      if (pos < text.length && text[pos] !== '\t' && text[pos] !== '\n') return null
    } else {
      const start = pos
      while (pos < text.length && text[pos] !== '\t' && text[pos] !== '\n') pos++
      field = text.slice(start, pos)
    }
    row.push(field)
    if (text[pos++] !== '\t') {
      if (rows.length && row.length !== rows[0].length) return null
      rows.push(row)
      row = []
      if (pos >= text.length) break
    }
  }
  return rows
}

// An apostrophe requests literal text, including strings that resemble formulas.
// Keep identifiers with leading zeroes and long integer strings out of IEEE-754.
export function parseCellInput (raw: string): { value: string | number | boolean | null } | { formula: string } {
  if (raw === '') return { value: null }
  if (raw.startsWith("'")) return { value: raw.slice(1) }
  if (raw.startsWith('=') && raw.slice(1).trim()) return { formula: raw.slice(1) }
  if (/^(true|false)$/i.test(raw)) return { value: raw.toLowerCase() === 'true' }
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw) &&
    raw.split(/[eE]/)[0].replace(/\D/g, '').length <= 15 && Number.isFinite(Number(raw))) {
    return { value: Number(raw) }
  }
  return { value: raw }
}

export function buildOfficeOperations (changes: OfficeChange[]): OfficeEditOperation[] {
  const edits: OfficeEditOperation[] = []
  const additions: OfficeEditOperation[] = []
  for (const { target, before, text } of changes) {
    if (text === before) continue
    const [first, ...rest] = text.replace(/\r\n?/g, '\n').split('\n')
    const expected = before.trim() ? { expectBefore: before } : {}
    switch (target.kind) {
      case 'workbook':
        edits.push({ op: 'xlsx_set_cell', sheet: target.sheet, address: target.address, ...parseCellInput(text) })
        break
      case 'slides':
        edits.push({ op: 'pptx_replace_text', slide: target.slide, paragraphIndex: target.paragraph, afterText: text, ...expected })
        break
      case 'word':
        if (first !== before) edits.push({ op: 'docx_replace_text', paragraphIndex: target.paragraph, afterText: first, ...expected })
        for (const line of rest) additions.push({ op: 'docx_insert_paragraph_after', paragraphIndex: target.paragraph, text: line })
        break
      case 'addParagraph':
        for (const line of [first, ...rest]) {
          additions.push({
            op: 'docx_insert_paragraph_after', paragraphIndex: target.paragraph, text: line,
            ...(target.style === 'heading' ? { heading: true, level: 1 } : target.style === 'bold' ? { bold: true } : {})
          })
        }
        break
      case 'addSlide':
        additions.push({ op: 'pptx_insert_slide_after', index: target.slide, title: first, content: rest })
        break
    }
  }
  // The native operations run sequentially. Insert back-to-front last so
  // later edits can't land in the wrong paragraph or on the wrong slide.
  const position = (op: OfficeEditOperation) => 'index' in op ? op.index
    : 'paragraphIndex' in op && op.paragraphIndex !== -1 ? op.paragraphIndex : -1
  const inserts = additions.filter(op => position(op) >= 0)
  inserts.reverse().sort((a, b) => position(b) - position(a))
  return [...edits, ...inserts, ...additions.filter(op => position(op) === -1)]
}

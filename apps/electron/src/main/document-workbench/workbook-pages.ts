import { DatabaseSync } from 'node:sqlite'
import {
  WORKBOOK_PAGE_COLS, WORKBOOK_PAGE_ROWS, type WorkbookPage, type WorkbookSheet
} from '../../shared/workbook-page.js'
import { address, readXml, type Archive, type SheetPart } from './workbook-archive.js'
import type { DocumentNode } from './document-types.js'

// Shared strings are stored once. Each database record holds just one row of
// a column band so opening XFD1000000 never materializes the intervening cells.
type Cell = [number, string | number, string?]
const MAX_TEXT = 2048
const SAMPLE_ROWS = 100
const SAMPLE_LENGTH = 96_000
const clip = (value: string) => value.slice(0, MAX_TEXT + 1)

function reader (db: DatabaseSync) {
  const shared = db.prepare('SELECT value FROM strings WHERE id = ?')
  const cache = new Map<number, string>()
  return ([, raw, formula]: Cell) => {
    let text: string
    if (typeof raw === 'number') {
      const known = cache.get(raw)
      if (known !== undefined) text = known
      else {
        text = String(shared.get(raw)?.value ?? '')
        if (cache.size >= 1024) cache.clear()
        cache.set(raw, text)
      }
    } else text = raw
    return formula ? (text ? text + ' (=' + formula + ')' : '=' + formula) : text
  }
}

async function indexStrings (book: Archive, db: DatabaseSync) {
  const key = 'xl/sharedStrings.xml'
  if (!book.entries.has(key)) return
  const insert = db.prepare('INSERT INTO strings VALUES (?,?)')
  let text = '', active = false, phonetic = false, index = 0
  await readXml(book, key, {
    open (name) {
      if (name === 'si') text = ''
      if (name === 'rPh') phonetic = true
      if (name === 't') active = !phonetic
    },
    text (value) { if (active) text = clip(text + value) },
    close (name) {
      if (name === 't') active = false
      if (name === 'rPh') phonetic = false
      if (name === 'si') insert.run(index++, text)
    }
  })
}

async function indexSheet (
  book: Archive, sheet: SheetPart, visit: (row: number, cells: Cell[]) => void
): Promise<WorkbookSheet> {
  const info = { name: sheet.name, rowCount: 1, columnCount: 1 }
  let row = 0, col = 0, value = '', type = '', formula = '', capture = '', inCell = false, phonetic = false
  let cells: Cell[] = []
  await readXml(book, sheet.part, {
    open (name, attrs) {
      if (name === 'row') {
        row = Number(attrs.r) || row + 1
        if (!Number.isSafeInteger(row) || row < 1 || row > 1048576) throw new Error('Invalid spreadsheet row')
        col = 0
        cells = []
        info.rowCount = Math.max(row, info.rowCount)
      } else if (name === 'c') {
        col = attrs.r ? address(attrs.r).column : col + 1
        if (col > 16384 || cells.length >= 16384) throw new Error('Invalid spreadsheet column')
        info.columnCount = Math.max(col, info.columnCount)
        type = attrs.t || 'n'
        value = formula = capture = ''
        inCell = true
      } else if (name === 'rPh') phonetic = true
      else if (inCell && !phonetic && (name === 'v' || name === 't' || name === 'f')) capture = name
    },
    text (text) {
      if (!capture) return
      if (capture === 'f') formula = clip(formula + text)
      else value = clip(value + text)
    },
    close (name) {
      if (name === capture) capture = ''
      if (name === 'rPh') phonetic = false
      if (name === 'c') {
        inCell = false
        if (!value && !formula) return
        const raw = type === 's' && /^\d+$/.test(value) ? Number(value)
          : type === 'b' ? String(value === '1' || value === 'true') : value
        cells.push(formula ? [col, raw, formula] : [col, raw])
      } else if (name === 'row' && cells.length) visit(row, cells)
    }
  })
  return info
}

export async function indexWorkbook (book: Archive, parts: SheetPart[], indexPath?: string) {
  // An empty filename is a private temporary database removed on close. An
  // attachment-only read needs shared strings but never indexes all data rows.
  const db = new DatabaseSync(indexPath || '')
  try {
    db.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-8192; PRAGMA max_page_count=524288;')
    db.exec('CREATE TABLE strings (id INTEGER PRIMARY KEY, value TEXT);' +
      'CREATE TABLE bands (sheet INTEGER, row INTEGER, band INTEGER, cells TEXT, PRIMARY KEY(sheet,band,row)) WITHOUT ROWID; BEGIN;')
    await indexStrings(book, db)
    const save = db.prepare('INSERT OR REPLACE INTO bands VALUES (?,?,?,?)')
    const display = reader(db)
    const sheets: WorkbookSheet[] = []
    const nodes: DocumentNode[] = []
    let remaining = SAMPLE_LENGTH
    const sampled = Symbol('sample complete')
    for (const sheet of parts) {
      if (sheet.hidden) continue
      const i = sheets.length
      const children: DocumentNode[] = []
      let info: WorkbookSheet
      try {
        info = await indexSheet(book, sheet, (row, cells) => {
          if (indexPath) {
            const bands = new Map<number, Cell[]>()
            for (const cell of cells) {
              const band = Math.floor((cell[0] - 1) / WORKBOOK_PAGE_COLS)
              if (!bands.has(band)) bands.set(band, [])
              bands.get(band)!.push(cell)
            }
            for (const [band, items] of bands) save.run(i, row, band, JSON.stringify(items))
          }
          if (remaining <= 0 || children.length >= SAMPLE_ROWS) {
            if (!indexPath) throw sampled
            return
          }
          const values: string[] = []
          for (const cell of cells) {
            if (cell[0] > WORKBOOK_PAGE_COLS) continue
            values[cell[0] - 1] = display(cell).slice(0, 256)
          }
          const text = values.join(' | ')
          if (!text.trim()) return
          remaining -= text.length + 1
          children.push({ id: 'sheet_' + i + '_' + row, type: 'table_row', level: 1, pageIndex: i + 1,
            text, meta: { rowNumber: row, cells: values } })
        })
      } catch (error) {
        if (error !== sampled) throw error
        info = { name: sheet.name, rowCount: Number(children.at(-1)?.meta?.rowNumber || 1), columnCount: WORKBOOK_PAGE_COLS }
      }
      sheets.push(info)
      nodes.push({ id: 'sheet_' + i, type: 'sheet', level: 0, pageIndex: i + 1,
        text: info.name, children, meta: { ...info, excerptOnly: true } })
      if (!indexPath && remaining <= 0) break
    }
    if (sheets.length === 0) throw new Error('No visible worksheets')
    db.exec('COMMIT')
    return { sheets, nodes }
  } finally { db.close() }
}

export function readPage (indexPath: string, sheet: number, size: WorkbookSheet, rowStart: number, columnStart: number): WorkbookPage {
  const db = new DatabaseSync(indexPath, { readOnly: true })
  try {
    const display = reader(db)
    const height = Math.min(size.rowCount - rowStart + 1, WORKBOOK_PAGE_ROWS)
    const width = Math.min(size.columnCount - columnStart + 1, WORKBOOK_PAGE_COLS)
    const rows = Array.from({ length: height }, () => Array<string>(width).fill(''))
    const select = db.prepare('SELECT row,cells FROM bands WHERE sheet=? AND band=? AND row>=? AND row<?')
    const first = Math.floor((columnStart - 1) / WORKBOOK_PAGE_COLS)
    const last = Math.floor((columnStart + width - 2) / WORKBOOK_PAGE_COLS)
    let truncated = false
    for (let band = first; band <= last; ++band) {
      for (const record of select.iterate(sheet, band, rowStart, rowStart + height)) {
        const cells: Cell[] = JSON.parse(String(record.cells))
        for (const cell of cells) {
          const x = cell[0] - columnStart
          if (x < 0 || x >= width) continue
          const text = display(cell)
          if (text.length > MAX_TEXT) truncated = true
          rows[Number(record.row) - rowStart][x] = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + '…' : text
        }
      }
    }
    return { rows, rowStart, columnStart, truncated }
  } finally { db.close() }
}

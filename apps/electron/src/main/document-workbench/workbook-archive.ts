import { posix } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { SaxesParser } from 'saxes'
import yauzl, { type Entry, type ZipFile } from 'yauzl'
import type { Readable } from 'node:stream'

export interface SheetPart { name: string; part: string; hidden: boolean }
export type Archive = { zip: ZipFile; entries: Map<string, Entry>; expanded: number }
type XmlEvents = {
  open: (name: string, attrs: Record<string, string>) => void
  text?: (value: string) => void
  close?: (name: string) => void
}

export async function openArchive (input: string | Buffer): Promise<Archive> {
  return new Promise((resolve, reject) => {
    const ready = (error: Error | null, zip: ZipFile) => {
      if (error) { reject(error); return }
      const entries = new Map<string, Entry>()
      let expanded = 0
      zip.on('error', err => { zip.close(); reject(err) })
      zip.on('entry', (entry: Entry) => {
        if (entries.size >= 100_000 || entries.has(entry.fileName)) {
          zip.close()
          reject(new Error('Invalid workbook directory'))
          return
        }
        entries.set(entry.fileName, entry)
        expanded += entry.uncompressedSize
        zip.readEntry()
      })
      zip.on('end', () => resolve({ zip, entries, expanded }))
      zip.readEntry()
    }
    const options = { lazyEntries: true, autoClose: false, validateEntrySizes: true }
    if (typeof input === 'string') yauzl.open(input, options, ready)
    else yauzl.fromBuffer(input, options, ready)
  })
}

// Stream only the selected XML parts. In particular, never inflate media, VBA,
// external targets or the full archive while indexing a large workbook.
export async function readXml (book: Archive, name: string, events: XmlEvents) {
  const entry = book.entries.get(name)
  if (!entry) throw new Error('Missing spreadsheet part: ' + name)
  const stream = await new Promise<Readable>((resolve, reject) => {
    book.zip.openReadStream(entry, (error, input) => error ? reject(error) : resolve(input))
  })
  const parser = new SaxesParser({ xmlns: false })
  parser.on('doctype', () => { throw new Error('Unexpected spreadsheet DTD') })
  parser.on('opentag', tag => events.open(tag.name.slice(tag.name.indexOf(':') + 1), tag.attributes))
  if (events.close) parser.on('closetag', tag => events.close!(tag.name.slice(tag.name.indexOf(':') + 1)))
  if (events.text) {
    parser.on('text', events.text)
    parser.on('cdata', events.text)
  }
  const decoder = new StringDecoder('utf8')
  // yauzl 2 overrides destroy() without emitting close on stored entries.
  // Avoid waiting for AsyncIterator.return() when a sample ends early.
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject)
    stream.on('data', (chunk: Buffer) => {
      try { parser.write(decoder.write(chunk)) } catch (error) {
        reject(error)
        stream.pause()
        stream.destroy()
      }
    })
    stream.once('end', resolve)
  })
  parser.write(decoder.end()).close()
}

export async function sheetsFor (book: Archive): Promise<SheetPart[]> {
  const targets = new Map<string, string>()
  await readXml(book, 'xl/_rels/workbook.xml.rels', {
    open (name, a) {
      if (name !== 'Relationship' || !a.Type?.endsWith('/worksheet') || a.TargetMode === 'External') return
      const path = posix.resolve('/xl', a.Target).slice(1)
      if (book.entries.has(path)) targets.set(a.Id, path)
    }
  })
  const sheets: SheetPart[] = []
  await readXml(book, 'xl/workbook.xml', {
    open (name, a) {
      if (name !== 'sheet') return
      const key = Object.keys(a).find(k => k.endsWith(':id'))
      const part = key && targets.get(a[key])
      if (part) sheets.push({
        part, name: a.name.slice(0, 255), hidden: a.state === 'hidden' || a.state === 'veryHidden'
      })
    }
  })
  if (!sheets.length || sheets.length > 4096) throw new Error('Invalid spreadsheet sheet count')
  return sheets
}

export function address (value: string) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(value)
  if (!match) throw new Error('Invalid cell address')
  let column = 0
  for (const letter of match[1].toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64
  const row = Number(match[2])
  if (column > 16384 || row > 1048576) throw new Error('Cell outside sheet')
  return { row, column }
}

const needsPaging = Symbol('paged')

// Do this before ExcelJS builds a dense object graph. File bytes alone do not
// predict cost: a few values in distant rows or a huge merge can exhaust RAM.
export async function canUseOfficeGrid (book: Archive, sheets: SheetPart[]): Promise<boolean> {
  if (book.expanded > 6 * 1024 * 1024 || sheets.length > 20) return false
  let total = 0
  let merges = 0
  let values = 0
  try {
    for (const sheet of sheets) {
      let row = 0, col = 0, rows = 0, cols = 0
      await readXml(book, sheet.part, {
        open (name, attrs) {
          if (name === 'row') {
            row = Number(attrs.r) || row + 1
            col = 0
          } else if (name === 'c') {
            const cell = attrs.r ? address(attrs.r) : { row, column: col + 1 }
            col = cell.column
            rows = Math.max(rows, cell.row)
            if (++values > 20_000) throw needsPaging
          } else if (name === 'mergeCell') {
            const last = address(attrs.ref.split(':').pop()!)
            rows = Math.max(rows, last.row)
            cols = Math.max(cols, last.column)
            if (++merges > 500) throw needsPaging
          } else if (name === 'col' && Number(attrs.max) > 256) throw needsPaging
          else return
          rows = Math.max(rows, row)
          cols = Math.max(cols, col)
          if (rows > 10000 || cols > 256 || rows * cols + total > 20_000) throw needsPaging
        }
      })
      total += rows < 1000 && cols < 100 ? Math.max(56, rows + 4) * Math.max(18, cols + 2) : rows * cols
      if (total > 20_000) return false
    }
    return true
  } catch (error) {
    if (error === needsPaging) return false
    throw error
  }
}

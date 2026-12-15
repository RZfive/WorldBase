/**
 * Excel → DocumentNode[] parser.
 * Extracts sheets as top-level nodes with table rows as children.
 */
import type ExcelJS from 'exceljs'
import type { DocumentNode } from './document-types.js'

let nodeCounter = 0
function nextId (): string {
  return `xls_${++nodeCounter}`
}

// ExcelJS omits falsy results (0, false, "") from cell.value. The separate
// result getter preserves them. Uncalculated formulas still need a visible value.
export function excelCellValue (cell: ExcelJS.Cell): ExcelJS.CellValue {
  const value = cell.value
  if (value && typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    return cell.result ?? (cell.formula ? '=' + cell.formula : null)
  }
  return value
}

export function excelValueText (value: ExcelJS.CellValue): string {
  if (value == null) return ''
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return ''
    const iso = value.toISOString()
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ')
  }
  if (typeof value !== 'object') return String(value)
  if ('richText' in value) return value.richText.map(run => run.text).join('')
  if ('text' in value) return value.text
  if ('error' in value) return value.error
  if (value.result != null) return excelValueText(value.result)
  return value.formula ? '=' + value.formula : ''
}

/** Include the expression alongside cached values in attachments and AI context. */
export function formatExcelCell (cell: ExcelJS.Cell): string {
  const text = excelValueText(excelCellValue(cell))
  return cell.formula && cell.result != null ? `${text} (=${cell.formula})` : text
}

export class WorkbookRequiresPaging extends Error {}

export function nodesFromWorkbook (workbook: ExcelJS.Workbook): DocumentNode[] {
  nodeCounter = 0
  let remaining = 512_000
  const nodes: DocumentNode[] = []

  workbook.worksheets.forEach((worksheet, sheetIdx) => {
    // Collect header names from first row before building the sheet meta.
    const headers: string[] = []
    const firstRow = worksheet.getRow(1)
    if (firstRow) {
      firstRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        headers[colNumber - 1] = formatExcelCell(cell)
      })
    }

    const sheetNode: DocumentNode = {
      id: nextId(),
      type: 'sheet',
      text: worksheet.name || `Sheet${sheetIdx + 1}`,
      level: 0,
      pageIndex: sheetIdx + 1,
      children: [],
      meta: { rowCount: worksheet.rowCount, columnCount: worksheet.columnCount, headers }
    }

    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const cells: string[] = []
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const text = formatExcelCell(cell)
        // A single long shared header can be repeated thousands of times.
        remaining -= text.length + (headers[colNumber - 1]?.length || 0) + 5
        if (remaining < 0) throw new WorkbookRequiresPaging()
        cells[colNumber - 1] = text
      })

      const rowText = cells.map((val, i) => {
        const header = headers[i]
        return header ? `${header}: ${val || ''}` : (val || '')
      }).filter(Boolean).join(' | ')

      sheetNode.children!.push({
        id: nextId(),
        type: 'table_row',
        text: rowText,
        level: 1,
        pageIndex: sheetIdx + 1,
        meta: { rowNumber, cells }
      })
    })

    nodes.push(sheetNode)
  })

  return nodes
}

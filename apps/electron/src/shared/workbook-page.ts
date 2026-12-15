// Ranges sent to the renderer are one-based. Sheet indices are zero-based.
export const WORKBOOK_PAGE_ROWS = 100
export const WORKBOOK_PAGE_COLS = 24

export interface WorkbookSheet {
  name: string
  rowCount: number
  columnCount: number
}

export interface WorkbookPage {
  rows: string[][]
  rowStart: number
  columnStart: number
  truncated: boolean
}

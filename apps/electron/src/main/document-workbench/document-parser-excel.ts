import type { DocumentNode } from './document-types.js'
import { readWorkbook } from './workbook-client.js'

export { excelCellValue, excelValueText, formatExcelCell } from './excel-values.js'

export async function parseExcelToNodes (input: string | Buffer): Promise<DocumentNode[]> {
  return (await readWorkbook(input, true)).nodes
}

import { readWorkbook } from '../document-workbench/workbook-client.js'

// Consumers requiring a standalone HTML file can only use the small-sheet path.
// The document workbench also handles the paged preview returned by readWorkbook.
export async function buildExcelHtmlPreview (filePath: string): Promise<string> {
  const { render } = await readWorkbook(filePath)
  if (render?.kind !== 'html' || !render.assetPath) throw new Error('Workbook requires paged preview')
  return render.assetPath
}

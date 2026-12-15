export interface NormalizedDocumentRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DocumentEditImagePayload {
  fileName: string
  mimeType: 'image/png' | 'image/jpeg'
  bytes: Uint8Array
  width: number
  height: number
}

interface BaseDocumentEditOperation {
  id: string
  createdAt: string
}

export interface PdfReplaceTextOperation extends BaseDocumentEditOperation {
  type: 'pdf_replace_text'
  pageIndex: number
  rect: NormalizedDocumentRect
  beforeText: string
  afterText: string
  fontSize: number
  color: string
  backgroundColor: string
}

export interface PdfInsertImageOperation extends BaseDocumentEditOperation {
  type: 'pdf_insert_image'
  pageIndex: number
  rect: NormalizedDocumentRect
  image: DocumentEditImagePayload
}

export interface DocxReplaceTextOperation extends BaseDocumentEditOperation {
  type: 'docx_replace_text'
  nodeId: string
  paragraphIndex: number
  beforeText: string
  afterText: string
}

export interface DocxInsertImageOperation extends BaseDocumentEditOperation {
  type: 'docx_insert_image'
  afterNodeId: string | null
  paragraphIndex: number
  widthInches: number
  image: DocumentEditImagePayload
}

export interface PdfMarkOperation extends BaseDocumentEditOperation {
  type: 'pdf_mark'
  kind: 'highlight' | 'frame'
  pageIndex: number
  rect: NormalizedDocumentRect
  color: string
}

export interface PdfRotateOperation extends BaseDocumentEditOperation {
  type: 'pdf_rotate_page'
  pageIndex: number
}

export type PdfEditOperation = PdfReplaceTextOperation | PdfInsertImageOperation | PdfMarkOperation | PdfRotateOperation

export type DocumentEditOperation =
  | PdfEditOperation
  | DocxReplaceTextOperation
  | DocxInsertImageOperation

export interface DocumentEditSourceState {
  sha256: string
  size: number
  mtimeMs: number
}

export interface DocumentEditExportRequest {
  artifactId: string
  sourceSha256: string
  operations: DocumentEditOperation[]
}

export interface DocumentEditExportResult {
  canceled: boolean
  filePath?: string
  artifact?: unknown
}

export interface DocumentEditImagePickResult {
  canceled: boolean
  image?: DocumentEditImagePayload
}

/** JSON wire format shared with doc_draft. All paragraph indices refer to
 * the source package, including empty paragraphs. Slides are one-based. */
export type OfficeEditOperation =
  | { op: 'docx_replace_text'; paragraphIndex: number; afterText: string; expectBefore?: string }
  | { op: 'docx_insert_paragraph_after'; paragraphIndex: number; text: string; heading?: boolean; level?: number; bold?: boolean }
  | { op: 'pptx_replace_text'; slide: number; paragraphIndex: number; afterText: string; expectBefore?: string }
  | { op: 'pptx_insert_slide_after'; index: number; title: string; content: string[] }
  | ({ op: 'xlsx_set_cell'; sheet: string; address: string } & ({ value: string | number | boolean | null } | { formula: string }))

export interface OfficeEditRequest {
  artifactId: string
  sourceSha256: string
  previousDraftPath?: string
  ops: OfficeEditOperation[]
}

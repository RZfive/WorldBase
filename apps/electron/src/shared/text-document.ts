// The same allowlist drives file cards, the open dialog and the export filter.
export const TEXT_DOCUMENT_EXTENSIONS = ['md', 'markdown', 'mdx', 'txt', 'csv', 'tsv'] as const
export const TEXT_DOCUMENT_MIME = {
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values'
}
export type TextDocumentType = keyof typeof TEXT_DOCUMENT_MIME

export function textDocumentType (fileName: string): TextDocumentType | undefined {
  const ext = /\.([^.\\/]+)$/.exec(fileName)?.[1].toLowerCase()
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') return 'md'
  if (ext === 'txt' || ext === 'csv' || ext === 'tsv') return ext
}

// Parsing a whole very large file into a Markdown DOM can stall both processes.
// Above this limit reading, searching and editing use the complete plain source.
export const MAX_RICH_MARKDOWN_LENGTH = 1_000_000

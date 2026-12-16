/**
 * Release notes arrive from the update API as a list of localized strings.
 * Older payloads are plain one-line notes; newer ones may be authored as
 * Markdown (headings, lists, code fences, tables). Render the whole document
 * once so blocks can span items, while keeping plain notes as the bullet list
 * the About panel has always shown — inline Markdown still renders either way.
 */
const BLOCK_MARKDOWN_PATTERN = /^(?:#{1,6}[ \t]|[-*+][ \t]|\d+[.)][ \t]|>[ \t]?|```|~~~|\||(?:[-*_][ \t]*){3,}$)/

export function formatReleaseNotesMarkdown (notes: readonly string[]): string {
  const lines = notes.map(note => note.trim()).filter(Boolean)
  if (lines.length === 0) return ''

  const isPlainList = lines.every(line => !line.includes('\n') && !BLOCK_MARKDOWN_PATTERN.test(line))
  if (isPlainList) return lines.map(line => `- ${line}`).join('\n')
  return lines.join('\n')
}

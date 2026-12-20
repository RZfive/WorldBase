/**
 * Renderer-side store for "add selection to context" quotes.
 *
 * When the user selects conversation text and picks 加入上下文, the text is
 * parked here under a generated id and a `[[sel:<id>|<label>]]` tag is
 * appended to the composer draft - ChatInput renders the tag as a capsule
 * chip, and the message sender expands the stored text into the outgoing
 * prompt at send time. Entries are transient draft state: consumed on send,
 * removed with their chip, and never persisted.
 */
const MAX_SELECTION_QUOTES = 128
const MAX_SELECTION_QUOTE_BYTES = 4 * 1024 * 1024
const selectionQuoteTexts = new Map<string, string>()
let selectionQuoteBytes = 0

function selectionQuoteSize (text: string): number {
  return text.length * 2 + 96
}

function dropSelectionQuote (id: string): void {
  const text = selectionQuoteTexts.get(id)
  if (text === undefined) return
  selectionQuoteTexts.delete(id)
  selectionQuoteBytes = Math.max(0, selectionQuoteBytes - selectionQuoteSize(text))
}

export const SELECTION_QUOTE_TAG_PATTERN = /\[\[sel:([A-Za-z0-9_-]+)(?:\|([^\]]*))?\]\]/g

function tagLabel (preview: string): string {
  // A literal ']' would terminate a draft tag (e.g. selecting a citation
  // like "[1]"). Only the short label is escaped, never the prompt payload.
  return preview.replaceAll('[', '［').replaceAll(']', '］')
}

function excerptLabel (text: string, limit = 18): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= limit) return normalized
  const prefix = normalized.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
  return `${prefix}…`
}

export interface SentSelectionQuote {
  preview: string
  text: string
}

/**
 * The sender saves short labels in the bubble and the original selections in
 * the model prompt. Rejoin them for display only, including after a reload.
 * Never run the selected text itself through the Markdown or diagram parser.
 */
export function splitSentSelectionQuotes (display: string, messageText: string): { quotes: SentSelectionQuote[]; text: string } | null {
  if (!display.includes('对话引用「')) return null

  const quotes: SentSelectionQuote[] = []
  const prompt = /【引用的对话片段】\r?\n([\s\S]+?)\r?\n【引用片段结束】(?:\r?\n\r?\n|$)/y
  let promptEnd = 0
  for (let match = prompt.exec(messageText); match; match = prompt.exec(messageText)) {
    const text = match[1]
    quotes.push({ preview: excerptLabel(text), text })
    promptEnd = prompt.lastIndex
  }

  if (!quotes.length) {
    // Some histories only carry the compact display text. Require a whole
    // header line so prose, inline examples and fenced code stay literal.
    const header = /^(?:对话引用「[^」\r\n]+」[ \t]*)+(?:\r?\n|$)/.exec(display)
    if (!header) return null
    for (const [, preview] of header[0].matchAll(/对话引用「([^」\r\n]+)」/g)) {
      quotes.push({ preview, text: preview })
    }
    return { quotes, text: display.slice(header[0].length) }
  }

  // Resends / older messages without display blocks may repeat the full
  // prompt in the text part. Only remove labels matching those selections.
  let text = display === messageText ? display.slice(promptEnd) : display
  for (const quote of quotes) {
    const marker = `对话引用「${tagLabel(quote.preview)}」`
    const header = text.trimStart()
    if (header.startsWith(marker)) {
      text = header.slice(marker.length).replace(/^[ \t]*(?:\r?\n)?/, '')
    } else {
      // The composer joins context tags with a space and can append a
      // selection to an existing draft. Leave inline code examples alone.
      const at = text.indexOf(` ${marker}`)
      if (at < 0) return null
      text = text.slice(0, at) + text.slice(at + marker.length + 1)
    }
  }
  return { quotes, text }
}

/** Parks the text and returns the tag to append to the composer draft. */
export function addSelectionQuote (text: string): string {
  const id = `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  selectionQuoteTexts.set(id, text)
  selectionQuoteBytes += selectionQuoteSize(text)
  while (selectionQuoteTexts.size > MAX_SELECTION_QUOTES || selectionQuoteBytes > MAX_SELECTION_QUOTE_BYTES) {
    const oldest = selectionQuoteTexts.keys().next().value
    if (oldest === undefined) break
    dropSelectionQuote(oldest)
  }
  return `[[sel:${id}|${tagLabel(excerptLabel(text))}]]`
}

export function getSelectionQuoteText (id: string): string | undefined {
  return selectionQuoteTexts.get(id)
}

export function removeSelectionQuote (id: string): void {
  dropSelectionQuote(id)
}

/** Drops quote entries whose tag is no longer present in the draft. */
export function pruneSelectionQuotes (presentIds: Iterable<string>): void {
  const alive = new Set(presentIds)
  for (const id of selectionQuoteTexts.keys()) {
    if (!alive.has(id)) dropSelectionQuote(id)
  }
}

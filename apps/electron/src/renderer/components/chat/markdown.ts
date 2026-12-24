import { setCodeCopyState, setCodeLanguageLabel } from './markdown-code-controls'
import hljs from 'highlight.js'
import katex from 'katex'
import { Marked, Tokenizer, type Token } from 'marked'
import { localFileHref } from '../../../shared/local-file-link.js'
import { extractMarkdownImageGroups, type MarkdownImageGroup } from './media/image-gallery'

// Only change Marked's delimiter mask. Offsets, escaped punctuation, code
// spans, URLs and the actual text used for copying remain untouched.
const marked = new Marked({
  breaks: true,
  gfm: true,
  hooks: {
    emStrongMask (src) {
      if (!/[*_~]/.test(src)) return src
      // In Chinese, a label often touches the next word: **能确定：**应用…
      return src.replace(/(?:[，。！？；：、·…）》」』】”’]|(?<=\p{sc=Han})[:;!?)\]"'.,])[ \t]*(?=(?:\*{1,3}|~~|__)[\p{L}\p{N}])/gu,
        match => 'a'.repeat(match.length))
    }
  },
  tokenizer: {
    link (src) {
      if (!src.startsWith('[') && !src.startsWith('![')) return false
      // Some model replies leave spaces unescaped. Keep valid Markdown
      // (including titles) intact and retry only a local file destination.
      const token = Tokenizer.prototype.link.call(this, src)
      if (token) return token
      const match = /^(!?\[[^\]\n]*\]\()([^<>\n)]{1,4096})\)/.exec(src)
      if (!match || !match[2].includes(' ') || !localFileHref(match[2])) return
      const repaired = Tokenizer.prototype.link.call(this, match[1] + '<' + match[2] + '>)')
      if (repaired) return { ...repaired, raw: match[0] }
    },
    emStrong (src, masked, prev = '') {
      if (!/\p{sc=Han}/u.test(prev) || !/^(?:\*{1,3}|__)[“‘【「（《『]/.test(src)) return false
      return Tokenizer.prototype.emStrong.call(this, src, masked, '')
    }
  },
  extensions: [
    // Recognize math before Markdown treats backslashes as escapes or
    // multiplication/indices as emphasis. Code spans and fences stay opaque.
    {
      name: 'mathBlock',
      level: 'block',
      tokenizer (src) {
        const open = /^ {0,3}(\$\$|\\\[)[ \t]*\n/.exec(src)
        if (!open) return
        const close = open[1] === '$$' ? /^ {0,3}\$\$[ \t]*$/m : /^ {0,3}\\\][ \t]*$/m
        const body = src.slice(open[0].length)
        const end = close.exec(body)
        if (!end) return
        return { type: 'mathBlock', raw: src.slice(0, open[0].length + end.index + end[0].length), text: body.slice(0, end.index) }
      },
      renderer (token) {
        return `<div class="md-math-display">${escapeHtml(token.text)}</div>`
      }
    },
    {
      name: 'mathInline',
      level: 'inline',
      start (src) { return src.search(/\$|\\[[(]/) },
      tokenizer (src) {
        if (this.lexer.state.inRawBlock) return
        const open = /^(\$\$?|\\[[(])/.exec(src)?.[0]
        if (!open) return
        const close = open === '\\[' ? '\\]' : open === '\\(' ? '\\)' : open
        const end = open === '$' ? findInlineDollarClosing(src, 1) : findClosingToken(src, close, open.length)
        if (end < 0) return
        const text = src.slice(open.length, end)
        if (!text.trim() || (open === '$' && (text.includes('\n') || (/^\d/.test(text) && /\s$/.test(text))))) return
        return { type: 'mathInline', raw: src.slice(0, end + close.length), text, display: open === '$$' || open === '\\[' }
      },
      renderer (token) {
        return `<span class="md-math-${token.display ? 'display' : 'inline'}">${escapeHtml(token.text)}</span>`
      }
    },
    {
      name: 'highlight',
      level: 'inline',
      start (src) {
        return src.indexOf('==')
      },
      tokenizer (src) {
        if (!src.startsWith('==')) return undefined

        let searchIndex = 2
        while (searchIndex < src.length) {
          const closingIndex = src.indexOf('==', searchIndex)
          if (closingIndex === -1) return undefined
          if (!isEscaped(src, closingIndex)) {
            const text = src.slice(2, closingIndex)
            if (!text.trim()) return undefined

            return {
              type: 'highlight',
              raw: src.slice(0, closingIndex + 2),
              text,
              tokens: this.lexer.inlineTokens(text)
            }
          }
          searchIndex = closingIndex + 2
        }
      },
      childTokens: ['tokens'],
      renderer (token) {
        return `<mark>${this.parser.parseInline(token.tokens || [])}</mark>`
      }
    }
  ],
  renderer: {
    code ({ text, lang, raw }) {
      const language = lang?.trim().split(/\s+/, 1)[0]?.toLowerCase()
      // Marked has already removed blockquote and list prefixes. Its code
      // token also covers an unfinished fence at the end of a stream.
      const fence = lang && /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1]
      const closing = fence && /\n {0,3}(`{3,}|~{3,})[ \t]*\n?$/.exec(raw)?.[1]
      const complete = !!fence && !!closing && closing.startsWith(fence)
      const diagramClass = language !== 'mermaid' ? '' : complete ? ' md-diagram-ready' : ' md-diagram-pending'
      const htmlClass = language !== 'html' && language !== 'htm' ? '' : complete ? ' md-html-ready' : ' md-html-pending'
      const hasLanguage = !!language && hljs.getLanguage(language)
      // Keep a growing large fence readable without re-highlighting the entire
      // program on every token. Finish highlighting on closure or stream end.
      const deferHighlight = !complete && text.length > 4096 && 'streaming' in this.options && this.options.streaming
      const highlighted = hasLanguage && !deferHighlight
        ? hljs.highlight(text, { language, ignoreIllegals: true }).value
        : escapeHtml(text)
      const languageLabel = `<div class="markdown-code-header"><span class="markdown-code-language">${escapeHtml(language || 'text')}</span></div>`

      return [
        `<div class="markdown-code-block${diagramClass}${htmlClass}">`,
        languageLabel,
        `<div class="markdown-code-viewport"><pre><code class="hljs${hasLanguage ? ` language-${escapeHtmlAttr(language)}` : ''}">${highlighted}</code></pre></div>`,
        '</div>'
      ].join('')
    }
  }
})

const ALLOWED_TAGS = new Set([
  'p', 'br', 'b', 'i', 'em', 'strong', 'u', 's', 'del', 'ins', 'mark', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'kbd', 'samp', 'var',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  'a', 'img', 'hr', 'div', 'span', 'details', 'summary', 'input',
  'section', 'article', 'header', 'main', 'aside', 'footer', 'nav', 'figure', 'figcaption',
  'abbr', 'cite', 'dfn', 'q', 'small', 'time', 'wbr'
])

const ALLOWED_ATTRS = new Set([
  'href', 'src', 'alt', 'title', 'class', 'id', 'width', 'height',
  'colspan', 'rowspan', 'scope', 'align', 'valign',
  'open', 'datetime', 'start', 'reversed', 'type', 'checked', 'disabled', 'style'
])

const ALLOWED_STYLE_PROPS = new Set([
  'background',
  'background-color',
  'border',
  'border-color',
  'border-radius',
  'border-style',
  'border-width',
  'color',
  'display',
  'font-style',
  'font-weight',
  'height',
  'margin',
  'margin-bottom',
  'margin-left',
  'margin-right',
  'margin-top',
  'max-height',
  'max-width',
  'min-height',
  'min-width',
  'padding',
  'padding-bottom',
  'padding-left',
  'padding-right',
  'padding-top',
  'text-align',
  'text-decoration',
  'width'
])

interface FootnoteDefinition {
  id: string
  content: string
}

interface RenderMarkdownOptions {
  codeCopyLabel?: string
  footnotes?: Map<string, FootnoteDefinition>
  enableFootnotes?: boolean
  footnotePrefix?: string
  streaming?: boolean
  mentionNames?: readonly string[]
}

function canCloseFenceMarker (marker: string, fenceMarker: string): boolean {
  return (
    marker.length >= fenceMarker.length &&
    marker[0] === fenceMarker[0] &&
    /^(`+|~+)$/.test(marker)
  )
}

function sanitizeNode (node: Element): void {
  const children = Array.from(node.childNodes)
  for (const child of children) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element
      const tag = el.tagName.toLowerCase()

      if (!ALLOWED_TAGS.has(tag)) {
        const textNode = document.createTextNode(el.textContent || '')
        node.replaceChild(textNode, el)
        continue
      }

      const attrs = Array.from(el.attributes)
      for (const attr of attrs) {
        const name = attr.name.toLowerCase()
        if (!ALLOWED_ATTRS.has(name) || name.startsWith('on')) {
          el.removeAttribute(attr.name)
          continue
        }
        if (name === 'style') {
          const safeStyle = sanitizeStyleValue(el.ownerDocument, attr.value)
          if (safeStyle) el.setAttribute('style', safeStyle)
          else el.removeAttribute(attr.name)
          continue
        }
        if (name === 'href' || name === 'src') {
          const sanitizedUrl = sanitizeUrlValue(name, attr.value)
          if (sanitizedUrl) {
            el.setAttribute(attr.name, sanitizedUrl)
          } else {
            el.removeAttribute(attr.name)
          }
        }
      }

      sanitizeNode(el)
    }
  }
}

function sanitizeUrlValue (attrName: string, value: string): string | null {
  const trimmed = value.trim().replace(/[\t\n\r]/g, '')
  if (!trimmed) return null
  if (/^\s*(javascript|vbscript):/i.test(trimmed)) return null
  if (attrName === 'href' && /^\s*data:/i.test(trimmed)) return null
  if (attrName === 'src' && /^\s*data:/i.test(trimmed)) {
    return /^data:image\/(?:png|gif|jpe?g|webp|bmp|x-icon);base64,(?:[a-z0-9+/]{4})*(?:[a-z0-9+/]{2}==|[a-z0-9+/]{3}=)?$/i.test(trimmed)
      ? trimmed
      : null
  }
  return trimmed
}

function isEscaped (text: string, index: number): boolean {
  let backslashCount = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) backslashCount += 1
  return backslashCount % 2 === 1
}

function findClosingToken (text: string, token: string, startIndex: number): number {
  let searchIndex = startIndex
  while (searchIndex < text.length) {
    const foundIndex = text.indexOf(token, searchIndex)
    if (foundIndex === -1) return -1
    if (!isEscaped(text, foundIndex)) return foundIndex
    searchIndex = foundIndex + 1
  }
  return -1
}

function findInlineDollarClosing (text: string, startIndex: number): number {
  let searchIndex = startIndex
  while (searchIndex < text.length) {
    const foundIndex = text.indexOf('$', searchIndex)
    if (foundIndex === -1) return -1
    if (text[foundIndex + 1] === '$') {
      searchIndex = foundIndex + 2
      continue
    }
    if (!isEscaped(text, foundIndex)) return foundIndex
    searchIndex = foundIndex + 1
  }
  return -1
}

function shouldSkipMentionNode (node: Node): boolean {
  let current = node.parentElement
  while (current) {
    const tag = current.tagName.toLowerCase()
    if (['a', 'code', 'pre', 'kbd', 'samp', 'var', 'script', 'style', 'textarea'].includes(tag)) return true
    if (current.classList.contains('chat-mention-chip') || current.classList.contains('katex')) return true
    current = current.parentElement
  }
  return false
}

function escapeRegExp (value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Wrap known room-member mentions in a visual chip while preserving the
 * original text node content and all markdown/annotation offsets.
 */
export interface MentionChipRange {
  start: number
  end: number
  text: string
}

export function findMentionChipRanges (value: string, names: readonly string[] | undefined): MentionChipRange[] {
  const labels = [...new Set((names || [])
    .map(name => name.trim().replace(/^[@＠]+\s*/u, ''))
    .filter(Boolean))]
    .sort((left, right) => right.length - left.length)
  if (labels.length === 0) return []

  const alternatives = labels.map(label => (
    label.split(/\s+/u).map(escapeRegExp).join('\\s+')
  )).join('|')
  const matcher = new RegExp(`(^|[^A-Za-z0-9_@])[@＠](${alternatives})(?![A-Za-z0-9_])`, 'giu')
  const ranges: MentionChipRange[] = []
  let match: RegExpExecArray | null
  while ((match = matcher.exec(value))) {
    const prefix = match[1] || ''
    const start = match.index + prefix.length
    const end = match.index + match[0].length
    ranges.push({ start, end, text: value.slice(start, end) })
  }
  return ranges
}

function renderMentionChips (root: Element, names: readonly string[] | undefined): void {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  let currentNode = walker.nextNode()
  while (currentNode) {
    if (/[@＠]/.test(currentNode.nodeValue || '') && !shouldSkipMentionNode(currentNode)) textNodes.push(currentNode as Text)
    currentNode = walker.nextNode()
  }

  for (const textNode of textNodes) {
    const value = textNode.nodeValue || ''
    const ranges = findMentionChipRanges(value, names)
    if (ranges.length === 0) continue
    const fragment = doc.createDocumentFragment()
    let cursor = 0
    for (const range of ranges) {
      const { start, end } = range
      if (start > cursor) {
        fragment.appendChild(doc.createTextNode(value.slice(cursor, start)))
      }
      const chip = doc.createElement('span')
      chip.className = 'chat-mention-chip'
      chip.textContent = range.text
      fragment.appendChild(chip)
      cursor = end
    }
    if (cursor === 0) continue
    if (cursor < value.length) fragment.appendChild(doc.createTextNode(value.slice(cursor)))
    textNode.parentNode?.replaceChild(fragment, textNode)
  }
}

function appendKatex (fragment: DocumentFragment, doc: Document, expression: string, displayMode: boolean): void {
  const template = doc.createElement('template')
  template.innerHTML = katex.renderToString(normalizeMathExpression(doc, expression, displayMode), {
    displayMode,
    output: 'htmlAndMathml',
    throwOnError: false,
    strict: 'ignore'
  })
  fragment.appendChild(template.content)
}

function sanitizeStyleValue (doc: Document, value: string): string {
  const element = doc.createElement('div')
  element.setAttribute('style', value)

  const safeDeclarations: string[] = []
  for (const property of Array.from(element.style)) {
    const normalizedProperty = property.toLowerCase()
    const propertyValue = element.style.getPropertyValue(property).trim()

    if (!ALLOWED_STYLE_PROPS.has(normalizedProperty)) continue
    if (!propertyValue) continue
    if (/(?:expression|javascript:|vbscript:|@import|url\s*\()/i.test(propertyValue)) continue
    const isStyleAllowed = typeof CSS === 'undefined' || !CSS.supports ||
      CSS.supports(normalizedProperty, propertyValue)
    if (!isStyleAllowed) continue

    safeDeclarations.push(`${normalizedProperty}: ${propertyValue}`)
  }

  return safeDeclarations.join('; ')
}

function escapeHtml (value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeHtmlAttr (value: string): string {
  return escapeHtml(value).replaceAll('`', '&#96;')
}

function trimTrailingEmptyLines (lines: string[]): string[] {
  let endIndex = lines.length
  while (endIndex > 0 && !lines[endIndex - 1].trim()) endIndex -= 1
  return lines.slice(0, endIndex)
}

function decodeHtmlEntities (doc: Document, value: string): string {
  const textarea = doc.createElement('textarea')
  textarea.innerHTML = value
  return textarea.value
}

function normalizeMathExpression (doc: Document, expression: string, displayMode: boolean): string {
  const decoded = decodeHtmlEntities(doc, expression).replace(/\r\n?/g, '\n')
  if (!displayMode) return decoded

  return decoded
    .split('\n')
    .map(line => {
      const trimmedEnd = line.replace(/\s+$/g, '')
      // Some chat outputs paste row separators as a single trailing backslash at EOL.
      // KaTeX expects "\\" for matrix/aligned line breaks, so normalize that case.
      if (trimmedEnd.endsWith('\\') && !trimmedEnd.endsWith('\\\\')) return `${trimmedEnd}\\`
      return line
    })
    .join('\n')
}

function extractFootnotes (text: string): { text: string, footnotes: Map<string, FootnoteDefinition> } {
  const lines = text.split(/\r?\n/)
  const keptLines: string[] = []
  const footnotes = new Map<string, FootnoteDefinition>()

  let inFence = false
  let fenceMarker = ''

  for (let index = 0; index < lines.length;) {
    const line = lines[index]
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (canCloseFenceMarker(marker, fenceMarker) && line.trim() === marker) {
        inFence = false
        fenceMarker = ''
      }

      keptLines.push(line)
      index += 1
      continue
    }

    if (!inFence) {
      const definitionMatch = line.match(/^\[\^([^\]\s]+)\]:[ \t]*(.*)$/)
      if (definitionMatch) {
        const id = definitionMatch[1]
        const contentLines = [definitionMatch[2]]
        index += 1

        while (index < lines.length) {
          const continuationLine = lines[index]
          if (!continuationLine.trim()) {
            contentLines.push('')
            index += 1
            continue
          }
          if (/^(?: {4}|\t)/.test(continuationLine)) {
            contentLines.push(continuationLine.replace(/^(?: {4}|\t)/, ''))
            index += 1
            continue
          }
          break
        }

        footnotes.set(id, {
          id,
          content: trimTrailingEmptyLines(contentLines).join('\n')
        })
        continue
      }
    }

    keptLines.push(line)
    index += 1
  }

  return {
    text: keptLines.join('\n'),
    footnotes
  }
}

type FootnoteTextSegment =
  | { type: 'text'; value: string }
  | { type: 'reference'; id: string }

function tokenizeFootnoteReferences (text: string, footnotes: Map<string, FootnoteDefinition>): FootnoteTextSegment[] {
  const segments: FootnoteTextSegment[] = []
  const matcher = /\[\^([^\]\s]+)\]/g
  let lastIndex = 0

  for (const match of text.matchAll(matcher)) {
    const matchIndex = match.index ?? -1
    const footnoteId = match[1]
    if (matchIndex === -1 || !footnotes.has(footnoteId) || isEscaped(text, matchIndex)) continue

    if (matchIndex > lastIndex) segments.push({ type: 'text', value: text.slice(lastIndex, matchIndex) })
    segments.push({ type: 'reference', id: footnoteId })
    lastIndex = matchIndex + match[0].length
  }

  if (lastIndex === 0) return [{ type: 'text', value: text }]
  if (lastIndex < text.length) segments.push({ type: 'text', value: text.slice(lastIndex) })

  return segments
}

function shouldSkipFootnoteNode (node: Node): boolean {
  let current = node.parentElement
  while (current) {
    const tag = current.tagName.toLowerCase()
    if (['code', 'pre', 'kbd', 'samp', 'var', 'script', 'style', 'textarea'].includes(tag)) return true
    if (current.classList.contains('katex') || current.classList.contains('md-footnotes')) return true
    current = current.parentElement
  }
  return false
}

function createFootnoteReference (doc: Document, slug: string, number: number, first: boolean): HTMLElement {
  const sup = doc.createElement('sup')
  sup.className = 'md-footnote-ref'

  const link = doc.createElement('a')
  link.href = `#fn-${slug}`
  if (first) link.id = `fnref-${slug}`
  link.textContent = String(number)

  sup.appendChild(link)
  return sup
}

function renderInlineFootnoteReferences (root: Element, footnotes: Map<string, FootnoteDefinition>, prefix: string): string[] {
  const doc = root.ownerDocument
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []

  let currentNode = walker.nextNode()
  while (currentNode) {
    if (!shouldSkipFootnoteNode(currentNode)) {
      const value = currentNode.nodeValue || ''
      if (value.includes('[^')) textNodes.push(currentNode as Text)
    }
    currentNode = walker.nextNode()
  }

  const order: string[] = []
  const numbers = new Map<string, number>()

  for (const textNode of textNodes) {
    const parent = textNode.parentNode
    if (!parent) continue

    const segments = tokenizeFootnoteReferences(textNode.nodeValue || '', footnotes)
    if (!segments.some(segment => segment.type === 'reference')) continue

    const fragment = doc.createDocumentFragment()
    for (const segment of segments) {
      if (segment.type === 'text') {
        if (segment.value) fragment.appendChild(doc.createTextNode(segment.value))
        continue
      }

      const first = !numbers.has(segment.id)
      if (first) {
        numbers.set(segment.id, order.length + 1)
        order.push(segment.id)
      }

      const number = numbers.get(segment.id)!
      fragment.appendChild(createFootnoteReference(doc, prefix + number, number, first))
    }

    parent.replaceChild(fragment, textNode)
  }

  return order
}

function appendFootnotesSection (root: Element, orderedIds: string[], footnotes: Map<string, FootnoteDefinition>, prefix: string): void {
  if (!orderedIds.length) return

  const doc = root.ownerDocument
  const section = doc.createElement('section')
  section.className = 'md-footnotes'

  const separator = doc.createElement('hr')
  section.appendChild(separator)

  const list = doc.createElement('ol')
  section.appendChild(list)

  for (const [index, id] of orderedIds.entries()) {
    const definition = footnotes.get(id)
    if (!definition) continue

    const slug = prefix + (index + 1)
    const item = doc.createElement('li')
    item.id = `fn-${slug}`
    item.innerHTML = renderMarkdownInternal(definition.content, {
      footnotes,
      enableFootnotes: false
    })

    const backReference = doc.createElement('a')
    backReference.className = 'md-footnote-backref'
    backReference.href = `#fnref-${slug}`
    backReference.setAttribute('aria-label', `Back to footnote reference ${index + 1}`)
    const backIcon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
    backIcon.setAttribute('viewBox', '0 0 24 24')
    backIcon.setAttribute('width', '1em')
    backIcon.setAttribute('height', '1em')
    backIcon.setAttribute('fill', 'none')
    backIcon.setAttribute('stroke', 'currentColor')
    backIcon.setAttribute('stroke-width', '1.8')
    backIcon.setAttribute('stroke-linecap', 'round')
    backIcon.setAttribute('stroke-linejoin', 'round')
    backIcon.setAttribute('aria-hidden', 'true')
    const backPath = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
    backPath.setAttribute('d', 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3')
    backIcon.appendChild(backPath)
    backReference.appendChild(backIcon)
    item.appendChild(backReference)

    list.appendChild(item)
  }

  root.appendChild(section)
}

function renderFootnotes (root: Element, footnotes: Map<string, FootnoteDefinition>, prefix = ''): void {
  if (!footnotes.size) return
  const orderedIds = renderInlineFootnoteReferences(root, footnotes, prefix)
  appendFootnotesSection(root, orderedIds, footnotes, prefix)
}

// Parse fragments in an inert document. A stray </div> in a model reply
// cannot close an outer wrapper and silently discard the rest of the reply.
function sanitizeFragment (html: string): HTMLDivElement {
  const root = document.createElement('template').content.ownerDocument.createElement('div')
  root.innerHTML = html
  sanitizeNode(root)
  return root
}

export interface MarkdownDiagram {
  target: HTMLElement
  code: string
}

export interface MarkdownHtmlPreview {
  target: HTMLElement
  code: string
}

export interface MarkdownViewResult {
  diagrams: MarkdownDiagram[]
  htmlPreviews: MarkdownHtmlPreview[]
  imageGroups: MarkdownImageGroup[]
}

function renderTokens (
  tokens: Token[],
  options: RenderMarkdownOptions,
  diagrams?: MarkdownDiagram[],
  htmlPreviews?: MarkdownHtmlPreview[]
): HTMLDivElement {
  const parserOptions = { ...marked.defaults, streaming: options.streaming }
  const raw = marked.parser(tokens, parserOptions)
  const root = sanitizeFragment(raw)
  const doc = root.ownerDocument
  // The browser cannot fetch arbitrary filesystem images relative to its
  // own URL. Keep them accessible without reading local files automatically.
  for (const img of root.querySelectorAll('img[src]')) {
    const href = img.getAttribute('src') || ''
    const file = localFileHref(href)
    if (!file) continue
    const label = img.getAttribute('alt') || file.split('/').pop() || file
    if (img.closest('a')) img.replaceWith(doc.createTextNode(label))
    else {
      const link = doc.createElement('a')
      link.setAttribute('href', href)
      link.title = file
      link.textContent = label
      img.replaceWith(link)
    }
  }
  if (raw.includes('md-math-')) {
    for (const element of root.querySelectorAll('.md-math-inline, .md-math-display')) {
      const fragment = doc.createDocumentFragment()
      appendKatex(fragment, doc, element.textContent || '', element.classList.contains('md-math-display'))
      element.replaceWith(fragment)
    }
  }
  if (options.footnotes && options.enableFootnotes !== false) renderFootnotes(root, options.footnotes, options.footnotePrefix)
  if (options.mentionNames?.length && /[@＠]/.test(raw)) renderMentionChips(root, options.mentionNames)
  if (diagrams && raw.includes('md-diagram-ready')) {
    for (const block of root.querySelectorAll('.markdown-code-block.md-diagram-ready')) {
      const code = block.querySelector('pre code')?.textContent?.trim()
      if (!code) continue
      const target = doc.createElement('div')
      target.className = 'markdown-mermaid'
      block.replaceWith(target)
      diagrams.push({ code, target })
    }
  }
  if (htmlPreviews && raw.includes('md-html-ready')) {
    for (const block of root.querySelectorAll('.markdown-code-block.md-html-ready')) {
      const code = block.querySelector('pre code')?.textContent ?? ''
      if (!code.trim()) continue
      const target = doc.createElement('div')
      target.className = 'markdown-html-preview'
      block.replaceWith(target)
      htmlPreviews.push({ code, target })
    }
  }
  // Generated controls are added after sanitization; raw Markdown cannot add
  // executable handlers. Text nodes preserve escaping and annotation offsets.
  for (const label of root.querySelectorAll<HTMLElement>('.markdown-code-header > .markdown-code-language')) {
    setCodeLanguageLabel(label, label.textContent || 'text')
  }
  if (options.codeCopyLabel) {
    for (const header of root.querySelectorAll('.markdown-code-block > .markdown-code-header')) {
      const button = doc.createElement('button')
      button.type = 'button'
      button.className = 'markdown-code-copy'
      button.dataset.exportIgnore = 'true'
      setCodeCopyState(button, options.codeCopyLabel)
      header.appendChild(button)
    }
  }
  for (const table of root.querySelectorAll('table')) {
    const frame = doc.createElement('div')
    frame.className = 'markdown-table-scroll'
    frame.tabIndex = 0
    table.replaceWith(frame)
    frame.appendChild(table)
  }

  return root
}

function prepareMarkdown (text: string, options: RenderMarkdownOptions) {
  if (options.enableFootnotes !== false && text.includes('[^')) {
    const extracted = extractFootnotes(text)
    return { tokens: marked.lexer(extracted.text), options: { ...options, footnotes: extracted.footnotes } }
  }
  return { tokens: marked.lexer(text), options }
}

function renderMarkdownInternal (text: string, options: RenderMarkdownOptions = {}): string {
  if (!text) return ''
  const prepared = prepareMarkdown(text, options)
  return renderTokens(prepared.tokens, prepared.options).innerHTML
}

export function sanitizeHtml (html: string): string {
  return sanitizeFragment(html).innerHTML
}

export function renderMarkdown (text: string, options: Pick<RenderMarkdownOptions, 'mentionNames' | 'codeCopyLabel'> = {}): string {
  return renderMarkdownInternal(text, options)
}

interface StreamPrefix extends MarkdownViewResult {
  source: string
  lastNode: ChildNode
  settings: string
}

/**
 * A view owns only its current stream prefix. A blank line alone doesn't
 * finish a list: wait for the lexer to start another top-level block before
 * committing it. A later reference definition can change earlier links, so
 * those documents and multi-block HTML must be parsed as a whole.
 */
export function createMarkdownView () {
  let prefix: StreamPrefix | undefined
  return function update (
    body: HTMLElement,
    text: string,
    options: RenderMarkdownOptions & { diagrams: boolean; htmlPreviews?: boolean; groupImages?: boolean; onFragment: (root: HTMLElement) => void }
  ): MarkdownViewResult {
    const settings = JSON.stringify([options.codeCopyLabel, options.mentionNames, options.diagrams, options.htmlPreviews, options.groupImages])
    const canSplit = !text.includes(']:') && !text.includes('\r')
    // On completion merge adjacent image paragraphs across the last stream boundary.
    const reuse = canSplit && prefix && (options.streaming || !prefix.imageGroups.length) && prefix.settings === settings &&
      prefix.lastNode.parentNode === body && text.startsWith(prefix.source) ? prefix : undefined
    const start = reuse?.source.length || 0
    const prepared = prepareMarkdown(text.slice(start), options)
    const tokens = prepared.tokens
    const diagrams = reuse?.diagrams.slice() || []
    const htmlPreviews = reuse?.htmlPreviews.slice() || []
    const imageGroups = reuse?.imageGroups.slice() || []
    const append = (blocks: Token[]) => {
      if (!blocks.length) return
      const root = renderTokens(blocks, prepared.options, options.diagrams ? diagrams : undefined, options.htmlPreviews ? htmlPreviews : undefined)
      if (options.groupImages && root.getElementsByTagName('img').length) imageGroups.push(...extractMarkdownImageGroups(root))
      options.onFragment(root)
      while (root.firstChild) fragment.appendChild(root.firstChild)
    }

    const fragment = body.ownerDocument.createDocumentFragment()
    prefix = undefined
    let split = 0
    if (options.streaming && canSplit) {
      let end = start
      let offset = start
      let blockType = ''
      for (let i = 0; i < tokens.length - 1; i++) {
        const { type, raw } = tokens[i]
        if (type !== 'code' && type !== 'mathBlock' && /<\/?[a-z!]|\$\$|\\\[/i.test(raw)) break
        if (type !== 'space') blockType = type
        if (!text.startsWith(raw, offset)) break
        offset += raw.length
        if (text.startsWith('\n\n', offset - 2) && tokens[i + 1].type !== 'space') {
          // A partial '2' after a blank line can still become '2. …'
          // and extend the previous list when the next chunk arrives.
          if (blockType === 'list' && !text.includes('\n', offset)) break
          split = i + 1
          end = offset
        }
      }
      append(tokens.slice(0, split))
      const lastNode = fragment.lastChild || reuse?.lastNode
      if (lastNode) prefix = { source: text.slice(0, end), lastNode, settings, diagrams: diagrams.slice(), htmlPreviews: htmlPreviews.slice(), imageGroups: imageGroups.slice() }
    }
    append(tokens.slice(split))
    if (reuse) {
      while (body.lastChild && body.lastChild !== reuse.lastNode) body.lastChild.remove()
      body.appendChild(fragment)
    } else {
      body.replaceChildren(fragment)
    }
    return { diagrams, htmlPreviews, imageGroups }
  }
}

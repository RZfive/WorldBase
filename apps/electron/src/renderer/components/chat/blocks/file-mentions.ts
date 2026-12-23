import { isBinaryOutput, localFileHref } from '../../../../shared/local-file-link.js'
import { classifyWorkFile } from '../../../../shared/work-file-kind.js'

export interface FileMention {
  start: number
  end: number
  path: string
}

// Only start at a word boundary, never in the middle of a URL. Scan up to
// the first complete extension, allowing spaces in absolute paths. A second
// path ("/tmp and /tmp/report.pdf") can start before the first scan ends.
const pathStart = /(?<![^\s([{"'“‘《【（「『，。；：、:])(?:file:\/(?:\/(?:localhost)?\/(?:[a-z]:\/)?)?|sandbox:\/|[a-z]:[\\/]|(?:~|\.{1,2})[\\/]|\/(?!\/)|[\p{L}\p{N}_-]+[\\/])(?!\s)/giu
const pathEnd = /(?:(?!\s[\\/])[^\r\n\t<>:"|?*，。；：、]){1,2048}?\.[a-z0-9]{1,12}(?=$|[\s)\]}"'”’》】）」』，。；：、,;:!?]|\.(?!\w)|#L\d)/iy

function key (text: string): string {
  // Do not redirect an explicit POSIX path to a case variant. Windows
  // resolves case at the filesystem and does not need a prose-wide fold.
  return text.replace(/\\/g, '/')
}

export function writtenFileAliases (paths: readonly string[]): Map<string, string | null> {
  const aliases = new Map<string, string | null>()
  for (const path of paths) {
    const normalized = key(path)
    const parts = normalized.split('/')
    // Suppress ambiguous suffixes as well as ambiguous basenames. Two
    // projects can both have e.g. dist/report.pdf.
    for (const name of [normalized, parts.slice(-2).join('/'), parts.at(-1)]) {
      if (!name) continue
      const existing = aliases.get(name)
      aliases.set(name, existing === undefined || existing === path ? path : null)
    }
  }
  return aliases
}

function recognizedFile (name: string): boolean {
  return classifyWorkFile(name) !== 'unknown' || isBinaryOutput(name)
}

export function fileMentions (
  text: string,
  aliases: ReadonlyMap<string, string | null>,
  inlineCode = false,
  allowRelativeSpaces = false
): FileMention[] {
  if (!aliases.size && !text.includes('.')) return []
  const found: FileMention[] = []
  if (aliases.size) {
    const normalized = key(text)
    for (const [name, path] of aliases) {
      if (!path) continue
      let start = normalized.indexOf(name)
      while (start !== -1) {
        const end = start + name.length
        if ((!start || /[\s([{"'“‘《【（「『，。；：、:]/.test(text[start - 1])) &&
            !/^(?:[\w\-/\\]|\.(?=\w))/.test(text.slice(end, end + 2))) {
          found.push({ start, end, path })
        }
        start = normalized.indexOf(name, end)
      }
    }
  }

  // Bare names without a recorded write need an explicit inline-code span.
  const bare = text.trim()
  if (inlineCode && /^[\p{L}\p{M}\p{N}_.()#%+ -]+$/u.test(bare) && !aliases.has(key(bare)) && recognizedFile(bare)) {
    const start = text.indexOf(bare)
    found.push({ start, end: start + bare.length, path: bare })
  }
  for (const match of text.matchAll(pathStart)) {
    pathEnd.lastIndex = match.index + match[0].length
    if (!pathEnd.test(text)) continue
    const raw = text.slice(match.index, pathEnd.lastIndex)
    if (aliases.has(key(raw))) continue
    const relative = !/^(?:(?:file|sandbox):|[a-z]:[\\/]|(?:~|\.{1,2})?[\\/])/i.test(raw)
    if (relative && ((!inlineCode && !allowRelativeSpaces && /\s/.test(raw)) || !recognizedFile(raw))) continue
    // Only URI forms carry escaping. A raw path may literally contain '%20'.
    const path = /^(?:file|sandbox):/i.test(raw) ? localFileHref(raw) : raw
    if (path) found.push({ start: match.index, end: pathEnd.lastIndex, path })
  }

  found.sort((a, b) => a.start - b.start || b.end - a.end)
  let lastEnd = 0
  return found.filter(match => {
    if (match.start < lastEnd) return false
    lastEnd = match.end
    return true
  })
}

// Only decorate sanitized Markdown. Delegate clicks to the surrounding
// message list or report so no generated path becomes a navigable URL.
export function decorateFileMentions (
  root: HTMLElement,
  find: (text: string, inlineCode: boolean) => FileMention[]
): void {
  const doc = root.ownerDocument
  for (const anchor of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const path = localFileHref(anchor.getAttribute('href') || '')
    if (path && !anchor.title.includes(path)) anchor.title = anchor.title ? path + ' · ' + anchor.title : path
  }
  // Reject entire subtrees, especially large syntax-highlighted code blocks.
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode (node) {
      if (node instanceof Element) {
        return node.matches('a, button, pre, .markdown-code-block, .chat-annotation-mark, .markdown-mermaid, .markdown-html-preview, .katex, .message-selection-quote, [data-file-path], script, style')
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_SKIP
      }
      return NodeFilter.FILTER_ACCEPT
    }
  })
  const nodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text)
  for (const node of nodes) {
    const mentions = find(node.data, !!node.parentElement?.closest('code'))
    if (!mentions.length) continue
    const fragment = doc.createDocumentFragment()
    let cursor = 0
    for (const { start, end, path } of mentions) {
      fragment.append(node.data.slice(cursor, start))
      const anchor = doc.createElement('a')
      anchor.className = 'chat-file-link'
      anchor.dataset.filePath = path
      anchor.title = path
      anchor.setAttribute('role', 'link')
      anchor.tabIndex = 0
      anchor.textContent = node.data.slice(start, end)
      fragment.append(anchor)
      cursor = end
    }
    fragment.append(node.data.slice(cursor))
    node.replaceWith(fragment)
  }
}

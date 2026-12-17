import { isBinaryOutput, localFileHref } from '../../../../shared/local-file-link.js'
import { classifyWorkFile } from '../../../../shared/work-file-kind.js'

interface FileMention {
  start: number
  end: number
  path: string
}

// Only start at a word boundary, never in the middle of a URL. Scan up to
// the first complete extension, allowing spaces in absolute paths. A second
// path ("/tmp and /tmp/report.pdf") can start before the first scan ends.
const pathStart = /(?<![^\s([{"'“‘《【（「『，。；：、:])(?:file:\/{1,3}|sandbox:\/|[a-z]:[\\/]|(?:~|\.{1,2})[\\/]|\/(?!\/)|[\p{L}\p{N}_-]+[\\/])(?!\s)/giu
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
  inlineCode = false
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
  if (inlineCode && /^[\p{L}\p{M}\p{N}_.() -]+$/u.test(bare) && !aliases.has(key(bare)) && recognizedFile(bare)) {
    const start = text.indexOf(bare)
    found.push({ start, end: start + bare.length, path: bare })
  }
  for (const match of text.matchAll(pathStart)) {
    pathEnd.lastIndex = match.index + match[0].length
    if (!pathEnd.test(text)) continue
    const raw = text.slice(match.index, pathEnd.lastIndex)
    if (aliases.has(key(raw))) continue
    const relative = !/^(?:(?:file|sandbox):|[a-z]:[\\/]|(?:~|\.{1,2})?[\\/])/i.test(raw)
    if (relative && ((!inlineCode && /\s/.test(raw)) || !recognizedFile(raw))) continue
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

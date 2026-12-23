import { isBinaryOutput, isWorkbenchFile, localFileHref } from '../../../../shared/local-file-link.js'
import { fileMentions, type FileMention } from '../blocks/file-mentions.js'

const noAliases = new Map<string, string>()
const command = /^\s*(?:\$\s|(?:cat|cd|cp|mv|rm|ls|head|tail|open|bash|sh|zsh|python\d*|node|git|curl|wget|echo|mkdir|sudo|chmod|powershell|cmd)\s)/
const external = /(?:https?:\/\/|www\.|(?<![:/])\/\/|\\\\|(?:javascript|mailto|data|blob):)[^\s，。；：、]+/gi
const bareName = /(?<![^\s([{"'“‘《【（「『，。；：、:])(?:(?<=["'“‘《「『])[\p{L}\p{M}\p{N}_.()#%+ -]{1,255}(?=\.[a-z0-9]+["'”’》」』])|[\p{L}\p{M}\p{N}_.+%#-]+(?: \(\d+\))?)\.[a-z0-9]{1,12}(?=$|[\s)\]}"'”’》】）」』，。；：、,;:!?]|\.(?!\w))/giu

// A Bot can produce a file without emitting a file_preview block. Retain
// exact write aliases where available and recognize common output names
// even if the assistant omitted both the directory and Markdown formatting.
export function botFileMentions (
  text: string, inlineCode = false, aliases: ReadonlyMap<string, string | null> = noAliases
): FileMention[] {
  if (!text.includes('.') || command.test(text)) return []
  // Mask addresses without shifting text positions. Otherwise a URL's
  // port + path can look just like a relative file (e.g. 8080/out.pdf).
  const local = text.replace(external, value => '|'.repeat(value.length))
  const mentions = fileMentions(local, aliases, inlineCode, true)
  if (inlineCode) {
    // A code span is either a single path or code. Never link its arguments.
    return mentions.filter(({ start, end }) =>
      !text.slice(0, start).trim() && /^(?::\d+(?::\d+)?|#L\d+)?\s*$/.test(text.slice(end)))
  }
  let cursor = 0
  const result: FileMention[] = []
  for (const match of local.matchAll(bareName)) {
    const path = match[0]
    if (aliases.has(path) || !(isWorkbenchFile(path) || isBinaryOutput(path) || /\.(?:json|html?)$/i.test(path))) continue
    while (cursor < mentions.length && mentions[cursor].end <= match.index) result.push(mentions[cursor++])
    const end = match.index + path.length
    if (cursor < mentions.length && mentions[cursor].start < end) continue
    result.push({ start: match.index, end, path })
  }
  return result.concat(mentions.slice(cursor))
}

// In plain-text history keep every character, including Markdown delimiters.
// Treat a link as one unit so its label or a web URL cannot become a file.
const inline = /!?\[[^\]\n]{0,1024}\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\)){1,4096})\)|`([^`\n]+)`|<((?:file|sandbox):\/[^<>\n]+)>|<[^<>\n]*>/gi

export function botFileSegments (text: string): Array<{ text: string; path?: string }> {
  if (!text.includes('.')) return [{ text }]
  const segments: Array<{ text: string; path?: string }> = []
  let cursor = 0
  function add (start: number, end: number, path: string) {
    if (cursor < start) segments.push({ text: text.slice(cursor, start) })
    segments.push({ text: text.slice(start, end), path })
    cursor = end
  }
  function prose (value: string, offset: number) {
    for (const { start, end, path } of botFileMentions(value)) add(offset + start, offset + end, path)
  }
  let fence = ''
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    const value = line[0]
    const marker = /^\s*(`{3,}|~{3,})/.exec(value)?.[1]
    if (marker && !fence) { fence = marker; continue }
    if (fence) {
      if (marker?.startsWith(fence) && value.trim() === marker) fence = ''
      continue
    }
    if (command.test(value)) continue
    let start = 0
    for (const match of value.matchAll(inline)) {
      prose(value.slice(start, match.index), line.index + start)
      const path = match[1]
        ? localFileHref(match[1].trim().replace(/\s+"[^"]*"$/, '').replace(/^<(.+)>$/, '$1'))
        : match[2] ? botFileMentions(match[2], true)[0]?.path : match[3] && localFileHref(match[3])
      start = match.index + match[0].length
      if (path) add(line.index + match.index, line.index + start, path)
    }
    prose(value.slice(start), line.index + start)
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor) })
  return segments
}

/** Old reports have references only. This never implies the files exist or were written by this run. */
export function botFilePaths (text: string): string[] {
  return [...new Set(botFileSegments(text).flatMap(part => part.path ? [part.path] : []))]
}

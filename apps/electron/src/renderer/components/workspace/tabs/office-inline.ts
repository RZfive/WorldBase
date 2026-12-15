export interface OfficeWritingSnapshot {
  key: string
  kind: 'word' | 'slides' | 'workbook'
  before: string
  start: number
  end: number
  text: string
}

// Match the native OOXML writer. Move only the changed range into the first
// affected run and keep styles on both sides. Caret offsets use UTF-16 units.
export function editedRuns (runs: string[], after: string): string[] {
  if (!runs.length) return [after]
  const before = runs.join('')
  if (before === after) return runs
  let start = 0
  while (start < before.length && before.codePointAt(start) === after.codePointAt(start)) {
    start += before.codePointAt(start)! > 0xffff ? 2 : 1
  }
  let suffix = 0
  while (suffix < Math.min(before.length, after.length) - start && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++
  if (suffix && /[\uDC00-\uDFFF]/.test(before[before.length - suffix])) suffix--
  const end = before.length - suffix
  const insert = after.slice(start, after.length - suffix)
  let offset = 0
  let inserted = false
  const last = runs.reduce((last, run, i) => run.length ? i : last, 0)
  return runs.map((run, i) => {
    const left = offset
    offset += run.length
    if (inserted) return run.slice(Math.max(end - left, 0))
    if (offset <= start && i !== last) return run
    inserted = true
    return run.slice(0, start - left) + insert + run.slice(Math.max(end - left, 0))
  })
}

function textNodes (element: HTMLElement) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  return nodes
}

export function renderParagraph (element: HTMLElement, original: Node[], text: string) {
  element.replaceChildren(...original.map(node => node.cloneNode(true)))
  const nodes = textNodes(element)
  if (!nodes.length) element.textContent = text
  else {
    const runs = editedRuns(nodes.map(node => node.data), text)
    nodes.forEach((node, i) => { node.data = runs[i] })
  }
  // Chromium needs a line box after the last line feed to display the caret.
  if (text.endsWith('\n')) element.append(document.createElement('br'))
}

export function caretOffsets (element: HTMLElement): { start: number; end: number } | undefined {
  const selection = window.getSelection()
  if (!selection?.rangeCount) return
  const range = selection.getRangeAt(0)
  if (!element.contains(range.commonAncestorContainer)) return
  const prefix = document.createRange()
  prefix.selectNodeContents(element)
  prefix.setEnd(range.startContainer, range.startOffset)
  const start = prefix.toString().length
  return { start, end: start + range.toString().length }
}

export function placeCaret (element: HTMLElement, offset: number) {
  element.focus({ preventScroll: true })
  const selection = window.getSelection()
  if (!selection) return
  for (const node of textNodes(element)) {
    if (offset <= node.length) {
      selection.collapse(node, offset)
      return
    }
    offset -= node.length
  }
  selection.collapse(element, element.childNodes.length)
}

export function writingReplacement (snapshot: OfficeWritingSnapshot, current: string, value: string): string | null {
  const { before, start, end, text, kind } = snapshot
  if (current !== before || start < 0 || end < start || end > before.length || before.slice(start, end) !== text) return null
  const insert = value.replace(/\r\n?|\n/g, kind === 'slides' ? ' ' : '\n')
  return before.slice(0, start) + insert + before.slice(end)
}

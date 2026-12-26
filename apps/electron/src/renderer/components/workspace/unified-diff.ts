export interface DiffRow {
  kind: 'added' | 'removed' | 'context'
  oldNumber: number | null
  newNumber: number | null
  text: string
}

/** Guard the O(n*m) LCS table; larger hunks fall back to a coarse replacement. */
const MAX_DIFF_MATRIX_CELLS = 4_000_000

function splitDiffLines (text: string): string[] {
  const normalized = (text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!normalized) return []
  const lines = normalized.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function coarseRows (
  before: string[],
  after: string[],
  oldOffset: number,
  newOffset: number
): DiffRow[] {
  const rows: DiffRow[] = []
  before.forEach((text, index) => {
    rows.push({ kind: 'removed', oldNumber: oldOffset + index + 1, newNumber: null, text })
  })
  after.forEach((text, index) => {
    rows.push({ kind: 'added', oldNumber: null, newNumber: newOffset + index + 1, text })
  })
  return rows
}

function diffRowsForMiddle (
  before: string[],
  after: string[],
  oldOffset: number,
  newOffset: number
): DiffRow[] {
  const beforeLength = before.length
  const afterLength = after.length
  if (!beforeLength || !afterLength || (beforeLength + 1) * (afterLength + 1) > MAX_DIFF_MATRIX_CELLS) {
    return coarseRows(before, after, oldOffset, newOffset)
  }

  const width = afterLength + 1
  const table = new Int32Array((beforeLength + 1) * width)
  for (let i = beforeLength - 1; i >= 0; i -= 1) {
    const row = i * width
    const nextRow = row + width
    for (let j = afterLength - 1; j >= 0; j -= 1) {
      table[row + j] = before[i] === after[j]
        ? table[nextRow + j + 1] + 1
        : Math.max(table[nextRow + j], table[row + j + 1])
    }
  }

  const rows: DiffRow[] = []
  let i = 0
  let j = 0
  while (i < beforeLength && j < afterLength) {
    if (before[i] === after[j]) {
      rows.push({
        kind: 'context',
        oldNumber: oldOffset + i + 1,
        newNumber: newOffset + j + 1,
        text: before[i]
      })
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      rows.push({ kind: 'removed', oldNumber: oldOffset + i + 1, newNumber: null, text: before[i] })
      i += 1
    } else {
      rows.push({ kind: 'added', oldNumber: null, newNumber: newOffset + j + 1, text: after[j] })
      j += 1
    }
  }
  while (i < beforeLength) {
    rows.push({ kind: 'removed', oldNumber: oldOffset + i + 1, newNumber: null, text: before[i] })
    i += 1
  }
  while (j < afterLength) {
    rows.push({ kind: 'added', oldNumber: null, newNumber: newOffset + j + 1, text: after[j] })
    j += 1
  }
  return rows
}

export function buildUnifiedRows (beforeText: string, afterText: string): DiffRow[] {
  const before = splitDiffLines(beforeText)
  const after = splitDiffLines(afterText)
  if (!before.length || !after.length) return coarseRows(before, after, 0, 0)

  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const middle = diffRowsForMiddle(
    before.slice(prefix, before.length - suffix),
    after.slice(prefix, after.length - suffix),
    prefix,
    prefix
  )
  // Large added files can exceed the engine's argument limit for push(...rows).
  const rows: DiffRow[] = prefix === 0 ? middle : []
  for (let index = 0; index < prefix; index += 1) {
    rows.push({ kind: 'context', oldNumber: index + 1, newNumber: index + 1, text: before[index] })
  }
  if (prefix) {
    for (const row of middle) rows.push(row)
  }
  for (let index = 0; index < suffix; index += 1) {
    const oldIndex = before.length - suffix + index
    const newIndex = after.length - suffix + index
    rows.push({
      kind: 'context',
      oldNumber: oldIndex + 1,
      newNumber: newIndex + 1,
      text: before[oldIndex]
    })
  }
  return rows
}

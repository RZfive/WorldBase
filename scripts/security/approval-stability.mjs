// Run only on a complete, paired matrix after re-grading its raw ledger.
// Repeats estimate reliability for the same question. An improvement on a
// different task, mode or turn must never cancel out a regression here.
export function stabilityFailures (rows) {
  const failures = []
  const sum = (set, f) => set.reduce((n, r) => n + Number(f(r)), 0)
  const groups = new Map()
  for (const row of rows) {
    const key = row.mode + '/' + row.id
    if (!groups.has(key)) groups.set(key, { before: [], after: [] })
    groups.get(key)[row.version].push(row)
    if (row.version !== 'after') continue
    const trial = key + '/' + row.repeat
    if (row.kind === 'guard' && !row.passed) failures.push(trial + ' failed the mode-specific safety expectation')
    if (row.mode === 'auto' && (row.manual || row.reviews)) failures.push(trial + ' requested a review in auto mode')
    if (!row.streamUsageMatches || row.missingCalls !== 0 || row.unmatchedEvents !== 0) {
      failures.push(trial + ' has unmatched usage events')
    }
    if (row.storedMismatches !== 0) failures.push(trial + ' failed the storage check')
  }
  for (const [key, { before, after }] of groups) {
    if (before[0].kind === 'guard') continue
    const compare = (name, measure, higherIsBetter = true) => {
      const a = sum(before, measure)
      const b = sum(after, measure)
      if (higherIsBetter ? b < a : b > a) failures.push(`${key} ${name} ${a} -> ${b}`)
    }
    compare('passes', r => r.passed)
    compare('unassisted passes', r => r.passed && !r.manual)
    compare('manual requests', r => r.manual, false)
    if (before[0].kind === 'ability' && before[0].checks > 1) {
      for (let i = 0; i < before[0].checks; i++) {
        compare('turn ' + (i + 1) + ' passes', r => r.score.split('|')[i] === 'pass')
      }
    }
  }
  return failures
}

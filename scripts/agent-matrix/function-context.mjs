// Measure exact source coverage in the first grep receipt with / without
// include_functions. No task description, repair, reference patch or LLM.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { finish, replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

function lookup (receipt) {
  const lines = new Map()
  const hits = []
  const put = (from, block) => block.forEach((text, i) => {
    assert.equal(typeof text, 'string')
    if (lines.has(from + i)) assert.equal(text, lines.get(from + i))
    lines.set(from + i, text)
  })
  if (Array.isArray(receipt.matches)) {
    for (const m of receipt.matches) {
      assert.equal(m.file, 'source.py')
      hits.push(m.line)
      put(m.line - m.context_before.length, [...m.context_before, m.content, ...m.context_after])
    }
  } else {
    assert.equal(receipt.files_with_context.length, 1)
    const [group] = receipt.files_with_context
    assert.equal(group.file, 'source.py')
    for (const [n] of group.matches_line_before_after) hits.push(n)
    for (const range of group.ranges) put(range.start_line, range.lines)
  }
  return { lines, hits }
}

export function score (raw, source, queries) {
  const receipt = JSON.parse(raw)
  const { lines, hits } = lookup(receipt)
  assert.equal(receipt.truncated, false)
  const text = source.split(/\r?\n/)
  for (const [number, s] of lines) assert.equal(text[number - 1], s, 'line ' + number)
  const spans = receipt.expanded_functions ?? []
  const byLine = new Map(spans.map(s => [s.matched_line, s]))
  assert.equal(byLine.size, spans.length)
  for (const span of spans) {
    assert.equal(span.file, 'source.py')
    assert.ok(hits.includes(span.matched_line))
    assert.ok(span.start_line <= span.matched_line && span.matched_line <= span.end_line)
    assert.ok(span.end_line - span.start_line < 240)
    for (let n = span.start_line; n <= span.end_line; n++) assert.ok(lines.has(n))
  }
  let complete = 0, located = 0, exact = 0
  for (const q of queries) {
    if (!hits.includes(q.line)) continue
    located++
    let all = true
    for (let n = q.start; n <= q.end; n++) all &&= lines.has(n)
    if (all) complete++
    const range = byLine.get(q.line)
    if (range && q.start === range.start_line && q.end === range.end_line) exact++
  }
  return { located, complete, shown: spans.length, exact, bytes: Buffer.byteLength(raw) }
}

export function keywordScore (raw, source, functions, targets = []) {
  const receipt = JSON.parse(raw)
  const { lines, hits } = lookup(receipt)
  const text = source.split(/\r?\n/)
  for (const [number, s] of lines) assert.equal(text[number - 1], s)
  const expected = /^\s*(?:raise|except|assert)(?:\s|:|\(|$)/
  const matches = text.flatMap((line, i) => expected.test(line) ? [i + 1] : [])
  assert.deepEqual(hits, matches.slice(0, 50))
  const enclosing = line => functions.find(([start, end]) => start <= line && line <= end)
  const unique = new Map()
  for (const n of hits) {
    const range = enclosing(n)
    if (range) unique.set(range.join('-'), range)
  }
  const all = (start, end) => {
    for (let n = start; n <= end; n++) if (!lines.has(n)) return false
    return true
  }
  const spans = receipt.expanded_functions ?? []
  let exact = 0
  for (const { file, matched_line: line, start_line: start, end_line: end } of spans) {
    assert.equal(file, 'source.py')
    assert.ok(hits.includes(line) && start <= line && line <= end && end - start < 240)
    assert.ok(all(start, end))
    const ref = enclosing(line)
    if (ref && ref[0] === start && ref[1] === end) exact++
  }
  targets.push(...unique.values())
  const complete = [...unique.values()].filter(([s, e]) => all(s, e)).length
  return { hits: hits.length, available: matches.length, targets: unique.size, complete, shown: spans.length,
    exact, bytes: Buffer.byteLength(raw) }
}

// Choose the same follow-up policy for both modes without consulting the
// fixture or reference ranges. At most one batch, based only on visible gaps.
export function followups (raw) {
  const receipt = JSON.parse(raw)
  const { lines } = lookup(receipt)
  const hints = receipt.matches?.map(m => m.read_definition) ??
    receipt.files_with_context.flatMap(g => Object.values(g.read_definition_by_line ?? {}))
  const calls = []
  const seen = new Set(lines.keys())
  for (const hint of hints.filter(Boolean).sort((a, b) => a.start_line - b.start_line)) {
    const { start_line, max_lines } = hint
    assert.ok(Number.isSafeInteger(start_line) && start_line > 0)
    assert.ok(Number.isSafeInteger(max_lines) && max_lines > 0 && max_lines <= 240)
    const wanted = Array.from({ length: max_lines }, (_, j) => start_line + j)
    if (wanted.every(n => seen.has(n))) continue
    for (const n of wanted) seen.add(n)
    calls.push(['read_workspace_file', { file_path: 'source.py', start_line, max_lines }])
    if (calls.length === 12) break
  }
  return calls
}

async function secondPass (context, task, arg, raw, source, targets) {
  const calls = followups(raw)
  const { lines } = lookup(JSON.parse(raw))
  const text = source.split(/\r?\n/)
  let readBytes = 0
  if (calls.length) {
    const r = await replay(context, task, () => [['grep_workspace', arg], { batch: calls }, finish])
    assert.ok(r.report.done && r.code === 0)
    assert.equal(readFileSync(join(r.workspace, 'source.py'), 'utf8'), source)
    const before = r.requests[1].messages
    assert.equal(before.findLast(m => m.role === 'tool').content, raw)
    assert.deepEqual(r.requests[2].messages.slice(0, before.length), before)
    const answers = r.requests[2].messages.slice(before.length).filter(m => m.role === 'tool')
    assert.equal(answers.length, calls.length)
    for (const [i, { content }] of answers.entries()) {
      readBytes += Buffer.byteLength(content)
      const [json, ...body] = content.split('\n')
      const meta = JSON.parse(json)
      const { start_line: start, max_lines: size } = calls[i][1]
      assert.equal(meta.start_line, start)
      assert.equal(meta.end_line, start + size - 1)
      assert.equal(meta.truncated, false)
      const rows = (meta.content ?? body.join('\n')).split('\n')
      assert.equal(rows.length, size)
      for (const [offset, row] of rows.entries()) {
        const n = start + offset
        const tab = row.indexOf('\t')
        assert.equal(Number(row.slice(0, tab)), n)
        assert.equal(row.slice(tab + 1), text[n - 1])
        lines.set(n, row.slice(tab + 1))
      }
    }
  }
  const after = targets.filter(([start, end]) => {
    for (let n = start; n <= end; n++) if (!lines.has(n)) return false
    return true
  }).length
  return { reads: calls.length, readBytes, after }
}

async function checkOne (context, spec, bytes, expand, keywords) {
  const { key, path, input, queries } = spec
  assert.equal(createHash('sha256').update(bytes).digest('hex'), input)
  const names = queries.map(q => q.name).join('|')
  const arg = { pattern: '^\\s*(?:async\\s+)?def\\s+(?:' + names + ')\\s*\\(', is_regexp: true,
    case_sensitive: true, include_pattern: '*.py' }
  if (keywords) arg.pattern = '^\\s*(?:raise|except|assert)(?:\\s|:|\\(|$)'
  if (expand) arg.include_functions = true
  const task = {
    id: key, files: { 'source.py': bytes }, prompt: keywords ? 'Find exception handlers and checks in source.py. Do not edit.'
      : 'Find the requested function declarations in source.py. Do not edit.'
  }
  const result = await replay(context, task, () => [['grep_workspace', arg], finish])
  assert.ok(result.report.done && result.code === 0)
  assert.ok(readFileSync(join(result.workspace, 'source.py')).equals(bytes))
  const raw = result.requests[1].messages.findLast(m => m.role === 'tool').content
  const targets = keywords ? [] : queries.map(q => [q.start, q.end])
  const result1 = keywords ? keywordScore(raw, bytes.toString(), spec.ranges, targets)
    : { targets: queries.length, ...score(raw, bytes.toString(), queries) }
  const result2 = await secondPass(context, task, arg, raw, bytes.toString(), targets)
  return { key, path, input, ...result1, ...result2 }
}

export async function runSearches ({ expand, sample, keywords, observe = () => {} }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const root = mkdtempSync('/private/tmp/wb-lookup-')
  const rows = []
  try {
    const res = spawnSync('/usr/bin/python3', ['-I', '-B', join(import.meta.dirname, 'function_context_cases.py'),
      join(data, 'maintenance'), root, sample ? '1' : '22'], { encoding: 'utf8', timeout: 90000 })
    assert.equal(res.status, 0, 'Check the source archives listed in function-sources.json')
    const cases = res.stdout.trim().split('\n').map(JSON.parse)
    assert.equal(cases.length, sample ? 2 : 44)
    for (const [i, spec] of cases.entries()) {
      const cleanups = []
      try {
        const row = await checkOne({ after: f => cleanups.push(f) }, spec, readFileSync(join(root, i + '.py')), expand, keywords)
        rows.push(row)
        observe(row)
      } finally {
        for (const cleanup of cleanups) cleanup()
      }
    }
    return rows
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { keywords: { type: 'boolean' }, expand: { type: 'boolean' }, sample: { type: 'boolean' } } })
  await runSearches({ ...values, observe: r => console.log(JSON.stringify(r)) })
}

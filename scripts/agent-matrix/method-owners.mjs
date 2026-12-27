// Static CPython inputs, exact symbol queries. No interpreter import or model evaluation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

const file = 'source.py'
export const archive = join(data, 'Python-3.13.1.tar.xz')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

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

function checkRead (raw, r, text) {
  if (!raw.startsWith('{')) {
    assert.match(raw, /Cannot index this source|Declaration not found|Multiple declarations match/)
    return 'miss'
  }
  const [meta, ...content] = raw.split('\n')
  const read = JSON.parse(meta)
  assert.equal(read.file_path, file)
  const span = read.symbol_range
  assert.ok(span)
  // Keep strict range mismatches in the denominator. Detect an actual
  // omission separately from a trailing, indented Python comment.
  assert.equal(span.start_line, r.start)
  assert.ok(span.end_line >= r.end)
  assert.ok(text.slice(r.end, span.end_line).every(s => !s.trim() || s.trim().startsWith('#')))
  if (!span.complete || read.truncated) return 'short'
  const body = (read.content ?? content.join('\n')).split('\n')
  if (body.length !== span.end_line - r.start + 1) return 'short'
  for (const [i, s] of body.entries()) {
    const j = s.indexOf('\t')
    if (j === -1 || Number(s.slice(0, j)) !== r.start + i || text[r.start - 1 + i] !== s.slice(j + 1)) return 'content'
  }
  return span.end_line === r.end ? 'exact' : 'range'
}

export function checkOwner (spec, source, search, error, reads) {
  const { rows, path, method, sha256 } = spec
  assert.equal(sha(source), sha256)
  const result = JSON.parse(search)
  const text = source.toString().split(/\r?\n/)
  const { lines, hits } = lookup(result)
  assert.equal(result.truncated, false)
  assert.deepEqual(hits, rows.map(r => r.line), path)
  for (const [n, s] of lines) assert.equal(s, text[n - 1])
  const qualified = new Map()
  for (const item of result.qualified_symbols ?? []) {
    assert.equal(item.file, file)
    assert.equal(qualified.has(item.line), false)
    const truth = rows.find(r => r.line === item.line)
    assert.equal(item.symbol, truth.symbol)
    qualified.set(item.line, item.symbol)
  }
  const fromLines = rows.filter(r => {
    for (let n = r.owner; n <= r.line; n++) if (!lines.has(n)) return false
    return true
  })
  assert.match(error, /^(Multiple declarations match|Cannot index this source|Declaration not found)/)
  assert.ok(!error.includes('\n'))
  const index = error.indexOf('Unique symbols: ')
  const choices = index === -1 ? [] : JSON.parse(error.slice(index + 'Unique symbols: '.length))
  assert.deepEqual(choices, rows.map(r => r.symbol).slice(0, choices.length))
  const checked = { exact: 0, miss: 0, range: 0, short: 0, content: 0 }
  assert.equal(reads.length, rows.length)
  for (const [i, raw] of reads.entries()) checked[checkRead(raw, rows[i], text)]++
  return {
    path, sha256, method, targets: rows.length, visible: fromLines.length, hints: qualified.size,
    known: rows.filter(r => qualified.has(r.line) || fromLines.includes(r)).length,
    ambiguous: error.startsWith('Multiple declarations match'), choices: choices.length, ...checked,
    searchBytes: Buffer.byteLength(search), errorBytes: Buffer.byteLength(error),
  }
}

async function one (dir, spec) {
  const { method, key, rows } = spec
  const bytes = readFileSync(join(dir, key))
  const done = []
  const read = symbol => ['read_workspace_file', { file_path: file, symbol }]
  const search = ['grep_workspace', {
    pattern: '^\\s*(?:async\\s+)?def\\s+' + method + '\\s*\\(',
    is_regexp: true, case_sensitive: true, include_pattern: '*.py',
  }]
  try {
    const run = await replay({ after: fn => done.push(fn) }, {
      id: key, files: { [file]: bytes }, prompt: 'Find method definitions in source.py. Do not edit.',
    }, () => [search, read(method), { batch: rows.map(r => read(r.symbol)) }, finish])
    const tools = run.requests.slice(1).map(r => r.messages.filter(m => m.role === 'tool').map(m => m.content))
    assert.deepEqual(tools.map(a => a.length), [1, 2, rows.length + 2])
    assert.ok(readFileSync(join(run.workspace, file)).equals(bytes))
    return checkOwner(spec, bytes, tools[0][0], tools[1][1], tools[2].slice(2))
  } finally { for (const fn of done) fn() }
}

export async function runOwners ({ sample = false, start = 0, emit = () => {} } = {}) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const dir = mkdtempSync('/private/tmp/wb-owners-')
  const rows = []
  try {
    const raw = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'method_owners.py'), archive, dir],
      { encoding: 'utf8', timeout: 90000, maxBuffer: 4 * 1024 * 1024 })
    const inputs = raw.trim().split('\n').map(s => JSON.parse(s))
    assert.equal(inputs.length, 308)
    assert.equal(inputs.reduce((sum, s) => sum + s.rows.length, 0), 1029)
    assert.ok(Number.isInteger(start) && start >= 0 && start < inputs.length)
    for (const spec of (sample ? inputs.slice(0, 2) : inputs.slice(start))) {
      const row = await one(dir, spec)
      rows.push(row)
      emit(row)
    }
    return rows
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  const start = Number(process.argv.find(s => s.startsWith('--start='))?.slice(8) ?? 0)
  await runOwners({ sample: process.argv.includes('--sample'), start, emit: row => console.log(JSON.stringify(row)) })
}

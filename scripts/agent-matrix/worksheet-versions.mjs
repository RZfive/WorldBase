// Follow the tool's own next-page arguments across independent CLI runs.
// Legacy versions only returned next_range. Keep this as the baseline.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { finish, replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const path = 'book.xlsx'
const range = 'A1:F850'

async function read (bytes, input) {
  const done = []
  try {
    const run = await replay({ after: f => done.push(f) }, {
      id: 'worksheet-version', nativeTool: 'doc_parse', files: { [path]: bytes },
      prompt: 'Continue reading this workbook. Do not change the source.',
    }, () => [['doc_parse', { path, ...input }], finish])
    const content = run.requests[1].messages.findLast(m => m.role === 'tool').content
    assert.ok([...content].length <= 30000)
    assert.ok(readFileSync(join(run.workspace, path)).equals(bytes))
    if (content.includes('Workbook changed during pagination.')) {
      assert.ok(content.includes('restart doc_parse') && !content.includes('"rows"'))
      return null
    }
    const page = JSON.parse(content)
    assert.equal(page.kind, 'xlsx')
    assert.equal(page.requested_range, input.range)
    assert.equal(page.sheets.length, 1)
    const tab = page.sheets[0]
    assert.equal(tab.name, input.sheet)
    assert.equal(tab.startColumn, 1)
    assert.ok(tab.rows.length && tab.rows.every(r => r.length === 6))
    if (input.include_layout) assert.ok(tab.layout?.available)
    if (page.next) {
      assert.deepEqual(page.next, { sheet: input.sheet, range: page.next_range,
        include_layout: input.include_layout, workbook_version: sha(bytes) })
    }
    return page
  } finally { for (const f of done) f() }
}

function continuation (page, opts) {
  return page.next ?? { ...opts, range: page.next_range }
}

function equal (a, b) {
  return a === b || (typeof a === 'number' && typeof b === 'number' &&
    Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(a), Math.abs(b)))
}

async function sequence (bytes, opts, spec, variant, first = null) {
  const rows = [], formulas = {}, serials = {}
  let page = first ?? await read(bytes, opts)
  let pages = 0
  const expected = structuredClone(spec)
  if (variant !== 'base') {
    const start = variant === 'first'
    const address = start ? 'A1' : 'F850'
    expected.rows[start ? 0 : 849][start ? 0 : 5] = '调整记录 ' + address
    delete expected.formulas[address]
  }
  for (;;) {
    const tab = page.sheets[0]
    assert.equal(tab.startRow, rows.length + 1)
    assert.ok(++pages <= 32)
    rows.push(...tab.rows)
    assert.equal(page.range, 'A' + tab.startRow + ':F' + rows.length)
    for (const [id, formula] of Object.entries(tab.formulas)) {
      assert.ok(!Object.hasOwn(formulas, id))
      formulas[id] = formula
    }
    for (const [id, number] of Object.entries(tab.date_serials ?? {})) {
      assert.ok(!Object.hasOwn(serials, id) && Number.isFinite(number))
      serials[id] = number
    }
    if (page.complete) {
      assert.equal(page.next_range, null)
      assert.ok(page.next == null)
      break
    }
    assert.equal(page.next_range, 'A' + (rows.length + 1) + ':F850')
    page = await read(bytes, continuation(page, opts))
  }
  assert.equal(rows.length, 850)
  assert.ok(isDeepStrictEqual(formulas, expected.formulas))
  const differences = [], serialMatches = []
  for (const [r, row] of rows.entries()) for (const [c, value] of row.entries()) {
    if (!equal(value, expected.rows[r][c])) {
      differences.push([r, c])
      const id = String.fromCharCode(65 + c) + (r + 1)
      if (Object.hasOwn(serials, id) && equal(serials[id], expected.rows[r][c])) serialMatches.push([r, c])
    }
  }
  if (variant === 'first') assert.equal(rows[0][0], '调整记录 A1')
  if (variant === 'last') assert.equal(rows[849][5], '调整记录 F850')
  return { pages, differences, serialMatches }
}

async function verify (root, i, spec) {
  const opts = { sheet: spec.sheet, range, include_layout: i % 2 === 0 }
  const load = variant => readFileSync(join(root, i + '.' + variant + '.xlsx'))
  const bytes = load('base')
  assert.equal(sha(bytes), spec.source)
  const first = await read(bytes, opts)
  assert.equal(first.complete, false)
  const base = await sequence(bytes, opts, spec, 'base', first)
  const next = continuation(first, opts)
  const blocked = [], revisions = []
  for (const variant of ['first', 'last']) {
    const changed = load(variant)
    assert.notEqual(sha(changed), spec.source)
    blocked.push((await read(changed, next)) === null)
    const restarted = await sequence(changed, opts, spec, variant)
    assert.deepEqual(restarted.differences, base.differences)
    assert.deepEqual(restarted.serialMatches, base.serialMatches)
    revisions.push(restarted.pages)
  }
  return { key: spec.key, source: spec.source, layout: opts.include_layout, cells: 5100,
    differences: base.differences.length, serialMatches: base.serialMatches.length,
    formulas: Object.keys(spec.formulas).length,
    pages: base.pages, versioned: !!first.next, blocked, revisions }
}

export async function runBooks ({ sample = false, emit = () => {} } = {}) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const root = mkdtempSync('/private/tmp/wb-book-versions-')
  try {
    const ref = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'worksheet_versions.py'),
      join(data, 'ss.tar.gz'), root, ...(sample ? ['--sample'] : [])],
    { encoding: 'utf8', timeout: 240000, maxBuffer: 8 * 1024 * 1024 })
    assert.equal(ref.status, 0, ref.stderr.slice(-300))
    const specs = ref.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(specs.length, sample ? 1 : 8)
    const rows = []
    for (const [i, spec] of specs.entries()) {
      const record = await verify(root, i, spec)
      rows.push(record)
      emit(record)
    }
    return rows
  } finally { rmSync(root, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  await runBooks({ sample: process.argv.includes('--sample'), emit: r => console.log(JSON.stringify(r)) })
}

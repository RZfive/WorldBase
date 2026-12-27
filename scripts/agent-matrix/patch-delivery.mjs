// Only the client is real. Tool choices and usage frames are scripted locally.
// Check preservation of disk bytes, inverse diff, correction hints and prefix.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'

const forms = {
  py: ['# inventory', (n, v) => 'station_' + n + ' = "' + v + '"', ''],
  ts: ['// inventory', (n, v) => 'export const label' + n + ' = "' + v + '";', ''],
  go: ['package items', (n, v) => 'const Label' + n + ' = "' + v + '"', ''],
  java: ['class Entries {', (n, v) => '  static final String L' + n + ' = "' + v + '";', '}'],
  rs: ['// inventory', (n, v) => 'const ITEM_' + n + ': &str = "' + v + '";', ''],
  md: ['# Inventory', (n, v) => '- A' + n + ' · ' + v, ''],
  csv: ['index,location,team', (n, v) => [n, v, 'group-' + n % 4].join(','), ''],
  js: ['// inventory', (n, v) => 'const label' + n + ' = "' + v + '";', '']
}
const raw = (r, i) => r.requests[i].messages.findLast(m => m.role === 'tool').content
const len = s => Buffer.byteLength(s)
const candidate = text => {
  const digits = text.match(/Exact match lines: (\[\d+(?:,\s*\d+)*\])/)
  return digits ? JSON.parse(digits[1]) : []
}
export function restoredBefore (r) {
  assert.equal(r.success, true)
  assert.equal(r.verified, true)
  assert.equal(r.content_truncated, false)
  assert.equal(typeof r.after_content, 'string')
  if (typeof r.before_content === 'string') {
    assert.ok(!Object.hasOwn(r, 'before_from_after'))
    return Buffer.from(r.before_content)
  }
  assert.ok(!Object.hasOwn(r, 'before_content'))
  const { keep_prefix_bytes: left, keep_suffix_bytes: right, insert } = r.before_from_after
  const bytes = Buffer.from(r.after_content)
  assert.ok([left, right].every(i => Number.isSafeInteger(i) && i >= 0))
  assert.ok(left + right <= bytes.length)
  assert.equal(typeof insert, 'string')
  return Buffer.concat([bytes.subarray(0, left), Buffer.from(insert), bytes.subarray(bytes.length - right)])
}

function prepare (kind, index) {
  const [start, line, end] = forms[kind]
  const eol = index % 2 ? '\r\n' : '\n'
  const bom = index % 3 === 0 ? '\uFEFF' : ''
  const suffix = index % 4 < 2 ? '' : eol
  const serial = lines => bom + lines.join(eol) + suffix
  const repeat = 'inventory_14 · 货架 🌗'
  const lines = [start, ...Array.from({ length: 128 }, (_, i) =>
    line(i, i === 14 || i === 104 ? repeat : 'inventory_' + i + ' · Q' + (i % 4 + 1)))]
  if (end) lines.push(end)
  const file_path = 'locations.' + kind
  const pos = 104 + 2
  const offset = 2 + index % 4
  const change = line(104, 'inventory_14 · 货架 🌘')
  const header = kind === 'csv' ? Array.from({ length: offset }, (_, j) => 'X' + j + ',pending,group-0') :
    Array.from({ length: offset }, (_, j) => line(j + 300, 'incoming'))
  const original = serial(lines)
  const updated = serial([...lines.slice(0, pos - 1), change, ...lines.slice(pos)])
  const read = (start_line, max_lines) => ['read_workspace_file', { file_path, start_line, max_lines }]
  const patch = (...patches) => ['patch_workspace_file', { file_path, patches }]
  const replacement = { start_line: pos, end_line: pos, expected_line: lines[pos - 1], content: change }
  const wrong = ['edit_workspace_file', { file_path, old_string: repeat, new_string: 'check this' }]
  return { kind, file_path, original, updated, change, pos, offset, repeat,
    shifted: serial([lines[0], ...header, ...lines.slice(1, pos - 1), change, ...lines.slice(pos)]),
    correct: [read(pos - 2, 5), patch(replacement), read(pos, 1), finish],
    guards: [
      read(pos - 2, 5), wrong,
      patch({ start_line: 2, end_line: 1, content: header.join(eol) }),
      // One good and one stale edit must fail atomically.
      patch({ start_line: 3, end_line: 3, content: 'not written' }, replacement),
      read(pos + offset, 1),
      patch({ ...replacement, start_line: pos + offset, end_line: pos + offset }), finish
    ] }
}

function prefixCount (requests) {
  return requests.slice(0, -1).filter((r, i) => JSON.stringify(r.messages) ===
    JSON.stringify(requests[i + 1].messages.slice(0, r.messages.length))).length
}

async function one (fixture, mode) {
  const { file_path, original, updated, shifted, pos, offset, kind } = fixture
  const clean = []
  try {
    const r = await replay({ after: f => clean.push(f) }, {
      id: kind + '-' + mode, files: { [file_path]: original },
      prompt: mode === 'guards' ? 'Add the new rows after the header in ' + file_path + '. Preserve old entries and report any conflicting edits.' :
        'Update the moon marker on item 104 in ' + file_path + ' only. Check the saved row.'
    }, () => fixture[mode])
    const file = readFileSync(join(r.workspace, file_path))
    assert.deepEqual(file, Buffer.from(mode === 'guards' ? shifted : updated))
    const boundaries = r.requests.length - 1
    const matches = prefixCount(r.requests)
    const result = { kind, mode, boundaries, matches, exact: true }
    if (mode === 'guards') {
      assert.equal(r.code, 0)
      assert.ok(r.report.done)
      const ambiguous = raw(r, 2)
      const stale = raw(r, 4)
      assert.match(ambiguous, /old_string is not unique/)
      assert.match(stale, /patch anchor mismatch/)
      assert.ok(raw(r, 5).includes(fixture.repeat))
      const left = candidate(ambiguous), right = candidate(stale)
      if (left.length) assert.deepEqual(left, [16, pos])
      if (right.length) assert.deepEqual(right, [pos + offset])
      return { ...result, ambiguous: left.length > 0, moved: right.length > 0 }
    }
    assert.equal(r.code, 0)
    assert.ok(r.report.done)
    const msg = raw(r, 2)
    const receipt = JSON.parse(msg.split('\n')[0])
    assert.equal(receipt.file_path, file_path)
    assert.equal(receipt.patches_applied, 1)
    assert.equal(receipt.after_content, updated)
    assert.deepEqual(restoredBefore(receipt), Buffer.from(original))
    assert.ok(raw(r, 3).includes('🌘'))
    return { ...result, packed: !!receipt.before_from_after, contentBytes: len(msg),
      requestBytes: r.requests.reduce((sum, req) => sum + len(JSON.stringify(req)), 0) }
  } finally {
    for (const f of clean) f()
  }
}

export async function probe () {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const rows = []
  for (const [index, kind] of Object.keys(forms).entries()) {
    const test = prepare(kind, index)
    for (const mode of ['correct', 'guards']) rows.push(await one(test, mode))
  }
  return rows
}

if (process.argv[1] === import.meta.filename) {
  for (const r of await probe()) console.log(JSON.stringify(r))
}

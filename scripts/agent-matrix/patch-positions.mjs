// Reuse the existing method corpus. Introduce a new line, then ask the
// actual client for one ambiguous replacement and one stale guarded patch.
// Neither may write. All positions are checked against the unmodified bytes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { archive } from './method-owners.mjs'
import { finish, replay } from './offline-cli.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const file_path = 'input.py'
const add = (row, content, expected_line) => ['patch_workspace_file', {
  file_path, patches: [{ start_line: row, end_line: row - 1, expected_line, content }]
}]
const read = start_line => ['read_workspace_file', { file_path, start_line, max_lines: 2 }]
const receipt = (r, i) => r.requests[i].messages.findLast(m => m.role === 'tool').content

function verify (message, pattern, actual) {
  assert.match(message, pattern)
  const match = message.match(/Exact match lines: (\[\d+(?:,\s*\d+)*\])/)
  if (!match) return 0
  const lines = JSON.parse(match[1])
  assert.deepEqual(lines, actual.slice(0, lines.length))
  assert.ok(lines.length <= 12)
  return lines.length
}

async function one (dir, spec) {
  const { path, sha256, key, rows, method } = spec
  const original = readFileSync(join(dir, key), 'utf8')
  assert.equal(sha(original), sha256)
  assert.ok(!original.includes('\r'))
  const { line } = rows[Math.floor(rows.length / 2)]
  const before = original.split('\n')
  const anchor = before[line - 1]
  const head = '# Inventory reviewed.'
  const mark = anchor.match(/^\s*/)[0] + '# Entry reviewed.'
  const old_string = 'def ' + method + '('
  const shifted = [head, ...before]
  const exact = shifted.flatMap((s, i) => s === anchor ? [i + 1] : [])
  const ambiguous = shifted.flatMap((s, i) => s.includes(old_string) ? [i + 1] : [])
  const correct = line + 1
  assert.ok(exact.includes(correct) && ambiguous.includes(correct))
  assert.ok(ambiguous.length >= 2 && shifted[line - 1] !== anchor)
  const edit = ['edit_workspace_file', { file_path, old_string, new_string: 'def unexpected(' }]
  const actions = [read(line), add(1, head), edit, add(line, 'wrong row', anchor),
    read(correct), add(correct, mark, anchor), read(correct), finish]
  const clean = []
  try {
    const result = await replay({ after: fn => clean.push(fn) }, {
      id: key, files: { [file_path]: original }, prompt: 'Add a header in input.py and a short review comment at ' +
        rows[Math.floor(rows.length / 2)].symbol + '. Preserve executable code and verify the changed lines.'
    }, () => actions)
    const duplicate = verify(receipt(result, 3), /old_string is not unique/, ambiguous)
    const moved = verify(receipt(result, 4), /patch anchor mismatch/, exact)
    const expected = [...shifted.slice(0, line), mark, ...shifted.slice(line)].join('\n')
    const bytes = readFileSync(join(result.workspace, file_path))
    assert.equal(sha(bytes), sha(expected), path)
    assert.equal(result.code, 0)
    assert.ok(result.report.done && receipt(result, 7).includes(mark))
    return { path, sha256, output: sha(bytes), duplicate, moved, exactCount: exact.length, textCount: ambiguous.length,
      includesMoved: exact.slice(0, moved).includes(correct), includesText: ambiguous.slice(0, duplicate).includes(correct) }
  } finally { for (const f of clean) f() }
}

export async function runPositions (emit, sample = false) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const dir = mkdtempSync('/private/tmp/wb-positions-')
  try {
    const data = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'method_owners.py'), archive, dir],
      { encoding: 'utf8', timeout: 90000, maxBuffer: 4194304 })
    const rows = data.trim().split('\n').map(JSON.parse)
    assert.equal(rows.length, 308)
    for (const spec of sample ? [rows[0], rows[3], rows.at(-1)] : rows) emit(await one(dir, spec))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) await runPositions(r => console.log(JSON.stringify(r)), process.argv.includes('--sample'))

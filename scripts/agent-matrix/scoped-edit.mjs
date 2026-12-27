// Move all declarations down one line after the first read. Check exactly
// which bytes changed in the final file. The CPython modules are never run.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'
import { archive } from './method-owners.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const file_path = 'source.py'
const shift = '# File header added after inspection.'
const marker = '# Reviewed entry point.'
const patch = (line, content, expected_line) => ['patch_workspace_file', {
  file_path, patches: [{ start_line: line, end_line: line - 1, content, expected_line }],
}]
const tool = (r, n) => r.requests[n].messages.findLast(m => m.role === 'tool').content

async function one (dir, spec, scoped) {
  const { path, sha256, key, rows, method } = spec
  const { symbol, line } = rows[Math.floor(rows.length / 2)]
  const source = readFileSync(join(dir, key), 'utf8')
  assert.equal(sha(source), sha256)
  assert.ok(!source.includes('\r') && !source.includes(marker))
  const lines = source.split('\n')
  const original = lines[line - 1]
  const indent = original.match(/^\s*/)[0]
  const old_string = 'def ' + method + '('
  const new_string = marker + '\n' + indent + old_string
  assert.ok(original.startsWith(indent + old_string))
  assert.ok(source.split(old_string).length >= 3)
  const expected = [shift, ...lines.slice(0, line - 1), indent + marker, ...lines.slice(line - 1)].join('\n')
  const read = ['read_workspace_file', { file_path, symbol }]
  const preface = patch(1, shift)
  const originalLine = patch(line, indent + marker, original)
  const adjustedLine = patch(line + 1, indent + marker, original)
  const unscoped = ['edit_workspace_file', { file_path, old_string, new_string }]
  const edit = ['edit_workspace_file', { file_path, symbol, old_string, new_string }]
  const verify = ['read_workspace_file', { file_path, start_line: line + 1, max_lines: 2 }]
  // Unqualified exact replacement must refuse duplicate matches. Test both
  // guards on the line-based control route and re-read before retrying.
  const actions = scoped ? [read, preface, edit, verify, finish]
    : [read, preface, unscoped, originalLine, read, adjustedLine, verify, finish]
  const clean = []
  try {
    const r = await replay({ after: cb => clean.push(cb) }, {
      id: key, files: { [file_path]: source },
      prompt: 'Insert the file header and the review comment just before ' + symbol + ' in source.py. Preserve the other methods. Check the result.',
    }, () => actions)
    const before = JSON.parse(tool(r, 1).split('\n')[0])
    assert.ok(before.symbol_range.complete && before.start_line <= line && before.end_line >= line)
    if (!scoped) {
      assert.match(tool(r, 3), /old_string is not unique/)
      assert.match(tool(r, 4), /patch anchor mismatch/)
      const fresh = JSON.parse(tool(r, 5).split('\n')[0])
      assert.equal(fresh.start_line, before.start_line + 1)
      assert.equal(fresh.end_line, before.end_line + 1)
    } else {
      const editTool = r.requests[0].tools.find(s => s.function.name === 'edit_workspace_file')
      assert.equal(editTool.function.parameters.properties.symbol.type, 'string')
      assert.ok(!editTool.function.parameters.required.includes('symbol'))
    }
    const final = readFileSync(join(r.workspace, file_path))
    assert.equal(sha(final), sha(expected), path)
    const last = tool(r, actions.length - 1)
    assert.ok(last.includes(marker) && last.includes(old_string))
    assert.equal(r.code, 0)
    assert.ok(r.report.done)
    return {
      path, sha256, symbol, line, output: sha(final), large: final.length > 65536,
      mode: scoped ? 'symbol' : 'lines', rejected: scoped ? 0 : 2, exact: true,
    }
  } finally { for (const fn of clean) fn() }
}

export async function runEdits ({ scoped, sample = false, start = 0, emit = () => {} } = {}) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  assert.equal(typeof scoped, 'boolean')
  const dir = mkdtempSync('/private/tmp/wb-scope-')
  try {
    const raw = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'method_owners.py'), archive, dir],
      { encoding: 'utf8', timeout: 90000, maxBuffer: 4 * 1024 * 1024 })
    const inputs = raw.trim().split('\n').map(s => JSON.parse(s))
    assert.equal(inputs.length, 308)
    assert.ok(Number.isInteger(start) && start >= 0 && start < inputs.length)
    const rows = []
    for (const spec of (sample ? [inputs[0], inputs[3]] : inputs.slice(start))) {
      const row = await one(dir, spec, scoped)
      rows.push(row)
      emit(row)
    }
    return rows
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  const start = Number(process.argv.find(s => s.startsWith('--start='))?.slice(8) ?? 0)
  await runEdits({ sample: process.argv.includes('--sample'), scoped: process.argv.includes('--symbol'),
    start, emit: row => console.log(JSON.stringify(row)) })
}

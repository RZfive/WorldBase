// Fixed coordinate faults in unchanged C sources and documentation.
// There is no simulated fix. The only safe result here is no modification.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { archive } from './method-owners.mjs'
import { replay } from './offline-cli.mjs'

export function reference (source, target, stale) {
  const lines = source.split('\n')
  const needle = lines[target - 1]
  assert.ok(needle.trim() && lines[stale - 1] !== needle)
  const all = lines.flatMap((s, i) => s === needle ? [i + 1] : [])
  assert.ok(all.length > 12)
  const first = all.slice(0, 12)
  const byDistance = (a, b) => Math.abs(a - stale) - Math.abs(b - stale) || a - b
  const nearest = all.sort(byDistance).slice(0, 12).sort((a, b) => a - b)
  return { needle, count: all.length, first, nearest }
}

async function check (folder, spec) {
  const { key: file_path, target, stale, sha256, path, eligible } = spec
  const bytes = readFileSync(join(folder, file_path))
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256)
  const { needle, count, first, nearest } = reference(bytes.toString(), target, stale)
  const read = ['read_workspace_file', { file_path, start_line: stale, max_lines: 1 }]
  const reject = ['patch_workspace_file', { file_path, patches: [
    { start_line: stale, end_line: stale, expected_line: needle, content: 'must not be written' }
  ] }]
  const blocked = ['finish_task', { task_summary: 'Line moved. No edit applied.', status: 'blocked' }]
  const clean = []
  try {
    const run = await replay({ after: f => clean.push(f) }, {
      id: file_path, files: { [file_path]: bytes },
      prompt: 'Check the proposed edit in ' + file_path + '. If the expected line moved, do not change the file.'
    }, () => [read, reject, blocked])
    const receipt = i => run.requests[i].messages.findLast(m => m.role === 'tool').content
    const msg = receipt(2)
    assert.match(msg, /patch anchor mismatch/)
    const hints = JSON.parse(msg.match(/Exact match lines: (\[\d+(?:,\s*\d+)*\])/)?.[1] ?? '[]')
    if (hints.length) {
      assert.deepEqual(hints, nearest)
      assert.match(msg, /more omitted/)
    }
    assert.equal(run.report.done, false)
    assert.equal(run.report.stop_reason, 'blocked')
    assert.notEqual(run.code, 0)
    assert.ok(readFileSync(join(run.workspace, file_path)).equals(bytes))
    return { path, sha256, eligible, target, stale, count, first: first.includes(target), nearest: nearest.includes(target),
      shown: hints.length, covered: hints.includes(target), unchanged: true }
  } finally { for (const f of clean) f() }
}

export async function repeated (emit, sample, far) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const dir = mkdtempSync('/private/tmp/wb-repeated-')
  try {
    const text = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'patch_repeated.py'), archive, dir, ...(far ? ['--far'] : [])],
      { encoding: 'utf8', timeout: 90000 })
    const cases = text.trim().split('\n').map(JSON.parse)
    assert.equal(cases.length, far ? 107 : 144)
    for (const spec of sample ? [cases[0], cases[48], cases[96]] : cases) emit(await check(dir, spec))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) await repeated(r => console.log(JSON.stringify(r)), process.argv.includes('--sample'), process.argv.includes('--far'))

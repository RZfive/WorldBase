// Offline CLI checks. The model is scripted, the document service is real.
// Test the very next request after a failed call as well as the receipt
// and source bytes after a fixed call. Nothing here is fed to live runs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'
import { operations } from './formula-fill.mjs'
import { grade, source, tasks } from './formulas.mjs'

export const scenarios = ['bad-id', 'unknown-id', 'missing-target', 'bad-range', 'bad-fields', 'valid', 'preview']
const classify = messages => {
  const advice = messages.filter(m => m.role === 'user' && m.content.includes('[TOOL_LOOP_NUDGE]'))
  assert.ok(advice.length <= 1)
  if (!advice.length) return 'none'
  const text = advice[0].content
  assert.doesNotMatch(text, /PRIVATE|secret-cell/i)
  return text.includes('original document') ? 'target' : text.includes('xlsx_set_cell') ? 'ops' : 'other'
}

export async function verifyRepair (task, expected, scenario) {
  assert.ok(scenarios.includes(scenario))
  const [path, bytes] = source(task, 'xlsx')
  const ops = operations(task, expected, true)
  const cleanup = []
  try {
    const { workspace, requests, report, code } = await replay({ after: fn => cleanup.push(fn) }, {
      id: task.id, nativeTool: 'doc_parse,doc_draft', files: { [path]: bytes },
      prompt: 'Prepare the requested formulas as an Excel draft. Keep the original workbook.'
    }, root => {
      const correct = { kind: 'xlsx', file_path: join(root, path), ops }
      const invalid = {
        'bad-id': { kind: 'xlsx', artifact_id: 'PRIVATE#', ops },
        'unknown-id': { kind: 'xlsx', artifact_id: 'PRIVATE', ops },
        'missing-target': { kind: 'xlsx', ops },
        'bad-range': { ...correct, ops: [{ ...ops[0], range: 'secret-cell' }] },
        'bad-fields': { ...correct, ops: [{ ...ops[0], address: 'A1' }] }
      }[scenario]
      const calls = [['doc_parse', { path }]]
      if (invalid) calls.push(['doc_draft', invalid])
      calls.push(['doc_draft', correct])
      if (scenario === 'preview') calls.push(['doc_parse', {
        get path () {
          const folder = join(root, '.worldbase', 'document-drafts')
          const [file] = readdirSync(folder)
          return join(folder, file)
        }
      }])
      return calls.concat([finish])
    })
    assert.equal(code, 0)
    assert.equal(report.done, true)
    const reads = requests.at(-1).messages.filter(m => m.role === 'tool')
    const expectedFailure = !['valid', 'preview'].includes(scenario)
    const done = JSON.parse(reads[expectedFailure ? 2 : 1].content)
    assert.equal(done.success, true)
    assert.equal(done.changes.formula_fills.recalculated, false)
    const folder = join(workspace, '.worldbase', 'document-drafts')
    assert.equal(readdirSync(folder).length, 1)
    assert.ok(readFileSync(join(workspace, path)).equals(bytes))
    if (expectedFailure) {
      const first = reads[1].content
      assert.ok(first && !first.includes('"success":true'))
      if (scenario.startsWith('bad-') && !scenario.endsWith('id')) assert.match(first, /ops\[0\]/)
      else assert.match(first, /invalid document artifact id|文档不存在|需要 artifact_id/)
    }
    assert.equal(classify(requests.at(-1).messages), 'none')
    return { scenario, id: task.id, advice: classify(requests[2].messages),
      staged: true, intact: true, cleared: true, ...grade(task, 'xlsx', workspace) }
  } finally {
    for (const fn of cleanup) fn()
  }
}

export async function checks (selected = scenarios) {
  const task = tasks().find(t => t.id === '52233')
  const expected = JSON.parse(execFileSync('/usr/bin/python3', ['-B', '-c',
    'from formula_check import reference\nimport json\nprint(json.dumps(reference("52233")))'],
  { cwd: import.meta.dirname, env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8' }, timeout: 15000 }))
  const rows = []
  for (const scenario of selected) rows.push(await verifyRepair(task, expected, scenario))
  return rows
}
if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await checks()))

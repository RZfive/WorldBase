// Offline reproduction of a common product workflow: open, edit, then
// inspect the staged file using its draft path. The reference formulas are
// injected only into loopback CLI tests, never into live model prompts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { operations } from './formula-fill.mjs'
import { engine, grade, ids, py, source, tasks } from './formulas.mjs'
import { finish, replay } from './offline-cli.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
export async function preview (task, expected, full) {
  const [path, bytes] = source(task, 'xlsx')
  const ops = operations(task, expected, true)
  const cleanup = []
  let snapshot
  try {
    const { workspace, requests, report, code } = await replay({ after: fn => cleanup.push(fn) }, {
      id: task.id, nativeTool: 'doc_parse,doc_draft', files: { [path]: bytes },
      prompt: 'Open sales.xlsx, fill formulas on Data, inspect the saved draft, and preserve the source.'
    }, root => {
      const dir = join(root, '.worldbase', 'document-drafts')
      // The scripted third call resolves the file created on the second
      // call. Do not guess an artifact ID or change the draft afterwards.
      const read = {
        get path () {
          const files = readdirSync(dir)
          assert.equal(files.length, 1)
          const name = join(dir, files[0])
          snapshot = sha(readFileSync(name))
          return name
        },
        ...(!full ? { sheet: 'Data', range: task.target } : {})
      }
      return [['doc_parse', { path }], ['doc_draft', { kind: 'xlsx', file_path: join(root, path), ops }],
        ['doc_parse', read], finish]
    })
    assert.ok(code === 0 && report.done)
    const receipts = requests.at(-1).messages.filter(m => m.role === 'tool')
    const staged = JSON.parse(receipts.at(-2).content)
    assert.equal(staged.success, true)
    const parsed = JSON.parse(receipts.at(-1).content)
    assert.ok(parsed.sheets.some(s => s.name === 'Data'))
    assert.equal(sha(readFileSync(staged.draftPath)), snapshot)
    assert.ok(readFileSync(join(workspace, path)).equals(bytes))
    const dir = join(workspace, '.worldbase', 'document-artifacts')
    const artifacts = readdirSync(dir).map(file => JSON.parse(readFileSync(join(dir, file))))
    assert.equal(artifacts.filter(a => a.filePath === join(workspace, path) && a.draft?.path === staged.draftPath).length, 1)
    const verdict = grade(task, 'xlsx', workspace)
    return { id: task.id, mode: full ? 'full' : 'range', cells: task.cells, reference: sha(JSON.stringify(expected)),
      artifacts: artifacts.length, importedDraft: artifacts.some(a => a.filePath === staged.draftPath),
      intact: true, ...verdict }
  } finally {
    for (const fn of cleanup) fn()
  }
}

export async function inspectDrafts (sample, observe = () => {}) {
  assert.deepEqual(py('engine'), engine)
  const refs = JSON.parse(execFileSync('/usr/bin/python3', ['-B', '-c',
    'from formula_check import TASKS, reference\nimport json\nprint(json.dumps({k:reference(k) for k in TASKS}))'],
  { cwd: import.meta.dirname, env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8' }, timeout: 15000 }))
  assert.deepEqual(Object.keys(refs).sort(), [...ids].sort())
  const rows = []
  for (const task of tasks()) {
    if (sample && task.id !== '52532') continue
    for (const full of [false, true]) {
      const row = await preview(task, refs[task.id], full)
      observe(row)
      rows.push(row)
    }
  }
  return rows
}

if (process.argv[1] === import.meta.filename) {
  await inspectDrafts(process.argv.includes('--sample'), row => console.log(JSON.stringify(row)))
}

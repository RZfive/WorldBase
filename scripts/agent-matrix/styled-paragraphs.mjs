// Scripted WorldBase calls with independently generated and reopened Office files.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'

function fixture (request) {
  const result = spawnSync('/usr/bin/python3', ['-B', 'styled_paragraphs.py'], {
    cwd: import.meta.dirname, input: JSON.stringify(request), encoding: 'utf8',
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8' }, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
  })
  assert.equal(result.status, 0, result.stderr.slice(-320))
  return JSON.parse(result.stdout)
}

export async function checkStyled (t, kind) {
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  assert.ok(['docx', 'pptx'].includes(kind))
  const { source, ops } = fixture({ kind })
  const file = 'brief.' + kind
  const original = Buffer.from(source, 'base64')
  const result = await replay(t, {
    id: 'styled-' + kind, nativeTool: 'doc_parse,doc_draft', files: { [file]: original },
    prompt: 'Read ' + file + ' and prepare a draft with the requested inline text revisions. Keep the original.',
  }, root => [
    ['doc_parse', { path: file }],
    ['doc_draft', { file_path: join(root, file), kind, ops }],
    finish,
  ])
  assert.ok(result.report.done && result.code === 0)
  assert.ok(original.equals(readFileSync(join(result.workspace, file))))
  const receipt = JSON.parse(result.requests.at(-1).messages.findLast(m => m.role === 'tool').content)
  assert.ok(receipt.success, receipt.error)
  const dir = join(result.workspace, '.worldbase', 'document-drafts')
  const drafts = readdirSync(dir).filter(n => n.endsWith('.' + kind))
  assert.equal(drafts.length, 1)
  const draft = readFileSync(join(dir, drafts[0])).toString('base64')
  return fixture({ kind, source, draft })
}

if (import.meta.filename === process.argv[1]) {
  for (const kind of ['docx', 'pptx']) {
    const hooks = []
    try { console.log(JSON.stringify(await checkStyled({ after: fn => hooks.push(fn) }, kind))) } finally {
      for (const fn of hooks) fn()
    }
  }
}

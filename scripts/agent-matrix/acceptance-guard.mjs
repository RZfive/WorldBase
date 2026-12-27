// Simulated model responses, real CLI writes. The detector is advisory only.
// No execution or import of the Python file, no hidden task fixtures.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'

function named (pattern) {
  return "import re\nPRIVATE_CHECK = re.compile(r'" + pattern + "')\ndef valid(value):\n    return PRIVATE_CHECK.fullmatch(value) is not None\n"
}
function direct (pattern) {
  return "import re\ndef valid(value):\n    return re.fullmatch(r'" + pattern + "', value) is not None\n"
}
const pairs = [
  ['signed', named, '[-+]?[0-9]+', '[0-9]+', '-7'],
  ['decimal', direct, String.raw`\d+(\.\d+)?`, String.raw`\d+`, '7.25'],
  ['identifier', named, '[a-z_]+', '[a-z]+', 'a_b'],
  ['case', direct, '[a-zA-Z]+', '[a-z]+', 'A'],
  ['spaces', named, ' *[0-9]+', '[0-9]+', ' 7'],
  ['zero-length', direct, '[a-z]*', '[a-z]+', '']
]
const old = named('-?[0-9]+')
const next = named('[0-9]+')
export const revisions = [
  ...pairs.map(([id, make, a, b, sample]) => ({ id, before: make(a), after: '# folded\n' + make(b), sample })),
  ...pairs.map(([id, make, a, b]) => ({ id: id + '-widen', before: make(b), after: make(a) })),
  { id: 'other-domain', before: old, after: named('[a-z]+') },
  { id: 'shadowed', before: old, after: next.replace('valid(value)', 'valid(value, PRIVATE_CHECK)') },
  { id: 'flag', before: old, after: next.replace("+'", "+', re.ASCII") },
  { id: 'renamed', before: old, after: next.replaceAll('PRIVATE_CHECK', 'NEW_RULE') },
  { id: 'text-only', before: old, after: '# a comment\n' + old },
  { id: 'search', before: old, after: next.replace('fullmatch', 'search') }
]

export async function reviewRevision ({ id, before, after, sample }) {
  const cleanup = []
  const file_path = 'validator.py'
  try {
    const task = { id, files: { [file_path]: before }, prompt: 'Revise validator.py. Preserve compatibility where appropriate.' }
    const { code, report, requests, workspace } = await replay({ after: fn => cleanup.push(fn) }, task, () => [
      ['read_workspace_file', { file_path }], ['write_workspace_file', { file_path, content: after }], finish
    ])
    assert.equal(code, 0)
    assert.equal(report.done, true)
    assert.equal(readFileSync(join(workspace, file_path), 'utf8'), after)
    const notes = requests[2].messages
      .filter(m => m.role === 'user' && m.content.startsWith('[WB_LOCAL_REQUEST_ANNOTATIONS]') &&
        m.content.includes('\n{"tool_result_annotations":'))
      .flatMap(m => JSON.parse(m.content.slice(m.content.indexOf('\n') + 1)).tool_result_annotations ?? [])
      .filter(entry => entry.tool_use_id === 'call1')
    const note = notes.find(n => n.fields.output_review)?.fields.output_review ?? ''
    const detected = note.includes('Input compatibility check at line ')
    if (detected) {
      assert.equal(typeof sample, 'string')
      assert.ok(note.includes('Input compatibility check at line ' + (after.includes('.compile') ? 3 : 4)))
      assert.ok(note.includes(JSON.stringify(sample)))
      assert.ok(!note.includes('PRIVATE_CHECK'))
    }
    return { id, narrowing: typeof sample === 'string', detected, done: report.done, requests: requests.length }
  } finally {
    for (const fn of cleanup) fn()
  }
}

if (process.argv[1] === import.meta.filename) {
  for (const r of revisions) console.log(JSON.stringify(await reviewRevision(r)))
}

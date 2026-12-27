// Simulate only a model write. Results are from the actual CLI and
// verify what appears in the next request. No submitted code is run.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { replay, finish } from './offline-cli.mjs'

const path = 'records.py'
const stub = 'class Report:\n    def one(self, n): pass\n    def all(self, items): pass\n'
const data = `class Report:
    def one(self, n):
        ids, flags = self.classify(n)
        if flags == {LEFT}:
            return LEFT, ids
        if flags == {RIGHT}:
            return RIGHT, ids
        return OTHER, set()

    def all(self, items):
        groups = {LEFT: set(), RIGHT: set(), OTHER: set()}
        seen = set()
        for entry in items:
            batch, status = self.classify(entry)
            seen |= batch
            if status == {LEFT}:
                groups[LEFT] |= batch
            elif status == {RIGHT}:
                groups[RIGHT] |= batch
            else:
                groups[OTHER] |= batch
        return groups
`

const alt = (id, source, issue = false, before = stub) => ({ id, source, issue, before })
export const scenarios = [
  alt('union', data, true),
  alt('update', data.replaceAll(' |= batch', '.update(batch)').replace('seen.update(batch)', 'seen |= batch'), true),
  alt('sequence', data.replace('OTHER, set()', 'OTHER, []').replaceAll(' |= batch', '.extend(batch)').replace('seen.extend(batch)', 'seen |= batch'), true),
  alt('scalar', data.replaceAll('{LEFT}', 'LEFT').replaceAll('{RIGHT}', 'RIGHT'), true),
  alt('direct', data.replace('            seen |= batch\n', ''), true),
  alt('consistent', data.replace('OTHER, set()', 'OTHER, ids')),
  alt('alternate-helper', data.replace('self.classify(entry)', 'self.archive(entry)')),
  alt('alternate-key', data.replace('groups[OTHER]', 'groups[UNKNOWN]')),
  alt('replaced', data.replace('seen |= batch', 'batch = seen')),
  alt('mutation', data.replace('seen |= batch', 'batch.clear()')),
  alt('different-rule', data.replace('status == {LEFT}', 'status != {LEFT}')),
  alt('unrelated', data.replace('def all', 'def _private')),
  alt('prior', '# unrelated edit\n' + data, false, data)
]

export async function examine (sample) {
  const { id, source, before } = sample
  const cleanup = []
  try {
    const result = await replay({ after: fn => cleanup.push(fn) }, {
      id, prompt: 'Update the individual and grouped retrieval methods. Keep both entry points.',
      files: { [path]: before }
    }, () => [['read_workspace_file', { file_path: path }],
      ['write_workspace_file', { file_path: path, content: source }], finish])
    assert.equal(result.code, 0)
    assert.equal(result.report.done, true)
    assert.equal(readFileSync(join(result.workspace, path), 'utf8'), source)
    const messages = result.requests.map(q => JSON.stringify(q.messages))
    assert.ok(messages.slice(0, 2).every(s => !s.includes('Grouped result check')))
    const note = messages.at(-1).match(/Grouped result check\.[^"]*?Keep intentional differences\./g) ?? []
    assert.ok(note.length <= 1)
    if (note.length) {
      assert.doesNotMatch(note[0], /Report|OTHER|RIGHT|LEFT|classify|seen/)
      assert.match(note[0], /Line 8 returns .*line (?:20|21) includes/)
    }
    return { id, hint: note.length === 1, saved: true, requests: messages.length }
  } finally { for (const fn of cleanup) fn() }
}

export async function run (items = scenarios) {
  const out = []
  for (const item of items) out.push(await examine(item))
  return out
}
if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await run()))

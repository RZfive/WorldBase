// The real CLI reads a short contract, handles one interrupted output and
// receives an implementation. Mock actions never execute the Python text.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { finish, replay } from './offline-cli.mjs'

const rule = 'Accept signed integers.\nUse ASCII digits in the magnitude.\n'
const integer = 'def acceptable(text):\n    return text.isascii() and text.isdigit()\n'
const dispatch = tag => integer + 'def route(event):\n    return ' + tag + '\n'
const program = [
  'def resolve(pending):', '    targets = {}', '    while pending:', '        event = pending.pop()',
  '        if event.changes:', '            targets[event.key] = event.links', '            continue',
  '        tag = event.name', '        pending.extend(targets[tag])', '    return targets', ''
].join('\n')
const stream = program.replace('pending.extend(targets[tag])', 'pending.extend((item, False) for item in reversed(targets[tag]))')
const two = dispatch('event[0] == "stage"') + stream
const mock = (id, text, digit, queue, contract = rule) => ({ id, text, digit, queue, contract })
export const inputs = [
  mock('equal', dispatch('event[0] == "load"'), true, false),
  mock('spacing', dispatch('event[0]  ==  "load"'), true, false),
  mock('prefix', dispatch('event.startswith("edit")'), true, false),
  mock('comment', dispatch('True # event[0] == "-"'), true, false),
  mock('queue', program, false, true),
  mock('events', stream, false, true),
  mock('deque', program.replace('.pop()', '.popleft()').replace('.extend(', '.appendleft('), false, true),
  mock('combined', two, true, true),
  mock('explicit-sign', integer.replace('text.isascii()', 'text[0] == "-" or text.isascii()'), false, false),
  mock('spaced-sign', integer.replace('text.isascii()', 'text [ 0 ]  ==  "+" or text.isascii()'), false, false),
  mock('custom-sign', integer.replace('text.isascii()', 'text[0] in signs or text.isascii()'), false, false),
  mock('normalized', integer.replace('text.isdigit()', 'text.removeprefix("-").isdigit()'), false, false),
  mock('unsigned', dispatch('event[0] == "load"'), false, false, 'Accept unsigned integers. ASCII digits only.'),
  mock('fixed', program.replace('targets[event.key]', 'other[event.key]'), false, false),
  mock('copy', program.replace('targets[tag]', 'immutable[tag]'), false, false),
  mock('other-queue', program.replace('pending.extend', 'other.extend'), false, false),
  mock('other-scope', program.replace('pending.extend', 'def helper(): pending.extend'), false, false),
  mock('rebound', program.replace('pending.extend', 'targets = {}\n        pending.extend'), false, false)
]

export async function checkInput ({ id, text, contract }) {
  const cleanup = []
  try {
    const files = { 'rule.md': contract, 'router.py': '# Implement routing here.\n' }
    const task = { id, files, prompt: 'Read rule.md and router.py. Implement routing. Change only router.py.' }
    const { report, requests, code, workspace } = await replay({ after: fn => cleanup.push(fn) }, task, () => [
      { batch: Object.keys(files).map(file_path => ['read_workspace_file', { file_path }]) },
      [null, 'Incomplete output.', 'length'],
      ['write_workspace_file', { file_path: 'router.py', content: text }], finish
    ])
    assert.ok(code === 0 && report.done)
    assert.equal(readFileSync(join(workspace, 'rule.md'), 'utf8'), contract)
    assert.equal(readFileSync(join(workspace, 'router.py'), 'utf8'), text)
    const notes = requests.at(-1).messages
      .filter(m => m.role === 'user' && m.content.startsWith('[WB_LOCAL_REQUEST_ANNOTATIONS]') && m.content.includes('\n{"tool_result_annotations":'))
      .flatMap(m => JSON.parse(m.content.slice(m.content.indexOf('\n') + 1)).tool_result_annotations ?? [])
      .filter(a => a.tool_use_id === 'call2')
    const review = notes.find(a => a.fields.output_review)?.fields.output_review ?? ''
    assert.doesNotMatch(review, /event\[|targets\[|\.isdigit\(/)
    return { id, digit: review.includes('Digit check on line'), queue: review.includes('Worklist check at lines'),
      done: report.done, requests: requests.length }
  } finally {
    for (const fn of cleanup) fn()
  }
}
if (process.argv[1] === import.meta.filename) {
  for (const r of inputs) console.log(JSON.stringify(await checkInput(r)))
}

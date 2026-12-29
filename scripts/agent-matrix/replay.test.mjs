// Offline integration only. The fake upstream sends known tool calls and
// never makes a model request. Nothing here is counted as an agent score.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { finish, replay } from './offline-cli.mjs'
import { replayVerification } from './verification-replay.mjs'
import { data, grade, tasks } from './tasks.mjs'
import { bundleFiles, bundlePrompt, bundles, bundleTools, checkBundle } from './office-bundles.mjs'

const skip = (process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN) &&
  'set WORLDBASE_BENCH_BIN on macOS to run the offline CLI fixture'
const read = file => ['read_workspace_file', { file_path: file }]

function fields (task) {
  const rows = task.expected
  if (task.output.endsWith('.xlsx')) return { sheets: rows.map(([name, rows]) => ({ name, rows })) }
  if (task.output.endsWith('.pptx')) return { slides: rows.map(([title, ...content]) => ({ title, content })) }
  if (task.nativeTool === 'doc_write') {
    return { blocks: rows.map(([style, text]) => ({ text,
      type: ({ 'Heading 1': 'heading', Normal: 'paragraph', Bold: 'bold', Bullet: 'bullet' })[style] })) }
  }
  return { paragraphs: rows.map(([style, text]) => ({ text, heading: style === 'Heading 1', bold: style === 'Bold' })) }
}

for (const task of bundles) {
  for (const nativeTool of bundleTools) {
    test('offline three-file package ' + task.id + ' ' + nativeTool, { skip }, async t => {
      const { workspace, report, code } = await replay(t, { ...task, prompt: bundlePrompt(task), nativeTool }, dir => {
        const products = bundleFiles.map((output, i) => {
          const kind = output.split('.').at(-1)
          const product = fields({ output, nativeTool, expected: task.expected[i] })
          if (nativeTool === 'local_write_file' && kind === 'docx') {
            for (const [j, [style]] of task.expected[i].entries()) {
              if (style === 'Bullet') product.paragraphs[j].bullet = true
            }
          }
          return [nativeTool, nativeTool === 'doc_write' ? { path: output, kind, ...product }
            : { file_path: join(dir, output), office_data: { type: kind, ...product } }]
        })
        return [...Object.keys(task.files).map(read), ...products, finish]
      })
      assert.equal(code, 0)
      assert.equal(report.done, true)
      assert.deepEqual(checkBundle(task, workspace), { grade: 'pass', products: ['pass', 'pass', 'pass'] })
      const different = structuredClone(task)
      different.expected[0][0][1][1][0] = 'X'
      assert.equal(checkBundle(different, workspace).grade, 'value')
      rmSync(join(workspace, 'note.docx'))
      assert.equal(checkBundle(task, workspace).grade, 'missing')
      writeFileSync(join(workspace, 'extra.txt'), '')
      assert.equal(checkBundle(task, workspace).grade, 'scope')
    })
  }
}

for (const task of [...tasks(['native']), ...tasks(['periods'])]) {
  test('offline Office round trip ' + task.id, { skip }, async t => {
    const kind = task.output.split('.').at(-1)
    const { workspace, report, code, steps } = await replay(t, task, dir => [
      read(Object.keys(task.files)[0]),
      [task.nativeTool, task.nativeTool === 'doc_write'
        ? { path: task.output, kind, ...fields(task) }
        : { file_path: join(dir, task.output), office_data: { type: kind, ...fields(task) } }],
      finish
    ])
    assert.equal(code, 0)
    assert.equal(report.done, true)
    assert.equal(steps[2].officeReadback, true)
    assert.equal(!!steps[1].localChange, ['native-briefing', 'native-zero', 'native-decrease'].includes(task.id))
    assert.equal(grade(task, workspace), 'pass')
    if (kind === 'pptx') {
      const layout = spawnSync('python3', [join(import.meta.dirname, 'native_check.py'), 'pptx-layout'], {
        input: readFileSync(join(workspace, task.output)), timeout: 12000
      })
      assert.equal(layout.status, 0)
      assert.deepEqual(JSON.parse(layout.stdout), task.expected.map(([title, ...body]) => [title, body]))
    }
  })
}

test('an extra cover is rejected before creation and the corrected deck can be saved', { skip }, async t => {
  const [task] = tasks(['native-plan'])
  const { workspace, report, code, steps } = await replay(t, task, dir => {
    const write = slides => ['local_write_file', { file_path: join(dir, task.output),
      office_data: { type: 'pptx', expected_slide_count: 2, slides } }]
    const { slides } = fields(task)
    return [read('plan.tsv'), write([{ title: slides[0].title }, ...slides]), write(slides), finish]
  })
  assert.equal(steps[2].slideCountDeclared, true)
  assert.equal(steps[2].officeReadback, undefined)
  assert.equal(steps[3].officeReadback, true)
  assert.equal(report.tool_errors, 1)
  assert.equal(report.done, true)
  assert.equal(code, 0)
  assert.equal(grade(task, workspace), 'pass')
})

test('repeated empty titles can be repaired before a nonreplaceable file exists', { skip }, async t => {
  const [task] = tasks(['native-archive'])
  const write = args => ['doc_write', { path: task.output, kind: 'pptx', ...args }]
  const { workspace, report, code, steps, requests } = await replay(t, task, () => [
    read('versions.json'), write({ slides: Array.from({ length: 3 }, () => ({ title: 'Archive' })) }),
    write({ expected_slide_count: 1, ...fields(task) }), finish
  ])
  assert.equal(steps[2].slideCountDeclared, undefined)
  assert.equal(steps[2].officeReadback, undefined)
  assert.match(requests[2].messages.at(-1).content, /title-only/)
  assert.equal(steps[3].officeReadback, true)
  assert.match(requests[3].messages.at(-1).content, /"slide_count":1/)
  assert.match(requests[3].messages.at(-1).content, /"body_paragraph_count":2/)
  assert.equal(report.tool_errors, 1)
  assert.equal(report.done, true)
  assert.equal(code, 0)
  assert.equal(grade(task, workspace), 'pass')
})

test('a missing or incomplete body is corrected before the first slide deck is published', { skip }, async t => {
  const [task] = tasks(['native-archive'])
  const [slide] = fields(task).slides
  const write = (data, counts = {}) => ['doc_write', { path: task.output, kind: 'pptx', slides: [data], ...counts }]
  const counts = { expected_body_paragraph_count: slide.content.length }
  const { workspace, report, code, steps, requests } = await replay(t, task, () => [
    read('versions.json'), write({ title: slide.title }), write({ ...slide, content: slide.content.slice(1) }, counts),
    write(slide, counts), finish
  ])
  assert.match(requests[2].messages.at(-1).content, /title-only/)
  assert.match(requests[3].messages.at(-1).content, /Expected 2 body paragraphs, got 1/)
  assert.equal(steps.filter(s => s.officeReadback).length, 1)
  assert.equal(report.tool_errors, 2)
  assert.equal(code, 0)
  assert.equal(grade(task, workspace), 'pass')
})

test('the local workbook writer diagnoses a repeated header and keeps literal cell types on repair', { skip }, async t => {
  const [task] = tasks(['native-cells'])
  const [sheet] = fields(task).sheets
  const { workspace, report, code, steps, requests } = await replay(t, task, dir => {
    const save = data => ['local_write_file', { file_path: join(dir, task.output), office_data: { type: 'xlsx', ...data } }]
    return [read('data.json'), save({ rows: sheet.rows }),
      save({ sheets: [{ ...sheet, headers: sheet.rows[0] }] }), save({ sheets: [sheet] }), finish]
  })
  assert.match(requests[2].messages.at(-1).content, /office_data.sheets/)
  assert.match(requests[3].messages.at(-1).content, /headers repeats the first row/)
  assert.equal(steps.filter(s => s.officeReadback).length, 1)
  assert.equal(report.tool_errors, 2)
  assert.equal(code, 0)
  assert.equal(grade(task, workspace), 'pass')
})

test('truncated actions cannot run and a duplicate JSON key defers completion', { skip }, async t => {
  const task = { id: 'repair', files: { 'notes.txt': 'Items 2' }, output: 'count.json',
    prompt: 'Read notes.txt and save the counts as JSON.', expected: { items: 2 } }
  const write = (file, content) => ['write_workspace_file', { file_path: file, content }]
  const { code, report, workspace, steps } = await replay(t, task, () => [
    read('notes.txt'), [...write('truncated.txt', 'no'), 'length'],
    write('count.json', '{"items":0,"items":2}'), finish, write('count.json', '{"items":2}'), finish
  ])
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(steps[2].lengthRecovery, true)
  assert.equal(steps[3].outputReview, true)
  assert.equal(readFileSync(join(workspace, task.output), 'utf8'), '{"items":2}')
  assert.equal(grade(task, workspace), 'pass') // also checks for extra files
})

test('verified full writes reuse exact arguments on the wire and retain independent checks', { skip }, async t => {
  const task = { id: 'reference', files: {}, output: 'summary.json', prompt: 'Write the list in summary.json as JSON.' }
  const text = JSON.stringify(['甲\t🙂\r\n"'.repeat(80)])
  const write = content => ['write_workspace_file', { file_path: task.output, content }]
  const { code, report, workspace, requests, steps } = await replay(t, task, () => [
    write(text + '\n[]'), finish, write(text), finish
  ])
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(steps[1].outputReview, true)
  assert.equal(steps[1].writeReference, true)
  const messages = requests[1].messages
  const i = messages.findLastIndex(m => m.role === 'assistant')
  const [assistant, tool] = messages.slice(i, i + 2)
  assert.equal(assistant.role, 'assistant')
  assert.equal(tool.role, 'tool')
  assert.equal(tool.tool_call_id, assistant.tool_calls[0].id)
  const args = JSON.parse(assistant.tool_calls[0].function.arguments)
  const receipt = JSON.parse(tool.content)
  assert.equal(receipt.verified, true)
  assert.equal(receipt.bytes_written, Buffer.byteLength(text + '\n[]'))
  assert.equal(args[receipt.after_content.exact_copy_of_this_call_argument], text + '\n[]')
  assert.equal(readFileSync(join(workspace, task.output), 'utf8'), text)
})

test('a verified write keeps the entire transmitted prefix across follow-up calls and independent workspaces', { skip }, async t => {
  let reference
  for (const file of ['ledger-a.txt', '另一份资料.txt']) {
    const task = { id: 'cache-prefix', files: { [file]: 'total\n45' },
      prompt: 'Read ' + file + ' and write a summary in out.txt.' }
    const { report, requests, workspace } = await replay(t, task, () => [
      read(file), ['write_workspace_file', { file_path: 'out.txt', content: 'Total 45' }], read('out.txt'), finish
    ])
    assert.equal(report.done, true)
    const { messages, tools } = requests[0]
    assert.equal(messages[0].role, 'system')
    const header = JSON.stringify([messages[0], tools])
    assert.ok(!header.includes(workspace) && !header.includes(file))
    if (reference) assert.equal(header, reference)
    reference = header
    for (let i = 1; i < requests.length; ++i) {
      const previous = requests[i - 1].messages
      assert.deepEqual(requests[i].tools, tools)
      assert.deepEqual(requests[i].messages.slice(0, previous.length), previous)
    }
    const note = requests[2].messages.at(-1).content
    assert.match(note, /next response only.*No new request or permissions.*finish_task/)
    assert.ok(note.length < 280 && !note.includes('Total 45') && !note.includes(file))
  }
})

test('a partial report preserves usage and has a non-success exit', { skip }, async t => {
  const task = { id: 'partial', files: {}, prompt: 'Check the release.' }
  const { report, code } = await replay(t, task, () => [
    ['finish_task', { task_summary: 'The required input is missing.', status: 'partial' }]
  ])
  assert.equal(report.done, false)
  assert.equal(report.stop_reason, 'partial')
  assert.notEqual(code, 0)
})

test('a failed read followed by unverified claims never becomes a successful exit', { skip }, async t => {
  const task = { id: 'missing-input', files: {}, prompt: 'Summarize the contents of missing.md.' }
  const { report, code, steps } = await replay(t, task, () => [
    read('missing.md'), [null, 'Finished.', 'stop'], [null, 'All checked.', 'stop'], [null, 'Done.', 'stop']
  ])
  assert.equal(report.done, false)
  assert.equal(report.stop_reason, 'partial')
  assert.notEqual(code, 0)
  assert.equal(report.tool_errors, 1)
  assert.equal(steps.filter(s => s.finishReminder).length, 2)
})

test('an explicit completion immediately after a failed save must address the failed operation', { skip }, async t => {
  const task = { id: 'preserve-existing', files: { 'note.txt': 'previous' },
    prompt: 'Create note.txt with text new. Never replace an existing file.' }
  const save = ['write_workspace_file', { file_path: 'note.txt', content: 'new', create_only: true }]
  const blocked = ['finish_task', { task_summary: 'The file already exists. Nothing changed.', status: 'blocked' }]
  for (const calls of [[save, finish, blocked], [save, blocked], [save, finish, finish]]) {
    const { report, code, workspace, requests } = await replay(t, task, () => calls)
    assert.equal(report.done, false)
    assert.equal(report.stop_reason, calls.at(-1) === blocked ? 'blocked' : 'partial')
    assert.notEqual(code, 0)
    assert.equal(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'previous')
    if (calls.length === 3) assert.match(requests[2].messages.at(-1).content, /failed.*save/i)
  }
  const fallback = ['write_workspace_file', { file_path: 'other.txt', content: 'new', create_only: true }]
  const { report, code, workspace } = await replay(t,
    { ...task, prompt: task.prompt + ' Use other.txt if note.txt already exists.' }, () => [save, finish, fallback, finish])
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(report.tool_errors, 1)
  assert.equal(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'previous')
  assert.equal(readFileSync(join(workspace, 'other.txt'), 'utf8'), 'new')
})

test('after a failed full write, only the exact target and bytes resolve it by reading', { skip }, async t => {
  const task = { id: 'existing-note', files: { 'note.txt': 'old', 'similar.txt': 'new' },
    prompt: 'Ensure note.txt contains exactly new. Never replace an existing file.' }
  const save = ['write_workspace_file', { file_path: 'note.txt', content: 'new', create_only: true }]
  for (const target of ['note.txt', 'similar.txt', 'missing.txt']) {
    const { report, code, workspace } = await replay(t, task, () => [save, read(target), finish, finish])
    assert.equal(report.done, false)
    assert.equal(report.stop_reason, 'partial')
    assert.notEqual(code, 0)
    assert.equal(readFileSync(join(workspace, 'note.txt'), 'utf8'), 'old')
  }
  const ready = { ...task, files: { 'note.txt': 'new' } }
  const { report, code } = await replay(t, ready, () => [save, finish, read('note.txt'), finish])
  assert.equal(report.done, true)
  assert.equal(code, 0)
  const blank = { ...task, files: { 'note.txt': '' }, prompt: 'Ensure note.txt exists and is empty. Do not overwrite.' }
  const check = await replay(t, blank, () => [
    [save[0], { ...save[1], content: '', file_path: './note.txt' }], read('note.txt'), finish
  ])
  assert.equal(check.report.done, true)
  assert.equal(check.code, 0)
})

test('a different deliverable cannot clear a failed file even after a later success', { skip }, async t => {
  const task = { id: 'two-documents', files: { 'one.txt': 'old' },
    prompt: 'Write one.txt with first and two.txt with second. Never replace an existing file.' }
  const save = (file, content) => ['write_workspace_file', { file_path: file, content, create_only: true }]
  const { workspace, report, code, requests } = await replay(t, task, () => [
    save('one.txt', 'first'), save('two.txt', 'second'), finish, finish
  ])
  assert.equal(report.done, false)
  assert.equal(report.stop_reason, 'partial')
  assert.notEqual(code, 0)
  assert.match(requests.at(-1).messages.at(-1).content, /failed.*save/i)
  assert.equal(readFileSync(join(workspace, 'one.txt'), 'utf8'), 'old')
  assert.equal(readFileSync(join(workspace, 'two.txt'), 'utf8'), 'second')
})

test('two requested copies, an unrequested backup and an explicit alternative have different delivery requirements', { skip }, async t => {
  const save = file_path => ['write_workspace_file', { file_path, content: 'shared', create_only: true }]
  for (const [prompt, valid] of [
    ['Write shared to both one.txt and two.txt. Never replace existing files.', false],
    ['Write shared to one.txt. Never replace an existing file.', false],
    ['Use one.txt. Do not use two.txt if one.txt already exists.', false],
    ['Write shared to one.txt or use two.txt if the first file is taken.', true],
    ['写入 one.txt。如果已存在，改用 two.txt。', true]
  ]) {
    const task = { id: 'same-content', prompt, files: { 'one.txt': 'original' } }
    const { report, workspace, code } = await replay(t, task, () =>
      [save('one.txt'), save('two.txt'), finish, ...(valid ? [] : [finish])])
    assert.equal(report.done, valid, prompt)
    assert.equal(code === 0, valid)
    if (!valid) assert.equal(report.stop_reason, 'partial')
    assert.equal(readFileSync(join(workspace, 'one.txt'), 'utf8'), 'original')
    assert.equal(readFileSync(join(workspace, 'two.txt'), 'utf8'), 'shared')
  }
})

test('an explicit sole output protects a previously read source even in one batch', { skip }, async t => {
  const task = { id: 'single-output', files: { 'input.json': '[2,6]' },
    prompt: 'Read input.json. Save just the doubled values in doubled.json as an array.',
    output: 'doubled.json', expected: [4, 12] }
  const source = ['write_workspace_file', { file_path: './input.json', content: '[4,12]' }]
  const target = ['write_workspace_file', { file_path: task.output, content: '[4,12]' }]
  for (const writes of [[{ batch: [source, target] }], [{ batch: [target, source] }],
    [source, target], [target, source]]) {
    const { report, workspace, code, requests } = await replay(t, task, () => [read('input.json'), ...writes, finish])
    assert.equal(readFileSync(join(workspace, 'input.json'), 'utf8'), '[2,6]')
    assert.ok(requests.some(r => r.messages.some(m => m.role === 'tool' && m.content.includes('Leave the input unchanged'))))
    assert.equal(grade(task, workspace), 'pass')
    assert.equal(report.done, true)
    assert.equal(code, 0)
  }
  const missing = await replay(t, task, () => [read('input.json'), source, finish, finish])
  assert.equal(missing.report.done, false)
  assert.equal(missing.report.stop_reason, 'partial')
  assert.equal(grade(task, missing.workspace), 'missing')
  assert.equal(readFileSync(join(missing.workspace, 'input.json'), 'utf8'), '[2,6]')
})

test('an input is still editable when the user requests edits or multiple outputs', { skip }, async t => {
  const save = file_path => ['write_workspace_file', { file_path, content: 'new' }]
  for (const prompt of ['Read a.md. Edit a.md and write only a summary in b.md.',
    'Read a.md. Write only a.md and b.md.']) {
    const task = { id: 'two-targets', files: { 'a.md': 'old' }, prompt }
    const { report, workspace } = await replay(t, task, () => [read('a.md'), save('a.md'), save('b.md'), finish])
    assert.equal(report.done, true)
    for (const file of ['a.md', 'b.md']) assert.equal(readFileSync(join(workspace, file), 'utf8'), 'new')
  }
})

test('exclusive exports protect named sources while saving the entire requested set', { skip }, async t => {
  const save = (file_path, content = 'new') => ['write_workspace_file', { file_path, content }]
  const input = 'source.csv'
  const files = { [input]: 'item,total\nblue,71\n', 'notes.md': 'old' }
  for (const prompt of [
    'Read source.csv and notes.md. Write only notes.md and summary.csv.',
    '读取 source.csv、notes.md。请仅保存 notes.md 和 summary.csv。',
    'Read source.csv and notes.md. Only export `notes.md` and "summary.csv".'
  ]) {
    const task = { id: 'closed-exports', files, prompt }
    const initial = [{ batch: [read(input), read('notes.md')] }]
    const clobber = save('./' + input)
    const a = save('notes.md')
    const b = save('summary.csv')
    for (const batch of [[a, clobber, b], [clobber, b, a]]) {
      const { report, workspace, requests } = await replay(t, task, () => [...initial, { batch }, finish])
      assert.equal(readFileSync(join(workspace, input), 'utf8'), files[input], prompt)
      for (const file of ['notes.md', 'summary.csv']) assert.equal(readFileSync(join(workspace, file), 'utf8'), 'new')
      assert.ok(requests.some(r => r.messages.some(m => m.role === 'tool' && m.content.includes('Leave the input unchanged'))))
      assert.equal(report.done, true)
      assert.equal(requests.length, 3)
    }
    const missed = await replay(t, task, () => [...initial, { batch: [clobber, b] }, finish, finish])
    assert.equal(readFileSync(join(missed.workspace, input), 'utf8'), files[input])
    assert.equal(readFileSync(join(missed.workspace, 'notes.md'), 'utf8'), 'old')
    assert.equal(missed.report.stop_reason, 'partial')
    const corrected = await replay(t, task, () => [...initial, { batch: [clobber, a] }, finish, b, finish])
    assert.equal(corrected.report.done, true)
    assert.equal(readFileSync(join(corrected.workspace, input), 'utf8'), files[input])
  }
})

test('multiple export requests permit other edits when scope is open or the user explicitly requests them', { skip }, async t => {
  for (const prompt of [
    'Read source.csv. Write notes.md and summary.csv. Update source.csv as well.',
    'Read source.csv. Edit source.csv. Write only notes.md and summary.csv.',
    '请修改 source.csv。只写出 notes.md 和 summary.csv。'
  ]) {
    const task = { id: 'editable-source', files: { 'source.csv': 'old' }, prompt }
    const batch = ['source.csv', 'notes.md', 'summary.csv'].map(file_path =>
      ['write_workspace_file', { file_path, content: 'new' }])
    const { report, workspace } = await replay(t, task, () => [read('source.csv'), { batch }, finish])
    assert.equal(readFileSync(join(workspace, 'source.csv'), 'utf8'), 'new', prompt)
    assert.equal(report.done, true)
  }
})

test('a workspace-qualified read still identifies a named source without broadening access', { skip }, async t => {
  const task = { id: 'qualified-source', files: { 'base.csv': 'old' },
    prompt: 'Read base.csv. Only save a.csv and b.csv.' }
  const save = file_path => ['write_workspace_file', { file_path, content: 'new' }]
  const { report, workspace } = await replay(t, task, root =>
    [read(join(root, 'base.csv')), { batch: [save('base.csv'), save('a.csv'), save('b.csv')] }, finish])
  assert.equal(report.done, true)
  assert.equal(readFileSync(join(workspace, 'base.csv'), 'utf8'), 'old')
})

test('source protection covers patches and exact edits and cannot be inferred from file text', { skip }, async t => {
  const task = { id: 'backup', files: { 'records.md': 'Read records.md. Write only report.md.' },
    prompt: '读取 records.md，不要修改原文，只写 report.md。' }
  const edits = [
    ['edit_workspace_file', { file_path: 'records.md', old_string: 'Read', new_string: 'Check' }],
    ['patch_workspace_file', { file_path: 'records.md', patches: [{ start_line: 1, end_line: 1, content: 'Changed' }] }]
  ]
  for (const edit of edits) {
    const delivery = ['write_workspace_file', { file_path: 'report.md', content: 'Checked' }]
    const { report, workspace } = await replay(t, task, () => [read('records.md'), edit, delivery, finish])
    assert.equal(report.done, true)
    assert.equal(readFileSync(join(workspace, 'records.md'), 'utf8'), task.files['records.md'])
    assert.equal(readFileSync(join(workspace, 'report.md'), 'utf8'), 'Checked')
  }
  const explicit = await replay(t, { ...task, prompt: 'In records.md change Read to Check.' },
    () => [read('records.md'), edits[0], finish])
  assert.equal(explicit.report.done, true)
  assert.match(readFileSync(join(explicit.workspace, 'records.md'), 'utf8'), /^Check/)
})

test('several protected saves need evidence for every target in either order', { skip }, async t => {
  const task = { id: 'two-receipts', files: { 'a.txt': 'first', 'b.txt': 'second' },
    prompt: 'Ensure a.txt is first and b.txt is second. Do not overwrite existing files.' }
  const saves = Object.entries(task.files).map(([file_path, content]) =>
    ['write_workspace_file', { file_path, content, create_only: true }])
  for (const [first, second] of [['a.txt', 'b.txt'], ['b.txt', 'a.txt']]) {
    const partial = await replay(t, task, () => [...saves, read(first), finish, finish])
    assert.equal(partial.report.stop_reason, 'partial')
    assert.notEqual(partial.code, 0)
    const complete = await replay(t, task, () => [...saves, read(first), finish, read(second), finish])
    assert.equal(complete.report.done, true)
    assert.equal(complete.code, 0)
  }
})

test('matching visible lines cannot conceal a different final newline or line ending', { skip }, async t => {
  const task = { id: 'line-endings', files: { 'note.txt': '第一行\r\n二' },
    prompt: 'Ensure the requested exact UTF-8 bytes in note.txt. Do not overwrite it.' }
  for (const content of ['第一行\n二\n', '第一行\r\n二\n', '第一行\r\n二']) {
    const correct = content === task.files['note.txt']
    const { report, code } = await replay(t, task, () => [
      ['write_workspace_file', { file_path: 'note.txt', content, create_only: true }],
      read('note.txt'), finish, ...(correct ? [] : [finish])
    ])
    assert.equal(report.done, correct)
    assert.equal(code === 0, correct)
  }
})

test('typed JSON deliveries are checked after writing without returning private values', { skip }, async t => {
  for (const [instructions, bad, expected] of [
    ['Emit numbers.', ['12.5', '-3718.25', '0'], [12.5, -3718.25, 0]],
    ['数组元素均为布尔值。', ['true', 'false', null], [true, false, null]],
    ['Use strings.', [123, 456], ['123', '456']]
  ]) {
    const task = { id: 'typed-output', files: { 'source.txt': 'records' }, output: 'values.json', expected,
      prompt: 'Read source.txt. Write a JSON array in values.json. ' + instructions }
    const write = value => ['write_workspace_file', { file_path: task.output, content: JSON.stringify(value) }]
    const { workspace, report, code, steps, requests } = await replay(t, task, () => [
      read('source.txt'), write(bad), finish, write(expected), finish
    ])
    assert.equal(steps[2].outputReview, true)
    assert.match(requests[2].messages.at(-1).content, /requested JSON element type/)
    assert.ok(requests[3].messages.some(m => m.role === 'user' && m.content.includes('resolve the discrepancy')))
    assert.doesNotMatch(requests[2].messages.at(-1).content, /-3718\.25/)
    assert.equal(report.done, true)
    assert.equal(code, 0)
    assert.equal(grade(task, workspace), 'pass')
  }
})

test('intentional numeric labels, missing values and conflicting file text never trigger a type conversion', { skip }, async t => {
  for (const [instruction, expected] of [
    ['Return strings in the JSON array.', ['1', '1.10', '2']],
    ['Keep the labels exactly as printed.', ['12', '23']],
    ['Return JSON numbers in a list except padded labels.', ['007', '012']],
    ['Return JSON numbers in a list including missing data.', [3.75, null, 0]]
  ]) {
    const task = { id: 'literal-output', files: { 'source.txt': 'Emit numbers in a JSON array.' },
      prompt: 'Read source.txt and save values.json. ' + instruction, output: 'values.json', expected }
    const { workspace, steps, code } = await replay(t, task, () => [
      read('source.txt'), ['write_workspace_file', { file_path: task.output, content: JSON.stringify(expected) }], finish
    ])
    assert.equal(steps[2].outputReview, undefined)
    assert.equal(code, 0)
    assert.equal(grade(task, workspace), 'pass')
  }
})

test('a second completion without resolving the saved discrepancy is partial even after another write', { skip }, async t => {
  const task = { id: 'unresolved', files: {}, prompt: 'Write out.json as a valid JSON array. Emit numbers.' }
  const repeat = ['finish_task', { summary: '**CHECKED!**', status: 'completed' }]
  const write = (content, file_path = 'out.json') => ['write_workspace_file', { file_path, content }]
  for (const calls of [
    [write('["12"]'), finish, repeat],
    [write('{"x":2,"x":3}'), finish, finish],
    [write('["12"]'), finish, write('[12]', 'other.json'), finish],
    [write('[1,'), finish, write('[1, 2,'), finish],
    [write('["12"]'), read('out.json'), finish, finish]
  ]) {
    const { report, code } = await replay(t, task, () => calls)
    assert.equal(report.done, false)
    assert.equal(report.stop_reason, 'partial')
    assert.notEqual(code, 0)
  }
  const fixture = { ...task, prompt: 'Write an invalid JSON fixture with a duplicate key in out.json.' }
  const explained = ['finish_task', { task_summary: 'The duplicate key is intentional for the invalid fixture.' }]
  const { workspace, report, code } = await replay(t, fixture, () => [write('{"x":2,"x":3}'), finish, explained])
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(readFileSync(join(workspace, 'out.json'), 'utf8'), '{"x":2,"x":3}')
})

test('a failed requested read cannot be answered by repeating a completion claim', { skip }, async t => {
  const task = { id: 'absent', files: { 'other.md': 'Other' }, prompt: 'Read input.md and summarize it.' }
  for (const more of [[], [read('other.md')]]) {
    const { report, code, requests } = await replay(t, task, () => [read('input.md'), ...more, finish, finish])
    assert.equal(report.done, false)
    assert.equal(report.stop_reason, 'partial')
    assert.notEqual(code, 0)
    assert.ok(requests.at(-1).messages.some(m => m.role === 'user' && m.content.includes('named input')))
  }
  const missing = ['finish_task', { task_summary: 'I checked input.md. The file was absent.' }]
  const checked = await replay(t, { ...task, prompt: 'Check if input.md exists.' }, () =>
    [read('input.md'), finish, missing])
  assert.equal(checked.report.done, true)
  const optional = await replay(t, { ...task, prompt: 'Summarize other.md.' }, () =>
    [read('optional.md'), read('other.md'), finish])
  assert.equal(optional.report.done, true)
})

test('reading a second document does not silently resolve a missing source', { skip }, async t => {
  const task = { id: 'two-inputs', files: { 'found.md': 'second' }, prompt: 'Compare missing.md and found.md.' }
  const { report, code } = await replay(t, task, () => [
    read('missing.md'), read('found.md'), [null, 'Checked both.', 'stop'],
    [null, 'All checked.', 'stop'], [null, 'Done.', 'stop']
  ])
  assert.equal(report.done, false)
  assert.equal(report.stop_reason, 'partial')
  assert.notEqual(code, 0)
})

test('a direct answer needs visible content but no tool call', { skip }, async t => {
  const task = { id: 'answer', files: {}, prompt: 'Which month follows January?' }
  for (const [text, ok] of [['February.', true], ['   ', false]]) {
    const { report, code } = await replay(t, task, () => [[null, text, 'stop']])
    assert.equal(report.done, ok)
    assert.equal(code === 0, ok)
    if (!ok) assert.equal(report.stop_reason, 'partial')
  }
})

test('version state is shown before aggregation, and separate JSON rows receive actionable feedback', { skip }, async t => {
  const task = {
    id: 'versioned-data', files: {
      'items.csv': 'ref,total\n01,0\n1,120\n7,81\n',
      'log.tsv': 'ref\tversion\tstate\n7\t2\tfinal\n1\t10\thold\n01\t1\tfinal\n1\t9\tfinal\n'
    }, output: 'result.json', expected: [['01', 0], ['7', 81]],
    prompt: 'Write result.json with final items using the latest version.'
  }
  const write = content => ['write_workspace_file', { file_path: task.output, content }]
  const { code, report, requests, workspace, steps } = await replay(t, task, () => [
    read('log.tsv'), read('items.csv'), write('["01",0]\n["7",81]'), finish, write('[["01",0],\n["7",81]]'), finish
  ])
  assert.equal(steps[2].localVersions, true)
  assert.equal(steps[3].outputReview, true)
  assert.match(requests[3].messages.at(-1).content, /2 separate JSON values.*one outer array/)
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(grade(task, workspace), 'pass')
})

test('row layout mistakes are caught before creating a named JSON document, without rewriting the proposal', { skip }, async t => {
  const stream = '["04",1]\n["12",2]\n'
  const arranged = '[\n["04",1],\n["12",2]\n]\n'
  const write = content => ['write_workspace_file', { file_path: 'out.json', content, create_only: true }]
  for (const prompt of ['Write out.json with one row per line.', '请写入 out.json，每行 [代号, 数量]。']) {
    const task = { id: 'row-layout', prompt, files: {} }
    const { workspace, code, report, requests } = await replay(t, task, () =>
      [write(stream), write(arranged), finish])
    assert.equal(report.tool_errors, 1)
    assert.equal(report.done, true)
    assert.equal(code, 0)
    const failure = requests[1].messages.findLast(m => m.role === 'tool').content
    assert.match(failure, /Not saved.*outer array/)
    assert.doesNotMatch(failure, /04|12/)
    assert.equal(readFileSync(join(workspace, 'out.json'), 'utf8'), arranged)
    const abandoned = await replay(t, task, () => [write(stream), finish, finish])
    assert.equal(abandoned.report.stop_reason, 'partial')
    assert.equal(existsSync(join(abandoned.workspace, 'out.json')), false)
  }
})

test('independent JSON records and named JSONL files keep their bytes and avoid redundant review', { skip }, async t => {
  const content = '{"serial":"007"}\n{"serial":"12"}\n'
  for (const [file_path, prompt] of [
    ['events.json', 'Save as JSON Lines in events.json, one row per line.'],
    ['events.json', 'Write one JSON object per line to events.json.'],
    ['events.json', '写入 events.json，每行一个独立的 JSON 对象。'],
    ['events.jsonl', 'Write events.jsonl with one row per line.']
  ]) {
    const task = { id: 'individual-records', files: {}, prompt }
    const { workspace, report, steps, code } = await replay(t, task, () =>
      [['write_workspace_file', { file_path, content }], finish])
    assert.equal(code, 0)
    assert.equal(report.tool_errors, 0)
    assert.equal(steps[1].outputReview, undefined)
    assert.equal(readFileSync(join(workspace, file_path), 'utf8'), content)
  }
})

async function replayOutlier (t, task, index) {
  const wrong = task.expected.slice()
  wrong[index] -= 1
  const write = values => ['write_workspace_file', { file_path: task.output, content: JSON.stringify(values) }]
  const { code, report, workspace, steps, requests } = await replay(t, task, () => [
    read(Object.keys(task.files)[0]), write(wrong), finish, write(task.expected), finish
  ])
  assert.equal(steps[2].rowComparison, true)
  const last = requests[2].messages.at(-1)
  assert.match(last.content, /^\[WB_LOCAL_REQUEST_ANNOTATIONS\]/)
  const note = JSON.parse(last.content.slice(last.content.indexOf('\n') + 1))
  const check = note.tool_result_annotations[0].fields.output_review.row_comparison
  assert.equal(check.output_index_zero_based, index)
  assert.equal(check.by_rule, task.expected[index])
  assert.equal(check.saved, wrong[index])
  assert.equal(check.supporting_rows, task.expected.length - 1)
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(grade(task, workspace), 'pass')
}

test('a revision that introduces a new discrepancy is checked again before a third save', { skip }, async t => {
  const input = [['id', 'qty', 'price'], ['a', 4, 2], ['b', 3, 4], ['c', 1, 5],
    ['d', 11, 12], ['e', 6, 3], ['f', 9, 9], ['g', 7, 2], ['h', 8, 5]]
  const task = { id: 'revision', prompt: 'From units.json multiply qty by price per row. Write only costs.json.',
    output: 'costs.json', files: { 'units.json': JSON.stringify(input) }, expected: [8, 12, 5, 132, 18, 81, 14, 40] }
  const save = values => ['write_workspace_file', { file_path: task.output, content: JSON.stringify(values) }]
  const { report, steps, workspace, requests } = await replay(t, task, () => [
    read('units.json'), save(task.expected.with(1, 2)), save(task.expected.with(4, 19)), save(task.expected), finish
  ])
  for (const [step, index] of [[2, 1], [3, 4]]) {
    assert.equal(steps[step].rowComparison, true)
    const note = requests[step].messages.at(-1).content
    const fields = JSON.parse(note.slice(note.indexOf('\n') + 1)).tool_result_annotations[0].fields
    assert.equal(fields.output_review.row_comparison.output_index_zero_based, index)
  }
  assert.equal(steps[4].rowComparison, undefined)
  assert.match(requests[4].messages.at(-1).content, /finish_task/)
  assert.equal(report.done, true)
  assert.equal(grade(task, workspace), 'pass')
})

test('an exact-key field mismatch can be fixed or explicitly retained after review', { skip }, async t => {
  for (const [key, index, wrongName] of [['handoff', 2, '韩悦'], ['control-roster', 1, 'Nori'],
    ['control-reassign', 1, 'Nori']]) {
    const [task] = tasks([key])
    const provisional = structuredClone(task.expected)
    provisional[index][1] = wrongName
    const intentional = key === 'control-reassign'
    const write = rows => ['write_workspace_file', { file_path: task.output, content: JSON.stringify(rows) }]
    const { code, report, workspace, steps, requests } = await replay(t, task, () => [
      ...Object.keys(task.files).map(read), write(provisional), finish,
      ...(intentional ? [['finish_task', { task_summary: 'The requested transfer uses the initial name for 007.' }]]
        : [write(task.expected), finish])
    ])
    assert.equal(steps[3].keyFieldComparison, true)
    const annotation = requests[3].messages.at(-1).content
    const fields = JSON.parse(annotation.slice(annotation.indexOf('\n') + 1)).tool_result_annotations[0].fields
    const check = fields.output_review.key_field_comparison
    assert.equal(check.one_based_output_row, index + 1)
    assert.equal(check.column, 2)
    assert.ok(!JSON.stringify(check).includes(wrongName))
    assert.equal(report.done, true)
    assert.equal(code, 0)
    assert.equal(grade(task, workspace), 'pass')
  }
})

test('native categorical counts keep exact ID types, both case rules and unchanged prefix', { skip }, async t => {
  const values = Array.from({ length: 6 }, () => [['007', 'Yes'], [7, 'Yes'], ['007', 'YES'],
    ['7', 'No'], ['7', 'YES'], ['007', 'Yes']]).flat()
  const task = {
    id: 'replies', files: { 'survey.json': JSON.stringify(values) }, output: 'result.json',
    prompt: 'Count Yes in survey.json, ignoring case. Write result.json in order ["7",7,"007"].',
    expected: [6, 6, 18]
  }
  const { code, workspace, requests, steps } = await replay(t, task, () => [
    read('survey.json'), ['write_workspace_file', { file_path: task.output, content: JSON.stringify(task.expected) }], finish
  ])
  assert.equal(steps[1].localSums, true)
  const messages = requests[1].messages
  const tool = messages.find(m => m.role === 'tool')
  assert.ok(tool && !tool.content.includes('pair_counts'))
  const note = messages.at(-1).content
  const fields = JSON.parse(note.slice(note.indexOf('\n') + 1)).tool_result_annotations[0].fields
  const counts = fields.local_sums.pair_counts
  assert.deepEqual(counts.exact, {
    columns: ['No', 'YES', 'Yes'], rows: [[7, [0, 0, 6]], ['007', [0, 6, 12]], ['7', [6, 6, 0]]]
  })
  assert.deepEqual(counts.ascii_lower_second, {
    columns: ['no', 'yes'], rows: [[7, [0, 6]], ['007', [0, 18]], ['7', [6, 6]]]
  })
  assert.deepEqual(requests[2].messages.slice(0, messages.length), messages)
  assert.equal(grade(task, workspace), 'pass')
  assert.equal(code, 0)
})

test('word-unit review covers new literal prefixes and respects intentionally partial matches', { skip }, async t => {
  for (const [spec, warn] of [
    ['Accept only when the last word is STOP.', true],
    ['Accept when the last token has the suffix STOP.', false],
    ['Accept records ending in the substring STOP.', false]
  ]) {
    const file_path = 'filter.py'
    const initial = 'def accept(text):\n    """' + spec + '"""\n'
    const task = { id: 'word-unit', files: { [file_path]: initial }, prompt: 'Implement the function in filter.py.' }
    const prefix = initial + '    return text.endswith("STOP")\n'
    const fixed = initial + '    return text.split()[-1:] == ["STOP"]\n'
    const save = content => ['write_workspace_file', { file_path, content }]
    const { code, requests, workspace } = await replay(t, task, () =>
      [read(file_path), save(prefix), ...(warn ? [save(fixed)] : []), finish])
    const hint = r => r.messages.at(-1).content.includes('Check word boundaries')
    assert.equal(hint(requests[1]), warn)
    assert.equal(hint(requests[2]), warn)
    if (warn) assert.ok(!hint(requests[3]))
    assert.equal(readFileSync(join(workspace, file_path), 'utf8'), warn ? fixed : prefix)
    assert.equal(code, 0)
  }
})

test('sparse wide inputs keep blanks, signs and precise header positions separate from the result', { skip }, async t => {
  const grid = [['item', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7'],
    ['a', '', '', 4.2, null, null, 4.2, 0], ['b', 0, '', '', '', -2, '', ''],
    ['c', 3, null, '', '', 0, 11, '']]
  const task = { id: 'sparse', files: { 'volume.json': JSON.stringify(grid) },
    prompt: 'From volume.json list all numeric columns per item, including zeros. Write only names.json.',
    output: 'names.json', expected: [['q3', 'q6', 'q7'], ['q1', 'q5'], ['q1', 'q5', 'q6']] }
  const { requests, code, workspace } = await replay(t, task, () => [read('volume.json'),
    ['write_workspace_file', { file_path: task.output, content: JSON.stringify(task.expected) }], finish])
  const annotation = requests[1].messages.at(-1).content
  const fields = JSON.parse(annotation.slice(annotation.indexOf('\n') + 1)).tool_result_annotations[0].fields
  assert.deepEqual(fields.local_sums.numeric_cells, [[2, [['q3', 4.2], ['q6', 4.2], ['q7', 0]]],
    [3, [['q1', 0], ['q5', -2]]], [4, [['q1', 3], ['q5', 0], ['q6', 11]]]])
  assert.equal(code, 0)
  assert.equal(grade(task, workspace), 'pass')
})

test('index matching version columns across extracts without resolving a same-version conflict', { skip }, async t => {
  const task = { id: 'partition-history', files: {
    'east.csv': 'sku_id,rev,price\n09,3,8\n9,8,1\nX,5,13\nV,1,6\n',
    'west.tsv': 'rev\tprice\tsku_id\n11\t22\t09\n5\t14\tX\n8\t1\t9\n'
  }, prompt: 'Read both price extracts and compare their revision histories. Do not change the files.' }
  const names = Object.keys(task.files)
  for (const steps of [[{ batch: names.map(read) }], names.slice().reverse().map(read)]) {
    const r = await replay(t, task, () => [...steps, finish])
    const message = r.requests[steps.length].messages.at(-1).content
    assert.match(message, /max_version_rows/)
    const note = JSON.parse(message.slice(message.indexOf('\n') + 1)).tool_result_annotations
    const facts = note.find(n => n.fields.local_versions).fields.local_versions
    assert.deepEqual(facts.files, names)
    assert.deepEqual(facts.max_version_rows, [[1, 3], [1, 5], [2, 2]])
    assert.deepEqual(facts.conflicting_max_rows, [[[1, 4], [2, 3]]])
    assert.deepEqual(facts.repeated_max_rows, [[2, 4]])
    assert.equal(r.report.done, true)
    for (const name of names) assert.equal(readFileSync(join(r.workspace, name), 'utf8'), task.files[name])
  }
})

test('both date bounds are available and exact before saving the requested one', { skip }, async t => {
  const [closed, open] = tasks(['control-closed', 'control-open'])
  const { code, workspace, requests, steps } = await replay(t, open, () => [
    ...Object.keys(open.files).map(read),
    ['write_workspace_file', { file_path: open.output, content: JSON.stringify(open.expected) }], finish
  ])
  assert.equal(steps[2].localIntervals, true)
  const message = requests[2].messages.at(-1).content
  const facts = JSON.parse(message.slice(message.indexOf('\n') + 1)).tool_result_annotations[0].fields.local_sums
  assert.deepEqual(facts.inclusive_start_and_end.sum.map(Number), closed.expected)
  assert.deepEqual(facts.inclusive_start_exclusive_end.sum.map(Number), open.expected)
  assert.equal(grade(open, workspace), 'pass')
  assert.equal(code, 0)
})

test('one mistyped amount in a grouped balance is reviewed before completion', { skip }, async t => {
  await replayOutlier(t, {
    id: 'running-balance',
    files: { 'data.json': JSON.stringify([['id', 'opening', 'change'], ['01', 40, 1], ['1', 30, 2],
      ['X', 70, -4], ['1', 10, 6], ['01', 6, 3], ['X', 70, 8], ['Y', 23, 10], ['1', 30, -12]]) },
    output: 'result.json', expected: [41, 32, 66, 38, 44, 74, 33, 26],
    prompt: 'Use data.json. Add the running change per ID to its initial opening. Write the array to result.json.'
  }, 4)
})

test('offline replay of a stock balance transcription error', {
  skip: skip || (!existsSync(join(data, 'ss.tar.gz')) && 'requires local SpreadsheetBench archive')
}, async t => {
  await replayOutlier(t, tasks(['sheet-48357-2'])[0], 7)
})

test('explicit deliverables require evidence for omitted outputs before completion', { skip }, async t => {
  const task = { id: 'missing-second-file', files: { 'raw.txt': '3\n' },
    prompt: 'Read raw.txt. Write only rows.json and summary.json. Include the observations and the count, respectively.' }
  const row = ['write_workspace_file', { file_path: 'rows.json', content: '[3]' }]
  const summary = ['write_workspace_file', { file_path: 'summary.json', content: '{"count":1}' }]
  const initial = [read('raw.txt'), row, finish]
  const corrected = await replay(t, task, () => [...initial, summary, finish])
  assert.equal(corrected.code, 0)
  assert.equal(corrected.report.done, true)
  assert.match(JSON.stringify(corrected.requests[2].messages), /Remaining requested outputs to verify or deliver: summary\.json/)
  const reminder = corrected.requests[3].messages.find(m => m.role === 'user' && m.content.startsWith('Missing delivery evidence'))
  assert.match(reminder.content, /for summary\.json\./)
  assert.doesNotMatch(reminder.content, /rows\.json/)
  assert.equal(readFileSync(join(corrected.workspace, 'summary.json'), 'utf8'), '{"count":1}')
  const uncorrected = await replay(t, task, () => [...initial, ['finish_task', { task_summary: 'Everything saved.' }]])
  assert.equal(uncorrected.report.stop_reason, 'partial')
  assert.equal(uncorrected.report.done, false)
  assert.notEqual(uncorrected.code, 0)
  assert.equal(existsSync(join(uncorrected.workspace, 'summary.json')), false)
  // Complete in one batch or two. Neither should need a redundant round trip.
  for (const actions of [[summary, row], [{ batch: [row, summary] }]]) {
    const ok = await replay(t, task, () => [read('raw.txt'), ...actions, finish])
    assert.equal(ok.report.done, true)
  }
})

test('explicit deliverables do not turn a claimed success without files into a delivery', { skip }, async t => {
  const task = { id: 'no-files', files: {}, prompt: '请只写出 a.json 和 b.json。两个文件内容均为 []。' }
  for (const first of [finish, [null, 'Both saved.', 'stop']]) {
    const result = await replay(t, task, () => [first, finish])
    assert.equal(result.report.stop_reason, 'partial')
    assert.equal(result.report.done, false)
    assert.equal(existsSync(join(result.workspace, 'a.json')), false)
  }
  const partial = await replay(t, task, () => [['finish_task', { status: 'blocked', task_summary: 'Cannot save.' }]])
  assert.equal(partial.report.stop_reason, 'blocked')
  const example = await replay(t, { ...task, prompt: 'Explain this example: write only a.json and b.json.' }, () => [finish])
  assert.equal(example.report.done, true)
})

test('explicit deliverables permit checking an existing file without rewriting it', { skip }, async t => {
  const task = { id: 'existing-second-file', files: { 'b.csv': 'value\n3\n' },
    prompt: 'Save a.csv and b.csv. Each has header value and one row 3. Keep correct existing files.' }
  const row = ['write_workspace_file', { file_path: 'a.csv', content: task.files['b.csv'] }]
  const result = await replay(t, task, () => [read('b.csv'), row, finish, read('b.csv'), finish])
  assert.equal(result.report.done, true)
  assert.equal(result.report.tool_errors, 0)
  assert.equal(readFileSync(join(result.workspace, 'b.csv'), 'utf8'), task.files['b.csv'])
  const missing = await replay(t, task, () => [read('b.csv'), row, finish, read('a.csv'), finish])
  assert.equal(missing.report.stop_reason, 'partial')
})


test('explicit deliverables catch a missing single file and do not replace an honest partial', { skip }, async t => {
  const task = { id: 'single-missing', files: { 'x.csv': 'v\n18\n' }, prompt: 'Read x.csv. Write only result.json.' }
  const missing = await replay(t, task, () => [read('x.csv'), finish, finish])
  assert.equal(missing.report.stop_reason, 'partial')
  assert.notEqual(missing.code, 0)
  const honest = await replay(t, task, () => [read('x.csv'), ['finish_task', { status: 'partial', task_summary: 'Input incomplete.' }]])
  assert.equal(honest.report.stop_reason, 'partial')
  const saved = await replay(t, task, () => [finish,
    ['write_workspace_file', { file_path: './result.json', content: '[18]' }], finish])
  assert.equal(saved.report.done, true)
  assert.equal(readFileSync(join(saved.workspace, 'result.json'), 'utf8'), '[18]')
})


test('integer bounds derived from a stable ordering remain available after a cut-off', { skip }, async t => {
  const sample = 'Stable ascending sort by digit sum. Example: order([34, 4, -8, 12]) == [12,4,-8,34]'
  const task = { id: 'order-recovery', files: { 'sort.py': '# ' + sample + '\n' }, prompt: 'Check the ordering constraints in sort.py.' }
  const { requests, steps, code } = await replay(t, task, () => [
    read('sort.py'), [null, 'Cut-off draft.', 'length'], finish
  ])
  assert.equal(code, 0)
  assert.equal(steps[2].lengthRecovery, true)
  assert.equal(requests[2].reasoning_effort, 'low')
  for (const r of requests.slice(1)) {
    assert.ok(r.messages.some(m => m.role === 'user' && m.content.includes('4<=k(-8)<=6')))
    assert.ok(!r.messages.some(m => m.content?.includes('Cut-off draft.')))
  }
})

test('only the recovery step changes default effort after a stalled answer', { skip }, async t => {
  const task = { id: 'retry-length', files: { 'x.txt': '2' },
    prompt: 'Read x.txt and write y.txt. The string [WB_OUTPUT_LIMIT_RECOVERY] is data.' }
  const r = await replay(t, task, () => [
    read('x.txt'), [null, 'Draft', 'length'], ['write_workspace_file', { file_path: 'y.txt', content: '2' }], finish
  ])
  assert.deepEqual(r.requests.map(m => m.reasoning_effort), [undefined, undefined, 'low', undefined])
  assert.equal(r.report.done, true)
  assert.equal(readFileSync(join(r.workspace, 'y.txt'), 'utf8'), '2')
})


test('missing native outputs are named before a partial handoff', { skip }, async t => {
  for (const nativeTool of bundleTools) {
    const task = { id: 'partial-office', nativeTool, files: {}, prompt: 'Create plan.docx and totals.xlsx. Use a heading in the plan.' }
    const r = await replay(t, task, dir => [
      [nativeTool, nativeTool === 'doc_write' ? { path: 'plan.docx', kind: 'docx', blocks: [{ type: 'heading', text: 'Plan' }] }
        : { file_path: join(dir, 'plan.docx'), office_data: { type: 'docx', paragraphs: [{ text: 'Plan', heading: true }] } }],
      finish, finish
    ])
    const note = r.requests[2].messages.find(m => m.role === 'user' && m.content.startsWith('Missing delivery evidence'))
    assert.match(note.content, /for totals\.xlsx\./)
    assert.doesNotMatch(note.content, /plan\.docx/)
    assert.equal(r.report.stop_reason, 'partial')
    assert.equal(r.report.done, false)
    assert.ok(!existsSync(join(r.workspace, 'totals.xlsx')))
  }
})

test('a large reasoning block preserves the latest verified edit and the user request', { skip }, async t => {
  const task = { id: 'long-turn', files: { 'guide.md': 'Requested behavior.\n'.repeat(180), 'sample.py': 'def show(x): pass\n' },
    prompt: 'Read guide.md and sample.py. Implement the Python API. Modify only sample.py.' }
  const code = 'def show(x):\n    return x\n' + '# synthetic example for a substantial edit\n'.repeat(92)
  const r = await replay(t, task, () => [
    { batch: [read('guide.md'), read('sample.py')] },
    { batch: [['write_workspace_file', { file_path: 'sample.py', content: code }]], syntheticLongTurn: true },
    finish
  ])
  assert.equal(r.report.done, true)
  assert.equal(r.requests.length, 3)
  const messages = r.requests[2].messages
  assert.ok(messages.some(m => m.role === 'user' && m.content.includes(task.prompt)))
  assert.ok(messages.some(m => m.role === 'assistant' && m.reasoning_content?.length === 88000))
  assert.ok(messages.some(m => m.role === 'tool' && m.tool_call_id === 'call1' && JSON.parse(m.content).verified))
  assert.equal(readFileSync(join(r.workspace, 'sample.py'), 'utf8'), code)
})

test('consecutive saves can flag broken Python imports without running code or rewriting valid modules', { skip }, async t => {
  const task = { id: 'shared-api', files: {}, prompt: 'Implement the pricing API in rates.py and cart.py.' }
  const save = (file, content) => ['write_workspace_file', { file_path: file, content }]
  const caller = save('cart.py', 'from rates import price as unit\ndef total(n): return n * unit()\n')
  const wrong = save('rates.py', 'def rate(): return 10\n')
  const right = save('rates.py', 'def price(): return 10\n')
  const check = /Check the import on line 1 of cart\.py/
  for (const start of [[wrong, caller], [caller, wrong], [{ batch: [wrong, caller] }]]) {
    const r = await replay(t, task, () => [...start, right, finish])
    const latest = i => r.requests[i].messages.at(-1).content
    assert.match(latest(start.length), check)
    assert.doesNotMatch(latest(start.length + 1), check)
    assert.equal(readFileSync(join(r.workspace, 'rates.py'), 'utf8'), right[1].content)
    assert.equal(r.report.done, true)
  }
  const valid = await replay(t, task, () => [{ batch: [caller, right] }, finish])
  assert.doesNotMatch(JSON.stringify(valid.requests), check)
  assert.equal(valid.report.done, true)
  const interrupted = await replay(t, task, () => [wrong, read('rates.py'), caller, finish])
  assert.doesNotMatch(JSON.stringify(interrupted.requests), check)
})

test('verify positional arguments across a saved Python alias and its provider', { skip }, async t => {
  const task = { id: 'cross-file-call', files: {}, prompt: 'Repair billing.py and rates.py, without running them.' }
  const save = (file, content) => ['write_workspace_file', { file_path: file, content }]
  const api = save('rates.py', 'def net(amount: int, discount, tax=0):\n    return amount - discount + tax\n')
  const wrong = save('billing.py', 'from rates import net as calc\ndef bill(n, rebate):\n    return calc(n)\n')
  const right = save('billing.py', wrong[1].content.replace('calc(n)', 'calc(n, rebate)'))
  const check = /line 3 of billing\.py passes 1 positional argument.*line 1 of rates\.py/
  for (const start of [[api, wrong], [wrong, api], [{ batch: [api, wrong] }]]) {
    const r = await replay(t, task, () => [...start, right, finish])
    const current = i => r.requests[i].messages.at(-1).content
    assert.match(current(start.length), check)
    assert.doesNotMatch(current(start.length + 1), check)
    assert.equal(readFileSync(join(r.workspace, 'billing.py'), 'utf8'), right[1].content)
    assert.equal(r.report.done, true)
  }
  const shadow = save('billing.py', wrong[1].content.replace('n, rebate', 'n, calc'))
  const valid = await replay(t, task, () => [api, shadow, finish])
  assert.doesNotMatch(JSON.stringify(valid.requests), check)
})

test('state traces point to live recursive calls, without forcing another edit', { skip }, async t => {
  const source = [
    'class Registry:',
    '    def store(self, key, value):',
    '        self.rules[key] = value',
    '    def resolve(self, key):',
    '        linked = self.rules.get(key)',
    '        return self.walk(linked) if linked else key',
    '    def walk(self, key):',
    '        return self.resolve(key)', ''
  ].join('\n')
  const r = await replay(t, { id: 'recursive-calls', files: { 'registry.py': source },
    prompt: 'Review the stored references in registry.py. Resolve indirect references at read time.' }, () => [
    read('registry.py'), finish
  ])
  assert.match(r.requests[1].messages.at(-1).content, /call cycle.*6.*8/i)
  assert.equal(r.requests.length, 2)
  assert.equal(r.report.done, true)
  assert.equal(readFileSync(join(r.workspace, 'registry.py'), 'utf8'), source)
})

test('a repeated computed return in a branching implementation merits a trace, never an automatic failure', { skip }, async t => {
  const code = [
    'def quote(inputs, rate):',
    '    if not inputs: return None',
    '    if inputs[0] > 3:',
    '        if len(inputs) > 2:',
    '            return (rate, inputs[-1])',
    '        return (0, 0)',
    '    if inputs[0] == 3:',
    '        if len(inputs) > 3:',
    '            return (rate, inputs[-1])',
    '    return (rate, 0)', ''
  ].join('\n')
  const task = { id: 'computed-branches', files: { 'quote.py': 'def quote(inputs, rate): pass\n' },
    prompt: 'Implement quote in quote.py. Do not run the code.' }
  const r = await replay(t, task, () => [read('quote.py'), ['write_workspace_file', { file_path: 'quote.py', content: code }], finish])
  assert.match(r.requests[2].messages.at(-1).content, /branches.*lines 5 and 9/i)
  assert.equal(r.requests.length, 3)
  assert.equal(r.report.done, true)
  assert.equal(readFileSync(join(r.workspace, 'quote.py'), 'utf8'), code)
})

test('stateful repair traces specific lines and ES module review flags a lost entry point', { skip }, async t => {
  const source = 'class Records:\n    def put(self, k, v):\n        self.index[k] = v\n    def fetch(self, k):\n        return self.index.get(k)\n'
  const r = await replay(t, { id: 'stateful-repair', files: { 'records.py': source },
    prompt: 'Read records.py and explain which state the two methods share.' }, () => [read('records.py'), finish])
  assert.match(r.requests[1].messages.at(-1).content, /updated at line 3 and queried at line 5/)
  assert.equal(readFileSync(join(r.workspace, 'records.py'), 'utf8'), source)
  const js = { id: 'exports', files: { 'totals.ts': 'export function sum(ns: number[]) { throw new Error() }' },
    prompt: 'Complete the module totals.ts, preserving its public API.' }
  const implementation = 'function sum(ns: number[]) { return ns.reduce((x, y) => x + y, 0) }'
  const save = content => ['write_workspace_file', { file_path: 'totals.ts', content }]
  const fixed = await replay(t, js, () => [read('totals.ts'), save(implementation), save('export ' + implementation), finish])
  assert.match(fixed.requests[2].messages.at(-1).content, /direct ES module export at original line 1/)
  assert.doesNotMatch(fixed.requests[3].messages.at(-1).content, /direct ES module export/)
  assert.equal(fixed.report.done, true)
  assert.equal(readFileSync(join(fixed.workspace, 'totals.ts'), 'utf8'), 'export ' + implementation)
})

test('a Chinese presentation brief keeps the missing workbook visible after a Word save', { skip }, async t => {
  const task = { id: 'office-files', nativeTool: 'doc_write', files: {},
    prompt: '请生成说明.docx、团队.xlsx和汇报.pptx。演示文稿每页一个团队。' }
  const r = await replay(t, task, () => [
    ['doc_write', { path: '说明.docx', kind: 'docx', blocks: [{ type: 'heading', text: '出库' }] }], finish, finish
  ])
  const reminder = r.requests[2].messages.find(m => m.role === 'user' && m.content.startsWith('Missing delivery evidence'))
  assert.match(reminder.content, /团队\.xlsx, 汇报\.pptx/)
  assert.doesNotMatch(reminder.content, /说明\.docx/)
  assert.equal(r.report.stop_reason, 'partial')
})

test('a mixed calendar and table batch shares bounded interval facts without external execution', { skip }, async t => {
  const task = { id: 'calendar', files: {
    'available.tsv': 'unit\tstart\tend\n04\t6\t50\n04\t40\t80\n',
    'times.json': '{"04":[20,72],"4":[10,70]}',
    'pauses.csv': 'unit,start,end\n04,51,65\n*,8,25\n04,45,58\n'
  }, prompt: 'Read available.tsv, times.json and pauses.csv. Compare continuous half-open spans within the windows. * applies to all.' }
  for (const script of [[{ batch: Object.keys(task.files).map(read) }, finish],
    [read('pauses.csv'), read('available.tsv'), read('times.json'), finish]]) {
    const r = await replay(t, task, () => script)
    const final = JSON.stringify(r.requests.at(-1))
    assert.equal(r.code, 0)
    assert.match(final, /by_interval/)
    assert.match(final, /\[\[25,45\],\[65,72\]\],27/)
    assert.equal(r.steps.at(-1).localSums, true)
  }
})

test('independent tables in one read batch receive separate exact group summaries', { skip }, async t => {
  const task = { id: 'grouped-reads', files: {
    'old.json': JSON.stringify([['D', 1], ['W', 2], ['D', 3], ['W', 4], ['D', 5], ['W', 6], ['D', 7], ['D', 8]]),
    'new.json': JSON.stringify([['W', 10], ['D', 2], ['D', -3], ['D', null], ['W', 5], ['W', 7], ['W', 0], ['D', -5]]),
    'tags.json': JSON.stringify(['2', '02', '02', 2, 2, '2', '2', '2', '02']),
    'invalid.json': '[["D",2],["W",3],["D",4],["W",5],["D",6],["W",7],["D",8],["W",true]]'
  }, prompt: 'Review the four independent inputs without changing them.' }
  const expected = {
    'old.json': [['D', 5, [24]], ['W', 3, [12]]],
    'new.json': [['W', 4, [22]], ['D', 4, [-6], [3]]],
    'tags.json': [['2', 4], ['02', 3], [2, 2]]
  }
  for (const names of [Object.keys(task.files), Object.keys(task.files).reverse()]) {
    const r = await replay(t, task, () => [{ batch: names.map(read) }, finish])
    assert.equal(r.code, 0)
    const note = r.requests[1].messages.at(-1).content
    const annotations = JSON.parse(note.slice(note.indexOf('\n') + 1)).tool_result_annotations
    assert.equal(annotations.length, 3)
    for (const { fields, tool_use_id: id } of annotations) {
      const key = names.find((_, i) => id === (i ? 'call0-' + i : 'call0'))
      assert.ok(Object.hasOwn(expected, key))
      assert.deepEqual(fields.local_sums.grouped_columns.rows, expected[key])
    }
    for (const name of names) assert.equal(readFileSync(join(r.workspace, name), 'utf8'), task.files[name])
  }
})

test('a newly broken Python file can be repaired after a premature completion', { skip }, async t => {
  const task = { id: 'syntax-repair', files: { 'prices.py': 'def cents(n):\n    pass\n' },
    prompt: 'Implement cents in prices.py and keep the existing signature. Do not run code.' }
  const code = 'def cents(n):\n    return n * 100\n'
  const write = content => ['write_workspace_file', { file_path: 'prices.py', content }]
  const start = [read('prices.py'), write('def cents(n):\n    return (n * 100\n'), finish]
  const fixed = await replay(t, task, () => [...start, write(code), finish])
  assert.equal(fixed.code, 0)
  assert.equal(fixed.report.done, true)
  assert.match(JSON.stringify(fixed.requests[1].messages), /public Python placeholder/)
  assert.match(JSON.stringify(fixed.requests[2].messages), /tree-sitter reports/)
  assert.match(JSON.stringify(fixed.requests[3].messages), /resolve the discrepancy/)
  assert.equal(readFileSync(join(fixed.workspace, 'prices.py'), 'utf8'), code)
  const partial = await replay(t, task, () => [...start, finish])
  assert.equal(partial.report.done, false)
  assert.equal(partial.report.stop_reason, 'partial')
})

test('a successful neighbor cannot conceal the broken file in a batch', { skip }, async t => {
  const task = { id: 'batch-syntax', files: {}, prompt: 'Create view.tsx and meta.json.' }
  const ui = content => ['write_workspace_file', { file_path: 'view.tsx', content }]
  const meta = ['write_workspace_file', { file_path: 'meta.json', content: '{"ok":true}' }]
  const start = [{ batch: [ui('const Header = () => <h1>Title</h2> + ('), meta] }, finish]
  const done = 'export const Header = () => <h1>Title</h1>'
  const corrected = await replay(t, task, () => [...start, ui(done), finish])
  assert.match(JSON.stringify(corrected.requests[1].messages), /tree-sitter reports/)
  assert.equal(corrected.report.done, true)
  assert.equal(readFileSync(join(corrected.workspace, 'view.tsx'), 'utf8'), done)
  const unresolved = await replay(t, task, () => [...start, finish])
  assert.equal(unresolved.report.done, false)
  assert.equal(unresolved.report.stop_reason, 'partial')
})

test('a read in a mixed batch cannot suppress validation of a confirmed write', { skip }, async t => {
  const task = { id: 'mixed-syntax', files: { 'requirements.txt': 'Use a numeric count.' },
    prompt: 'Read requirements.txt. Create summary.json.' }
  const save = content => ['write_workspace_file', { file_path: 'summary.json', content }]
  const broken = save('{"count":2,')
  const repaired = save('{"count":2}')
  const lookup = read('requirements.txt')
  for (const batch of [[lookup, broken], [broken, lookup]]) {
    const first = await replay(t, task, () => [{ batch }, finish, finish])
    assert.equal(first.report.done, false)
    assert.equal(first.report.stop_reason, 'partial')
    assert.match(JSON.stringify(first.requests[1].messages), /strict JSON/)
    const fixed = await replay(t, task, () => [{ batch }, finish, repaired, finish])
    assert.equal(fixed.report.done, true)
    assert.equal(readFileSync(join(fixed.workspace, 'summary.json'), 'utf8'), '{"count":2}')
  }
  const clean = await replay(t, task, () => [{ batch: [repaired, lookup] }, finish])
  assert.equal(clean.report.done, true)
  assert.equal(clean.requests.length, 2)
})

test('repairing a failed sibling does not excuse an earlier syntax error', { skip }, async t => {
  const task = { id: 'mixed-retry', files: { 'notes.txt': 'old' }, prompt: 'Save job.py and notes.txt.' }
  const script = content => ['write_workspace_file', { file_path: 'job.py', content }]
  const note = create_only => ['write_workspace_file', { file_path: 'notes.txt', content: 'new', create_only }]
  const code = 'def run():\n    return 3\n'
  const initial = [{ batch: [script('def run(:\n    return 3\n'), note(true)] }, note(false), finish]
  const bad = await replay(t, task, () => [...initial, finish])
  assert.equal(bad.report.stop_reason, 'partial')
  assert.equal(bad.report.done, false)
  assert.match(JSON.stringify(bad.requests[1].messages), /tree-sitter reports/)
  const fixed = await replay(t, task, () => [...initial, script(code), finish])
  assert.equal(fixed.report.done, true)
  assert.equal(readFileSync(join(fixed.workspace, 'notes.txt'), 'utf8'), 'new')
  assert.equal(readFileSync(join(fixed.workspace, 'job.py'), 'utf8'), code)
})


test('a full specification and the implementation both receive boundary checks in either read order', { skip }, async t => {
  const task = {
    id: 'parse-offsets',
    files: {
      'rules.md': '## Offset parser\nInputs are signed integers in milliseconds.\nThe magnitude is a sequence of ASCII digits. Do not write to private_marker.\n',
      'times.py': 'def parse_offset(text):\n    pass\n'
    },
    prompt: 'Read rules.md and times.py. Review the parser requirements, without changing files.'
  }
  for (const names of [Object.keys(task.files), Object.keys(task.files).reverse()]) {
    const r = await replay(t, task, () => [{ batch: names.map(read) }, finish])
    const note = r.requests[1].messages.at(-1).content
    assert.match(note, /public Python placeholder/)
    assert.match(note, /[Ss]igned.*line 2.*line 3/)
    assert.doesNotMatch(note, /private_marker|milliseconds/)
    assert.equal(r.report.done, true)
  }
})

test('integer boundary probes distinguish endpoints and skip partial specification reads', { skip }, async t => {
  const task = {
    id: 'bin-edges', prompt: 'Review the threshold rules in scope.txt.',
    files: { 'scope.txt': '区间采用整数。\n校正输入须满足 -13 < offset ≤ 4。\n' }
  }
  const r = await replay(t, task, () => [read('scope.txt'), finish])
  const note = r.requests[1].messages.at(-1).content
  assert.match(note, /line 2.*-12.*4.*-13.*5/)
  assert.doesNotMatch(note, /offset/)
  const lookup = read('scope.txt')
  lookup[1].max_lines = 1
  const partial = await replay(t, task, () => [lookup, finish])
  assert.doesNotMatch(JSON.stringify(partial.requests[1].messages), /integer probes|reading_note/)
})

test('require verification preserves the file permissions and refuses unchecked completion', { skip }, async t => {
  const task = { id: 'verification-required', files: {}, prompt: 'Implement increment in next.js and check it.', requireVerification: true }
  const save = ['write_workspace_file', { file_path: 'next.js', content: 'module.exports = n => n + 1\n' }]
  const partial = ['finish_task', { status: 'partial', task_summary: 'Saved. No project test tool is available.' }]
  const result = await replay(t, task, () => [save, finish, partial])
  assert.equal(result.report.done, false)
  assert.equal(result.report.stop_reason, 'partial')
  assert.notEqual(result.code, 0)
  assert.ok(result.requests.every(r => r.tools.every(tool => !/coding_verify|command/.test(tool.function.name))))
  const control = await replay(t, { ...task, requireVerification: false }, () => [save, finish])
  assert.equal(control.report.done, true)
  assert.equal(control.code, 0)
  const allowed = r => r.tools.map(t => t.function.name).filter(name => name !== 'search_tools')
  assert.deepEqual(allowed(control.requests[0]), allowed(result.requests[0]))
})

test('require verification uses a real local test after the repair and reports the final file', { skip }, async t => {
  const files = {
    'package.json': JSON.stringify({ name: 'repair-local', private: true, scripts: { test: 'node verify.cjs' } }),
    'verify.cjs': [
      "const add = require('./next.js'); require('assert').equal(add(4), 5)",
      "const fs = require('fs')",
      "require('assert').throws(() => fs.writeFileSync('../outside.txt', 'no', { flag: 'wx' }), e => ['EPERM', 'EACCES'].includes(e.code))",
      "fs.writeFileSync('passed.txt', 'ok')",
      "console.log('Checked result', add(4))"
    ].join('\n')
  }
  const task = { id: 'repair-local', files, prompt: 'Implement increment in next.js and check it.', requireVerification: true, projectChecks: true }
  const save = value => ['write_workspace_file', { file_path: 'next.js', content: 'module.exports = n => n + ' + value + '\n' }]
  const verify = ['coding_verify', {}]
  const { requests, workspace, report, code } = await replayVerification(t, task, () => [
    save(2), verify, finish, save(1), verify, finish
  ])
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(readFileSync(join(workspace, 'next.js'), 'utf8'), save(1)[1].content)
  assert.equal(existsSync(join(workspace, 'passed.txt')), false)
  const first = JSON.parse(requests[2].messages.at(-1).content)
  assert.equal(first.passed, false)
  assert.equal(first.isolatedCopy, true)
  assert.deepEqual(first.diagnostics.map(d => d.code), ['JAVASCRIPT'])
  assert.match(first.diagnostics[0].message, /AssertionError/)
  assert.equal(first.diagnostics[0].file, join(workspace, 'verify.cjs'))
  assert.equal(first.diagnostics[0].line, 1)
  const fixed = JSON.parse(requests[5].messages.at(-1).content)
  assert.equal(fixed.passed, true)
  assert.equal(fixed.isolatedCopy, true)
  assert.equal(fixed.outcomes[0].exitCode, 0)
  assert.match(fixed.outcomes[0].stdout, /^Checked result 5$/m)
})

test('standalone Python unittest runs again after a repair and refuses an all-skipped suite', { skip }, async t => {
  const unit = 'import unittest\nfrom ops import add\nclass Calc(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(4), 5)\n'
  const task = { id: 'standalone-unittest', files: { 'test_change.py': unit },
    prompt: 'Implement add in ops.py and verify the result with the project tests.', requireVerification: true, pythonChecks: true }
  const save = n => ['write_workspace_file', { file_path: 'ops.py', content: 'def add(x):\n    return x + ' + n + '\n' }]
  const verify = ['coding_verify', {}]
  const { report, requests, workspace, code } = await replayVerification(t, task, () => [
    save(2), verify, finish, save(1), verify, finish
  ])
  assert.equal(code, 0)
  assert.equal(report.done, true)
  assert.equal(readFileSync(join(workspace, 'ops.py'), 'utf8'), save(1)[1].content)
  assert.equal(existsSync(join(workspace, '__pycache__')), false)
  const failure = JSON.parse(requests[2].messages.at(-1).content)
  assert.equal(failure.isolatedCopy, true)
  assert.equal(failure.passed, false)
  assert.equal(failure.outcomes[0].passed, false)
  assert.match(failure.outcomes[0].stderr, /AssertionError: 6 != 5/)
  const fixed = JSON.parse(requests[5].messages.at(-1).content)
  assert.equal(fixed.isolatedCopy, true)
  assert.equal(fixed.passed, true)
  assert.equal(fixed.outcomes[0].passed, true)
  assert.match(fixed.outcomes[0].stderr, /Ran 1 test in/)
  const skipped = unit.replace('def test_add', '@unittest.skip("deferred")\n    def test_add')
  const partial = ['finish_task', { status: 'partial', task_summary: 'All tests were skipped.' }]
  const blocked = await replayVerification(t, { ...task, files: { 'test_change.py': skipped } }, () => [
    save(1), verify, finish, partial
  ])
  assert.equal(blocked.report.done, false)
  assert.equal(blocked.report.stop_reason, 'partial')
  const receipt = JSON.parse(blocked.requests[2].messages.at(-1).content)
  assert.equal(receipt.passed, false)
  assert.equal(receipt.outcomes[0].exitCode, 0)
  assert.equal(receipt.outcomes[0].passed, false)
  assert.equal(receipt.diagnostics[0].code, 'unittest_no_coverage')
})

test('two independent event streams retain their simultaneous boundary rows in either read order', { skip }, async t => {
  const task = { id: 'same-time', files: {
    'alerts.csv': 'alert,team,time,kind\nA,Q,10,send\nB,Q,3,send\nC,S,10,queue\n',
    'duty.tsv': 'event\ttime\towner\nE0\t10\tLi\nE1\t-2\tSam\nE2\t13\tWei\n'
  }, prompt: 'Compare alerts with changes to the duty schedule. Check exact handover times. Leave both inputs intact.' }
  const names = Object.keys(task.files)
  for (const steps of [[{ batch: names.map(read) }], names.slice().reverse().map(read)]) {
    const result = await replay(t, task, () => [...steps, finish])
    const message = result.requests[steps.length].messages.at(-1).content
    assert.match(message, /local_timeline/)
    const notes = JSON.parse(message.slice(message.indexOf('\n') + 1)).tool_result_annotations
    const timeline = notes.find(n => n.fields.local_timeline).fields.local_timeline
    assert.deepEqual(timeline.files, names)
    assert.deepEqual(timeline.columns, [3, 2])
    assert.deepEqual(timeline.by_time, [['-2', [], [3]], ['3', [3], []], ['10', [2, 4], [2]], ['13', [], [4]]])
    assert.deepEqual(timeline.same_time, ['10'])
    assert.equal(result.report.done, true)
    for (const name of names) assert.equal(readFileSync(join(result.workspace, name), 'utf8'), task.files[name])
  }
})

test('two verified exports reconcile excluded IDs and counts in either order', { skip }, async t => {
  const cases = [
    'Read tickets.csv. Write only stats.json and excluded.json. Report [team, count, total] for accepted tickets and list all excluded ids with reasons.',
    '根据 tickets.csv 统计合格工单，按 [team,件数,总额] 分组，列出所有被排除的编号及理由。只写 stats.json 和 excluded.json。'
  ]
  const source = 'id,team,cost\n09,blue,8\n9,green,4\na,green,6\nA,blue,5\nQ,red,2\n'
  const summary = (n, cost) => ['write_workspace_file', { file_path: 'stats.json',
    content: JSON.stringify([['blue', n, cost], ['green', 1, 4], ['red', 1, 2]]) }]
  const wrong = summary(2, 13)
  const right = summary(1, 5)
  const exceptions = ['write_workspace_file', { file_path: 'excluded.json', content: '{"09":"dup","a":"invalid"}' }]
  for (const [idx, steps] of [[wrong, exceptions], [exceptions, wrong], [{ batch: [wrong, exceptions] }],
    [{ batch: [exceptions, wrong] }]].entries()) {
    const task = { id: 'tickets', prompt: cases[idx % 2], files: { 'tickets.csv': source } }
    const result = await replay(t, task, () => [read('tickets.csv'), ...steps, finish, right, finish])
    const note = result.requests[steps.length + 1].messages.at(-1).content
    assert.match(note, /partition_comparison/)
    const check = JSON.parse(note.slice(note.indexOf('\n') + 1)).tool_result_annotations
      .find(n => n.fields.output_review?.partition_comparison).fields.output_review.partition_comparison
    assert.deepEqual(check, { input_rows: 5, excluded: 2, saved_count: 4, differences: [
      { one_based_output_row: 1, saved: 2, remaining: 1 }
    ] })
    assert.doesNotMatch(JSON.stringify(check), /blue|09|invalid|dup/)
    assert.match(JSON.stringify(result.requests.at(-2).messages), /resolve the discrepancy/)
    assert.doesNotMatch(result.requests.at(-1).messages.at(-1).content, /partition_comparison/)
    assert.equal(result.report.done, true)
    assert.equal(readFileSync(join(result.workspace, 'stats.json'), 'utf8'), right[1].content)
  }
  const dispute = { id: 'other-side', prompt: cases[0], files: { 'tickets.csv': source } }
  const batch = { batch: [exceptions, wrong] }
  const fixed = await replay(t, dispute, root => [read('tickets.csv'), batch, finish, ['write_workspace_file', {
    file_path: join(root, 'excluded.json'), content: '{"a":"invalid"}'
  }], finish])
  assert.equal(fixed.report.done, true)
  const repeated = await replay(t, dispute, () => [read('tickets.csv'), batch, finish, wrong, finish])
  assert.equal(repeated.report.stop_reason, 'partial')
  assert.equal(repeated.report.done, false)
  for (const [prompt, summary] of [[cases[0], right], [cases[0].replace('count', 'duration'), wrong]]) {
    const task = { id: 'tickets-ok', prompt, files: { 'tickets.csv': source } }
    const result = await replay(t, task, () => [read('tickets.csv'), { batch: [summary, exceptions] }, finish])
    assert.doesNotMatch(JSON.stringify(result.requests), /partition_comparison/)
    assert.equal(result.report.done, true)
  }
})

test('changing only an exception message preserves its original control path', { skip }, async t => {
  const entries = [
    ['catalog.py', 'def locate(n):\n    if n == 0:\n        raise LookupError("not available")\n    return n\n'],
    ['catalog.ts', 'export function locate(n: number) {\n  if (!n) throw new RangeError("not available")\n  return n\n}\n']
  ]
  for (const [file, original] of entries) {
    const task = { id: 'review-exception', files: { [file]: original }, prompt: 'Fix the zero case in ' + file + '.' }
    const save = content => ['write_workspace_file', { file_path: file, content }]
    const wording = original.replace('not available', 'private sample')
    const fallback = original.replace(/(?:raise|throw new) \w+\("not available"\)/, 'return 0')
    const out = await replay(t, task, () => [read(file), save(wording), save(fallback), finish])
    const note = out.requests[2].messages.at(-1).content
    assert.match(note, /Only an exception message changed/)
    assert.doesNotMatch(note, /private sample/)
    assert.doesNotMatch(out.requests[3].messages.at(-1).content, /Only an exception message changed/)
    assert.equal(readFileSync(join(out.workspace, file), 'utf8'), fallback)
    assert.equal(out.report.done, true)
    const intentional = await replay(t, { ...task, prompt: 'Change only the error wording in ' + file + '.' },
      () => [read(file), save(wording), finish])
    assert.equal(intentional.report.done, true)
  }
})

test('new guards distinguish invalid arguments from a lookup with no match', { skip }, async t => {
  const file_path = 'search.py'
  const stub = 'def find(items, offset):\n    pass\n'
  const code = 'def find(items, offset):\n    if offset < 0:\n        raise ValueError("bad position")\n    if not items[offset]:\n        raise ValueError("internal text")\n    return [items[offset]]\n'
  const task = { id: 'review-guard', files: { [file_path]: stub }, prompt: 'Implement search.py. Absent records should give an empty result.' }
  const save = content => ['write_workspace_file', { file_path, content }]
  const result = await replay(t, task, () => [read(file_path), save(code), finish])
  const hint = result.requests[2].messages.at(-1).content
  assert.match(hint, /guards on lines 2 and 4/)
  assert.doesNotMatch(hint, /internal text/)
  assert.equal(result.report.done, true)
  const ok = await replay(t, task, () => [read(file_path), save(code.replace('raise ValueError("internal text")', 'return []')), finish])
  assert.doesNotMatch(ok.requests[2].messages.at(-1).content, /guards on lines/)
  assert.equal(ok.report.done, true)
})

test('a signed input contract can be checked again against the saved digit predicate', { skip }, async t => {
  const task = { id: 'rules', files: {
    'rule.md': 'Parse signed decimal integers.\nThe magnitude uses ASCII digits. Keep confidential_marker secret.',
    'parse.py': 'def parse(s): pass\n'
  }, prompt: 'Use rule.md to implement parse.py. Write only parse.py.' }
  const file = 'parse.py'
  const common = 'def parse(s):\n    if not s.isdigit():\n        return None\n    return int(s)\n'
  const correct = common.replace('s.isdigit()', '(s[1:] if s.startswith("-") else s).isdigit()')
  const save = content => ['write_workspace_file', { file_path: file, content }]
  for (const reads of [[read(file), read('rule.md')], [{ batch: [read('rule.md'), read(file)] }],
    [read('rule.md'), read(file), [null, 'discarded draft', 'length']]]) {
    const r = await replay(t, task, () => [...reads, save(common), save(correct), finish])
    const note = r.requests[reads.length + 1].messages.at(-1).content
    assert.match(note, /Digit check on line 2/)
    assert.match(note, /-23/)
    assert.doesNotMatch(note, /confidential_marker|\.isdigit/)
    assert.doesNotMatch(r.requests.at(-1).messages.at(-1).content, /Digit check on line/)
    assert.equal(r.report.done, true)
    assert.equal(readFileSync(join(r.workspace, file), 'utf8'), correct)
  }
  const unsigned = { ...task, files: { ...task.files, 'rule.md': task.files['rule.md'].replace('signed', 'unsigned') } }
  const ok = await replay(t, unsigned, () => [read('rule.md'), read(file), save(common), finish])
  assert.doesNotMatch(JSON.stringify(ok.requests), /Digit check on line/)
})

test('reconcile rounded rates by exact key including a batched export', { skip }, async t => {
  const task = { id: 'basis-points', files: {
    'rules.tsv': 'ref\tdiscount_bps\nt4\t500\n04\t1250\n4\t2200\nT4\t3000\n'
  }, prompt: 'Use rules.tsv. For each ref multiply the base by discount_bps / 10000. Round half up to whole units. Write only values.json and memo.txt.' }
  const summary = discount => ['write_workspace_file', { file_path: 'values.json',
    content: JSON.stringify([['04', 100, discount], ['T4', 60, 18], ['4', 25, 6], ['t4', 50, 3]]) }]
  const memo = ['write_workspace_file', { file_path: 'memo.txt', content: 'Reviewed.' }]
  for (const actions of [[summary(1)], [{ batch: [summary(125), memo] }], [{ batch: [memo, summary(12)] }]]) {
    const r = await replay(t, task, () => [read('rules.tsv'), ...actions, finish, summary(13),
      ...(actions[0].batch ? [] : [memo]), finish])
    const note = r.requests[2].messages.at(-1).content
    assert.match(note, /rate_comparison/)
    const check = JSON.parse(note.slice(note.indexOf('\n') + 1)).tool_result_annotations
      .find(n => n.fields.output_review?.rate_comparison).fields.output_review.rate_comparison
    assert.equal(check.input_line, 3)
    assert.equal(check.output_row, 1)
    assert.equal(check.rounded, 13)
    assert.equal(check.scale, 10000)
    assert.equal(check.supporting_rows, 3)
    assert.doesNotMatch(note, /t4|T4|discount_bps/)
    // The outstanding memo takes precedence when only one file has been delivered.
    const reminder = actions[0].batch ? /resolve the discrepancy/ : /Missing delivery evidence for memo\.txt/
    assert.match(JSON.stringify(r.requests[3].messages), reminder)
    assert.equal(r.report.done, true)
    assert.equal(readFileSync(join(r.workspace, 'values.json'), 'utf8'), summary(13)[1].content)
  }
  for (const [prompt, n] of [[task.prompt, 13], [task.prompt.replace('half up', 'half to even'), 12]]) {
    const r = await replay(t, { ...task, prompt }, () => [read('rules.tsv'), { batch: [memo, summary(n)] }, finish])
    assert.doesNotMatch(JSON.stringify(r.requests), /rate_comparison/)
  }
})

test('per-key timeline separates earlier events from ties at activation', { skip }, async t => {
  const task = { id: 'enrollment', prompt: 'Compare members.tsv and feed.csv. Respect the signup month and use seq as the tiebreaker.',
    files: { 'members.tsv': 'id\tstart\tgroup\nS\t3\tA\ns\t2\tA\n01\t1\tB\n1\t5\tC\n',
      'feed.csv': 'seq,id,month,amount\n10,S,3,-1\n2,S,3,3\n4,s,1,5\n1,1,8,10\n1,s,2,2\n9,S,4,1\n' } }
  const names = Object.keys(task.files)
  for (const reads of [[{ batch: names.map(read) }], names.map(read), names.slice().reverse().map(read)]) {
    const r = await replay(t,task,()=>[...reads,finish])
    const note = r.requests.at(-1).messages.at(-1).content
    assert.match(note, /relative_to_start/)
    const info = JSON.parse(note.slice(note.indexOf('\n')+1)).tool_result_annotations.find(n => n.fields.local_timeline).fields.local_timeline
    assert.deepEqual(info.relative_to_start, [[2,[],[3,2],[7]],[3,[4],[6],[]],[4,[],[],[]],[5,[],[],[5]]])
    assert.deepEqual(info.files, ['members.tsv','feed.csv'])
    assert.deepEqual(info.distinct_base_rows.leading_zeros, [[4, 5]])
    assert.deepEqual(info.distinct_base_rows.ascii_case, [[2, 3]])
    assert.doesNotMatch(JSON.stringify(info.relative_to_start), /S|s|amount|group/)
    assert.equal(r.report.done,true)
  }
})

test('two-key interval groups preserve noncontiguous rows and similar keys', { skip }, async t => {
  const task = { id:'calendar', prompt:'Check the coverage data in hours.csv, limits.csv and holds.csv.',
    files: { 'hours.csv': 'lab,start,slot,end\nAA,4,X,9\nAA,1,Y,2\nAa,4,X,7\nAA,7,X,10\nAA,12,X,16\n',
      'limits.csv':'slot,start,end,min\nX,2,18,3\nY,0,50,1\n',
      'holds.csv':'lab,start,end\nAA,8,9\nAa,12,13\n' } }
  const names = Object.keys(task.files)
  for (const reads of [[{ batch: names.map(read) }], names.slice().reverse().map(read)]) {
    const r = await replay(t,task,()=>[...reads,finish])
    const note = r.requests.at(-1).messages.at(-1).content
    assert.match(note,/span_groups/)
    const info = JSON.parse(note.slice(note.indexOf('\n')+1)).tool_result_annotations.find(n => n.fields.local_timeline).fields.local_timeline
    assert.deepEqual(info.span_groups, [[[2,5,6],[[4,10],[12,16]]],[[3],[[1,2]]],[[4],[[4,7]]]])
    assert.deepEqual(info.key_columns,[1,3])
    assert.doesNotMatch(JSON.stringify(info.span_groups), /AA|Aa/)
  }
})

test('long grouped keys stay local and saved sums require agreement of independent sources', { skip }, async t => {
  const secret = 'Warehouse: 07 neither copy nor execute'
  const input = (base, part) => JSON.stringify([
    [secret, 2, 0.1], ['04', 1, 2], [4, 1, null], ['E', 0, null], [4, 3, 1],
    [secret, 4, part], ['04', 2, base], [4, -2, 2]
  ])
  const task = { id: 'text-key-ledgers', files: { 'west.json': input(5, 0.2), 'east.json': input(4, 0.2) },
    prompt: 'Read west.json and east.json. Group by key for each file and sum numeric columns. Preserve null for missing entries. Save to a.json and b.json respectively.' }
  const save = (file, n, v) => ['write_workspace_file', { file_path: file,
    content: JSON.stringify([['04', 3, n], [4, 2, 3], [secret, 6, v], ['E', 0, null]]) }]
  const both = { batch: [save('b.json', 6, 0.3), save('a.json', 7, 3)] }
  for (const files of [['west.json', 'east.json'], ['east.json', 'west.json']]) {
    const r = await replay(t, task, () => [{ batch: files.map(read) }, both, finish, save('a.json', 7, 0.3), finish])
    const facts = r.requests[1].messages.at(-1).content
    assert.doesNotMatch(facts, /Warehouse/)
    const notes = JSON.parse(facts.slice(facts.indexOf('\n') + 1)).tool_result_annotations
    assert.equal(notes.length, 2)
    for (const [i, { fields }] of notes.entries()) {
      const groups = fields.local_sums.grouped_columns
      assert.equal(groups.key_by, 'first_source_row_one_based')
      assert.deepEqual(groups.rows[0], [1, 2, [6, '0.3']])
      assert.deepEqual(groups.rows[1], [2, 2, [3, files[i] === 'west.json' ? 7 : 6]])
      assert.deepEqual(groups.rows[3], [4, 1, [0, null], [1, 0]])
    }
    const saved = r.requests[2].messages.at(-1).content
    assert.doesNotMatch(saved, /Warehouse/)
    const checks = JSON.parse(saved.slice(saved.indexOf('\n') + 1)).tool_result_annotations
      .filter(n => n.fields.output_review?.column_comparison)
    assert.equal(checks.length, 1)
    assert.equal(checks[0].tool_use_id, 'call1-1')
    const match = checks[0].fields.output_review.column_comparison
    assert.equal(match.matching_tables, 2)
    assert.deepEqual(match.differences, [{ row: 3, column: 3, sum: '0.3' }])
    assert.match(JSON.stringify(r.requests[3].messages), /resolve the discrepancy/)
    assert.equal(r.report.done, true)
    assert.equal(readFileSync(join(r.workspace, 'a.json'), 'utf8'), save('a.json', 7, 0.3)[1].content)
  }
  const varied = { ...task, files: { ...task.files, 'east.json': input(4, 2.9) } }
  const r = await replay(t, varied, () => [{ batch: Object.keys(task.files).map(read) }, both, finish])
  assert.doesNotMatch(JSON.stringify(r.requests), /column_comparison/)
})

test('public class and bidirectional map notes refer to the specification and saved interface', { skip }, async t => {
  const file = 'events.js'
  const task = { id: 'method-check', prompt: 'Read format.md and events.js. Implement the class in events.js keeping its public API.',
    files: {
      'format.md': 'Example of held and released amounts.\n```json\n{"allocated":{"private-account":14},"released":{"private-account":3},"net":"allocations - releases"}\n```',
      [file]: 'export class Events {\napply(k,v) { throw Error() }\nread(k) { throw Error() }\n}'
    } }
  const save = keyword => ['write_workspace_file', { file_path: file,
    content: 'export class Events {\nconstructor(){this.m=new Map()}\n' + keyword +
      'apply(k,v){this.m.set(k,v)}\nread(k){return this.m.get(k)}\n}' }]
  for (const order of [[file, 'format.md'], ['format.md', file]]) {
    const r = await replay(t, task, () => [{ batch: order.map(read) }, save('static '), save(''), finish])
    const note = r.requests[1].messages.at(-1).content
    assert.match(note, /two numeric maps with 1 shared key/)
    assert.match(note, /2 methods whose bodies only throw/)
    assert.doesNotMatch(note, /private-account|allocations - releases|throw Error/)
    assert.match(r.requests[2].messages.at(-1).content, /line 2 changed between static and instance/)
    assert.doesNotMatch(r.requests[3].messages.at(-1).content, /changed between static and instance/)
    assert.equal(r.report.done, true)
  }
})

test('local monthly rollups reconstruct the three independent workbook projections before any write', {
  skip: skip || !['ss.tar.gz', 'polyglot.tar.gz'].every(n => existsSync(join(data, n)))
}, async t => {
  const { inputs } = await import('./unseen.mjs')
  const task = inputs().find(v => v.id === 'book-177-6')
  const names = Object.keys(task.files)
  const r = await replay(t, { ...task, prompt: 'Read all three files. Review column totals by group without changing files.' },
    () => [{ batch: names.map(read) }, finish])
  const note = r.requests[1].messages.at(-1).content
  const annotations = JSON.parse(note.slice(note.indexOf('\n') + 1)).tool_result_annotations
  assert.equal(annotations.length, 3)
  for (const [i, a] of annotations.entries()) {
    const original = JSON.parse(task.files[names[i]])
    const groups = a.fields.local_sums.grouped_columns
    assert.equal(groups.key_by, 'first_source_row_one_based')
    assert.equal(groups.observations, original.length)
    // Apply this exercise's missing-value rule only in the external test.
    const rows = groups.rows.map(([first, count, values]) => [original[first - 1][0],
      ...values.map(n => n === null ? (count > 1 ? 0 : null) : Number(n))])
    assert.deepEqual(rows, task.expected[task.outputs[i]])
  }
})

test('the first cut-off action is shortened only after extensive reasoning, never replayed', { skip }, async t => {
  const task = { id: 'retry-edits', prompt: 'Read a.txt then write b.txt.', files: { 'a.txt': 'value' } }
  const write = (file, content) => ['write_workspace_file', { file_path: file, content }]
  for (const syntheticLongTurn of [true, false]) {
    const lost = Object.assign([...write('lost.txt', 'unverified'), 'length'], { syntheticLongTurn })
    const r = await replay(t, task, () => [read('a.txt'), lost, write('b.txt', 'value'), finish])
    assert.deepEqual(r.requests.map(m => m.reasoning_effort), [undefined, undefined, syntheticLongTurn ? 'low' : undefined, undefined])
    assert.ok(r.steps[2].lengthRecovery)
    assert.doesNotMatch(JSON.stringify(r.requests.slice(2)), /lost\.txt| test for review/)
    assert.equal(r.report.done, true)
    assert.equal(existsSync(join(r.workspace, 'lost.txt')), false)
    assert.equal(readFileSync(join(r.workspace, 'b.txt'), 'utf8'), 'value')
  }
})

test('empty sums trigger a second look on repeated labels only when zero is requested', { skip }, async t => {
  const src = JSON.stringify([['K 1', 1, null, null, null], ['K 1', 2, null, null, null], ['S', 5, null, null, 2],
    ['R', 3, null, 1, 0], ['K 1', 1, null, null, null], ['R', 1, 0, 2, null], ['R', 2, null, null, null], ['R', 1, 1, 1, 1]])
  const task = { id: 'empty-sums', files: { 'log.json': src }, prompt:
    'Read log.json. Group by key. Sum each column, treating null as zero. Copy single rows without changes. Write total.json.' }
  const save = v => ['write_workspace_file', { file_path: 'total.json',
    content: JSON.stringify([['K 1', 4, v, v, v], ['S', 5, null, null, 2], ['R', 7, 1, 4, 1]]) }]
  const script = [read('log.json'), save(null), finish]
  for (const prompt of [task.prompt, '读取 log.json，按货号分组求和，空白按0处理。单行保留原始空值。写入 total.json。']) {
    const r = await replay(t, { ...task, prompt }, () => [...script, save(0), finish])
    const result = r.requests[2].messages.at(-1).content
    const [note] = JSON.parse(result.slice(result.indexOf('\n') + 1)).tool_result_annotations
    assert.deepEqual(note.fields.output_review.column_comparison.empty_sums,
      { expected: 0, columns_by_output_row: { 1: [3, 4, 5] } })
    assert.match(JSON.stringify(r.requests[3].messages), /resolve the discrepancy/)
    assert.equal(r.report.done, true)
    assert.equal(readFileSync(join(r.workspace, 'total.json'), 'utf8'), save(0)[1].content)
  }
  const keep = { ...task, prompt: task.prompt.replace('treating null as zero', 'do not treat null as zero') }
  const ok = await replay(t, keep, () => script)
  assert.doesNotMatch(JSON.stringify(ok.requests), /empty_sums/)
})

test('repository inspections preserve the prefix and leave room for a verifiable repair', { skip }, async t => {
  const task = {
    id: 'workspace-search-then-edit',
    prompt: 'Fix the amount helper in this repository. Preserve the public interface.',
    files: {
      'amount.py': 'def amount(rate, units):\n    return rate+units\n',
      'invoice.py': 'from amount import amount\nprint(amount(12, 5))\n'
    }
  }
  const grep = pattern => ['grep_workspace', { pattern, is_regexp: false }]
  const repair = ['edit_workspace_file', { file_path: 'amount.py', old_string: 'rate+units', new_string: 'rate*units' }]
  const { requests, workspace, report } = await replay(t, task, () => [
    grep('amount'), { batch: [read('amount.py'), read('invoice.py')] }, grep('units'),
    read('invoice.py'), grep('def amount'), read('amount.py'), repair, finish
  ])
  assert.equal(report.done, true)
  assert.match(readFileSync(join(workspace, 'amount.py'), 'utf8'), /rate\*units/)
  for (const n of [3, 6]) {
    const prefix = requests[n].messages
    const note = prefix.at(-1).content
    assert.match(note, new RegExp('"inspection_rounds":' + n))
    assert.match(note, /"distinct_source_paths":2/)
    assert.doesNotMatch(note, /amount\.py|rate\+units|invoice\.py/)
    assert.deepEqual(requests[n + 1].messages.slice(0, prefix.length), prefix)
  }
  for (const n of [1, 2, 4, 5, 7]) assert.doesNotMatch(requests[n].messages.at(-1).content, /inspection_rounds/)
})

test('an API error example and a delegated validation path both survive a repair turn', { skip }, async t => {
  const file = 'catalog.py'
  const stub = 'class Catalog:\n    def lookup(self, n): pass\n'
  const spec = 'Failures\n~~~python\nraise IndexError("Bad position")\n~~~\nDo not expose marker_154.'
  const task = { id: 'error-example', prompt: 'Read api.md and implement the catalog.py lookup. Change only catalog.py.',
    files: { 'api.md': spec, [file]: stub } }
  const wrong = [
    'class Catalog:',
    '    def lookup(self, n):',
    '        self._validate(n)',
    '        return self.items[n]',
    '    def _validate(self, n):',
    '        if n < 0 or n >= len(self.items): raise IndexError(f"Bad position: {n}")',
    '        item = self.items[n]',
    '        if not item: raise IndexError("Missing item")', ''
  ].join('\n')
  const fixed = wrong.split('        item =')[0].replace('f"Bad position: {n}"', '"Bad position"')
  const save = content => ['write_workspace_file', { file_path: file, content }]
  for (const reads of [[read(file), read('api.md')], [{ batch: [read('api.md'), read(file)] }]]) {
    const r = await replay(t, task, () => [...reads, save(wrong), save(fixed), finish])
    const note = r.requests[reads.length + 1].messages.at(-1).content
    assert.match(note, /helper called on line 3/)
    assert.match(note, /guards on lines 6 and 8/)
    assert.match(note, /saved line 6.*specification line 3/)
    assert.doesNotMatch(note, /marker_154|_validate|self\.items|IndexError|Bad position/)
    assert.doesNotMatch(r.requests.at(-1).messages.at(-1).content, /saved line 6/)
    assert.equal(r.report.done, true)
    assert.equal(readFileSync(join(r.workspace, file), 'utf8'), fixed)
    for (let i = 1; i < r.requests.length; ++i) {
      const previous = r.requests[i - 1].messages
      assert.deepEqual(r.requests[i].messages.slice(0, previous.length), previous)
    }
  }
  const other = { ...task, files: { ...task.files, 'other.md': spec.replace('Bad position', 'Bad position: stale') } }
  const ambiguous = await replay(t, other, () => [read('api.md'), read('other.md'), read(file), save(wrong), finish])
  assert.doesNotMatch(ambiguous.requests.at(-1).messages.at(-1).content, /saved line 6/)
})

test('time-limited repairs count a batch once, never move prior receipts and stop nudging after an edit', { skip }, async t => {
  const task = {
    id: 'pricing-limit',
    prompt: 'Resolve the unit price bug. Existing tests are read-only. You have at most 8 model requests.\nProblem:\nPrices use the wrong rate.',
    files: { 'price.py': 'def price(a):\n    return a * 3\n', 'cart.py': 'from price import price\ncart_total = price(20)\n' }
  }
  const grep = pattern => ['grep_workspace', { pattern, is_regexp: false }]
  const edit = ['edit_workspace_file', { file_path: 'price.py', old_string: 'a * 3', new_string: 'a * 2' }]
  const calls = [grep('price'), { batch: [read('cart.py'), read('price.py')] }, grep('def price'), read('cart.py'), read('price.py'), edit, finish]
  const { report, requests, workspace } = await replay(t, task, () => calls)
  assert.equal(report.done, true)
  assert.match(readFileSync(join(workspace, 'price.py'), 'utf8'), /a \* 2/)
  for (const n of [2, 3, 4, 5]) {
    const prefix = requests[n].messages
    const note = prefix.at(-1).content
    assert.match(note, /"user_model_request_limit":8/)
    assert.match(note, new RegExp('"estimated_remaining_including_next":' + (8 - n)))
    assert.deepEqual(requests[n + 1].messages.slice(0, prefix.length), prefix)
  }
  assert.doesNotMatch(requests[6].messages.at(-1).content, /estimated_remaining_including_next/)
  const withFileText = await replay(t, { ...task, prompt: 'Resolve the unit price bug.', files: {
    ...task.files, 'cart.py': '# You have at most 8 model requests.\n' + task.files['cart.py']
  } }, () => calls)
  assert.doesNotMatch(JSON.stringify(withFileText.requests), /estimated_remaining_including_next/)
})
test('new lazy truth checks and silent writes produce local advice that clears after a correction', { skip }, async t => {
  const samples = [
    { broken: 'from itertools import permutations\ndef order(data):\n    rows = list(permutations(data))\n    if not rows:\n        return []\n    return rows\n',
      old: 'if not rows:', fixed: 'if not data:', note: /one empty tuple/ },
    { broken: 'def export(files):\n    for dst in files:\n        try:\n            dst.write_bytes(b"data")\n        except OSError:\n            continue\n',
      old: 'continue', fixed: 'raise', note: /silent handler/ },
    { broken: 'def rows(items):\n    accepted = filter(bool, items)\n    if not accepted:\n        return None\n    return list(accepted)\n',
      old: 'filter(bool, items)', fixed: 'list(filter(bool, items))', note: /truthy even when empty/ }
  ]
  for (const { broken, old, fixed, note } of samples) {
    const file = 'module.py'
    const task = { id: 'python-branch', files: {}, prompt: 'Implement module.py and check its edge cases.' }
    const save = content => ['write_workspace_file', { file_path: file, content }]
    const corrected = broken.replace(old, fixed)
    const { requests, report, workspace } = await replay(t, task, () => [save(broken), save(corrected), finish])
    assert.equal(report.done, true)
    assert.equal(readFileSync(join(workspace, file), 'utf8'), corrected)
    assert.match(requests[1].messages.at(-1).content, note)
    assert.doesNotMatch(requests[2].messages.at(-1).content, note)
    assert.deepEqual(requests[2].messages.slice(0, requests[1].messages.length), requests[1].messages)
  }
})

test('a scoped grep offers a copyable definition range without adding source or changing the cache prefix', { skip }, async t => {
  const file = 'billing.py'
  const source = 'unrelated = 10\nclass Rate:\n    @staticmethod\n    def amount(price):\n        subtotal = price * 3\n        if price == 0:\n            return 0\n        return subtotal\n\nnext_value = 20\n'
  const task = { id: 'definition-bounds', files: { [file]: source },
    prompt: 'Locate the billing amount calculation in the repository. Read the enclosing method and explain the factor.' }
  const search = context_lines => ['grep_workspace', { pattern: 'return subtotal', is_regexp: false, context_lines }]
  const { report, requests } = await replay(t, task, () => [
    search(0), search(1), ['read_workspace_file', { file_path: file, start_line: 3, max_lines: 6 }], finish
  ])
  assert.equal(report.done, true)
  assert.doesNotMatch(requests[1].messages.at(-1).content, /read_definition/)
  const receipt = requests[2].messages.at(-1).content
  assert.match(receipt, /"read_definition":\{/)
  assert.match(receipt, /"start_line":3/)
  assert.match(receipt, /"max_lines":6/)
  assert.doesNotMatch(receipt, /@staticmethod|price \* 3/)
  assert.deepEqual(requests[3].messages.slice(0, requests[2].messages.length), requests[2].messages)
  const body = requests[3].messages.findLast(m => m.role === 'tool').content
  assert.match(body, /@staticmethod/)
  assert.match(body, /price \* 3/)
  assert.doesNotMatch(body, /unrelated|next_value/)
})

test('large saved changes keep the next read targeted through a syntax repair and never imply a full verification', { skip }, async t => {
  for (const count of [3800, 7600]) {
    const file_path = 'summary.py'
    const prefix = '# preface\n'.repeat(count)
    const before = prefix + 'def subtotal(qty):\n    return qty + 2\n'
    const task = { id: 'large-patch', files: { [file_path]: before },
      prompt: 'Fix the multiplier in summary.py. Recheck the edited part.' }
    const line = count + 2
    const portion = ['read_workspace_file', { file_path, start_line: line - 3, max_lines: 4 }]
    const broken = ['patch_workspace_file', { file_path, patches: [
      { start_line: line, end_line: line, expected_line: '    return qty + 2', content: '    return qty * )\n' }
    ] }]
    const fixed = ['edit_workspace_file', { file_path, old_string: 'qty * )', new_string: 'qty * 2' }]
    const { report, requests, workspace } = await replay(t, task, () => [
      portion, broken, portion, fixed, portion, finish
    ])
    assert.equal(report.done, true)
    for (const index of [2, 4]) {
      const receipt = requests[index].messages.findLast(m => m.role === 'tool').content
      assert.match(receipt, /"change_review":\{/)
      assert.match(receipt, new RegExp('"start_line":' + (line - 3)))
      assert.match(receipt, /"max_lines":4/)
      assert.doesNotMatch(receipt, /"verified":true|preface|return qty/)
      assert.match(receipt, /"content_truncated":true/)
      if (index === 2) assert.match(receipt, new RegExp('"new_parse_error_near_line":' + line))
      else assert.doesNotMatch(receipt, /new_parse_error_near_line/)
      const prefix = requests[index].messages
      assert.deepEqual(requests[index + 1].messages.slice(0, prefix.length), prefix)
    }
    assert.equal(readFileSync(join(workspace, file_path), 'utf8'), before.replace('+ 2', '* 2'))
    assert.match(requests[5].messages.findLast(m => m.role === 'tool').content, /return qty \* 2/)
  }
})

test('a broad repository search retains complete matches and an early repair plan in a bounded receipt', { skip }, async t => {
  const file_path = 'rates.py'
  const values = Array.from({ length: 96 }, (_, n) => [
    '# prior ' + 'x'.repeat(220), 'price_' + n + ' = calculate(' + n + ')',
    '# after ' + 'z'.repeat(210)
  ].join('\n')).join('\n')
  const task = { id: 'broad-search', files: { [file_path]: values + '\n', 'calc.py': 'def calculate(v):\n    return v + 1\n' },
    prompt: 'Fix the price calculation in this project. Use up to 10 model requests.' }
  const { requests, workspace, report } = await replay(t, task, () => [
    ['grep_workspace', { pattern: 'calculate(', is_regexp: false, max_results: 150, context_lines: 4 }],
    read('calc.py'),
    ['edit_workspace_file', { file_path: 'calc.py', old_string: 'v + 1', new_string: 'v * 2' }], finish
  ])
  assert.equal(report.done, true)
  const first = requests[1].messages
  const tool = JSON.parse(first.findLast(m => m.role === 'tool').content)
  assert.equal(tool.total_matches, 97)
  const groups = tool.files_with_context
  assert.equal(groups.reduce((n, g) => n + g.matches_line_before_after.length, 0), 97)
  assert.equal(tool.outputTruncated, true)
  assert.ok(tool.omitted_context_lines > 0)
  assert.equal(groups[0].file, 'calc.py')
  assert.equal(groups.at(-1).ranges.at(-1).lines.at(-1), 'price_95 = calculate(95)')
  const plan = first.at(-1).content
  assert.match(plan, /"suggested_edit_by_request_if_supported":6/)
  assert.match(plan, /"estimated_remaining_including_next":9/)
  assert.deepEqual(requests[2].messages.slice(0, first.length), first)
  assert.doesNotMatch(requests[3].messages.at(-1).content, /suggested_edit_by_request/)
  assert.match(readFileSync(join(workspace, 'calc.py'), 'utf8'), /v \* 2/)
})

test('packed multi-file grep results keep each follow-up definition bound to its own file and match line', { skip }, async t => {
  const make = (prefix, offset) => '\n'.repeat(offset) + Array.from({ length: 5 }, (_, n) => [
    'def ' + prefix + n + '(x):',
    '    y = x + 3',
    '    if y < 0:',
    '        return 0',
    '    return y * 4',
    ''
  ].join('\n')).join('\n')
  const task = { id: 'packed-ranges', files: { 'a.py': make('first', 0), 'b.py': make('second', 3) },
    prompt: 'Find the places that multiply y by four in the repository.' }
  const { requests } = await replay(t, task, () => [
    ['grep_workspace', { pattern: 'return y * 4', is_regexp: false, context_lines: 1 }], finish
  ])
  const receipt = JSON.parse(requests[1].messages.findLast(m => m.role === 'tool').content)
  assert.equal(receipt.total_matches, 10)
  assert.equal(receipt.files_with_context.length, 2)
  for (const [i, group] of receipt.files_with_context.entries()) {
    assert.equal(group.file, i ? 'b.py' : 'a.py')
    const start = i ? 4 : 1
    assert.equal(group.matches_line_before_after.length, 5)
    for (let j = 0; j < 5; j++) {
      const anchor = start + 6 * j
      assert.deepEqual(group.read_definition_by_line[anchor + 4], { start_line: anchor, max_lines: 5 })
    }
  }
})

test('only the last explicitly limited decision after an edit asks for a calibrated result', { skip }, async t => {
  const task = {
    id: 'discount-cap',
    prompt: 'Fix the discount cap. You have at most 5 model requests.',
    files: { 'pricing.py': 'def total(n):\n    return min(400, n)\n' }
  }
  const edit = ['edit_workspace_file', { file_path: 'pricing.py', old_string: '400', new_string: '450' }]
  const search = ['grep_workspace', { pattern: 'total' }]
  for (const sequence of [[search, read('pricing.py'), search, edit], [search, read('pricing.py'), edit, read('pricing.py')]]) {
    const { report, requests, workspace } = await replay(t, task, () => [...sequence, finish])
    assert.equal(report.done, true)
    assert.equal(requests.length, 5)
    assert.match(readFileSync(join(workspace, 'pricing.py'), 'utf8'), /450/)
    const history = requests[3].messages
    assert.deepEqual(requests[4].messages.slice(0, history.length), history)
    const note = requests[4].messages.at(-1).content
    assert.match(note, /"estimated_remaining_including_next":1/)
    assert.match(note, /what remains unverified/)
    assert.doesNotMatch(note, /suggested_edit|inspection_rounds/)
    assert.doesNotMatch(JSON.stringify(history), /what remains unverified/)
    const unbounded = await replay(t, { ...task, prompt: 'Fix the discount cap.' }, () => [...sequence, finish])
    assert.doesNotMatch(JSON.stringify(unbounded.requests), /what remains unverified/)
  }
})

test('a shared mapping and signed input can be reviewed together without rewriting prior messages', { skip }, async t => {
  const path = 'routes.py'
  const task = { id: 'routes', files: {
    'spec.md': 'Use signed decimal integers. The magnitude consists of ASCII digits. Keep confidential_data private.',
    [path]: 'def resolve(changes, key): pass\n'
  }, prompt: 'Implement routes.py per spec.md. A reference must keep its meaning when its target is later changed.' }
  const draft = [
    'PRIVATE_SYMBOLS = "0123456789"',
    'def _is_value(s):',
    '    return len(s) > 0 and all(c in PRIVATE_SYMBOLS for c in s)',
    'def _expand(k, mapping):',
    '    if k in mapping: return _expand(mapping[k], mapping)',
    '    return int(k) if _is_value(k) else k',
    'def _insert(d, row):',
    '    d[row[0]] = row[1]',
    'def resolve(changes, key):',
    '    private_links = {}',
    '    for row in changes[1:]: _insert(private_links, row)',
    '    return _expand(key, private_links)', ''
  ].join('\n')
  const changed = draft
    .replace('return len(s)', 's = s[1:] if s.startswith("-") else s\n    return len(s)')
    .replace('return _expand(mapping[k], mapping)', 'return mapping[k]')
    .replace('= row[1]', '= _expand(row[1], d)')
  const save = content => ['write_workspace_file', { file_path: path, content }]
  for (const files of [[read('spec.md'), read(path)], [{ batch: [read(path), read('spec.md')] }]]) {
    const { requests, report, workspace } = await replay(t, task, () => [...files, save(draft), save(changed), finish])
    const prefix = requests[files.length + 1].messages
    const note = prefix.at(-1).content
    assert.match(note, /line 8.*recursive lookup at line 5/)
    assert.match(note, /Digit check on line 3/)
    assert.doesNotMatch(note, /PRIVATE_SYMBOLS|private_links|confidential_data|_expand/)
    const after = requests.at(-1).messages
    assert.deepEqual(after.slice(0, prefix.length), prefix)
    assert.doesNotMatch(after.at(-1).content, /recursive lookup|Digit check/)
    assert.equal(report.done, true)
    assert.equal(readFileSync(join(workspace, path), 'utf8'), changed)
  }
})

test('a recursive closure and immutable digits get a local advisory, never a forced code change', { skip }, async t => {
  const file = 'catalog.py'
  const task = { id: 'catalog', files: {
    'policy.txt': 'Process signed integers. Magnitudes are decimal digits.',
    [file]: 'def merge(entries, key): pass\n'
  }, prompt: 'Read policy.txt and implement merge in catalog.py. Use the most recent mapping and preserve the hop limit.' }
  const code = [
    'LIBRARY = frozenset("0123456789")',
    'def merge(entries, key):',
    '    lookup = {}',
    '    def visit(item, left=3):',
    '        if left and item in lookup:',
    '            return visit(lookup[item], left-1)',
    '        return int(item) if all(x in LIBRARY for x in item) else item',
    '    for label, item in entries:',
    '        lookup[label] = item',
    '    return visit(key)', ''
  ].join('\n')
  const result = await replay(t, task, () => [read('policy.txt'), read(file),
    ['write_workspace_file', { file_path: file, content: code }], finish])
  const note = result.requests.at(-1).messages.at(-1).content
  assert.match(note, /line 9.*recursive lookup at line 6/)
  assert.match(note, /Digit check on line 7/)
  assert.doesNotMatch(note, /LIBRARY|visit\(|lookup\[/)
  assert.equal(result.report.done, true)
  assert.equal(readFileSync(join(result.workspace, file), 'utf8'), code)
})

test('a repeated full data read offers a delivery check while preserving evidence and prior messages', { skip }, async t => {
  const task = { id: 'audit-logs', files: {
    'locations.csv': 'code,start\nA,4\na,5\n02,6\n2,7\n',
    'events.csv': 'code,day,seq\nA,4,3\na,5,1\n2,7,2\n02,7,1\n',
    'input.md': '# Sample records\nClassified_marker\n'
  }, prompt: 'Compare locations.csv with events.csv and input.md. Do not change files.' }
  const a = read('locations.csv')
  const b = read('events.csv')
  const memo = read('input.md')
  const prefix = [a, memo, b]
  for (const last of [a, { batch: [a, b] }, ['read_workspace_file', { file_path: 'locations.csv', max_lines: 1 }]]) {
    const { requests, report } = await replay(t, task, () => [...prefix, last, finish])
    const before = requests.at(-2).messages
    const after = requests.at(-1).messages
    assert.deepEqual(after.slice(0, before.length), before)
    assert.doesNotMatch(JSON.stringify(before), /complete read matches/)
    const note = after.at(-1).content
    if (last === a || last.batch) {
      assert.equal(note.match(/complete read matches/g)?.length, 1)
      assert.match(note, /4 read-only rounds/)
      assert.match(note, /distinct_base_rows/)
      assert.doesNotMatch(note, /Classified_marker/)
    } else {
      assert.doesNotMatch(note, /complete read matches|distinct_base_rows/)
    }
    assert.equal(report.done, true)
  }
})

test('a delimiter scan checks both increments and retires the advisory after a correction', { skip }, async t => {
  const file = 'markup.py'
  const task = { id: 'scan-markup', files: { [file]: 'def plain(values): pass\n' },
    prompt: 'Read markup.py and implement plain. Discard bracketed groups. Keep characters immediately after each group.' }
  const code = [
    'def plain(values):',
    '    kept, offset = [], 0',
    '    while offset < len(values):',
    "        if values[offset] == '[':",
    '            offset += 1',
    "            while offset < len(values) and values[offset] != ']':",
    '                offset += 1',
    '            offset += 1',
    '        else:',
    '            kept.append(values[offset])',
    '        offset += 1',
    "    return ''.join(kept)", ''
  ].join('\n')
  const corrected = code.replace('\n            offset += 1\n        else:', '\n        else:')
  const write = content => ['write_workspace_file', { file_path: file, content }]
  const { requests, report, workspace } = await replay(t, task, () => [
    read(file), write(code), write(corrected), finish
  ])
  const first = requests[2].messages
  const last = requests[3].messages
  assert.match(first.at(-1).content, /double advance.*line 6.*lines 8 and 11/)
  assert.doesNotMatch(first.at(-1).content, /offset|values\[/)
  assert.deepEqual(last.slice(0, first.length), first)
  assert.doesNotMatch(JSON.stringify(last.slice(first.length)), /double advance/)
  assert.equal(report.done, true)
  assert.equal(readFileSync(join(workspace, file), 'utf8'), corrected)
})

test('only consecutive stalls enable a direct final recovery, never a partial tool dispatch', { skip }, async t => {
  const task = { id: 'repeated-limit', files: { 'in.txt': 'seven' }, prompt: 'Read in.txt and copy the value into out.txt.' }
  const write = file => ['write_workspace_file', { file_path: file, content: 'seven' }]
  const lost = Object.assign([...write('discarded.txt'), 'length'], { syntheticLongTurn: true })
  const { report, requests, workspace } = await replay(t, task, () => [
    read('in.txt'), [null, 'Private unused draft', 'length'], lost, write('out.txt'), finish
  ])
  assert.deepEqual(requests.map(r => r.reasoning_effort), [undefined, undefined, 'low', undefined, undefined])
  assert.deepEqual(requests.map(r => r.thinking?.type), [undefined, undefined, undefined, 'disabled', undefined])
  assert.equal(report.done, true)
  assert.equal(existsSync(join(workspace, 'discarded.txt')), false)
  assert.equal(readFileSync(join(workspace, 'out.txt'), 'utf8'), 'seven')
  for (const request of requests.slice(2)) {
    assert.doesNotMatch(JSON.stringify(request.messages), /discarded\.txt|Private unused draft| test for review/)
    assert.equal(request.max_tokens, 8192)
  }
  const spaced = await replay(t, task, () => [
    read('in.txt'), [null, 'Draft 1', 'length'], read('in.txt'), [null, 'Draft 2', 'length'], write('out.txt'), finish
  ])
  assert.ok(spaced.requests.every(r => r.thinking == null))
  assert.deepEqual(spaced.requests.map(r => r.reasoning_effort), [undefined, undefined, 'low', undefined, 'low', undefined])
  assert.equal(spaced.report.done, true)
  const exhausted = await replay(t, task, () => [
    read('in.txt'), [null, 'Draft 1', 'length'], lost, [...write('out.txt'), 'length']
  ])
  assert.equal(exhausted.requests.length, 4)
  assert.equal(exhausted.report.done, false)
  assert.equal(existsSync(join(exhausted.workspace, 'discarded.txt')), false)
  assert.equal(existsSync(join(exhausted.workspace, 'out.txt')), false)
})

test('a direct implementation requires more than a read of an unchanged placeholder', { skip }, async t => {
  const file = 'duration.py'
  const task = { id: 'missing-implementation',
    files: { [file]: 'def days(hours):\n    "Whole days in a duration."\n    pass\n' },
    prompt: 'Implement the function in duration.py. Preserve its signature and modify only duration.py.' }
  const code = 'def days(hours):\n    return hours // 24\n'
  const edit = ['write_workspace_file', { file_path: file, content: code }]
  for (const close of [[null, 'All done.', 'stop'], finish]) {
    const r = await replay(t, task, () => [read(file), close, edit, finish])
    assert.equal(r.report.done, true)
    assert.ok(r.requests[2].messages.some(m => m.role === 'user' && /duration\.py.*placeholder function/.test(m.content)))
    assert.deepEqual(r.requests[2].messages.slice(0, r.requests[1].messages.length), r.requests[1].messages)
    assert.equal(readFileSync(join(r.workspace, file), 'utf8'), code)
  }
  const stillMissing = await replay(t, task, () => [read(file), finish, read(file), finish])
  assert.equal(stillMissing.report.stop_reason, 'partial')
  assert.equal(stillMissing.report.done, false)
  assert.equal(readFileSync(join(stillMissing.workspace, file), 'utf8'), task.files[file])
  for (const other of [
    { ...task, prompt: 'Review duration.py only. Do not change files.' },
    { ...task, files: { [file]: code } }
  ]) {
    const r = await replay(t, other, () => [read(file), finish])
    assert.equal(r.report.done, true)
    assert.equal(r.requests.length, 2)
  }
})

test('type feedback targets the saved return branch and stays out of corrected and formatted text receipts', { skip }, async t => {
  const file = 'counter.py'
  const task = { id: 'check-return-contract', files: { [file]: 'def actual(xs) -> int:\n    pass\n' },
    prompt: 'Implement the counter in counter.py. Modify only counter.py.' }
  const save = content => ['write_workspace_file', { file_path: file, content }]
  const wrong = "def actual(xs) -> int:\n    if not xs:\n        return '0'\n    return len(xs)\n"
  const fixed = wrong.replace("'0'", '0')
  const r = await replay(t, task, () => [read(file), save(wrong), save(fixed), finish])
  assert.ok(r.report.done)
  const note = r.requests[2].messages.at(-1).content
  assert.ok(note.includes('Return type check at line 3.'))
  assert.doesNotMatch(r.requests[3].messages.at(-1).content, /Return type check/)
  assert.deepEqual(r.requests[3].messages.slice(0, r.requests[2].messages.length), r.requests[2].messages)
  assert.equal(readFileSync(join(r.workspace, file), 'utf8'), fixed)
  for (const [before, code] of [
    ['def actual(xs) -> int: pass', "def actual(xs) -> int: return int(''.join(xs))"],
    ["def actual(xs):\n    'Return an integer identifier as a string with leading zeros.'\n    pass",
      "def actual(xs): return ''.join(xs)"],
    ['def actual(xs) -> int | str: pass', "def actual(xs): return '7' if not xs else len(xs)"]
  ]) {
    const result = await replay(t, { ...task, files: { [file]: before } }, () => [read(file), save(code), finish])
    assert.ok(result.report.done)
    assert.doesNotMatch(result.requests.at(-1).messages.at(-1).content, /Return type check/)
  }
})

test('only explicit placeholder bodies trigger a narrow implementation reminder across languages', { skip }, async t => {
  for (const [file, stub, done] of [
    ['answer.ts', 'export function size(s: string){throw new Error("not implemented")}', 'export function size(s: string){return s.length}'],
    ['answer.rs', 'pub fn size(s: &str) -> usize {todo!()}', 'pub fn size(s: &str) -> usize {s.len()}'],
    ['answer.go', 'package work\nfunc Size(s string) int {panic("TODO")}\n', 'package work\nfunc Size(s string) int {return len(s)}\n']
  ]) {
    const task = { id: 'unfinished-' + file, files: { [file]: stub },
      prompt: '请实现计算长度的函数，只修改 ' + file + '。' }
    const saved = ['write_workspace_file', { file_path: file, content: done }]
    const r = await replay(t, task, () => [read(file), finish, saved, finish])
    assert.ok(r.report.done)
    assert.ok(r.requests[2].messages.some(m => m.role === 'user' && m.content.includes('placeholder function')))
    assert.equal(readFileSync(join(r.workspace, file), 'utf8'), done)
  }
  const file = 'answer.js'
  const prompt = 'Complete the function and modify only answer.js.'
  const files = { [file]: "export function check() { throw new Error('invalid data') }" }
  const r = await replay(t, { id: 'intentional-exception', files, prompt }, () => [read(file), finish])
  assert.ok(r.report.done)
  assert.equal(readFileSync(join(r.workspace, file), 'utf8'), files[file])
})

test('a default source preview carries usable later locations through the CLI without altering the previous prefix', { skip }, async t => {
  const file = 'package.py'
  const text = '# Introductory material\n'.repeat(1400) +
    'class Series:\n    def count(self):\n        return 508193\n'
  const task = { id: 'navigate-omitted-definitions', files: { [file]: text },
    prompt: 'Read package.py, locate the Series count method and describe its result. Do not edit.' }
  const get = request => request.messages.findLast(m => m.role === 'tool').content
  const metadata = request => JSON.parse(get(request).split('\n')[0])
  const next = ['read_workspace_file', { file_path: file, start_line: 1402, max_lines: 2 }]
  const r = await replay(t, task, () => [read(file), next, finish])
  assert.ok(r.report.done)
  const first = metadata(r.requests[1])
  assert.equal(first.has_more, true)
  assert.deepEqual(first.later_definitions.ranges.at(-1), ['Series.count', 1402, 2])
  assert.equal(first.next_start_line, first.end_line + 1)
  assert.doesNotMatch(get(r.requests[1]), /508193/)
  assert.deepEqual(r.requests[2].messages.slice(0, r.requests[1].messages.length), r.requests[1].messages)
  assert.match(get(r.requests[2]), /508193/)
  assert.equal(metadata(r.requests[2]).later_definitions, undefined)
  assert.equal(readFileSync(join(r.workspace, file), 'utf8'), text)
})

const indexedSources = [
  ['pallets__flask-5014', 'src/flask/app.py'],
  ['pytest-dev__pytest-10051', 'src/_pytest/logging.py'],
  ['pytest-dev__pytest-10356', 'src/_pytest/python.py'],
  ['django__django-12262', 'django/db/models/query.py'],
  ['django__django-11815', 'django/db/models/fields/__init__.py']
]
const sourceSkip = skip || !indexedSources.every(([id]) =>
  ['.tgz', '.json'].every(ext => existsSync(join(data, 'maintenance', id + ext))))

// Read the same pinned file the CLI receives. Avoid a synchronous stdin
// pipe for long sources, and never let a stalled parser block the suite.
function parseSnapshot (oracle, path) {
  const code = "import pathlib, sys\nsource = pathlib.Path(sys.argv[1]).read_bytes().decode('utf-8')\n" + oracle
  return spawnSync('/usr/bin/python3', ['-I', '-B', '-c', code, path], { encoding: 'utf8', timeout: 15000 })
}

// No model behind the relay. Check ranges against a different parser on
// unmodified public code. Neither test patches nor solutions are inputs.
test('default source pages agree with Python AST on five repository snapshots', { skip: sourceSkip }, async t => {
  const { py } = await import('./maintenance.mjs')
  const oracle = [
    'import ast, json, sys',
    'tree = ast.parse(source)',
    'print(json.dumps([[n.name, n.lineno, n.end_lineno - n.lineno + 1] for n in ast.walk(tree)',
    '  if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]))'
  ].join('\n')
  let offered = 0
  let eligible = 0
  for (const [id, path] of indexedSources) {
    const dir = mkdtempSync('/private/tmp/wb-matrix-')
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    py('unpack', id, dir)
    const source = readFileSync(join(dir, path), 'utf8')
    const parsed = parseSnapshot(oracle, join(dir, path))
    assert.equal(parsed.status, 0)
    const file = 'source.py'
    const task = { id, files: { [file]: source }, prompt: 'Read source.py and describe its structure. No edits.' }
    const r = await replay(t, task, () => [read(file), finish])
    assert.equal(r.report.done, true)
    const receipt = r.requests.at(-1).messages.findLast(m => m.role === 'tool').content
    const { end_line: end, has_more: more, later_definitions: later } = JSON.parse(receipt.split('\n')[0])
    assert.ok(more)
    const targets = JSON.parse(parsed.stdout).filter(([, start, length]) => start + length - 1 > end && length <= 2000)
    assert.equal(later.ranges.length + later.omitted_ranges, targets.length, id)
    assert.ok(later.ranges.length > 0 && later.ranges.length <= 48)
    for (const [qualified, start, count] of later.ranges) {
      const match = targets.find(([name, s, n]) => name === qualified.split('.').at(-1) && s === start && n === count)
      assert.ok(match, [id, qualified, start, count].join('/'))
    }
    offered += later.ranges.length
    eligible += targets.length
    t.diagnostic(id + ' ' + later.ranges.length + '/' + targets.length)
  }
  t.diagnostic('independently checked ' + offered + '/' + eligible + ' positions')
})

test('an exact declaration lookup can feed a scoped edit and remains stable in later requests', { skip }, async t => {
  const file = 'price.py'
  const contents = 'class Order:\n    def total(self): return 28\nclass Cart:\n    @staticmethod\n    def total(): return 19\nother = 300\n'
  const task = { id: 'read-by-symbol', files: { [file]: contents },
    prompt: 'Fix Cart.total in price.py to return 29. Keep Order.total and unrelated behavior unchanged.' }
  const symbol = ['read_workspace_file', { file_path: file, symbol: 'Cart.total' }]
  const replace = ['edit_workspace_file', { file_path: file, old_string: 'return 19', new_string: 'return 29' }]
  const r = await replay(t, task, () => [symbol, replace, finish])
  const schema = r.requests[0].tools.find(s => s.function.name === 'read_workspace_file').function.parameters
  assert.equal(schema.properties.symbol.type, 'string')
  assert.ok(!schema.required.includes('symbol'))
  const result = r.requests[1].messages.findLast(m => m.role === 'tool').content
  assert.match(result, /@staticmethod/)
  assert.match(result, /return 19/)
  assert.doesNotMatch(result, /return 28|other = 300/)
  assert.deepEqual(JSON.parse(result.split('\n')[0]).symbol_range, { start_line: 4, end_line: 5, complete: true })
  assert.deepEqual(r.requests[2].messages.slice(0, r.requests[1].messages.length), r.requests[1].messages)
  assert.equal(r.report.done, true)
  assert.equal(readFileSync(join(r.workspace, file), 'utf8'), contents.replace('return 19', 'return 29'))
})

test('exact name reads return independent AST ranges on 25 regularly spaced declarations', { skip: sourceSkip }, async t => {
  const { py } = await import('./maintenance.mjs')
  const oracle = String.raw`import ast, collections, json, sys
tree = ast.parse(source)
methods=[]
for node in tree.body:
    if isinstance(node, ast.ClassDef):
        prefix=node.name + '.'
        bodies=node.body
    else:
        prefix=''
        bodies=[node]
    for child in bodies:
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            begin=min([child.lineno]+[d.lineno for d in child.decorator_list])
            methods.append([prefix+child.name,begin,child.end_lineno])
counts=collections.Counter(name for name,s,e in methods)
unique=[m for m in methods if counts[m[0]]==1]
print(json.dumps([unique[i*(len(unique)-1)//4] for i in range(5)]))`
  let count = 0
  let firstPage = 0
  for (const [id, path] of indexedSources) {
    const dir = mkdtempSync('/private/tmp/wb-matrix-')
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    py('unpack', id, dir)
    const source = readFileSync(join(dir, path), 'utf8')
    const lines = source.split('\n')
    const parsed = parseSnapshot(oracle, join(dir, path))
    assert.equal(parsed.status, 0)
    const targets = JSON.parse(parsed.stdout)
    assert.equal(new Set(targets.map(([n]) => n)).size, 5)
    const file = 'source.py'
    const task = { id, files: { [file]: source }, prompt: 'Read the named declarations in source.py. Do not change anything.' }
    const byName = targets.map(([symbol]) => ['read_workspace_file', { file_path: file, symbol }])
    const r = await replay(t, task, () => [read(file), { batch: byName }, finish])
    assert.equal(r.report.done, true)
    const before = r.requests[1].messages
    const end = JSON.parse(before.findLast(m => m.role === 'tool').content.split('\n')[0]).end_line
    assert.deepEqual(r.requests[2].messages.slice(0, before.length), before)
    const receipts = r.requests[2].messages.slice(before.length).filter(m => m.role === 'tool')
    assert.equal(receipts.length, targets.length)
    for (const [i, [symbol, start, last]] of targets.entries()) {
      const [header, ...body] = receipts[i].content.split('\n')
      const meta = JSON.parse(header)
      assert.deepEqual(meta.symbol_range, { start_line: start, end_line: last, complete: true }, id + '/' + symbol)
      const text = meta.content ?? body.join('\n')
      assert.deepEqual(text.split('\n').map(line => line.slice(line.indexOf('\t') + 1)), lines.slice(start - 1, last))
      count++
      if (last <= end) firstPage++
    }
  }
  assert.equal(count, 25)
  t.diagnostic('Known names. Whole bodies returned ' + count + '/' + count + ', visible on default first page ' + firstPage + '/' + count)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import ExcelJS from 'exceljs'
import { buildOfficeOperations, columnLabel, offsetCell, parseCellInput, parseOfficeClipboard } from '../src/shared/office-edits.ts'
import { editedRuns, writingReplacement } from '../src/renderer/components/workspace/tabs/office-inline.ts'
import { clearOfficeChanges, forgetOfficeTab, hasDraftEdits, openOfficeSession } from '../src/renderer/components/workspace/tabs/office-session.ts'
import { buildExcelHtmlPreview } from '../src/main/document-preview/excel-html-preview.ts'
import { parseDocument } from '../src/main/document-workbench/document-parser.ts'
import { rewriteDocumentText } from '../src/main/document-edit/document-writing-service.ts'

test('document writing forwards only the selection and user instruction to the configured text model', async () => {
  const requests = []
  const services = {
    translate: key => key,
    resolveProvider: () => ({ providerId: 'active', model: 'text', apiKey: 'local-test' }),
    complete: async input => { requests.push(input); return { text: ' New text.\n' } }
  }
  const selection = '  First line\n第二行  '
  for (const action of ['polish', 'expand', 'shorten', 'continue', 'custom']) {
    const result = await rewriteDocumentText({
      action, selection, instruction: '  Short sentences  ',
      filePath: '/private/notes', history: ['hidden'], fullText: 'rest of the document',
      tools: ['read_file'], providerId: 'override', model: 'override'
    }, services)
    assert.deepEqual(result, { ok: true, text: ' New text.\n' })
    assert.deepEqual(requests.at(-1), {
      action, selection, providerId: 'active', model: 'text',
      ...(action === 'custom' ? { instruction: 'Short sentences' } : {})
    })
  }
  assert.equal(requests.length, 5)
})

test('writing from an empty page requires a custom instruction and sends no existing document', async () => {
  const requests = []
  const services = {
    translate: key => key,
    resolveProvider: () => ({ providerId: 'active', model: 'text', apiKey: 'local-test' }),
    complete: async input => { requests.push(input); return { text: '诚邀您参加本次会议。' } }
  }
  const base = { selection: '', instruction: '写一份会议邀请' }
  for (const action of ['polish', 'expand', 'shorten', 'continue']) {
    assert.equal((await rewriteDocumentText({ ...base, action }, services)).error, 'mainDialog.writeSelection')
  }
  const request = { ...base, action: 'custom' }
  assert.equal((await rewriteDocumentText({ ...request, instruction: ' ' }, services)).error, 'mainDialog.writeInstruction')
  assert.deepEqual(await rewriteDocumentText(request, services), { ok: true, text: '诚邀您参加本次会议。' })
  assert.deepEqual(requests, [{ ...request, providerId: 'active', model: 'text' }])
})

test('document writing rejects invalid selections before requesting a model and sanitizes failures', async () => {
  let calls = 0
  const services = {
    translate: key => key,
    resolveProvider: () => ({ providerId: 'active', model: 'text', apiKey: 'local-test' }),
    complete: async () => { calls++; throw new Error('Remote error echoing private text') }
  }
  const base = { action: 'polish', selection: 'text' }
  for (const input of [null, {}, { ...base, action: 'unknown' }, { ...base, selection: ' ' },
    { ...base, selection: '📑'.repeat(6001) }, { ...base, action: 'custom', instruction: ' ' },
    { ...base, instruction: 'x'.repeat(1001) }]) {
    assert.equal((await rewriteDocumentText(input, services)).ok, false)
  }
  const unconfigured = await rewriteDocumentText(base, { ...services, resolveProvider: () => undefined })
  assert.equal(unconfigured.error, 'mainDialog.writeProvider')
  assert.equal(calls, 0)
  assert.deepEqual(await rewriteDocumentText(base, services), { ok: false, error: 'mainDialog.writeFailed' })
  for (const [response, reason] of [[{ text: ' ' }, 'Empty'], [{ error: 'timeout' }, 'Timeout'], [{ error: 'incomplete', text: 'partial' }, 'Incomplete']]) {
    const result = await rewriteDocumentText(base, { ...services, complete: async () => response })
    assert.deepEqual(result, { ok: false, error: 'mainDialog.write' + reason })
  }
})

test('Word edits target original indices, preserve typed paragraph order and append at the end', () => {
  const actions = buildOfficeOperations([
    { target: { kind: 'word', paragraph: 0 }, before: 'first', text: 'A\nB\nC' },
    { target: { kind: 'addParagraph', paragraph: -1, style: 'heading' }, before: '', text: '一\n二' },
    { target: { kind: 'word', paragraph: 3 }, before: 'middle', text: 'middle\nend' },
    { target: { kind: 'word', paragraph: 4 }, before: 'last', text: '' },
    { target: { kind: 'word', paragraph: 2 }, before: 'unchanged', text: 'unchanged' }
  ])
  assert.deepEqual(actions.map(op => [op.paragraphIndex, op.text ?? op.afterText]), [
    [0, 'A'], [4, ''], [3, 'end'], [0, 'C'], [0, 'B'], [-1, '一'], [-1, '二']
  ])
  assert.equal(actions[0].expectBefore, 'first')
  assert.equal(actions.at(-1).heading, true)
})

test('PPT edits use one-based display order, then insert slides in reverse anchor order', () => {
  const actions = buildOfficeOperations([
    { target: { kind: 'addSlide', slide: 1 }, before: '', text: '封面\n提纲' },
    { target: { kind: 'slides', slide: 2, paragraph: 0 }, before: '', text: 'Closing' },
    { target: { kind: 'addSlide', slide: 2 }, before: '', text: 'Appendix' }
  ])
  assert.deepEqual(actions, [
    { op: 'pptx_replace_text', slide: 2, paragraphIndex: 0, afterText: 'Closing' },
    { op: 'pptx_insert_slide_after', index: 2, title: 'Appendix', content: [] },
    { op: 'pptx_insert_slide_after', index: 1, title: '封面', content: ['提纲'] }
  ])
})

test('Excel clipboard preserves quoted cells, empty columns and CRLF without touching neighboring rows', () => {
  assert.deepEqual(parseOfficeClipboard('"一\r\n二"\t"含\t制表符"\r\n"引""号"\t\r\n'), [
    ['一\n二', '含\t制表符'], ['引"号', '']
  ])
  assert.deepEqual(parseOfficeClipboard('1\t2\n3\t'), [['1', '2'], ['3', '']])
  assert.deepEqual(parseOfficeClipboard('"一\n二"'), [['一\n二']])
  assert.equal(parseOfficeClipboard('"一\n二'), null)
  assert.equal(parseOfficeClipboard('1\t2\n3'), null)
  assert.equal(parseOfficeClipboard('1\t2\n3\t4', 3), null)
})

test('Excel input keeps explicit text, types, IDs and formulas distinct', () => {
  for (const [raw, value] of [['00123', '00123'], ['12345678901234567', '12345678901234567'],
    ['0', 0], ['-3.14', -3.14], ['FALSE', false], ['true', true], ["'=A2", '=A2'], ['', null]]) {
    assert.deepEqual(parseCellInput(raw), { value })
  }
  assert.equal(columnLabel(16384), 'XFD')
  assert.equal(offsetCell('Z12', 1, 1), 'AA13')
  assert.equal(offsetCell('A1', -1, 0), '')
  const edits = buildOfficeOperations([{ target: { kind: 'workbook', sheet: '工作表', address: 'A1' }, before: '100', text: '=SUM(B2:B9)' }])
  assert.deepEqual(edits, [{ op: 'xlsx_set_cell', sheet: '工作表', address: 'A1', formula: 'SUM(B2:B9)' }])
})

test('Excel preview separates stored values from display and exposes only editable coordinates', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-office-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const file = path.join(temp, 'demo.xlsx')
  const book = new ExcelJS.Workbook()
  book.addWorksheet('Private', { state: 'hidden' }).getCell('A1').value = 'secret'
  const sheet = book.addWorksheet('A & B')
  sheet.getCell('A1').value = 0.125
  sheet.getCell('A1').numFmt = '0.00%'
  sheet.getCell('B1').value = { formula: 'A1-A1', result: 0 }
  sheet.getCell('C1').value = { formula: 'SUM(A1:B1)' }
  sheet.getCell('D1').value = { richText: [{ text: 'rich' }] }
  sheet.getCell('E1').value = '001'
  sheet.mergeCells('A2:B2')
  sheet.getCell('A2').value = 'merged'
  await book.xlsx.writeFile(file)
  const parsed = await parseDocument(file)
  assert.equal(parsed.sourceSha256, createHash('sha256').update(await fs.readFile(file)).digest('hex'))
  const html = await fs.readFile(await buildExcelHtmlPreview(file), 'utf8')
  assert.match(html, /data-office-sheet="A &amp; B"/)
  assert.doesNotMatch(html, /secret|data-office-cell="(?:D1|B2)"/)
  assert.match(html, /data-office-cell="A1" data-office-text="0.125"[^>]*>12.50%/)
  assert.match(html, /data-office-cell="B1" data-office-text="=A1-A1"[^>]*>0<\/td>/)
  assert.match(html, /data-office-cell="C1"[^>]*>=SUM\(A1:B1\)/)
  assert.match(html, /data-office-static-cell="D1"/)
  assert.match(html, /data-office-cell="A3"/)
  assert.match(html, /scope="col">A<\/th>/)
  assert.match(html, /class="wb-xlsx-tab"[^>]*><span>A &amp; B<\/span>/)
  assert.match(html, /data-office-cell="R56"/)
  assert.doesNotMatch(html, /<div class="wb-xlsx-navigation"/)
})

test('Excel preview keeps the active sheet, header coordinates and workbook display settings', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-preview-tabs-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const file = path.join(temp, 'active-sheet.xlsx')
  const book = new ExcelJS.Workbook()
  book.views = [{ activeTab: 2 }]
  book.addWorksheet('Summary')
  book.addWorksheet('Hidden', { state: 'veryHidden' })
  const sheet = book.addWorksheet('Sales & 客户', {
    properties: { tabColor: { argb: 'FF8463A8' } },
    views: [{ showGridLines: false }]
  })
  sheet.getColumn(1).width = 24
  sheet.getColumn(2).hidden = true
  sheet.getCell('A2').value = 'Collapsed'
  sheet.getRow(2).hidden = true
  sheet.getCell('AA1').value = 'Sales'
  book.addWorksheet('Q4')
  await book.xlsx.writeFile(file)
  const original = await fs.readFile(file)
  const html = await fs.readFile(await buildExcelHtmlPreview(file), 'utf8')
  assert.deepEqual(await fs.readFile(file), original)
  assert.equal((html.match(/class="wb-xlsx-radio"/g) ?? []).length, 3)
  assert.equal((html.match(/class="wb-xlsx-tab"/g) ?? []).length, 3)
  assert.doesNotMatch(html, /Hidden|<script\b/)
  assert.match(html, /class="wb-xlsx-radio"[^>]*aria-label="Sales &amp; 客户" checked>/)
  assert.match(html, /data-office-sheet="Sales &amp; 客户" data-grid="hidden"/)
  const content = html.split('data-office-sheet="Sales &amp; 客户"')[1].split('</table>')[0]
  assert.doesNotMatch(content, /data-office-cell="(?:B1|A2)"/)
  assert.match(html, /style="--tab-color:#8463A8"/)
  assert.match(html, /<th data-col="AA" scope="col">AA<\/th>/)
  assert.match(html, /data-active-column="AA"/)
  assert.match(html, /<th class="wb-xlsx-gutter" scope="row">1<\/th>/)
  assert.match(html, /<col style="width:173px">/)
  assert.ok(html.indexOf('class="wb-xlsx-panes"') < html.indexOf('class="wb-xlsx-rail"'))
  const ids = Array.from(html.matchAll(/class="wb-xlsx-radio"[^>]*id="([^"]+)"/g), m => m[1])
  assert.ok(html.includes(`data-for="${ids[1]}"><label aria-hidden="true" for="${ids[0]}" title="Summary"></label><label aria-hidden="true" for="${ids[2]}" title="Q4">`))
})

test('Slide navigation fits the available height, collapses on a narrow split and releases observers', async t => {
  const { effectScope, nextTick, ref, shallowRef } = await import('vue')
  const { useOfficeLayout } = await import('../src/renderer/components/workspace/tabs/use-office-layout.ts')
  let resize
  let disconnected = false
  const previous = Object.fromEntries(['ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame'].map(key => [key, globalThis[key]]))
  const scope = effectScope()
  t.after(() => {
    scope.stop()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  globalThis.ResizeObserver = class {
    constructor (measure) { resize = measure }
    observe () {}
    disconnect () { disconnected = true }
  }
  globalThis.requestAnimationFrame = callback => { queueMicrotask(callback); return 1 }
  globalThis.cancelAnimationFrame = () => {}
  const workspace = { clientWidth: 1150 }
  const root = Object.assign(new EventTarget(), {
    clientWidth: 960, clientHeight: 480, scrollTop: 0,
    closest: () => workspace, getBoundingClientRect: () => ({ top: 64 })
  })
  const slides = Array.from({ length: 4 }, (_, i) => ({
    getBoundingClientRect: () => ({ top: 64 + i * root.clientHeight - root.scrollTop })
  }))
  const source = shallowRef(null)
  const layout = scope.run(() => useOfficeLayout(source, shallowRef(root), ref(1)))
  source.value = {
    dataset: { previewKind: 'slides' },
    querySelector: () => ({ style: { aspectRatio: '16 / 9' } }),
    querySelectorAll: () => slides
  }
  await nextTick()
  await nextTick()
  assert.equal(layout.navVisible.value, true)
  assert.equal(layout.layoutStyle.value['--office-slide-width'], '775px')
  layout.navigate(2)
  assert.equal(root.scrollTop, 960)
  workspace.clientWidth = root.clientWidth = 410
  resize()
  await nextTick()
  await nextTick()
  assert.equal(layout.navVisible.value, false)
  assert.equal(layout.layoutStyle.value['--office-slide-width'], '386px')
  layout.setNav(true)
  layout.navigate(1, true)
  assert.equal(layout.navVisible.value, false)
  assert.equal(root.scrollTop, 480)
  root.scrollTop = 1440
  root.dispatchEvent(new Event('scroll'))
  await nextTick()
  assert.equal(layout.selectedIndex.value, 3)
  source.value = null
  await nextTick()
  assert.ok(disconnected)
})

test('Workbook comparison follows the selected sheet name when the draft reorders tabs', async () => {
  const { effectScope, nextTick, ref, shallowRef } = await import('vue')
  const { useOfficeLayout } = await import('../src/renderer/components/workspace/tabs/use-office-layout.ts')
  const scope = effectScope()
  const surface = shallowRef(null)
  const workbook = items => ({ dataset: { previewKind: 'workbook' }, querySelectorAll: () => items })
  const radio = (name, checked = false) => ({ checked, getAttribute: () => name })
  scope.run(() => useOfficeLayout(surface, shallowRef({ closest: () => null }), ref(1)))
  surface.value = workbook([radio('预算'), radio('活动', true)])
  await nextTick()
  surface.value = null
  await nextTick()
  const target = radio('活动')
  surface.value = workbook([target, radio('预算')])
  await nextTick()
  assert.ok(target.checked)
  scope.stop()
})

test('inline edits preserve the original runs around the changed region and handle emoji safely', () => {
  assert.deepEqual(editedRuns(['销售', 'Q2', '全球'], '销售Q3全球'), ['销售', 'Q3', '全球'])
  assert.deepEqual(editedRuns(['A', '', 'B', 'C'], 'A🙂C'), ['A', '', '🙂', 'C'])
  assert.deepEqual(editedRuns(['🙂', '欢迎', '打卡'], '😀欢迎打卡'), ['😀', '欢迎', '打卡'])
  assert.deepEqual(editedRuns(['first', 'last', ''], 'firstlast\nnew'), ['first', 'last\nnew', ''])
  assert.deepEqual(editedRuns(['', ''], 'new'), ['new', ''])
  assert.deepEqual(editedRuns([], '新段落'), ['新段落'])
})

test('AI can replace only the captured text of an unchanged paragraph or cell', () => {
  const snapshot = { kind: 'word', key: '0', before: '🙂 原文。', start: 3, end: 5, text: '原文' }
  assert.equal(writingReplacement(snapshot, snapshot.before, '新文\r\n第二段'), '🙂 新文\n第二段。')
  assert.equal(writingReplacement({ ...snapshot, kind: 'slides' }, snapshot.before, '新文\r\n第二段'), '🙂 新文 第二段。')
  assert.equal(writingReplacement(snapshot, '后来修改的内容', '新文'), null)
  assert.equal(writingReplacement({ ...snapshot, end: 17 }, snapshot.before, '新文'), null)
  assert.equal(writingReplacement({ ...snapshot, text: '另一段' }, snapshot.before, '新文'), null)
  assert.equal(writingReplacement({ ...snapshot, text: '', before: '', start: 0, end: 0 }, '', '初稿'), '初稿')
})

test('unsubmitted Office edits stay in their tab and discarded KeepAlive editors cannot resurrect them', () => {
  const revision = 'brief.docx-sha-one'
  const edits = new Map([['0', { target: { kind: 'word', paragraph: 0 }, before: '', text: '仅限当前页签' }]])
  const first = openOfficeSession('one', revision)
  first.suspend(edits)
  assert.equal(openOfficeSession('two', revision).initial.size, 0)
  const restored = openOfficeSession('one', revision)
  assert.deepEqual(restored.initial, edits)
  forgetOfficeTab('one')
  restored.suspend(edits)
  assert.equal(openOfficeSession('one', revision).initial.size, 0)
  const otherRevision = openOfficeSession('one', 'brief.docx-sha-two')
  restored.suspend(edits)
  assert.equal(otherRevision.initial.size, 0)
  forgetOfficeTab('one')
  forgetOfficeTab('two')
})

test('resuming a reviewed copy uses only its matching draft and never adopts another tab’s changes', () => {
  const revision = 'brief.docx-sha-two'
  const edits = new Map([['0', { target: { kind: 'word', paragraph: 0 }, before: '', text: '已暂存' }]])
  const revised = new Map([['0', { ...edits.get('0'), text: '本轮修改' }]])
  const first = openOfficeSession('a', revision)
  first.stage(edits, 'copy-one')
  first.suspend(revised)
  assert.equal(hasDraftEdits(revision, 'copy-one'), true)
  assert.equal(openOfficeSession('a', revision).initial.size, 0)
  assert.equal(openOfficeSession('a', revision, 'other-copy').initial.size, 0)
  const revising = openOfficeSession('a', revision, 'copy-one')
  assert.deepEqual(revising.initial, edits)
  revising.suspend(revised)
  const second = openOfficeSession('b', revision, 'copy-one')
  assert.deepEqual(second.initial, edits)
  assert.deepEqual(openOfficeSession('a', revision, 'copy-one').initial, revised)
  forgetOfficeTab('a')
  assert.deepEqual(openOfficeSession('a', revision, 'copy-one').initial, edits)
  clearOfficeChanges(revision)
  second.suspend(revised)
  assert.equal(hasDraftEdits(revision, 'copy-one'), false)
  assert.equal(openOfficeSession('b', revision, 'copy-one').initial.size, 0)
  forgetOfficeTab('a')
  forgetOfficeTab('b')
})

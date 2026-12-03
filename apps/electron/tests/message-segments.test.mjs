import assert from 'node:assert/strict'
import test from 'node:test'

import './register-ts-hooks.mjs'
import { buildRenderSegments } from '../src/renderer/components/chat/message-segments.ts'

function content (text, id) {
  return { id, kind: 'content', content: text }
}

function tool (id, status = 'completed') {
  return {
    id,
    kind: 'tool',
    toolRun: { id, name: 'write_project_file', status, progress: [], startedAt: 1000, endedAt: 2000 }
  }
}

function thinking (text, id) {
  return { id, kind: 'thinking', text, startedAt: 1000, endedAt: 2000 }
}

function preview (id, active = false) {
  return { id, kind: 'file_preview', filePath: '/tmp/report.md', lineCount: 0, added: 0, removed: 0, active }
}

function shapeOf (segments) {
  return segments.map(segment => segment.type === 'group'
    ? { work: segment.groupEntries.map(({ block, blockIndex }) => [block.id, blockIndex]) }
    : { output: [segment.block.id, segment.blockIndex] })
}

test('stored reports and final summaries both stay visible in their original order', () => {
  const report = content('## 日报\n\n| 内容 | 状态 |\n| --- | --- |\n| 报告 | 完成 |', 'report')
  const summary = content('## 任务小结\n\n已生成报告。', 'final')
  const blocks = [
    content('我先核对输入。', 'intro'),
    thinking('Check sources.', 'thinking'),
    { id: 'search', kind: 'web_search', query: 'q', engine: 'bing', results: [] },
    report,
    { id: 'fetch', kind: 'web_fetch', result: { ok: true, url: 'https://example.com', content: 'raw result' } },
    tool('write'),
    preview('file'),
    summary
  ]

  const segments = buildRenderSegments(blocks)
  assert.deepEqual(shapeOf(segments), [
    { output: ['intro', 0] },
    { work: [['thinking', 1], ['search', 2]] },
    { output: ['report', 3] },
    { work: [['fetch', 4], ['write', 5]] },
    { output: ['file', 6] },
    { output: ['final', 7] }
  ])
  assert.equal(segments[2].block, report)
  assert.equal(segments[5].block, summary)
})

test('streamed text keeps the same visible segment before and after a later tool call', () => {
  const firstTool = tool('read')
  const draft = content('', 'draft')
  const inFlight = [firstTool, draft]
  const initial = buildRenderSegments(inFlight)
  assert.deepEqual(initial.map(segment => segment.key), ['group-read', 'draft'])

  draft.content = '```js\nconsole.log(42)\n```'
  const partial = buildRenderSegments(inFlight)
  const afterTool = buildRenderSegments([...inFlight, tool('write', 'running')])
  assert.deepEqual(shapeOf(partial), [{ work: [['read', 0]] }, { output: ['draft', 1] }])
  assert.deepEqual(shapeOf(afterTool), [
    { work: [['read', 0]] }, { output: ['draft', 1] }, { work: [['write', 2]] }
  ])
  assert.deepEqual(afterTool.slice(0, 2).map(segment => segment.key), initial.map(segment => segment.key))
  assert.equal(afterTool[1].block, draft)
})

test('image anchors and file cards retain their indexes through file completion', () => {
  const image = { id: 'image', kind: 'content', content: [{ type: 'image_url', image_url: { url: 'https://example.com/chart.png' } }] }
  for (const active of [true, false]) {
    const file = preview('file', active)
    const segments = buildRenderSegments([image, tool('write'), file, tool('verify')])
    assert.deepEqual(shapeOf(segments), [
      { output: ['image', 0] }, { work: [['write', 1]] }, { output: ['file', 2] }, { work: [['verify', 3]] }
    ])
    assert.equal(segments[0].block, image)
    assert.equal(segments[2].block, file)
  }
})

test('empty thinking is hidden without changing the execution group key', () => {
  const reason = thinking('', 'reason')
  const blocks = [reason, tool('read')]
  const empty = buildRenderSegments(blocks)
  assert.deepEqual(shapeOf(empty), [{ work: [['read', 1]] }])
  reason.text = 'Check sources.'
  const populated = buildRenderSegments(blocks)
  assert.deepEqual(shapeOf(populated), [{ work: [['reason', 0], ['read', 1]] }])
  assert.equal(empty[0].key, 'group-reason')
  assert.equal(populated[0].key, empty[0].key)
  assert.deepEqual(shapeOf(buildRenderSegments([reason, content('回答', 'answer')])), [
    { output: ['reason', 0] }, { output: ['answer', 1] }
  ])
})

test('errors and task lists still split work into neighboring groups', () => {
  const error = { id: 'error', kind: 'error', message: 'File missing' }
  const todo = { id: 'todo', kind: 'todo', items: [] }
  assert.deepEqual(shapeOf(buildRenderSegments([tool('read'), error, tool('retry'), todo, tool('write')])), [
    { work: [['read', 0]] }, { output: ['error', 1] }, { work: [['retry', 2]] },
    { output: ['todo', 3] }, { work: [['write', 4]] }
  ])
})

test('room replies keep their trace separate from interleaved answers and files', () => {
  const blocks = [thinking('', 'reason'), tool('read'), content('调查结果', 'answer'), tool('write'), preview('file'), tool('verify')]
  assert.deepEqual(shapeOf(buildRenderSegments(blocks, { roomReply: true })), [
    { work: [['reason', 0], ['read', 1]] }, { output: ['answer', 2] },
    { work: [['write', 3]] }, { output: ['file', 4] }, { work: [['verify', 5]] }
  ])
})

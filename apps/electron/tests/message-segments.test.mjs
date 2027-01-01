import assert from 'node:assert/strict'
import test from 'node:test'

import './register-ts-hooks.mjs'
import { buildRenderSegments, collapsedTurnSegments } from '../src/renderer/components/chat/message-segments.ts'
import { summarizeWork } from '../src/renderer/components/chat/work-summary.ts'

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

function tools (name, count, failures = 0) {
  return Array.from({ length: count }, (_, i) => tool(name + '-' + i, i < failures ? 'failed' : 'completed'))
}

function thinking (text, id) {
  return { id, kind: 'thinking', text, startedAt: 1000, endedAt: 2000 }
}

function preview (id, active = false, filePath = '/tmp/report.md') {
  return { id, kind: 'file_preview', filePath, lineCount: 0, added: 0, removed: 0, active }
}

function delegation (id = 'delegate', status = 'running') {
  return {
    id,
    kind: 'tool',
    toolRun: { id, name: 'spawn_subagents', status, progress: [], startedAt: 1000, subagents: [] }
  }
}

function shapeOf (segments) {
  return segments.map(segment => segment.type === 'group'
    ? { work: segment.groupEntries.map(({ block, blockIndex }) => [block.id, blockIndex]) }
    : { output: [segment.block.id, segment.blockIndex] })
}

test('a folded turn keeps the trailing answer, images, errors and pending decisions in their original slots', () => {
  const image = content([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }], 'chart')
  const blocks = [
    thinking('分析', 'thought'), content('读取数据', 'intro'), tool('read'), image,
    content('检查汇总', 'note'), tool('check'),
    { id: 'auth', kind: 'auth_request', status: 'approved' },
    { id: 'pending', kind: 'sudo_password_request', status: 'pending' },
    content('最终答案', 'answer'), content(image.content, 'result'),
    { id: 'error', kind: 'error', message: '少量数据不可用' }
  ]
  const segments = buildRenderSegments(blocks)
  const folded = collapsedTurnSegments(segments)
  assert.deepEqual(folded.map(s => s.blockIndex), [3, 7, 8, 9, 10])
  assert.equal(folded[2], segments[8])
  assert.deepEqual(segments.map(s => s.key), buildRenderSegments(blocks).map(s => s.key))
})

test('a turn with just a result does not hide the only answer or file behind the duration', () => {
  for (const block of [content('直接回复', 'final'), preview('result'), delegation('team', 'completed')]) {
    const segments = buildRenderSegments([block])
    assert.deepEqual(collapsedTurnSegments(segments), segments)
  }
  const answer = content('最终答案', 'answer')
  const segments = buildRenderSegments([tool('read'), answer, thinking('历史思考', 'tail')])
  assert.deepEqual(collapsedTurnSegments(segments), [segments[1]])
})

test('light app receipts become reusable results without trusting historical code, URLs or capabilities', () => {
  const block = tool('build')
  block.toolRun.name = 'create_lightweight_app'
  const app = { id: 'app_123', name: 'Balance', format: 'headless', description: 'Track money' }
  const detail = JSON.stringify({ app: { ...app, actions: [{ code: 'unsafe' }], html: '<html>' }, url: 'file:///bad' })
  block.toolRun.progress = [{ stage: 'building' }, { detail }]
  const segments = buildRenderSegments([tool('start'), block, tool('end')])
  assert.deepEqual(segments.map(item => item.type), ['group', 'single', 'group'])
  assert.deepEqual(segments[1].lightApp, app)
  assert.deepEqual(buildRenderSegments([structuredClone(block)], { roomReply: true })[0].lightApp, app)
  for (const status of ['running', 'failed']) {
    block.toolRun.status = status
    assert.equal(buildRenderSegments([block])[0].type, 'group')
  }
  block.toolRun.status = 'completed'
  for (const detail of ['Legacy app created', '{}', '{"app":{"id":"../odd","name":"invalid"}}']) {
    block.toolRun.progress = [{ detail }]
    assert.equal(buildRenderSegments([block])[0].type, 'group')
  }
})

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
    { work: [['fetch', 4], ['write', 5], ['file', 6]] },
    { output: ['final', 7] }
  ])
  assert.equal(segments[2].block, report)
  assert.equal(segments[4].block, summary)
  assert.deepEqual(shapeOf(collapsedTurnSegments(segments)), [
    { output: ['report', 3] }, { work: [['file', 6]] }, { output: ['final', 7] }
  ])
  assert.equal(segments[3].groupEntries.length, 3)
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

test('file previews stay with their tools through completion while images split the trace', () => {
  const image = { id: 'image', kind: 'content', content: [{ type: 'image_url', image_url: { url: 'https://example.com/chart.png' } }] }
  for (const roomReply of [false, true]) {
    const file = preview('file', true)
    const blocks = [tool('write'), file, tool('verify'), image, tool('read')]
    const key = buildRenderSegments(blocks.slice(0, 1), { roomReply })[0].key
    for (const active of [true, false]) {
      file.active = active
      const segments = buildRenderSegments(blocks, { roomReply })
      assert.deepEqual(shapeOf(segments), [
        { work: [['write', 0], ['file', 1], ['verify', 2]] }, { output: ['image', 3] }, { work: [['read', 4]] }
      ])
      assert.equal(segments[0].key, key)
      assert.equal(segments[0].groupEntries[1].block, file)
      assert.equal(segments[1].block, image)
    }
  }
})

test('standalone file results keep the latest block per full path without counting as operations', () => {
  const first = preview('first')
  const other = preview('other', false, '/tmp/archive/report.md')
  const latest = { ...preview('latest'), added: 7, removed: 2 }
  const files = [first, other, latest]
  for (const roomReply of [false, true]) {
    const standalone = buildRenderSegments([first], { roomReply })
    assert.deepEqual(shapeOf(standalone), [{ work: [['first', 0]] }])
    assert.equal(summarizeWork(standalone[0].groupEntries).files[0], first)
    const segments = buildRenderSegments(files, { roomReply })
    assert.deepEqual(shapeOf(segments), [{ work: [['first', 0], ['other', 1], ['latest', 2]] }])
    const summary = summarizeWork(segments[0].groupEntries)
    assert.equal(summary.files.length, 2)
    assert.equal(summary.files.find(file => file.filePath === first.filePath), latest)
    assert.equal(summary.files.find(file => file.filePath === other.filePath), other)
    assert.equal(summary.total, 0)
    assert.deepEqual(summary.visible, [])
    assert.deepEqual(summary.failures, [])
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

test('consecutive thoughts share one disclosure without counting as operations', () => {
  const first = thinking('先核对输入。', 'first')
  const second = thinking('再核对结果。', 'second')
  const answer = content('已核对。', 'answer')
  for (const roomReply of [false, true]) {
    const segments = buildRenderSegments([first, content('\n', 'gap'), second, answer], { roomReply })
    assert.deepEqual(shapeOf(segments), [
      { work: [['first', 0], ['second', 2]] }, { output: ['answer', 3] }
    ])
    const summary = summarizeWork(segments[0].groupEntries)
    assert.equal(summary.total, 0)
    assert.deepEqual(summary.visible.map(entry => entry.block), [first, second])
  }
})

test('errors and requests requiring a response stay visible at their original position', () => {
  const boundaries = [
    { id: 'error', kind: 'error', message: 'File missing' },
    { id: 'auth', kind: 'auth_request', requestId: 'a', title: 'Edit', detail: 'file', status: 'pending' },
    { id: 'sudo', kind: 'sudo_password_request', requestId: 's', command: 'command', status: 'pending' }
  ]
  for (const roomReply of [false, true]) {
    for (const block of boundaries) {
      const segments = buildRenderSegments([tool('read'), block, tool('retry')], { roomReply })
      assert.deepEqual(shapeOf(segments), [
        { work: [['read', 0]] }, { output: [block.id, 1] }, { work: [['retry', 2]] }
      ])
    }
  }
})

test('18 operations stay together through todo updates, retired records and a file result', () => {
  const calls = tools('call', 18)
  const hidden = [
    { id: 'todo', kind: 'todo', items: [{ id: 1, title: '检查文件', status: 'in-progress' }] },
    ...['group_collaboration_plan', 'group_board', 'group_transcript', 'agent_sidechat'].map(kind => ({ id: kind, kind }))
  ]
  const blocks = [...calls.slice(0, 9), ...hidden, ...calls.slice(9, 15), preview('report'), ...calls.slice(15)]
  for (const roomReply of [false, true]) {
    const segments = buildRenderSegments(blocks, { roomReply })
    assert.equal(segments.length, 1)
    const summary = summarizeWork(segments[0].groupEntries)
    assert.equal(summary.total, 18)
    assert.deepEqual(summary.visible.map(entry => entry.block), calls)
    assert.equal(summary.visible[9].blockIndex, 9 + hidden.length)
    assert.equal(summary.visible[15].blockIndex, 15 + hidden.length + 1)
  }
})

test('26 operations with interleaved thoughts and repeated file writes produce one group', () => {
  const first = preview('first')
  const last = preview('last')
  const blocks = [
    ...tools('read', 8), first, thinking('对照变更', 'thought'),
    ...tools('edit', 12), last, thinking('再检查一次', 'verify'),
    content('\u200b', 'gap'), ...tools('check', 6)
  ]
  for (const roomReply of [false, true]) {
    const segments = buildRenderSegments(blocks, { roomReply })
    assert.equal(segments.length, 1)
    const summary = summarizeWork(segments[0].groupEntries)
    assert.equal(summary.total, 26)
    assert.equal(summary.visible.length, 28)
    assert.deepEqual(summary.files, [last])
    assert.equal(summary.latest, blocks.at(-1))
  }
})

test('blank text between tools disappears without renumbering real output or the streaming draft', () => {
  const blocks = [
    tool('patch'), content(' \n\n', 'newline'), tool('read'),
    content([{ type: 'text', text: '\t\u200b\r\n' }], 'gap'), tool('run'),
    content('正文', 'text'), tool('check'), content('', 'draft')
  ]
  for (const roomReply of [false, true]) {
    const segments = buildRenderSegments(blocks, { roomReply })
    assert.deepEqual(shapeOf(segments), [
      { work: [['patch', 0], ['read', 2], ['run', 4]] },
      { output: ['text', 5] }, { work: [['check', 6]] }, { output: ['draft', 7] }
    ])
  }
  assert.equal(blocks.length, 8)
})

test('room replies keep the live thinking placeholder and fold files into the trace after the answer', () => {
  const blocks = [thinking('', 'reason'), tool('read'), content('调查结果', 'answer'), tool('write'), preview('file'), tool('verify')]
  assert.deepEqual(shapeOf(buildRenderSegments(blocks, { roomReply: true })), [
    { work: [['reason', 0], ['read', 1]] }, { output: ['answer', 2] },
    { work: [['write', 3], ['file', 4], ['verify', 5]] }
  ])
})

test('35 and 58 operations separated by real output keep their 3 and 11 failures independent', () => {
  const first = tools('first', 35, 3)
  const last = tools('last', 58, 11)
  const answer = content('已完成检查，开始验证。', 'answer')
  const blocks = [
    ...first.slice(0, 2), preview('report'), ...first.slice(2),
    answer, ...last.slice(0, 7), preview('updated-report'), ...last.slice(7)
  ]
  for (const roomReply of [false, true]) {
    const segments = buildRenderSegments(blocks, { roomReply })
    assert.deepEqual(segments.map(segment => segment.type), ['group', 'single', 'group'])
    assert.equal(segments[1].block, answer)
    assert.equal(segments[1].blockIndex, blocks.indexOf(answer))
    const before = summarizeWork(segments[0].groupEntries)
    const after = summarizeWork(segments[2].groupEntries)
    assert.equal(before.total, 35)
    assert.equal(after.total, 58)
    assert.deepEqual(before.counts, { running: 0, completed: 32, failed: 3 })
    assert.deepEqual(after.counts, { running: 0, completed: 47, failed: 11 })
    assert.deepEqual(before.failures.map(entry => entry.block), first.slice(0, 3))
    assert.deepEqual(after.failures.map(entry => entry.block), last.slice(0, 11))
    assert.deepEqual(before.files.map(file => file.id), ['report'])
    assert.deepEqual(after.files.map(file => file.id), ['updated-report'])
  }
})

test('work summary counts actions, tracks concurrent calls and filters failures in original order', () => {
  const read = tool('read', 'running')
  read.toolRun.name = 'read_project_file'
  read.toolRun.startedAt = 800
  const command = tool('shell', 'failed')
  command.toolRun.name = 'run_shell_command'
  command.toolRun.endedAt = 3600
  const web = { id: 'web', kind: 'web_fetch', result: { ok: false, url: 'https://example.test' } }
  const blocks = [thinking('先检查文件', 'reason'), read, command, web, tool('edit')]
  const entries = buildRenderSegments(blocks)[0].groupEntries
  const summary = summarizeWork(entries)
  assert.equal(summary.total, 4)
  assert.equal(summary.current, read)
  assert.equal(summary.startedAt, 800)
  assert.equal(summary.endedAt, 3600)
  assert.deepEqual(summary.counts, { running: 1, completed: 1, failed: 2 })
  assert.deepEqual(summary.categories, { read: 1, edit: 1, search: 0, run: 1, web: 1, other: 0 })
  assert.deepEqual(summary.visible.map(entry => entry.block), blocks)
  assert.deepEqual(summary.failures.map(entry => entry.block), [command, web])
  read.toolRun.status = 'completed'
  assert.equal(summarizeWork(entries).current, undefined)
})

test('rich web results replace an adjacent empty wrapper without losing diagnostics', () => {
  const call = tool('call')
  call.toolRun.name = 'fetch_webpage'
  const result = { id: 'fetch', kind: 'web_fetch', result: { ok: false, url: 'https://example.test' } }
  const entries = buildRenderSegments([call, result])[0].groupEntries
  const summary = summarizeWork(entries)
  assert.equal(summary.total, 1)
  assert.equal(summary.visible[0].block, result)
  assert.equal(summary.counts.failed, 1)
  call.toolRun.status = 'failed'
  call.toolRun.progress.push({ stage: 'error', detail: 'Timeout' })
  assert.deepEqual(summarizeWork(entries).visible, entries)
})

test('delegation cards render as standalone output and split surrounding work bursts', () => {
  const blocks = [
    tool('read'),
    content('先分派出去。', 'intro'),
    delegation('first'),
    tool('write'),
    delegation('second', 'completed'),
    content('汇总结果。', 'final')
  ]
  for (const roomReply of [false, true]) {
    const segments = buildRenderSegments(blocks, { roomReply })
    assert.deepEqual(shapeOf(segments), [
      { work: [['read', 0]] },
      { output: ['intro', 1] },
      { output: ['first', 2] },
      { work: [['write', 3]] },
      { output: ['second', 4] },
      { output: ['final', 5] }
    ])
    assert.equal(segments[2].type, 'single')
    assert.equal(segments[2].block.toolRun.name, 'spawn_subagents')
    assert.equal(segments[4].block.toolRun.status, 'completed')
  }
  assert.deepEqual(shapeOf(buildRenderSegments([delegation('a'), delegation('b')])), [
    { output: ['a', 0] },
    { output: ['b', 1] }
  ])
})

test('blocked web search survives the chat block round trip and counts as one failed step', async () => {
  const { createWebSearchBlock } = await import('../src/renderer/components/chat/panel/message-blocks.ts')
  const run = tool('web')
  run.toolRun.name = 'web_search'
  for (const access of ['blocked', 'degraded', undefined]) {
    const block = createWebSearchBlock({ query: 'reference', engine: 'bing', results: [], access })
    const restored = JSON.parse(JSON.stringify(block))
    assert.equal(restored.access, access)
    const summary = summarizeWork([{ block: run, blockIndex: 0 }, { block: restored, blockIndex: 1 }])
    assert.equal(summary.total, 1)
    assert.equal(summary.counts.failed, access === 'blocked' ? 1 : 0)
    assert.equal(summary.visible[0].block.kind, 'web_search')
  }
})

test('parallel native web results collapse only their own call and retain the source for every page', async () => {
  const { webToolResultEvents } = await import('../src/main/ai-harness/rust-harness-engine.ts')
  const { createWebSearchBlock, createWebFetchBlock } = await import('../src/renderer/components/chat/panel/message-blocks.ts')
  function start (name, callId) {
    const block = tool('wrapper-' + callId)
    Object.assign(block.toolRun, { name, callId })
    return block
  }
  const a = start('web_search', 'search-a')
  const b = start('web_search', 'search-b')
  const fetch = start('fetch_webpage', 'fetch')
  const searchResult = callId => createWebSearchBlock(webToolResultEvents('web_search', { query: 'same', results: [] }, callId)[0])
  const page = { url: 'https://example.test', content: 'ok', ok: true }
  const pages = webToolResultEvents('fetch_webpage', { results: [page, { ...page, ok: false }] }, 'fetch')
    .map(event => createWebFetchBlock(event.result, event.query, event.callId))
  const blocks = [a, b, fetch, searchResult('search-b'), ...pages, searchResult('search-a')]
  const restored = JSON.parse(JSON.stringify(blocks))
  const summary = summarizeWork(buildRenderSegments(restored)[0].groupEntries)
  assert.deepEqual(summary.visible.map(entry => entry.blockIndex), [3, 4, 5, 6])
  assert.deepEqual(summary.visible.map(entry => entry.sourceRun?.id), ['wrapper-search-b', 'wrapper-fetch', 'wrapper-fetch', 'wrapper-search-a'])
  assert.equal(summary.failures[0].sourceRun, restored[2].toolRun)
  assert.deepEqual(summary.counts, { running: 0, completed: 3, failed: 1 })

  // An orphan or a different kind must not consume the neighboring call.
  for (const result of [searchResult('orphan'), { ...pages[0], callId: 'search-a' }]) {
    const entries = buildRenderSegments([a, result])[0].groupEntries
    assert.deepEqual(summarizeWork(entries).visible, entries)
  }
  a.toolRun.progress.push({ stage: 'diagnostic' })
  const entries = buildRenderSegments([a, searchResult('search-a')])[0].groupEntries
  assert.deepEqual(summarizeWork(entries).visible, entries)
})

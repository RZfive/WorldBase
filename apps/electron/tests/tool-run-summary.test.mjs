import assert from 'node:assert/strict'
import test from 'node:test'

import './register-ts-hooks.mjs'
import { buildToolRunSummary, filePathForToolRun, toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'
import { computerToolApproval } from '../src/main/ai-harness/computer-use-presentation.ts'
import { getMainLocale, setMainLocaleResolved, t } from '../src/main/i18n/main-i18n.ts'
import { getToolRunDisplayName } from '../src/renderer/components/chat/message-utils.ts'
import { translateAuthDetail, translateAuthTitle } from '../src/renderer/components/chat/auth-i18n.ts'
import { translateProgressEntry } from '../src/renderer/components/chat/progress-i18n.ts'
import { buildOutgoingChatMessages } from '../src/renderer/components/chat/panel/message-runtime.ts'

test('image receipts keep task order, partial failures, and legacy library IDs without the payload', () => {
  const queued = toolRunEventFromFrame({
    kind: 'tool_result', name: 'generate_image', call_id: 'batch',
    content: JSON.stringify({
      ok: true, queued: 2, failed: 1, truncated: 3,
      tasks: [
        { index: 0, _queueId: 'studio-queue-one', prompt: 'private', n: 4 },
        { index: 2, _queueId: 'studio-queue-two', model: 'private' }
      ],
      errors: [{ index: 1, prompt: 'private', error: 'Unsupported size' }]
    })
  })
  assert.deepEqual(queued, {
    type: 'tool_end', name: 'generate_image', callId: 'batch',
    media: [
      { kind: 'image', status: 'queued', id: 'studio-queue-one' },
      { kind: 'image', status: 'error', error: 'Unsupported size' },
      { kind: 'image', status: 'queued', id: 'studio-queue-two' },
      { kind: 'image', status: 'error', error: t('mainDialog.imageBatchSkipped', { count: 3 }) }
    ]
  })
  const legacy = toolRunEventFromFrame({
    kind: 'tool_result', name: 'edit_image', content: {
      ok: true, images: [{ id: 'one', file: '/private' }, { id: 'two', fullUrl: 'https://private' }]
    }
  })
  assert.deepEqual(legacy.media, [
    { kind: 'image', status: 'success', id: 'one' },
    { kind: 'image', status: 'success', id: 'two' }
  ])
})

test('video receipts distinguish pending jobs from assets and audio returns a library ID', () => {
  for (const status of ['queued', 'running', 'success']) {
    const result = toolRunEventFromFrame({
      kind: 'tool_result', name: 'generate_video', callId: 'call',
      content: JSON.stringify({ kind: 'video', jobId: 'job_1', status, src: 'https://private', message: 'private' })
    })
    assert.deepEqual(result, {
      type: 'tool_end', name: 'generate_video', callId: 'call', media: [{ kind: 'video', status, id: 'job_1' }]
    })
  }
  const audio = toolRunEventFromFrame({
    kind: 'tool_result', name: 'generate_audio', content: { kind: 'audio', assetId: 'clip', status: 'success', text: 'private' }
  })
  assert.deepEqual(audio.media, [{ kind: 'audio', status: 'success', id: 'clip' }])
  assert.deepEqual(toolRunEventFromFrame({ kind: 'tool_result', name: 'read_file', content: audio }), { type: 'tool_end', name: 'read_file' })
})

test('failed and malformed generation receipts become safe errors, including pre-queue failures', () => {
  for (const [name, content, isError, expected] of [
    ['generate_video', { kind: 'video', status: 'error', jobId: 'job', error: 'Invalid duration' }, true, 'Invalid duration'],
    ['generate_audio', 'Permission denied', true, 'Permission denied'],
    ['edit_image', { ok: false, queued: 0, errors: [{ prompt: 'private', error: 'Source image missing' }] }, false, 'Source image missing'],
    ['generate_image', { tasks: [{ _queueId: '../private' }] }, false],
    ['generate_audio', { kind: 'audio', status: 'success', assetId: 'https://private' }, false],
    ['generate_video', { kind: 'video', status: 'success', jobId: 'private\n' }, false],
    ['generate_video', { kind: 'audio', status: 'success', jobId: 'private' }, false],
    ['generate_video', '{"prompt":"private"', true],
    ['generate_audio', 'Provider failed with Bearer private', true],
    ['generate_image', { error: 'Failed at https://private' }, true]
  ]) {
    const event = toolRunEventFromFrame({
      kind: 'tool_result', name, isError, content: typeof content === 'string' ? content : JSON.stringify(content)
    })
    assert.equal(event.error, expected ?? t('mainDialog.mediaReceiptMissing'))
    assert.equal(event.media.length, 1)
    assert.equal(event.media[0].status, 'error')
    assert.equal(event.media[0].error, event.error)
    assert.doesNotMatch(JSON.stringify(event), /private/)
  }
})

test('legacy desktop approvals and progress no longer show or resend raw arguments', () => {
  const detail = 'computer_action: action="type", text="private", observation_id="private"'
  const step = { stage: 'permission', detail }
  const raw = { name: 'computer_action', status: 'completed', progress: [step] }
  assert.equal(translateProgressEntry(step, t).detail, t('chatUi.botActions.computer_action'))
  for (const title of ['工具 computer_action 需要授权', 'Tool computer_action requires authorization']) {
    assert.equal(translateAuthTitle(title, t), t('chatUi.botActions.computer_action'))
    assert.doesNotMatch(translateAuthDetail(detail, t, title), /private/)
  }
  const outgoing = buildOutgoingChatMessages([
    { role: 'assistant', content: '', toolRuns: [raw] },
    { role: 'user', content: 'Continue' }
  ])
  assert.doesNotMatch(JSON.stringify(outgoing), /private/)
  assert.equal(translateAuthDetail('other', t, 'Tool read_workspace_file requires authorization'), 'other')
})

test('desktop approvals disclose screenshot sharing and describe only the intended action', context => {
  const previous = getMainLocale()
  context.after(() => setMainLocaleResolved(previous))
  setMainLocaleResolved('zh-CN')
  const observe = computerToolApproval('computer_observe', '')
  assert.match(observe.title, /截取(主屏幕|桌面)/)
  assert.match(observe.detail, /发送给当前模型/)
  for (const [args, expected] of [
    [{ action: 'click', x: 0, y: 29 }, '点击 (0, 29)'],
    [{ action: 'double_click', x: 30, y: 91 }, '双击 (30, 91)'],
    [{ action: 'scroll', x: 65, y: 120, delta_y: -6 }, '在 (65, 120) 向下滚动 6 格'],
    [{ action: 'scroll', x: 65, y: 120, delta_y: 3 }, '在 (65, 120) 向上滚动 3 格'],
    [{ action: 'key', key: 'Enter' }, '按下 Enter 键'],
    [{ action: 'type', character_count: 3 }, '输入 3 个字符']
  ]) {
    const approval = computerToolApproval('computer_action', JSON.stringify(args))
    assert.ok(approval.title.includes(expected))
    assert.match(approval.detail, /发送给当前模型/)
    assert.equal(buildToolRunSummary('computer_action', { ...args, observation_id: 'private' }), expected)
  }
  assert.equal(buildToolRunSummary('computer_action', { action: 'type', text: '私密🙂' }), '输入 3 个字符')
  assert.equal(buildToolRunSummary('computer_action', { action: 'key', key: 'private' }), '')
  assert.doesNotMatch(JSON.stringify(computerToolApproval('computer_action', 'text="private", observation_id="private"')), /private/)
  assert.equal(computerToolApproval('read_workspace_file', ''), null)
  setMainLocaleResolved('en-US')
  assert.match(computerToolApproval('computer_observe', '').detail, /current model/)
  assert.equal(buildToolRunSummary('computer_action', { action: 'type', text: '🙂' }), 'Type 1 character')
  assert.equal(computerToolApproval('computer_action', '{"action":"type","character_count":17}').title, 'Type 17 characters?')
  assert.equal(getToolRunDisplayName('computer_action', t), 'Control desktop')
})

test('desktop results show dimensions, distinguish a dispatched action, and keep private payloads out of the UI', context => {
  const previous = getMainLocale()
  context.after(() => setMainLocaleResolved(previous))
  setMainLocaleResolved('zh-CN')
  const result = (content, isError = false) => toolRunEventFromFrame({ kind: 'tool_result', name: 'computer_action', callId: 'action', content, isError })
  const captured = JSON.stringify({ ok: true, width: 1600, height: 900, observation_id: 'private', image_url: 'data:image/jpeg;base64,private', scope: 'primary_display' })
  assert.deepEqual(result(captured + '\n[screenshot attached as a multimodal observation]'), {
    type: 'tool_end', name: 'computer_action', callId: 'action', detail: '已截取主屏幕 · 1600 × 900'
  })
  const partial = result(JSON.stringify({ ok: true, action_completed: true, observation_error: 'private' }))
  assert.equal(partial.error, undefined)
  assert.match(partial.detail, /已执行操作.*避免重复操作/)
  assert.doesNotMatch(partial.detail, /private/)
  assert.match(result('Screen Recording permission is required', true).error, /屏幕录制权限/)
  assert.match(result('input outcome may be partial: Accessibility permission is required', true).error, /辅助功能权限/)
  assert.match(result('foreground window changed or unavailable', true).error, /前台窗口/)
  assert.match(result('desktop is owned by another chat', true).error, /另一个对话/)
  assert.match(result('stale observation', true).error, /过期/)
  assert.match(result('input outcome may be partial: primary display changed; observe again', true).error, /重新查看屏幕/)
  assert.doesNotMatch(result('private', true).error, /private/)
})

test('grep-style tools show pattern, dir and include filter', () => {
  assert.equal(
    buildToolRunSummary('grep_search', { project_id: 'proj_1', pattern: 'ToolRun', include_pattern: '*.rs' }),
    'ToolRun · *.rs'
  )
  assert.equal(
    buildToolRunSummary('grep_workspace', { pattern: 'err', dir_path: 'src/', include_pattern: '*.ts' }),
    'err · src/ · *.ts'
  )
  assert.equal(buildToolRunSummary('glob_workspace', { pattern: '**/*.vue' }), '**/*.vue')
})

test('read tools show file path with optional line anchor', () => {
  assert.equal(buildToolRunSummary('read_workspace_file', { file_path: 'src/config.ts' }), 'src/config.ts')
  assert.equal(
    buildToolRunSummary('read_project_file', { project_id: 'proj_1', file_path: 'src/app.ts', start_line: 120 }),
    'src/app.ts:120'
  )
})

test('write/edit tools show only the path, never the content', () => {
  assert.equal(
    buildToolRunSummary('write_project_file', { project_id: 'p', file_path: 'src/a.vue', content: 'x'.repeat(5000) }),
    'src/a.vue'
  )
  assert.equal(
    buildToolRunSummary('edit_workspace_file', { file_path: 'a.md', old_string: 'old', new_string: 'new' }),
    'a.md'
  )
  assert.equal(
    buildToolRunSummary('edit_project_file', { project_id: 'p', file_path: 'a.md', replace_all: true }),
    'a.md · replace_all'
  )
  assert.equal(
    buildToolRunSummary('patch_project_file', { project_id: 'p', file_path: 'a.md', patches: [{}, {}, {}] }),
    'a.md · 3 patches'
  )
})

test('listings show the directory and stay bare at the root', () => {
  assert.equal(buildToolRunSummary('list_project_files', { project_id: 'p', dir_path: 'src/api' }), 'src/api')
  assert.equal(buildToolRunSummary('list_workspace_files', {}), '')
})

test('command tools show the command text, truncated', () => {
  assert.equal(buildToolRunSummary('run_workspace_command', { command: 'pnpm test' }), 'pnpm test')
  assert.equal(buildToolRunSummary('run_shell_command', { command: "git add -A && git commit -m 'msg'" }), "git add -A && git commit -m 'msg'")
  assert.equal(buildToolRunSummary('local_run_command', { command: 'node -e "x"' }), 'node -e "x"')
  const long = 'node -e "' + 'const a = 1; '.repeat(20) + '"'
  const summary = buildToolRunSummary('run_workspace_command', { command: long })
  assert.ok(summary.length <= 72, `summary too long: ${summary.length}`)
  assert.ok(summary.endsWith('…'))
  assert.ok(summary.startsWith('node -e'))
})

test('write_active_terminal previews the typed text and stays bare while polling', () => {
  assert.equal(buildToolRunSummary('write_active_terminal', { text: 'pnpm test', execute: true }), 'pnpm test')
  assert.equal(buildToolRunSummary('write_active_terminal', { text: '' }), '')
})

test('fetch_webpage shows the first url plus a count for extra urls', () => {
  assert.equal(buildToolRunSummary('fetch_webpage', { urls: ['https://example.com/docs'] }), 'https://example.com/docs')
  assert.equal(
    buildToolRunSummary('fetch_webpage', { urls: ['https://a.com', 'https://b.com'] }),
    'https://a.com +1'
  )
})

test('interact_current_page shows action and first meaningful target', () => {
  assert.equal(buildToolRunSummary('interact_current_page', { action: 'click', selector: '#submit' }), 'click · #submit')
  assert.equal(buildToolRunSummary('interact_current_page', { action: 'fill', label: '搜索', value: '关键词' }), 'fill · 搜索')
})

test('call_project_api shows method and path', () => {
  assert.equal(
    buildToolRunSummary('call_project_api', { project_id: 'p', method: 'GET', path: '/api/records' }),
    'GET · /api/records'
  )
})

test('browser reads identify the default or requested mode and tab', () => {
  assert.equal(buildToolRunSummary('read_current_page', { max_chars: 1000 }), 'interactive')
  assert.equal(buildToolRunSummary('read_current_page', { mode: 'article', tab_id: 'tab-2' }), 'article · tab-2')
})

test('tools without displayable arguments stay bare', () => {
  assert.equal(buildToolRunSummary('mcp__mcp_chrome_dev__evaluate_script__4tz2u5', { script: 'x' }), '')
  assert.equal(buildToolRunSummary('rebuild_project', { project_id: 'p' }), '')
  assert.equal(buildToolRunSummary('manage_todo_list', { items: [] }), '')
  assert.equal(buildToolRunSummary('some_future_tool', { anything: 1 }), '')
  assert.equal(buildToolRunSummary('read_workspace_file', null), '')
})

test('mcp display names drop the random suffix but keep real names', () => {
  assert.equal(getToolRunDisplayName('mcp__mcp_chrome_dev__evaluate_script__4tz2u5'), 'mcp_chrome_dev · evaluate_script')
  assert.equal(getToolRunDisplayName('mcp__mcp_chrome_dev__navigate_page__m6anbd'), 'mcp_chrome_dev · navigate_page')
  // No digit in the trailing segment → treat it as the real tool name.
  assert.equal(getToolRunDisplayName('mcp__myserver__tool'), 'myserver · tool')
  assert.equal(getToolRunDisplayName('read_workspace_file'), 'read_workspace_file')
  assert.equal(getToolRunDisplayName('long_term_goal_get_context'), '读取 Bot 状态')
})

test('file tools expose the full target path for click-to-open', () => {
  const longPath = 'apps/electron/src/renderer/components/chat/message-utils.ts'
  assert.equal(
    filePathForToolRun('read_workspace_file', { file_path: longPath }),
    longPath
  )
  assert.equal(
    filePathForToolRun('write_workspace_file', { path: 'src/a.ts', content: 'x'.repeat(5000) }),
    'src/a.ts'
  )
  assert.equal(
    filePathForToolRun('local_write_file', { file_path: '/Users/me/notes.md' }),
    '/Users/me/notes.md'
  )
  // Non-file tools and malformed args carry no path.
  assert.equal(filePathForToolRun('grep_workspace', { pattern: 'needle' }), '')
  assert.equal(filePathForToolRun('read_workspace_file', null), '')
  assert.equal(filePathForToolRun('read_workspace_file', { file_path: '   ' }), '')
})

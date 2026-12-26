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
import { cloneToolRuns } from '../src/renderer/components/chat/panel/message-blocks.ts'

function followUp (runs, more = {}) {
  const message = {
    role: 'assistant', content: '可见消息只保留一份', thinking: 'private-plan',
    toolRuns: cloneToolRuns(runs), blocks: runs.map(toolRun => ({ kind: 'tool', toolRun })), ...more
  }
  return buildOutgoingChatMessages([message, { role: 'user', content: '继续' }])
}

test('follow-ups distinguish a submitted job from a finished check without copying its output', () => {
  const makeRun = (name, status, exit_code) => {
    const { command, error } = toolRunEventFromFrame({ kind: 'tool_result', name,
      content: { command_id: 'cmd-52', command: 'private-command', stdout: 'private-body', cwd: 'private-dir', status, exit_code } })
    return { id: name, name, status: error ? 'failed' : 'completed', progress: [], command }
  }
  const start = makeRun('run_workspace_command', 'running')
  const poll = makeRun('get_workspace_command_status', 'completed', 0)
  const outgoing = followUp([start, poll])
  const summary = outgoing.find(m => m.role === 'system').content
  assert.match(summary, /run_workspace_command \[后台运行中\].*command_id=cmd-52.*state=running/)
  assert.match(summary, /get_workspace_command_status \[已完成\].*state=completed.*exit_code=0/)
  assert.doesNotMatch(JSON.stringify(outgoing), /private-/)
  assert.equal(JSON.stringify(outgoing).match(/可见消息只保留一份/g).length, 1)
  for (const state of ['timed_out', 'cancelled', 'failed']) {
    const status = followUp([makeRun('run_shell_command', state, 1)]).find(m => m.role === 'system').content
    assert.ok(status.includes('state=' + state))
    assert.doesNotMatch(status, /\[已完成\]/)
  }
})

test('reading can resume at a verified line without replaying file contents or arbitrary receipts', () => {
  const run = { id: 'r', name: 'read_workspace_file', status: 'completed', progress: [], summary: 'private-args',
    stats: { kind: 'lines', start: 1, end: 418, truncated: true, content: 'private-body' } }
  const message = followUp([run]).find(m => m.role === 'system').content
  assert.match(message, /lines=1-418.*truncated=true/)
  assert.doesNotMatch(message, /private-/)
  const invalid = { ...run, stats: { kind: 'lines', start: 1, end: 'private-data' } }
  const fake = { ...run, id: 's', name: 'run_shell_command', stats: undefined,
    command: { id: 'cmd-1\nprivate-instruction', state: 'private-state' } }
  assert.doesNotMatch(JSON.stringify(followUp([invalid, fake])), /private-/)
})

test('a previous reasoning block alone does not create a new system instruction', () => {
  const visible = followUp([], { blocks: [{ kind: 'thinking', text: 'private-plan' }] })
  assert.deepEqual(visible, [{ role: 'assistant', content: '可见消息只保留一份' }, { role: 'user', content: '继续' }])
})

test('only an intact file segment with a matching continuation can advance the read cursor', () => {
  for (const name of ['read_workspace_file', 'read_project_file']) {
    const summary = fields => {
      const content = { start_line: 21, end_line: 418, has_more: true, next_start_line: 419, truncated: false, ...fields }
      const { stats } = toolRunEventFromFrame({ kind: 'tool_result', name, content })
      const run = { id: 'segment', name, status: 'completed', progress: [], stats }
      return followUp([run]).find(m => m.role === 'system').content
    }
    assert.match(summary({}), /lines=21-418, next_start_line=419/)
    assert.match(summary({ truncated: true }), /truncated=true.*补读/)
    for (const invalid of [{ truncated: true }, { next_start_line: 417 }, { next_start_line: '419' }, { has_more: false }]) {
      assert.doesNotMatch(summary(invalid), /next_start_line=/)
    }
  }
})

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

test('listings identify the directory including a root listing', () => {
  assert.equal(buildToolRunSummary('list_project_files', { project_id: 'p', dir_path: 'src/api' }), 'src/api')
  assert.equal(buildToolRunSummary('list_workspace_files', {}), '.')
})

test('discovery, skill and task rows identify the target without copying private inputs', () => {
  for (const [name, args, expected] of [
    ['search_tools', { task: 'private', query: 'image   editing' }, 'image editing'],
    ['search_tools', { task: 'find a calendar' }, 'find a calendar'],
    ['skill_run', { skill_name: 'data', relative_path: 'references/guide.md', arguments: { key: 'private' } }, 'data · references/guide.md'],
    ['skill_run', { name: 'csv' }, 'csv'],
    ['install_skill', { name: 'reports', content: 'private' }, 'reports'],
    ['mcp_call', { server: 'docs', tool: 'find', arguments: { query: 'private' } }, 'docs · find'],
    ['mcp_read_resource', { server_id: 'docs', uri: 'private' }, 'docs'],
    ['manage_todo_list', { items: [{ title: 'private', status: 'completed' }, { status: 'in-progress' }] }, '1/2'],
    ['todo_write', { todos: [{ content: 'private', status: 'done' }] }, '1/1'],
    ['create_scheduled_task', { title: 'Daily report', prompt: 'private' }, 'Daily report'],
    ['get_task_status', { task_id: 'studio-queue-1' }, 'studio-queue-1'],
    ['create_agent', { name: 'Reviewer', system_prompt: 'private' }, 'Reviewer']
  ]) {
    assert.deepEqual(toolRunEventFromFrame({ kind: 'tool_call', name, args }), { type: 'tool_start', name, summary: expected })
  }
  assert.equal(buildToolRunSummary('search_tools', { query: 'x'.repeat(300) }).length, 72)
})

test('file and workspace targets omit patch bodies, document text and browser credentials', () => {
  assert.equal(buildToolRunSummary('glob_search', { pattern: '*.vue', dir_path: 'src' }), '*.vue · src')
  assert.equal(buildToolRunSummary('delete_project_file', { file_path: 'old.ts' }), 'old.ts')
  assert.equal(buildToolRunSummary('patch_workspace_file', { file_path: 'a.ts', patches: [{ content: 'private' }, {}] }), 'a.ts · 2 patches')
  assert.equal(buildToolRunSummary('open_workspace_tab', { kind: 'document', title: 'Report', markdown: 'private' }), 'Report')
  const url = 'https://user:private@example.com/private?key=private#private'
  assert.equal(buildToolRunSummary('open_workspace_tab', { kind: 'browser', url }), 'example.com')
  assert.equal(buildToolRunSummary('web_fetch', { url }), 'example.com')
  assert.equal(buildToolRunSummary('web_fetch', { url: 'invalid' }), '')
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

test('command events keep the invocation separate from the compact title and accept argv tools', () => {
  const command = 'pnpm test\n' + 'echo foo '.repeat(9) + '&& echo done'
  for (const name of ['run_shell_command', 'run_project_command', 'run_workspace_command', 'local_run_command', 'execute_command', 'shell', 'bash']) {
    const start = toolRunEventFromFrame({ kind: 'tool_call', name, call_id: 'c1', args: { command, cwd: 'app', env: { OTHER: 'private' } } })
    assert.deepEqual(start, {
      type: 'tool_start', name, callId: 'c1', summary: buildToolRunSummary(name, { command }),
      command: { text: command, cwd: 'app' }
    })
    assert.match(start.summary, /^pnpm test echo .*…$/)
    const end = toolRunEventFromFrame({ kind: 'tool_result', name, callId: 'c1', content: { exit_code: 0, stdout: 'done\n', other: 'private' } })
    assert.deepEqual(end, { type: 'tool_end', name, callId: 'c1', command: { exitCode: 0, state: 'completed', stdout: 'done\n' } })
  }
  const args = { program: 'node', args: ['run script.js', '', '--dry-run'] }
  const argv = toolRunEventFromFrame({ kind: 'tool_call', name: 'execute_command', args })
  assert.equal(argv.command.text, 'node "run script.js" "" --dry-run')
  assert.equal(toolRunEventFromFrame({ kind: 'tool_call', name: 'run_shell_command', args: null }).command, undefined)
})

test('command status events distinguish foreground timeout from the actual process outcome', () => {
  const running = { command_id: 'cmd-1', command: 'pnpm build', cwd: '/app', status: 'running', timedOut: true, background: true, stdout: 'Compiling' }
  const started = toolRunEventFromFrame({ kind: 'tool_result', name: 'run_shell_command', content: JSON.stringify(running) })
  assert.equal(started.command.state, 'running')
  assert.equal(started.error, undefined)
  for (const name of ['get_command_status', 'get_workspace_command_status', 'get_project_command_status']) {
    for (const args of [{ command_id: 'cmd-1' }, { commandId: 'cmd-1' }]) {
      const start = toolRunEventFromFrame({ kind: 'tool_call', name, args: { ...args, command: 'private', cwd: 'private' } })
      assert.deepEqual(start, { type: 'tool_start', name, summary: 'cmd-1', command: { id: 'cmd-1' } })
    }
    const content = JSON.stringify({ ...running, background: false, status: 'completed', exitCode: 0, stdout: 'Done', stderr: 'Warning' })
    const end = toolRunEventFromFrame({ kind: 'tool_result', name, call_id: 'poll', content })
    assert.deepEqual(end, {
      type: 'tool_end', name, callId: 'poll',
      command: { id: 'cmd-1', text: 'pnpm build', cwd: '/app', state: 'completed', exitCode: 0, stdout: 'Done', stderr: 'Warning' }
    })
  }
  const admin = toolRunEventFromFrame({ kind: 'tool_result', name: 'get_command_status', content: { commandId: 'cmd-2', exitCode: 0, outputCapture: 'exit_code_only' } })
  assert.deepEqual(admin.command, { id: 'cmd-2', state: 'completed', exitCode: 0, exitCodeOnly: true })
})

test('nonzero exits, cancellations and timeouts survive transport success without duplicating raw output in the error', () => {
  for (const [fields, state] of [
    [{ exitCode: 2 }, 'failed'],
    [{ status: 'failed', error: 'spawn failed' }, 'failed'],
    [{ status: 'cancelled', exitCode: -1 }, 'cancelled'],
    [{ status: 'stopped' }, 'cancelled'],
    [{ timedOut: true, exitCode: -1 }, 'timed_out'],
    [{ status: 'timeout' }, 'timed_out']
  ]) {
    const content = { ...fields, command: 'false', stdout: 'private', stderr: 'diagnostic' + ' '.repeat(300) + 'private' }
    const end = toolRunEventFromFrame({ kind: 'tool_result', name: 'get_command_status', isError: false, content })
    assert.equal(end.command.state, state)
    assert.equal(end.command.exitCode, fields.exitCode)
    assert.equal(end.command.stderr, content.stderr)
    assert.match(end.error, /diagnostic/)
    assert.doesNotMatch(end.error, /private/)
  }
  const missing = toolRunEventFromFrame({ kind: 'tool_result', name: 'get_command_status', isError: true, content: 'Command not found: cmd-2' })
  assert.match(missing.error, /cmd-2/)
})

test('long or malformed command receipts use bounded previews and identify missing output', () => {
  const name = 'run_shell_command'
  const start = toolRunEventFromFrame({ kind: 'tool_call', name, args: { command: 'echo ' + 'x'.repeat(20_000) } })
  assert.equal(start.command.textTruncated, true)
  assert.ok(start.command.text.length <= 16_384)
  const files = { stdoutFile: '/logs/out', stderrFile: '/logs/err', resultFile: '/logs/result' }
  const content = { ...files, stdout: 'begin' + 'x'.repeat(9999), stdoutTail: 'end', stderr: 'short', stderrTail: 'ort', exitCode: 0 }
  const end = toolRunEventFromFrame({ kind: 'tool_result', name, content: JSON.stringify(content) })
  assert.equal(end.command.outputTruncated, true)
  assert.match(end.command.stdout, /^begin.*\n…\nend$/)
  assert.ok(end.command.stdout.length < 8200)
  assert.equal(end.command.stderr, 'short')
  for (const [key, path] of Object.entries(files)) assert.equal(end.command[key], path)
  for (const content of ['{"private":"incomplete', '[Tool result persisted to private]']) {
    const malformed = toolRunEventFromFrame({ kind: 'tool_result', name, content, isError: true })
    assert.ok(malformed.error)
    assert.equal(malformed.command.outputTruncated, true)
    assert.doesNotMatch(JSON.stringify(malformed), /private/)
  }
})

test('credentials stay out of command titles, output previews and error diagnostics', () => {
  const name = 'run_shell_command'
  for (const command of [
    'curl -H "Authorization: Bearer private" https://user:private@example.com',
    'curl -H "Authorization: Token private" https://example.com',
    'curl -H "Cookie: session=private; auth=private" https://example.com',
    'curl -u user:private https://example.com',
    'curl --user=user:private https://example.com',
    'curl --user "user:private" https://example.com',
    'DATABASE_URL=postgres://user:private@localhost/app npm test',
    'npm config set //registry.npmjs.org/:_authToken=private',
    "API_TOKEN=private node run.js --password 'private string' --api-key=private",
    'echo sk-private01234567890abcdef'
  ]) {
    const start = toolRunEventFromFrame({ kind: 'tool_call', name, args: { command } })
    const content = { command, stdout: '\x1b[31m' + command + '\x1b[0m', stderr: command, error: command }
    const end = toolRunEventFromFrame({ kind: 'tool_result', name, content: JSON.stringify(content), isError: true })
    assert.match(start.command.text, /\[redacted\]/)
    assert.doesNotMatch(JSON.stringify([start, end]), /private|\\u001b/i)
  }
})

test('only relevant numeric file and search statistics reach tool events', () => {
  for (const [name, fields, stats] of [
    ['read_workspace_file', { start_line: 2, end_line: 8 }, { kind: 'lines', start: 2, end: 8 }],
    ['read_project_file', { start_line: 0, end_line: 0 }, { kind: 'lines', start: 0, end: 0 }],
    ['list_project_files', { total_entries: 12 }, { kind: 'entries', count: 12 }],
    ['list_workspace_files', { totalEntries: 4 }, { kind: 'entries', count: 4 }],
    ['write_project_file', { bytes_written: 27 }, { kind: 'bytes', count: 27 }],
    ['write_project_file', { after_content: '你好' }, { kind: 'bytes', count: 6 }],
    ['edit_workspace_file', { replacements: 2 }, { kind: 'replacements', count: 2 }],
    ['patch_project_file', { patches_applied: 3 }, { kind: 'patches', count: 3 }],
    ['glob_search', { total_matches: 0 }, { kind: 'matches', count: 0 }],
    ['grep_workspace', { total_matches: 11, truncated: true }, { kind: 'matches', count: 11, truncated: true }]
  ]) {
    const content = JSON.stringify({ ...fields, content: 'private', matches: ['private'], patches: ['private'], command: 'private' })
    assert.deepEqual(toolRunEventFromFrame({ kind: 'tool_result', name, content }), { type: 'tool_end', name, stats })
  }
  for (const [name, content, isError] of [
    ['mcp_call', { total_matches: 1, bytes_written: 5 }],
    ['read_workspace_file', { start_line: 8, end_line: 1 }],
    ['grep_search', { total_matches: -1 }],
    ['grep_workspace', { total_matches: '42' }],
    ['glob_workspace', { total_matches: 0.5 }],
    ['write_workspace_file', { bytes_written: Number.MAX_SAFE_INTEGER + 1 }],
    ['list_project_files', '{"total_entries":3'],
    ['edit_project_file', { replacements: 1 }, true]
  ]) {
    assert.equal(toolRunEventFromFrame({ kind: 'tool_result', name, content, isError }).stats, undefined)
  }
})

test('write_active_terminal previews the typed text and stays bare while polling', () => {
  assert.equal(buildToolRunSummary('write_active_terminal', { text: 'pnpm test', execute: true }), 'pnpm test')
  assert.equal(buildToolRunSummary('write_active_terminal', { text: '' }), '')
})

test('fetch_webpage shows only the first host and the number of extra URLs', () => {
  assert.equal(buildToolRunSummary('fetch_webpage', { urls: ['https://example.com/docs'] }), 'example.com')
  assert.equal(
    buildToolRunSummary('fetch_webpage', { urls: ['https://a.com', 'https://b.com'] }),
    'a.com +1'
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

test('short titles identify projects and empty to-do updates without exposing unknown arguments', () => {
  assert.equal(buildToolRunSummary('mcp__mcp_chrome_dev__evaluate_script__4tz2u5', { script: 'x' }), '')
  assert.equal(buildToolRunSummary('rebuild_project', { project_id: 'p' }), 'p')
  assert.equal(buildToolRunSummary('manage_todo_list', { items: [] }), '0/0')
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

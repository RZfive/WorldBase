import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { h, ref } from 'vue'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const AskUserPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/AskUserPanel.vue', import.meta.url))
const ChatAttentionPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ChatAttentionPanel.vue', import.meta.url))
const SudoPasswordPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/SudoPasswordPanel.vue', import.meta.url))
const AuthRequestBlock = await loadSetupComponent(new URL('../src/renderer/components/chat/blocks/AuthRequestBlock.vue', import.meta.url))
const AuthPermissionPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/AuthPermissionPanel.vue', import.meta.url))
const PinnedTodoPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/PinnedTodoPanel.vue', import.meta.url))
const ChatInput = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ChatInput.vue', import.meta.url))
const RoomLocalAgentDialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/RoomLocalAgentDialog.vue', import.meta.url))
const LocalGroupSettingsDialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LocalGroupSettingsDialog.vue', import.meta.url))
const GroupMembersPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/GroupMembersPanel.vue', import.meta.url))
const ExecutionDisclosure = await loadSetupComponent(new URL('../src/renderer/components/chat/blocks/ExecutionDisclosure.vue', import.meta.url))

function cssRule (source, selector) {
  const start = source.indexOf(`${selector} {`)
  assert.notEqual(start, -1, `missing CSS rule ${selector}`)
  const bodyStart = source.indexOf('{', start)
  let depth = 0
  for (let index = bodyStart; index < source.length; index++) {
    if (source[index] === '{') depth++
    if (source[index] === '}') {
      depth--
      if (depth === 0) return source.slice(bodyStart + 1, index)
    }
  }
  throw new Error(`unterminated CSS rule ${selector}`)
}

test('attention cards expand while their scroll belongs to the card body', async () => {
  const [chatPanel, askPanel, todoPanel, authPanel, sudoPanel] = await Promise.all([
    readFile(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/components/chat/layout/AskUserPanel.vue', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/components/chat/layout/PinnedTodoPanel.vue', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/components/chat/layout/AuthPermissionPanel.vue', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/components/chat/layout/SudoPasswordPanel.vue', import.meta.url), 'utf8')
  ])

  const attentionZone = cssRule(chatPanel, '.chat-attention-zone')
  assert.match(attentionZone, /overflow:\s*visible/)
  assert.doesNotMatch(attentionZone, /overflow-y:\s*auto/)
  assert.doesNotMatch(attentionZone, /max-height:/)

  assert.match(cssRule(askPanel, '.ask-scroll'), /overflow-y:\s*auto/)
  assert.match(cssRule(todoPanel, '.todo-scroll'), /overflow-y:\s*auto/)
  assert.match(cssRule(authPanel, '\n.auth-detail-body'), /overflow-y:\s*auto/)
  assert.match(cssRule(sudoPanel, '.sudo-detail-body'), /overflow-y:\s*auto/)
})

test('Bot and side chat controls float without resizing the message viewport', async () => {
  const botPanel = await readFile(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url), 'utf8')
  assert.match(botPanel, /class="compose-area column"[^>]*>\s*<div[^>]+class="attention-float">\s*<slot name="attention"/)
  assert.match(cssRule(botPanel, '.compose-area'), /position:\s*relative/)
  const attention = cssRule(botPanel, '.attention-float')
  assert.match(attention, /position:\s*absolute/)
  assert.match(attention, /bottom:\s*100%/)
  assert.match(attention, /pointer-events:\s*none/)
  assert.match(attention, /--chat-detail-limit:[^;]+var\(--bot-content-height\)/)
  assert.match(attention, /--chat-task-position:\s*absolute/)
  assert.match(botPanel, /'--chat-dock-overlap': attentionHeight/)
  assert.match(cssRule(botPanel, '.activity-scroll::after, .recap::after'), /height:\s*var\(--chat-dock-overlap\)/)
  assert.match(cssRule(botPanel, '\n.chat'), /--chat-input-card-inset:\s*0px/)

  const sideChat = await readFile(new URL('../src/renderer/components/workspace/tabs/SideChatTab.vue', import.meta.url), 'utf8')
  assert.match(sideChat, /const chatDock = useChatDock\(\)/)
  assert.match(sideChat, /ref="chatDock" class="side-chat-dock">\s*<div class="side-chat-attention"/)
  assert.match(cssRule(sideChat, '.side-chat-dock'), /position:\s*absolute/)
  assert.match(cssRule(sideChat, '.side-chat-attention'), /--chat-task-position:\s*absolute/)
  assert.match(cssRule(sideChat, '.side-chat'), /--chat-input-card-inset:\s*100px/)
})

test('only manual approvals and handoffs surface ahead of an unfinished answer or progress', async t => {
  const panel = rendererFixture(t).mount(ChatAttentionPanel, {
    authRequest: null, sudoRequest: null, isLoading: true,
    requests: [{ requestId: 'question', questions: [{ id: 'q', question: 'Target?', options: [] }] }],
    items: [{ id: 1, title: 'Check the build', status: 'in-progress' }]
  })
  assert.equal(panel.state.expandedPanel, 'ask')
  panel.state.togglePanel('todo')
  assert.equal(panel.state.expandedPanel, 'todo')
  panel.props.authRequest = { requestId: 'auth', title: 'Build', detail: 'pnpm build', reviewStatus: 'reviewing' }
  await flush()
  assert.equal(panel.state.expandedPanel, 'todo')
  panel.state.togglePanel('ask')
  assert.equal(panel.state.expandedPanel, 'ask')
  panel.props.authRequest = { ...panel.props.authRequest, requestId: 'auth-2' }
  await flush()
  assert.equal(panel.state.expandedPanel, 'ask')
  panel.props.authRequest = { ...panel.props.authRequest, reviewStatus: 'manual' }
  await flush()
  assert.equal(panel.state.expandedPanel, 'auth')
  panel.props.sudoRequest = { requestId: 'password', command: 'Inspect' }
  panel.props.authRequest = null
  await flush()
  assert.equal(panel.state.expandedPanel, 'sudo')
  panel.props.sudoRequest = null
  await flush()
  assert.equal(panel.state.expandedPanel, 'ask')
  panel.props.requests = []
  await flush()
  assert.equal(panel.state.expandedPanel, null)
})

test('model review starts quietly, supports intervention and does not open a subsequent review', async t => {
  const request = { requestId: 'first', title: 'Build', detail: 'pnpm build', reviewStatus: 'reviewing' }
  const panel = rendererFixture(t).mount(ChatAttentionPanel, {
    authRequest: request, isLoading: true, requests: [], items: []
  })
  assert.equal(panel.state.expandedPanel, null)
  panel.state.togglePanel('auth')
  assert.equal(panel.state.expandedPanel, 'auth')
  panel.props.authRequest = { ...request, requestId: 'next' }
  await flush()
  assert.equal(panel.state.expandedPanel, null)
  panel.props.authRequest = { ...request, requestId: 'next', reviewStatus: undefined }
  await flush()
  assert.equal(panel.state.expandedPanel, 'auth')
})

test('a password cannot be reused after hiding the prompt or changing requests', async t => {
  const responses = []
  const panel = rendererFixture(t).mount(SudoPasswordPanel, {
    request: { requestId: 'one', command: 'Inspect' }, expanded: true, pendingCount: 2,
    onRespond: (...args) => responses.push(args)
  })
  panel.state.passwordInput = 'example'
  panel.props.expanded = false
  await flush()
  assert.equal(panel.state.passwordInput, '')
  panel.props.expanded = true
  await flush()
  panel.state.passwordInput = 'example'
  panel.props.request = { requestId: 'two', command: 'Inspect' }
  await flush()
  panel.state.confirm()
  assert.deepEqual(responses, [])
  panel.state.cancel()
  assert.deepEqual(responses, [['two', null]])
})

test('ask user and todo panels honor controlled expansion', async t => {
  const fixture = rendererFixture(t)
  const ask = fixture.mount(AskUserPanel, {
    expanded: true,
    requests: [{
      requestId: 'ask-1',
      questions: [
        { id: 'q1', question: 'First?', options: ['Yes', 'No'] },
        { id: 'q2', question: 'Second?', options: ['A', 'B'] }
      ]
    }]
  })
  const todo = fixture.mount(PinnedTodoPanel, {
    expanded: true,
    isLoading: false,
    items: [
      { id: 1, title: 'First task', status: 'completed' },
      { id: 2, title: 'Second task', status: 'in-progress' }
    ]
  })
  await flush()

  assert.equal(ask.state.collapsed, false)
  assert.equal(todo.state.collapsed, false)
})

test('ask user panel merges every pending member request and submits each independently', async t => {
  const fixture = rendererFixture(t)
  const submissions = []
  const ask = fixture.mount(AskUserPanel, {
    expanded: true,
    requests: [
      {
        requestId: 'ask-a',
        questions: [
          { id: 'q1', question: 'Ship now?', options: ['Yes', 'No'] },
          { id: 'q2', question: 'Which target?', options: ['Desktop', 'Mobile'] }
        ]
      },
      {
        requestId: 'ask-b',
        questions: [
          { id: 'q1', question: 'Run the regression suite?', options: ['Run all', 'Run focused'] }
        ]
      }
    ],
    onSubmit: (requestId, answers) => submissions.push({ requestId, answers })
  })
  await flush()

  assert.equal(ask.state.questionEntries.length, 3)
  for (const entry of ask.state.questionEntries) {
    ask.state.pickOption(entry.key, entry.question.options[0])
  }
  ask.state.submit()

  assert.deepEqual(submissions, [
    {
      requestId: 'ask-a',
      answers: [
        { questionId: 'q1', selectedOption: 'Yes', customAnswer: null },
        { questionId: 'q2', selectedOption: 'Desktop', customAnswer: null }
      ]
    },
    {
      requestId: 'ask-b',
      answers: [
        { questionId: 'q1', selectedOption: 'Run all', customAnswer: null }
      ]
    }
  ])
})

test('ask user panel unblocks a completed request without waiting for other members', async t => {
  const fixture = rendererFixture(t)
  const submissions = []
  const ask = fixture.mount(AskUserPanel, {
    expanded: true,
    requests: [
      {
        requestId: 'ask-ready',
        questions: [{ id: 'q1', question: 'Ship now?', options: ['Yes', 'No'] }]
      },
      {
        requestId: 'ask-waiting',
        questions: [
          { id: 'q1', question: 'Which target?', options: ['Desktop', 'Mobile'] },
          { id: 'q2', question: 'Run all tests?', options: ['Yes', 'No'] }
        ]
      }
    ],
    onSubmit: (requestId, answers) => submissions.push({ requestId, answers })
  })
  await flush()

  ask.state.pickOption('ask-ready:q1', 'Yes')
  ask.state.submit()
  assert.deepEqual(submissions, [{
    requestId: 'ask-ready',
    answers: [{ questionId: 'q1', selectedOption: 'Yes', customAnswer: null }]
  }])

  ask.state.pickOption('ask-waiting:q1', 'Mobile')
  ask.state.pickOption('ask-waiting:q2', 'No')
  ask.state.submit()
  assert.deepEqual(submissions[1], {
    requestId: 'ask-waiting',
    answers: [
      { questionId: 'q1', selectedOption: 'Mobile', customAnswer: null },
      { questionId: 'q2', selectedOption: 'No', customAnswer: null }
    ]
  })
})

test('the invite dialog is centered without dimming or blurring the chat', async () => {
  const source = await readFile(new URL('../src/renderer/components/chat/layout/RoomLocalAgentDialog.vue', import.meta.url), 'utf8')
  const dialog = cssRule(source, '.room-agent-dialog')
  const backdrop = cssRule(source, '.room-agent-dialog::backdrop')
  assert.match(dialog, /position:\s*fixed/)
  assert.match(dialog, /inset:\s*0;/)
  assert.match(dialog, /margin:\s*auto/)
  assert.match(backdrop, /background:\s*transparent/)
  assert.doesNotMatch(backdrop, /backdrop-filter/)
})

test('the activity disclosure collapses at completion and can be reopened', async t => {
  const fixture = rendererFixture(t)
  const status = ref('running')
  const disclosure = ref(null)
  fixture.mount({
    render: () => h(ExecutionDisclosure, {
      ref: disclosure, title: 'Work', status: status.value, collapseOnSettle: true
    }, { default: () => 'Tool activity' })
  }, {})
  const state = disclosure.value.$.setupState
  state.toggleExpanded()
  assert.equal(state.expanded, true)
  status.value = 'completed'
  await flush()
  assert.equal(state.expanded, false)
  state.toggleExpanded()
  assert.equal(state.expanded, true)
})

test('the invite dialog can reuse the same CLI for several roles and remove a Worker independently', async t => {
  const fixture = rendererFixture(t)
  const invites = []
  const joined = []
  const removals = []
  fixture.window.electronAPI = {
    async getRoomLocalWorkspace () { return { path: '/room', source: 'group' } },
    async discoverLocalAgents () { return [{ agentId: 'local_cli_codex', name: 'Codex', kind: 'codex', available: true }] },
    async inviteRoomLocalWorker (agentId, groupId, options) {
      invites.push({ agentId, groupId, ...options })
      return { worker: { id: `local_worker_codex_0000000${invites.length}`, kind: 'codex', ...options } }
    },
    async removeRoomLocalWorker (groupId, workerId) { removals.push([groupId, workerId]) }
  }
  const previous = { id: 'existing-worker', kind: 'codex', role: 'Reviewer', exitAfterTask: false }
  const { state } = fixture.mount(RoomLocalAgentDialog, { groupId: 'room', workers: [previous], onJoined: name => joined.push(name) })
  await flush()
  assert.equal(state.selectedId, 'local_cli_codex')
  assert.equal(state.canJoin, false)
  state.role = 'Implementer'
  state.instructions = 'Limit edits to the UI.'
  await state.join()
  state.role = 'Tester'
  state.exitAfterTask = true
  await state.join()
  await state.removeWorker(previous)
  assert.deepEqual(invites.map(invite => [invite.agentId, invite.role, invite.instructions, invite.exitAfterTask]), [
    ['local_cli_codex', 'Implementer', 'Limit edits to the UI.', false],
    ['local_cli_codex', 'Tester', '', true]
  ])
  assert.deepEqual(joined, ['Implementer-00000001', 'Tester-00000002'])
  assert.deepEqual(removals, [['room', previous.id]])
})

test('group settings own the working folder, authorization mode and local agent roster', async t => {
  const fixture = rendererFixture(t)
  const invites = []
  const removals = []
  const authChanges = []
  const changed = []
  const previous = { id: 'existing-worker', kind: 'codex', role: 'Reviewer', exitAfterTask: false }
  const group = {
    id: 'room',
    name: 'Product room',
    coordinatorAgentId: 'default',
    memberAgentIds: ['default'],
    maxRounds: 3,
    maxParallelWorkers: 2,
    localWorkers: [previous]
  }
  fixture.window.electronAPI = {
    async getRoomLocalWorkspace () { return { path: '/room/project', source: 'project' } },
    async pickFolderWorkspace () { return { canceled: false, rootPath: '/room/next', rootName: 'next' } },
    async setRoomLocalWorkspace (groupId, rootPath, rootName) {
      return { ...group, workspaceRoot: rootPath, workspaceRootName: rootName }
    },
    async discoverLocalAgents () {
      return [{ agentId: 'local_cli_codex', name: 'Codex', kind: 'codex', available: true }]
    },
    async inviteRoomLocalWorker (agentId, groupId, options) {
      invites.push({ agentId, groupId, ...options })
      const worker = { id: 'local_worker_codex_00000001', kind: 'codex', ...options }
      return { worker, group: { ...group, localWorkers: [...group.localWorkers, worker] } }
    },
    async removeRoomLocalWorker (groupId, workerId) {
      removals.push([groupId, workerId])
      return { group: { ...group, localWorkers: [] }, removed: true }
    }
  }
  const { state } = fixture.mount(LocalGroupSettingsDialog, {
    open: true,
    group,
    authMode: 'strict',
    workers: [previous],
    onAuthModeChange: value => authChanges.push(value),
    onChanged: value => changed.push(value)
  })
  await flush()

  assert.equal(state.workspace.path, '/room/project')
  assert.equal(state.canOpenInvite, true)
  state.openInvite()
  await flush()
  assert.equal(state.selectedAgentId, 'local_cli_codex')
  assert.equal(state.canJoin, false)
  state.role = 'Tester'
  state.modelId = ' test-codex-model '
  state.reasoningEffort = 'high'
  state.exitAfterTask = true
  await state.joinAgent()
  assert.deepEqual(invites, [])
  await state.chooseWorkspace()
  await state.joinAgent()
  assert.equal(state.inviteOpen, false)
  state.setAuthMode('auto')
  await state.removeWorker(previous)

  assert.deepEqual(invites, [{
    agentId: 'local_cli_codex',
    groupId: 'room',
    role: 'Tester',
    instructions: '',
    exitAfterTask: true,
    modelId: 'test-codex-model',
    reasoningEffort: 'high'
  }])
  assert.deepEqual(removals, [['room', 'existing-worker']])
  assert.deepEqual(authChanges, ['auto'])
  assert.equal(state.workspace.path, '/room/next')
  assert.equal(changed.length, 3)
  assert.equal(changed[0].workspaceRoot, '/room/next')
})

test('each member Agent branch can collapse independently', async t => {
  const fixture = rendererFixture(t)
  const { state } = fixture.mount(GroupMembersPanel, {
    group: {
      id: 'room',
      name: 'Product room',
      coordinatorAgentId: 'agent-a',
      memberAgentIds: ['agent-a', 'agent-b'],
      localWorkers: []
    },
    agents: [
      { id: 'agent-a', name: 'Planner' },
      { id: 'agent-b', name: 'Reviewer' }
    ],
    localWorkers: []
  })

  assert.equal(state.isAgentBranchCollapsed('room:local'), false)
  state.toggleAgentBranch('room:local')
  assert.equal(state.isAgentBranchCollapsed('room:local'), true)
  state.toggleAgentBranch('room:local')
  assert.equal(state.isAgentBranchCollapsed('room:local'), false)
})

test('the approval panel shows model review, handoff and regular authorization without blocking intervention', async t => {
  const fixture = rendererFixture(t)
  const responses = []
  const request = { requestId: 'request', title: 'Edit', detail: 'file' }
  const panel = fixture.mount(AuthPermissionPanel, {
    request: { ...request, reviewStatus: 'reviewing' },
    pendingCount: 1,
    onRespond: (...args) => responses.push(args)
  })
  assert.equal(panel.state.statusLabel, '模型审批中')
  assert.equal(panel.state.collapsed, true)
  panel.props.request = { ...request, conversationId: 'bot:atlas', reviewStatus: 'reviewing' }
  assert.equal(panel.state.botExpiryHint, '')
  assert.doesNotMatch(panel.state.stripLabel, /Edit/)
  panel.state.toggleCollapsed()
  assert.equal(panel.state.collapsed, false)
  panel.state.deny()
  assert.deepEqual(responses, [['request', false]])
  panel.props.request = { ...request, conversationId: 'bot:atlas', reviewStatus: 'manual' }
  assert.equal(panel.state.statusLabel, '需要你确认')
  assert.match(panel.state.botExpiryHint, /5 分钟后失效/)
  panel.props.request = { ...request, requestId: 'other' }
  assert.equal(panel.state.botExpiryHint, '')
  assert.equal(panel.state.statusLabel, '等待授权')
})

test('manual approval explains the handoff in the existing hint without exposing unrecognized reasons', t => {
  const request = { requestId: 'one', title: 'Edit', detail: 'file', reviewStatus: 'manual' }
  const panel = rendererFixture(t).mount(AuthPermissionPanel, { request, pendingCount: 1 })
  assert.equal(panel.state.reviewHint, '')
  for (const [reviewReason, expected] of [
    ['manual', /模型建议/], ['timeout', /超时/], ['unavailable', /不可用/],
    ['invalid_response', /无法识别/], ['incomplete', /未能完成/], ['sensitive', /未发送/],
    ['missing_intent', /原始请求/], ['budget', /预算/], ['required', /本人确认/]
  ]) {
    panel.props.request = { ...request, reviewReason }
    assert.match(panel.state.reviewHint, expected)
    assert.equal(panel.state.translatedDetail, 'file')
  }
  panel.props.request = { ...request, reviewReason: 'untrusted message' }
  assert.equal(panel.state.reviewHint, '')
  panel.props.request = { ...request, reviewReason: 'timeout', reviewStatus: 'reviewing' }
  assert.match(panel.state.reviewHint, /正在审批/)
  panel.props.request = { ...request, reviewReason: 'manual', windowsElevation: true }
  assert.equal(panel.state.reviewHint, '')
})

test('approval panels and history use host operation scope and retain the actual arguments', t => {
  const fixture = rendererFixture(t)
  const detail = 'command="echo coding_verify"'
  const request = { requestId: 'shell', title: 'Tool run_shell_command requires authorization', detail }
  const panel = fixture.mount(AuthPermissionPanel, { request, pendingCount: 1 })
  const card = fixture.mount(AuthRequestBlock, { block: { ...request, kind: 'auth_request', status: 'approved' } })
  assert.equal(panel.state.scopeHint, card.state.scopeHint)
  assert.equal(panel.state.translatedDetail, detail)
  assert.match(panel.state.scopeHint, /修改本机文件.*本次操作/)
  assert.doesNotMatch(panel.state.scopeHint, /副本/)
  for (const [name, expected] of [
    ['coding_verify', /临时副本.*不会写回/],
    ['install_dependencies', /包仓库.*禁用安装脚本/],
    ['coding_fix_dependencies', /实际安装/],
    ['rebuild_project', /修改项目/],
    ['run_local_agent', /第三方模型.*写权限/],
    ['write_active_terminal', /专用终端/],
    ['mcp__internal__tool', /本次调用/]
  ]) {
    panel.props.request = { ...request, title: '工具 ' + name + ' 需要授权' }
    assert.match(panel.state.scopeHint, expected, name)
  }
  panel.props.request = { ...request, title: 'Edit' }
  assert.equal(panel.state.scopeHint, '')
  panel.props.request = { ...request, purpose: 'team_package' }
  assert.equal(panel.state.scopeHint, '')
  panel.props.request = { ...request, purpose: 'room_workspace' }
  assert.match(panel.state.scopeHint, /本次任务/)
})

test('the Windows elevation card preserves every command line and denies only that request', t => {
  const responses = []
  const detail = 'Command:   Start-Process msiexec -Verb RunAs\nFile:   安装包.msi'
  const panel = rendererFixture(t).mount(AuthPermissionPanel, {
    request: { requestId: 'windows', title: 'Windows', detail, windowsElevation: true, reviewStatus: 'manual' },
    pendingCount: 1,
    onRespond: (...args) => responses.push(args)
  })
  assert.equal(panel.state.statusLabel, '需要你确认')
  assert.equal(panel.state.translatedDetail, detail)
  panel.state.deny()
  assert.deepEqual(responses, [['windows', false]])
})

test('the composer keeps the chosen mode visible during review and cannot reuse an open picker in another chat', async t => {
  const changes = []
  const composer = rendererFixture(t).mount(ChatInput, {
    modelValue: '', conversationId: 'chat', isLoading: false,
    pendingImages: [], pendingFiles: [], isUploadingFiles: false,
    uploadFeedback: '', workspaceVisible: false, authMode: 'review',
    authReviewStatus: 'reviewing', pendingAuthCount: 1,
    'onUpdate:authMode': mode => changes.push(mode)
  })
  assert.match(composer.state.authButtonLabel, /自动审批.*模型审批中/)
  assert.equal(composer.state.waitingForAuth, false)
  composer.props.authReviewStatus = 'manual'
  assert.equal(composer.state.waitingForAuth, true)
  composer.state.authPickerOpen = true
  assert.equal(composer.state.composerExpanded, true)
  composer.props.conversationId = 'other'
  await flush()
  assert.equal(composer.state.authPickerOpen, false)
  composer.state.selectAuthMode('auto')
  assert.deepEqual(changes, [])
  composer.state.authPickerOpen = true
  composer.state.selectAuthMode('strict')
  assert.deepEqual(changes, ['strict'])
})

test('full access requires an explicit choice, closed and embedded pickers cannot grant it', async t => {
  const changes = []
  const composer = rendererFixture(t).mount(ChatInput, {
    modelValue: '', conversationId: 'chat', isLoading: false, pendingImages: [], pendingFiles: [],
    isUploadingFiles: false, uploadFeedback: '', workspaceVisible: false, authMode: 'review',
    allowFullAccess: true, 'onUpdate:authMode': mode => changes.push(mode)
  })
  assert.deepEqual(composer.state.availableAuthModes, ['strict', 'review', 'full'])
  composer.state.authPickerOpen = true
  composer.state.selectAuthMode('full')
  assert.equal(composer.state.confirmingFull, true)
  assert.deepEqual(changes, [])
  composer.props.conversationId = 'other'
  await flush()
  composer.state.selectAuthMode('full', true)
  assert.deepEqual(changes, [])
  composer.state.authPickerOpen = true
  composer.state.selectAuthMode('full')
  composer.state.selectAuthMode('full', true)
  assert.deepEqual(changes, ['full'])
  composer.props.allowFullAccess = false
  await flush()
  composer.state.authPickerOpen = true
  composer.state.selectAuthMode('full', true)
  assert.deepEqual(changes, ['full'])
  assert.deepEqual(composer.state.availableAuthModes, ['strict', 'review', 'auto'])
})

test('the shared main button stops an active room while Enter sends a clarification', async t => {
  const fixture = rendererFixture(t)
  const actions = []
  fixture.window.electronAPI = {
    async injectGroupClarification (...args) {
      actions.push(args)
      return { injected: true }
    }
  }
  const props = {
    modelValue: 'Please check the result',
    isLoading: true,
    pendingImages: [],
    pendingFiles: [],
    isUploadingFiles: false,
    uploadFeedback: '',
    workspaceVisible: false,
    authMode: 'strict',
    isGroupConversation: true,
    selectedGroupId: 'room',
    activeGroupSessionId: 'run',
    onStop: () => actions.push('stop'),
    onSend: () => actions.push('send')
  }
  const composer = fixture.mount(ChatInput, props)
  composer.state.handlePrimaryAction()
  composer.state.handleKeydown({ key: 'Enter', preventDefault () {} })
  await flush()
  const emptyComposer = fixture.mount(ChatInput, { ...props, modelValue: '' })
  emptyComposer.state.handleKeydown({ key: 'Enter', preventDefault () {} })
  emptyComposer.state.handlePrimaryAction()
  const idleComposer = fixture.mount(ChatInput, { ...props, isLoading: false })
  idleComposer.state.handlePrimaryAction()

  assert.deepEqual(actions, ['stop', ['run', 'room', 'Please check the result'], 'stop', 'send'])
  const source = await readFile(new URL('../src/renderer/components/chat/layout/ChatInput.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /room-stop-btn/)
  assert.match(source, /stopping: props\.isLoading/)
})

test('group settings stay mounted on their own state and open as a drawer under the title row', async () => {
  const [chatPanel, localSettings] = await Promise.all([
    readFile(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/components/chat/layout/LocalGroupSettingsDialog.vue', import.meta.url), 'utf8')
  ])

  assert.match(chatPanel, /const localGroupSettingsOpen = ref\(false\)/)
  assert.match(chatPanel, /<LocalGroupSettingsDialog\s+:open="localGroupSettingsOpen"/)
  assert.doesNotMatch(chatPanel, /<LocalGroupSettingsDialog\s+v-if=/)

  // The drawer is drawn in place, inside the chat panel's drawer slot. The
  // slot is the grid row under the title, so the drawer cannot cover the
  // title row; it lets clicks through to the chat, the drawer takes them back.
  assert.doesNotMatch(localSettings, /<Teleport/)
  assert.match(cssRule(chatPanel, '.chat-panel-drawer-slot'), /grid-row:\s*2/)
  assert.match(cssRule(chatPanel, '.chat-panel-drawer-slot'), /pointer-events:\s*none/)
  assert.match(cssRule(localSettings, '.local-group-settings-drawer'), /pointer-events:\s*auto/)
  // Square along its top edge: it meets the title row as a flush panel, not a card.
  assert.doesNotMatch(cssRule(localSettings, '.local-group-settings-drawer'), /border-top-left-radius/)
})

test('live chat sends a correction once, keeps Stop independent and protects newer drafts', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  const reply = Promise.withResolvers()
  fixture.window.electronAPI = {
    steerChatStream (...args) {
      calls.push(args)
      return reply.promise
    }
  }
  const props = {
    modelValue: '改成中文', conversationId: 'a', activeStreamSessionId: 'stream-a',
    isLoading: true, pendingImages: [], pendingFiles: [], isUploadingFiles: false,
    uploadFeedback: '', workspaceVisible: false, authMode: 'strict',
    onStop: () => calls.push('stop'), onSend: () => calls.push('send'),
    'onUpdate:modelValue': value => calls.push(['draft', value])
  }
  const composer = fixture.mount(ChatInput, props)
  const enter = { key: 'Enter', preventDefault () {} }
  assert.equal(composer.state.showSteerButton, true)
  composer.state.handleKeydown({ ...enter, shiftKey: true })
  composer.state.handleKeydown({ ...enter, isComposing: true })
  composer.state.handleKeydown(enter)
  composer.state.submitComposer()
  composer.state.handlePrimaryAction()
  assert.deepEqual(calls, [['stream-a', '改成中文'], 'stop'])
  assert.equal(composer.state.queuedClarifications[0].status, 'submitting')
  composer.props.modelValue = '下一条'
  reply.resolve({ queued: true })
  await flush()
  assert.deepEqual(composer.state.queuedClarifications.map(item => item.status), ['queued'])
  assert.equal(calls.length, 2)
  composer.state.submitComposer()
  await flush()
  assert.deepEqual(calls.slice(2), [['stream-a', '下一条'], ['draft', '']])

  fixture.window.electronAPI.steerChatStream = async () => ({ queued: false })
  composer.state.submitComposer()
  await flush()
  assert.deepEqual(composer.state.queuedClarifications.map(item => item.status), ['queued', 'queued', 'failed'])
  assert.equal(calls.length, 4)
  fixture.window.electronAPI.steerChatStream = async () => ({ queued: true })
  composer.state.submitComposer()
  composer.props.conversationId = 'b'
  composer.props.activeStreamSessionId = 'stream-b'
  await flush()
  assert.equal(calls.length, 4)
  assert.deepEqual(composer.state.queuedClarifications, [])
})

test('embedded composers isolate literal drafts, focus, file support and the mention picker from chat', async t => {
  const fixture = rendererFixture(t)
  const sends = []
  const attachments = []
  const draft = '[[project:abc|A]]  [[plugin:task]]\n  keep my indent'
  const input = fixture.mount(ChatInput, {
    embedded: true, modelValue: draft, placeholder: 'Describe a change', sendLabel: 'Apply',
    onAddAttachments: files => attachments.push(files),
    onEditorKeydown: e => { if (e.key === 'Enter' && e.picking) e.preventDefault() },
    onSend: () => sends.push('send'), onStop: () => sends.push('stop')
  })
  assert.equal(input.state.plainDraftText, draft)
  assert.equal(input.state.buildTaggedDraftValue(draft), draft)
  assert.deepEqual(input.state.projectTags, [])
  assert.equal(input.state.primaryActionLabel, 'Apply')
  assert.equal(input.state.messagePlaceholder, 'Describe a change')
  let focuses = 0
  input.state.textareaRef = { focus: () => focuses++, blur: () => {} }
  fixture.window.dispatchEvent({ type: 'world:focus-composer' })
  assert.equal(focuses, 0)
  input.state.handleFocusComposerRequest()
  assert.equal(focuses, 1)
  const text = 'A'.repeat(2400)
  input.state.handlePaste({ clipboardData: { files: [], getData: () => text },
    preventDefault: () => assert.fail('plain text paste should stay inline') })
  input.state.handleDrop({ dataTransfer: { files: [{}] } })
  assert.deepEqual(attachments, [])
  const enter = picking => input.state.handleKeydown({
    key: 'Enter', picking, preventDefault () { this.defaultPrevented = true }
  })
  enter(true)
  input.props.sendDisabled = true
  enter(false)
  input.props.sendDisabled = false
  input.props.disabled = true
  enter(false)
  assert.deepEqual(sends, [])
  input.props.disabled = false
  enter(false)
  input.props.isLoading = true
  input.state.handlePrimaryAction()
  assert.deepEqual(sends, ['send', 'stop'])
  input.props.isLoading = false
  input.props.modelValue = ''
  assert.equal(input.state.canSubmit, false)
  input.props.hasContent = true
  assert.equal(input.state.canSubmit, true)
  input.props.forceExpanded = true
  assert.equal(input.state.composerExpanded, true)
  input.props.attachments = true
  const file = { name: 'report.md' }
  input.state.handleDrop({ dataTransfer: { files: [file] }, preventDefault () {}, stopPropagation () {} })
  assert.deepEqual(attachments, [[file]])
})

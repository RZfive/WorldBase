import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { messages } from '../src/locales/index.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Settings = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotSettingsDialog.vue', import.meta.url))
const AcceptanceSection = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotAcceptanceChecksSection.vue', import.meta.url))
const Triggers = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotTriggersSection.vue', import.meta.url))
const AskUser = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotAskUserDialog.vue', import.meta.url))
const Rail = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotMissionRail.vue', import.meta.url))
const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))

const goal = { id: 'a', title: 'Demo', status: 'active', openInterventions: [], nextTasks: [] }

async function mountSettings (t, value = {}, overrides = {}, events = {}) {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [{ agentId: 'codex', name: 'Codex', available: true }],
    listProjects: async () => [{ id: 'project-a', name: 'Orders' }],
    getMcpServers: async () => [{ id: 'mcp-a', name: 'MCP', enabled: true, transport: 'stdio' }],
    listSkills: async () => [{ id: 'qa', name: 'QA', description: 'Testing' }],
    getComputerUsePermissions: async () => ({ granted: false }),
    getBotWorkspaceInfo: async goalId => ({ goalId, rootPath: `/data/bot-workspaces/${goalId}`, entries: [], totalEntries: 0, truncated: false }),
    pickBotWorkspaceFiles: async () => ({ canceled: true, imported: [], skipped: [], failed: [] }),
    openBotWorkspaceFolder: async () => ({ ok: true }),
    ...overrides
  }
  const { state } = fixture.mount(Settings, { value, save: async () => {}, ...events })
  await flush()
  return state
}

test('Bot settings save extra folders, memory scopes, acceptance checks and local write', async t => {
  const picks = ['/extra/a', '/extra/a', '/extra/b']
  const saves = []
  const state = await mountSettings(t, {}, {
    pickBotExtraFolder: async () => picks.shift() ?? null
  }, {
    save: async patch => saves.push(structuredClone(patch))
  })
  state.navigate('workspace')
  assert.equal(state.extraFolderApiAvailable, true)
  await state.addExtraFolder()
  await state.addExtraFolder()
  await state.addExtraFolder()
  assert.deepEqual(state.draft.extraWorkspaceFolders, [
    { path: '/extra/a', mode: 'read' },
    { path: '/extra/b', mode: 'read' }
  ])
  state.setExtraFolderMode('/extra/a', 'read-write')
  state.removeExtraFolder('/extra/b')
  assert.deepEqual(state.draft.extraWorkspaceFolders, [{ path: '/extra/a', mode: 'read-write' }])

  state.draft.localAgentWriteEnabled = true
  state.navigate('mode')
  state.toggleMemoryScope('user')
  state.toggleMemoryScope('project')
  assert.deepEqual(state.draft.memoryShareScopes, ['agent', 'user'])

  state.updateAcceptanceChecks([
    { id: 'c1', kind: 'file_exists', description: 'Output exists', path: 'out.txt' },
    { id: 'c2', kind: 'file_contains', description: '', path: 'src/a.ts', pattern: 'export', flags: 'i' },
    { id: 'j1', kind: 'json_equals', description: '', path: 'data.json', jsonPath: 'count', value: null },
    { id: 'c3', kind: 'command', description: 'Tests', command: 'npm test', cwd: 'app', expectExitCode: 0, stdoutContains: 'pass', timeoutSeconds: 20 },
    { id: 'c4', kind: 'http', description: '', url: 'https://example.com/health', method: 'HEAD', expectStatus: 200, bodyContains: 'ok', timeoutSeconds: 10 }
  ])
  state.updateAcceptanceValueTexts({ j1: '{"count": 3}' })
  await state.commit()
  assert.equal(saves.length, 1)
  const patch = saves[0]
  assert.equal(patch.localAgentWriteEnabled, true)
  assert.deepEqual(patch.extraWorkspaceFolders, [{ path: '/extra/a', mode: 'read-write' }])
  assert.deepEqual(patch.memoryShareScopes, ['agent', 'user'])
  assert.deepEqual(patch.acceptanceChecks, [
    { id: 'c1', kind: 'file_exists', path: 'out.txt', description: 'Output exists' },
    { id: 'c2', kind: 'file_contains', path: 'src/a.ts', pattern: 'export', flags: 'i' },
    { id: 'j1', kind: 'json_equals', path: 'data.json', value: { count: 3 }, jsonPath: 'count' },
    { id: 'c3', kind: 'command', command: 'npm test', cwd: 'app', expectExitCode: 0, stdoutContains: 'pass', timeoutSeconds: 20, description: 'Tests' },
    { id: 'c4', kind: 'http', url: 'https://example.com/health', method: 'HEAD', expectStatus: 200, bodyContains: 'ok', timeoutSeconds: 10 }
  ])
})

test('Bot settings keep extended fields out of unchanged patches and validate acceptance checks', async t => {
  const saves = []
  const unchanged = await mountSettings(t, {
    id: 'g1',
    localAgentWriteEnabled: false,
    extraWorkspaceFolders: [],
    memoryShareScopes: ['agent', 'project'],
    acceptanceChecks: []
  }, {}, { save: async patch => saves.push(structuredClone(patch)) })
  await unchanged.commit()
  assert.equal(saves.length, 1)
  assert.equal('localAgentWriteEnabled' in saves[0], false)
  assert.equal('extraWorkspaceFolders' in saves[0], false)
  assert.equal('memoryShareScopes' in saves[0], false)
  assert.equal('acceptanceChecks' in saves[0], false)

  const invalidSaves = []
  const state = await mountSettings(t, { id: 'g2' }, {}, {
    save: async patch => invalidSaves.push(structuredClone(patch))
  })
  state.updateAcceptanceChecks([
    { id: 'j', kind: 'json_equals', description: '', path: 'data.json', jsonPath: '', value: 1 }
  ])
  state.updateAcceptanceValueTexts({ j: '{bad' })
  await state.commit()
  assert.match(state.error, /JSON/)
  assert.equal(invalidSaves.length, 0)

  state.updateAcceptanceValueTexts({ j: '2' })
  state.updateAcceptanceChecks([
    { id: 'f', kind: 'file_contains', description: '', path: 'a.txt', pattern: 'ok', flags: 'zz' }
  ])
  await state.commit()
  assert.match(state.error, /正则/)
  assert.equal(invalidSaves.length, 0)

  state.updateAcceptanceChecks([
    { id: 'h', kind: 'http', description: '', url: 'ftp://example.com', method: 'GET' }
  ])
  await state.commit()
  assert.match(state.error, /URL/)
  assert.equal(invalidSaves.length, 0)

  state.updateAcceptanceChecks([
    { id: 'e', kind: 'file_exists', description: '', path: '   ' }
  ])
  await state.commit()
  assert.match(state.error, /必填/)
  assert.equal(invalidSaves.length, 0)

  state.updateAcceptanceChecks([])
  await state.commit()
  assert.equal(state.error, '')
  assert.equal(invalidSaves.length, 1)
  assert.equal('acceptanceChecks' in invalidSaves[0], false)
})

test('Bot acceptance check editor creates stable ids and validates JSON inline', t => {
  const fixture = rendererFixture(t)
  let view
  const emittedChecks = []
  const emittedTexts = []
  view = fixture.mount(AcceptanceSection, {
    checks: [],
    texts: {},
    'onUpdate:checks': value => {
      emittedChecks.push(value)
      view.props.checks = value
    },
    'onUpdate:texts': value => {
      emittedTexts.push(value)
      view.props.texts = value
    }
  })
  const state = view.state
  state.addKind = 'json_equals'
  state.addCheck()
  assert.equal(emittedChecks.length, 1)
  const created = emittedChecks[0][0]
  assert.equal(created.kind, 'json_equals')
  assert.match(created.id, /^check_\d+_[a-z0-9]+$/)
  assert.equal(emittedTexts[0][created.id], 'null')

  state.updateValueText(created, '[1, 2]')
  assert.deepEqual(emittedTexts.at(-1)[created.id], '[1, 2]')
  assert.deepEqual(emittedChecks.at(-1)[0].value, [1, 2])
  assert.equal(state.isJsonValid(created), true)

  state.updateValueText(created, '{oops')
  assert.equal(emittedTexts.at(-1)[created.id], '{oops')
  assert.deepEqual(emittedChecks.at(-1)[0].value, [1, 2])
  assert.equal(state.isJsonValid(created), false)

  state.updateCheck(created.id, { path: 'data.json' })
  assert.equal(emittedChecks.at(-1)[0].path, 'data.json')

  state.removeCheck(created.id)
  assert.deepEqual(emittedChecks.at(-1), [])
  assert.equal(created.id in emittedTexts.at(-1), false)
})

function trigger (id, goalId, kind, extra = {}) {
  return {
    id, goalId, kind, title: id, enabled: true, cooldownMinutes: 5,
    createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z',
    ...(kind === 'file_changed' ? { path: 'notes.txt', pattern: 'TODO' } : {}),
    ...(kind === 'url_changed' ? { url: 'https://example.com', intervalMinutes: 15, condition: 'changed' } : {}),
    ...(kind === 'webhook' ? { token: 'secret-token' } : {}),
    ...extra
  }
}

test('Bot triggers load, filter by goal, subscribe to updates and clean up', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  let changed = null
  let cleanupCalls = 0
  const webhook = trigger('wh 1', 'g1', 'webhook')
  const fileTrigger = trigger('t1', 'g1', 'file_changed')
  const urlTrigger = trigger('t2', 'g1', 'url_changed')
  const initial = {
    triggers: [fileTrigger, urlTrigger, webhook, trigger('foreign', 'g2', 'file_changed')],
    events: [
      { id: 'e1', goalId: 'g1', triggerId: 't1', kind: 'file_changed', title: 't1', summary: 'changed', occurredAt: '2026-12-19T00:00:00Z' },
      { id: 'e2', goalId: 'g2', triggerId: 'foreign', kind: 'file_changed', title: 'foreign', summary: 'other', occurredAt: '2026-12-19T00:00:00Z' }
    ],
    runtime: { t1: { lastFiredAt: '2026-12-19T01:00:00Z', lastError: null }, 'wh 1': { lastError: 'boom' } },
    webhookBaseUrl: 'http://127.0.0.1:19500/',
    webhookError: null
  }
  fixture.window.electronAPI = {
    listBotTriggers: async goalId => { calls.push(goalId); return structuredClone(initial) },
    onBotTriggersChanged: callback => { changed = callback; return () => { cleanupCalls++ } }
  }
  const { state, app } = fixture.mount(Triggers, { goalId: 'g1' })
  await flush()
  assert.deepEqual(calls, ['g1'])
  assert.equal(state.unavailable, false)
  assert.deepEqual(state.triggers.map(item => item.id), ['t1', 't2', 'wh 1'])
  assert.equal(state.snapshot.events.length, 1)
  assert.equal(state.triggerSummary(urlTrigger), 'https://example.com · 每 15 分钟 · 内容有变化')
  assert.equal(state.webhookUrl(webhook), 'http://127.0.0.1:19500/hooks/bot/g1/wh%201')
  assert.equal(state.webhookToken(webhook), 'secret-token')
  assert.equal(state.runtimeOf('t1').lastFiredAt, '2026-12-19T01:00:00Z')
  assert.equal(state.runtimeOf('wh 1').lastError, 'boom')
  assert.equal(state.runtimeOf('t2'), null)
  assert.equal(typeof changed, 'function')

  // A broadcast that only contains another Bot's triggers is ignored.
  changed({ ...initial, triggers: [trigger('other', 'g2', 'webhook')], events: [] })
  assert.deepEqual(state.triggers.map(item => item.id), ['t1', 't2', 'wh 1'])

  changed({
    ...initial,
    triggers: [trigger('t9', 'g1', 'file_changed', { path: 'new.txt' })],
    events: []
  })
  assert.deepEqual(state.triggers.map(item => item.id), ['t9'])

  app.unmount()
  assert.equal(cleanupCalls, 1)
})

test('Bot triggers validate forms, save, toggle, delete and surface API errors', async t => {
  const fixture = rendererFixture(t)
  const saved = []
  const deleted = []
  let snapshot = {
    triggers: [trigger('t1', 'g1', 'file_changed')],
    events: [],
    runtime: {},
    webhookBaseUrl: 'http://127.0.0.1:19500',
    webhookError: null
  }
  let failSave = false
  let saveGate = null
  let nextSavedTrigger = null
  fixture.window.electronAPI = {
    listBotTriggers: async () => structuredClone(snapshot),
    saveBotTrigger: async (goalId, input) => {
      saved.push([goalId, structuredClone(input)])
      if (saveGate) await saveGate.promise
      if (failSave) throw new Error('disk full')
      if (nextSavedTrigger) {
        snapshot = { ...snapshot, triggers: [...snapshot.triggers, nextSavedTrigger] }
        nextSavedTrigger = null
      }
      return structuredClone(snapshot)
    },
    deleteBotTrigger: async (goalId, triggerId) => {
      deleted.push([goalId, triggerId])
      snapshot = { ...snapshot, triggers: snapshot.triggers.filter(item => item.id !== triggerId) }
      return structuredClone(snapshot)
    }
  }
  const { state } = fixture.mount(Triggers, { goalId: 'g1' })
  await flush()

  // file_changed validation and save
  state.title = 'Notes'
  await state.saveNew()
  assert.equal(state.formError, '请输入文件路径')
  assert.equal(saved.length, 0)
  state.filePath = ' notes.txt '
  state.filePattern = 'TODO'
  state.cooldownMinutes = '7'
  nextSavedTrigger = trigger('t-new', 'g1', 'file_changed', { path: 'notes.txt' })
  await state.saveNew()
  assert.equal(state.formError, '')
  assert.deepEqual(saved[0], ['g1', {
    goalId: 'g1', kind: 'file_changed', title: 'Notes', cooldownMinutes: 7, path: 'notes.txt', pattern: 'TODO'
  }])
  assert.deepEqual(state.triggers.map(item => item.id), ['t1', 't-new'])
  assert.equal(state.filePath, '')
  assert.equal(state.title, '')
  assert.equal(state.cooldownMinutes, 5)

  // url_changed validation and save
  state.setKind('url_changed')
  state.url = 'ftp://bad'
  await state.saveNew()
  assert.match(state.formError, /网址/)
  state.url = 'https://example.com/page'
  state.setCondition('match')
  state.urlPattern = ''
  await state.saveNew()
  assert.equal(state.formError, '匹配模式不能为空')
  state.urlPattern = '['
  await state.saveNew()
  assert.equal(state.formError, '匹配模式不是合法正则')
  state.urlPattern = 'ok'
  state.intervalMinutes = 'abc'
  await state.saveNew()
  assert.equal(state.formError, '请输入有效的数字')
  state.intervalMinutes = 30
  state.selector = 'main'
  await state.saveNew()
  const urlInput = saved.at(-1)[1]
  assert.equal(urlInput.kind, 'url_changed')
  assert.equal(urlInput.url, 'https://example.com/page')
  assert.equal(urlInput.condition, 'match')
  assert.equal(urlInput.pattern, 'ok')
  assert.equal(urlInput.intervalMinutes, 30)
  assert.equal(urlInput.selector, 'main')

  // webhook creation
  state.setKind('webhook')
  state.title = 'Notify'
  nextSavedTrigger = trigger('wh-new', 'g1', 'webhook', { token: 'tok-new' })
  await state.saveNew()
  const webhookInput = saved.at(-1)[1]
  assert.deepEqual(webhookInput, { goalId: 'g1', kind: 'webhook', title: 'Notify', cooldownMinutes: 5 })
  assert.equal(state.webhookToken(state.triggers.find(item => item.id === 'wh-new')), 'tok-new')

  // toggle and delete
  const fileTrigger = state.triggers.find(item => item.id === 't1')
  await state.toggleEnabled(fileTrigger, false)
  assert.equal(saved.at(-1)[1].id, 't1')
  assert.equal(saved.at(-1)[1].enabled, false)

  saveGate = Promise.withResolvers()
  const first = state.toggleEnabled(fileTrigger, false)
  const second = state.toggleEnabled(fileTrigger, false)
  await second
  assert.equal(saved.length, 5)
  saveGate.resolve()
  await first
  saveGate = null

  await state.removeTrigger(fileTrigger)
  assert.deepEqual(deleted, [['g1', 't1']])
  assert.equal(state.triggers.some(item => item.id === 't1'), false)

  // action failures stay in the panel
  failSave = true
  state.setKind('webhook')
  await state.saveNew()
  assert.match(state.error, /disk full/)
  failSave = false
  await state.saveNew()
  assert.equal(state.error, '')
})

test('Bot triggers degrade when the preload API is missing', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {}
  const { state } = fixture.mount(Triggers, { goalId: 'g1' })
  await flush()
  assert.equal(state.unavailable, true)
  await state.saveNew()
  await state.toggleEnabled(trigger('t1', 'g1', 'file_changed'), false)
  await state.removeTrigger(trigger('t1', 'g1', 'file_changed'))
  assert.equal(state.triggers.length, 0)
  assert.equal(state.error, '')
})

test('Bot panel shows pending capability requests for the active goal and resolves them once', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  let gate = null
  fixture.window.electronAPI = {
    resolveBotCapabilityRequest: async (goalId, requestId, decision) => {
      calls.push([goalId, requestId, decision])
      if (requestId === 'r4') throw new Error('denied')
      if (gate) await gate.promise
      return { goals: [] }
    }
  }
  const requests = [
    {
      id: 'r1', goalId: 'a', source: 'run', kind: 'bind_project', title: 'Bind Orders',
      summary: 'Bind the Orders project', reason: 'Needs project context',
      payload: { projectId: 'proj-1', title: 'Orders' }, status: 'pending', createdAt: '2026-12-19T00:00:00Z'
    },
    {
      id: 'r2', goalId: 'a', source: 'run', kind: 'set_model', title: 'Switch model',
      summary: 'Switch model', reason: '', payload: {}, status: 'approved', createdAt: '2026-12-19T00:00:00Z'
    },
    {
      id: 'r3', goalId: 'b', source: 'run', kind: 'other', title: 'Other Bot',
      summary: 'Other', reason: '', payload: {}, status: 'pending', createdAt: '2026-12-19T00:00:00Z'
    },
    {
      id: 'r4', goalId: 'a', source: 'conversation', kind: 'extra_folder', title: 'Add folder',
      summary: 'Add /extra', reason: 'Organize files', payload: { path: '/extra', mode: 'read' }, status: 'pending', createdAt: '2026-12-19T00:00:00Z'
    }
  ]
  const { state, props } = fixture.mount(Panel, {
    goal,
    snapshot: { capabilityRequests: requests, runs: [], reviews: [], changeSets: [], conversations: [] },
    saveSettings: async () => {}
  })
  assert.deepEqual(state.pendingCapabilityRequests.map(item => item.id), ['r1', 'r4'])
  assert.equal(state.describeBotRequest(requests[0], state.t), '绑定项目 · Orders · proj-1')
  assert.equal(state.describeBotRequest(requests[3], state.t), '额外文件夹 · 只读 · /extra')

  gate = Promise.withResolvers()
  const first = state.resolveCapabilityRequest(requests[0], 'approve')
  const duplicate = state.resolveCapabilityRequest(requests[0], 'reject')
  assert.equal(calls.length, 1)
  assert.equal(state.capabilityBusy.r1, true)
  gate.resolve()
  await first
  await duplicate
  assert.deepEqual(calls, [['a', 'r1', 'approve']])
  assert.deepEqual(state.pendingCapabilityRequests.map(item => item.id), ['r4'])
  assert.equal(state.capabilityBusy.r1, undefined)
  gate = null

  await state.resolveCapabilityRequest(requests[3], 'reject')
  assert.match(state.capabilityError, /denied/)
  assert.deepEqual(state.pendingCapabilityRequests.map(item => item.id), ['r4'])
  assert.equal(state.capabilityBusy.r4, undefined)

  props.goal = { ...goal, id: 'b' }
  await flush()
  assert.equal(state.capabilityError, '')
  assert.deepEqual(state.pendingCapabilityRequests.map(item => item.id), ['r3'])
})

test('Bot panel reports missing capability API without throwing', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {}
  const request = {
    id: 'r1', goalId: 'a', source: 'run', kind: 'other', title: 'Do it',
    summary: 'Summary', reason: '', payload: {}, status: 'pending', createdAt: '2026-12-19T00:00:00Z'
  }
  const { state } = fixture.mount(Panel, {
    goal,
    snapshot: { capabilityRequests: [request], runs: [], reviews: [], changeSets: [], conversations: [] },
    saveSettings: async () => {}
  })
  await state.resolveCapabilityRequest(request, 'approve')
  assert.match(state.capabilityError, /不支持/)
  assert.deepEqual(state.pendingCapabilityRequests.map(item => item.id), ['r1'])
})

function handoff (id, fromGoalId, toGoalId, createdAt, extra = {}) {
  return {
    id, kind: 'request', fromGoalId, toGoalId, target: { kind: 'local-bot', goalId: toGoalId },
    task: `task ${id}`, status: 'queued', hop: 0, createdAt, updatedAt: createdAt, ...extra
  }
}

test('Bot rail loads recent handoffs for the goal and summarizes new capabilities', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  let changed = null
  let cleanupCalls = 0
  const records = [
    handoff('r1', 'a', 'b', '2026-12-19T01:00:00Z'),
    handoff('r2', 'b', 'a', '2026-12-19T02:00:00Z', { status: 'delivered', kind: 'response' }),
    handoff('r3', 'a', 'b', '2026-12-19T03:00:00Z', { kind: 'response', status: 'completed', resultSummary: 'done' }),
    handoff('r4', 'a', 'b', '2026-12-19T04:00:00Z'),
    handoff('r5', 'a', 'b', '2026-12-19T05:00:00Z', { status: 'failed', error: 'boom' }),
    handoff('r6', 'b', 'a', '2026-12-19T06:00:00Z'),
    handoff('r7', 'x', 'y', '2026-12-19T07:00:00Z')
  ]
  fixture.window.electronAPI = {
    listBotHandoffs: async goalId => {
      calls.push(goalId)
      return goalId === 'b'
        ? [handoff('rb', 'a', 'b', '2026-12-19T08:00:00Z')]
        : structuredClone(records)
    },
    onBotHandoffsChanged: callback => { changed = callback; return () => { cleanupCalls++ } }
  }
  const extendedGoal = {
    ...goal,
    localAgentWriteEnabled: true,
    extraWorkspaceFolders: [{ path: '/extra', mode: 'read' }],
    acceptanceChecks: [{ id: 'c1', kind: 'file_exists', path: 'a.txt' }]
  }
  const { state, props, app } = fixture.mount(Rail, { goal: extendedGoal, runs: [] })
  await flush()
  assert.deepEqual(calls, ['a'])
  assert.deepEqual(state.visibleHandoffs.map(item => item.id), ['r6', 'r5', 'r4', 'r3', 'r2'])
  assert.equal(state.handoffDirection(records[0]), '发出')
  assert.equal(state.handoffDirection(records[1]), '收到')
  assert.equal(state.handoffDirection(records[2]), '回传')
  assert.equal(state.handoffStatusLabel('completed'), '已完成')
  assert.equal(state.handoffTask(records[0]), 'task r1')
  assert.equal(state.handoffResult(records[2]), 'done')
  assert.equal(state.handoffResult(records[4]), 'boom')

  const extensionGroup = state.tools.find(group => group.icon === 'folder-open')
  assert.ok(extensionGroup)
  assert.match(extensionGroup.value, /本地 Agent 可写/)
  assert.match(extensionGroup.value, /额外文件夹 × 1/)
  assert.doesNotMatch(extensionGroup.value, /验收检查|自动检查/, 'checks belong with the result, not the tool list')

  changed([handoff('r8', 'a', 'b', '2026-12-19T09:00:00Z')])
  assert.deepEqual(state.visibleHandoffs.map(item => item.id), ['r8'])

  props.goal = { ...extendedGoal, id: 'b', localAgentWriteEnabled: false, extraWorkspaceFolders: [], acceptanceChecks: [] }
  await flush()
  assert.deepEqual(calls, ['a', 'b'])
  assert.deepEqual(state.visibleHandoffs.map(item => item.id), ['rb'])
  assert.equal(state.tools.some(group => group.icon === 'folder-open'), false)

  app.unmount()
  assert.equal(cleanupCalls, 1)
})

test('Bot ask-user dialog queues requests, validates answers and handles submission errors', async t => {
  const fixture = rendererFixture(t)
  const answered = []
  let requestListener = null
  let cancelListener = null
  let cleanupRequests = 0
  let cleanupCancelled = 0
  let failMode = null
  fixture.window.electronAPI = {
    listBotAskUserRequests: async () => [
      {
        requestId: 'req1', goalId: 'a', goalTitle: 'Demo', createdAt: '2026-12-19T00:00:00Z',
        questions: [
          { id: 'q1', question: 'Continue?', options: ['Yes', 'No'] },
          { id: 'q2', question: 'Notes?', options: [] }
        ]
      },
      {
        requestId: 'req2', goalId: 'b', goalTitle: 'Other', createdAt: '2026-12-19T00:01:00Z',
        questions: [{ id: 'q3', question: 'Pick', options: ['A'] }]
      }
    ],
    answerBotAskUserRequest: async (requestId, answers) => {
      answered.push([requestId, structuredClone(answers)])
      if (failMode === 'false') return { ok: false, error: 'busy' }
      if (failMode === 'throw') throw new Error('offline')
      return { ok: true }
    },
    onBotAskUserRequest: callback => { requestListener = callback; return () => { cleanupRequests++ } },
    onBotAskUserCancelled: callback => { cancelListener = callback; return () => { cleanupCancelled++ } }
  }
  const { state, app } = fixture.mount(AskUser, {})
  await flush()
  assert.equal(state.current.requestId, 'req1')
  assert.equal(state.canSubmit, false)

  state.pickOption('req1', 'q1', 'Yes')
  assert.equal(state.canSubmit, false)
  state.updateCustom('req1', 'q2', '  custom note  ')
  assert.equal(state.canSubmit, true)
  // Selecting an option clears the custom text for that question, and vice versa.
  state.updateCustom('req1', 'q1', 'typed')
  assert.equal(state.selectedOption('req1', 'q1'), null)
  assert.equal(state.customAnswer('req1', 'q1'), 'typed')
  state.pickOption('req1', 'q1', 'Yes')
  assert.equal(state.customAnswer('req1', 'q1'), '')

  failMode = 'false'
  await state.submit()
  assert.match(state.error, /busy/)
  assert.equal(state.current.requestId, 'req1')
  failMode = 'throw'
  await state.submit()
  assert.match(state.error, /offline/)
  assert.equal(state.current.requestId, 'req1')

  failMode = null
  await state.submit()
  assert.equal(state.error, '')
  assert.deepEqual(answered.at(-1), ['req1', [
    { questionId: 'q1', selectedOption: 'Yes', customAnswer: null },
    { questionId: 'q2', selectedOption: null, customAnswer: 'custom note' }
  ]])
  assert.equal(state.current.requestId, 'req2')

  // Duplicate live events replace the queued entry rather than duplicating it.
  requestListener({
    requestId: 'req2', goalId: 'b', goalTitle: 'Other Updated', createdAt: '2026-12-19T00:02:00Z',
    questions: [{ id: 'q3', question: 'Pick again', options: ['B'] }]
  })
  assert.equal(state.requests.length, 1)
  assert.equal(state.current.goalTitle, 'Other Updated')

  requestListener({
    requestId: 'req3', goalId: 'c', goalTitle: 'Third', createdAt: '2026-12-19T00:03:00Z',
    questions: [{ id: 'q4', question: 'Next', options: ['X'] }]
  })
  assert.equal(state.requests.length, 2)
  cancelListener({ requestId: 'req3' })
  assert.equal(state.requests.some(item => item.requestId === 'req3'), false)
  cancelListener({ requestId: 'req2' })
  assert.equal(state.current, null)

  app.unmount()
  assert.equal(cleanupRequests, 1)
  assert.equal(cleanupCancelled, 1)
})

test('a Bot can be paused without answering and late responses cannot affect the next queued question', async t => {
  const fixture = rendererFixture(t)
  const initial = Promise.withResolvers()
  const pausing = Promise.withResolvers()
  const answering = Promise.withResolvers()
  const requests = ['a', 'b'].map(id => ({
    goalId: id, requestId: 'request-' + id, questions: [{ id: 'q', question: 'Continue?', options: ['Yes'] }]
  }))
  const actions = []
  let ask, cancel
  fixture.window.electronAPI = {
    listBotAskUserRequests: () => initial.promise,
    onBotAskUserRequest: callback => { ask = callback },
    onBotAskUserCancelled: callback => { cancel = callback },
    setLongTermGoalStatus: (id, status) => { actions.push([id, status]); return pausing.promise },
    answerBotAskUserRequest: id => { actions.push([id, 'answer']); return answering.promise }
  }
  const { state } = fixture.mount(AskUser, {})
  requests.forEach(ask)
  assert.equal(state.canSubmit, false)
  const pause = state.pause('request-a')
  await state.pause('request-a')
  assert.equal(state.busy, true)
  assert.deepEqual(actions, [['a', 'paused']])
  cancel({ requestId: 'request-a' })
  assert.equal(state.current.requestId, 'request-b')
  assert.equal(state.busy, false)
  await state.pause('request-a')
  state.pickOption('request-b', 'q', 'Yes')
  const submit = state.submit()
  await state.pause('request-b')
  pausing.reject(new Error('Old request is no longer pending'))
  await pause
  initial.resolve(requests)
  await flush()
  assert.deepEqual(actions, [['a', 'paused'], ['request-b', 'answer']])
  assert.equal(state.error, '')
  assert.equal(state.busy, true)
  assert.equal(state.requests.length, 1)
  answering.resolve({ ok: true })
  await submit
  assert.equal(state.current, null)
})

test('another window answering a Bot releases the modal even when the initial list arrives late', async t => {
  const fixture = rendererFixture(t)
  const initial = Promise.withResolvers()
  const [first, second] = ['a', 'b'].map(id => ({
    goalId: id, requestId: id, questions: [{ id: 'q', question: 'Continue?', options: [] }]
  }))
  let sync
  fixture.window.electronAPI = {
    listBotAskUserRequests: () => initial.promise,
    onBotAskUserRequestsChanged: callback => { sync = callback; return () => { sync = null } }
  }
  const { state, app } = fixture.mount(AskUser, {})
  sync([first, second])
  assert.equal(state.current.requestId, 'a')
  state.updateCustom('a', 'q', 'draft')
  sync([second])
  initial.resolve([first, second])
  await flush()
  assert.equal(state.current.requestId, 'b')
  assert.equal(state.customAnswer('a', 'q'), '')
  assert.equal(state.requests.length, 1)
  sync([])
  assert.equal(state.current, null)
  app.unmount()
  assert.equal(sync, null)
})

test('a failed Bot pause keeps the draft answer, and successful retry releases the dialog', async t => {
  const fixture = rendererFixture(t)
  let attempt = 0
  fixture.window.electronAPI = {
    setLongTermGoalStatus: async () => {
      if (++attempt === 1) throw new Error('offline')
      return { id: 'a', status: 'paused' }
    }
  }
  const { state } = fixture.mount(AskUser, {})
  state.enqueue({ requestId: 'req', goalId: 'a', questions: [{ id: 'q', question: 'Instructions?', options: [] }] })
  state.updateCustom('req', 'q', 'draft')
  await state.pause('req')
  assert.match(state.error, /offline/)
  assert.equal(state.customAnswer('req', 'q'), 'draft')
  assert.equal(state.canSubmit, true)
  await state.pause('req')
  assert.equal(state.current, null)
  assert.equal(state.error, '')
})

test('Bot ask-user dialog degrades when the preload API is missing', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {}
  const { state } = fixture.mount(AskUser, {})
  await flush()
  assert.equal(state.current, null)
  state.enqueue({ requestId: 'req-x', goalId: 'a', goalTitle: 'Demo', questions: [{ id: 'q', question: 'Q', options: ['A'] }] })
  state.pickOption('req-x', 'q', 'A')
  await state.submit()
  assert.match(state.error, /不支持/)
  assert.equal(state.current.requestId, 'req-x')
})

test('Bot ask-user dialog is mounted globally and new locale keys exist in both catalogs', async () => {
  const appSource = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8')
  assert.match(appSource, /import BotAskUserDialog from '\.\/renderer\/components\/chat\/layout\/BotAskUserDialog\.vue'/)
  assert.match(appSource, /<BotAskUserDialog \/>[\s\S]*<TitleBar/)

  const dialogSource = await readFile(new URL('../src/renderer/components/chat/layout/BotSettingsDialog.vue', import.meta.url), 'utf8')
  assert.match(dialogSource, /<BotAcceptanceChecksSection/)
  assert.match(dialogSource, /<BotTriggersSection v-else :goal-id="goalId" \/>/)
  assert.match(dialogSource, /pickBotExtraFolder/)

  const panelSource = await readFile(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url), 'utf8')
  assert.match(panelSource, /resolveBotCapabilityRequest/)

  const railSource = await readFile(new URL('../src/renderer/components/chat/layout/BotMissionRail.vue', import.meta.url), 'utf8')
  assert.match(railSource, /listBotHandoffs/)
  assert.match(railSource, /onBotHandoffsChanged/)

  const askSource = await readFile(new URL('../src/renderer/components/chat/layout/BotAskUserDialog.vue', import.meta.url), 'utf8')
  for (const method of ['listBotAskUserRequests', 'answerBotAskUserRequest', 'onBotAskUserRequest', 'onBotAskUserCancelled']) {
    assert.match(askSource, new RegExp(method))
  }

  const preferencesKeys = [
    'triggers', 'triggersHint', 'triggersAfterCreate', 'localWrite', 'localWriteHint',
    'extraFolders', 'extraFoldersHint', 'extraFolderAdd', 'extraFolderEmpty', 'extraFolderRemove',
    'extraFolderMode', 'extraFolderModeRead', 'extraFolderModeReadWrite', 'extraFolderPickFailed',
    'memoryScopesTitle', 'memoryScopesHint', 'memoryScope_agent', 'memoryScope_project', 'memoryScope_user',
    'acceptanceChecks', 'acceptanceChecksHint', 'acceptanceAdd', 'acceptanceEmpty', 'acceptanceRemove',
    'acceptanceKind_file_exists', 'acceptanceKind_file_contains', 'acceptanceKind_json_equals',
    'acceptanceKind_command', 'acceptanceKind_http', 'acceptanceFieldDescription', 'acceptanceFieldPath',
    'acceptanceFieldJsonPath', 'acceptanceFieldValue', 'acceptanceFieldPattern', 'acceptanceFieldFlags',
    'acceptanceFieldCommand', 'acceptanceFieldCwd', 'acceptanceFieldExitCode', 'acceptanceFieldStdout',
    'acceptanceFieldUrl', 'acceptanceFieldMethod', 'acceptanceFieldStatus', 'acceptanceFieldBody',
    'acceptanceFieldTimeout', 'acceptanceRequired', 'acceptanceInvalidJson', 'acceptanceInvalidPattern',
    'acceptanceInvalidUrl', 'triggerKind_file_changed', 'triggerKind_url_changed', 'triggerKind_webhook',
    'triggerCondition_changed', 'triggerCondition_match', 'triggerCondition_not_match', 'triggerEmpty',
    'triggerLoadFailed', 'triggerUnavailable', 'triggerTitle', 'triggerKind', 'triggerPath', 'triggerPattern',
    'triggerPatternRequired', 'triggerInvalidPattern', 'triggerUrl', 'triggerUrlRequired', 'triggerPathRequired',
    'triggerInterval', 'triggerCondition', 'triggerSelector', 'triggerCooldown', 'triggerInvalidNumber',
    'triggerAdd', 'triggerEnabled', 'triggerDelete', 'triggerWebhookUrl', 'triggerWebhookToken', 'triggerCopy',
    'triggerCopied', 'triggerWebhookHint', 'triggerLastFired', 'triggerLastError', 'triggerNeverFired',
    'triggerActionFailed', 'triggerWebhookError', 'triggerEveryMinutes'
  ]
  const botKeys = [
    'capabilityRequestApprove', 'capabilityRequestReject', 'capabilityRequestFailed', 'capabilityRequestUnavailable',
    'askUserTitle', 'askUserGoal', 'askUserQueue', 'askUserCustom', 'askUserCustomPlaceholder',
    'askUserSubmit', 'askUserSubmitting', 'askUserSubmitFailed', 'askUserUnavailable',
    'askUserPause', 'askUserPauseFailed', 'stopUnavailable', 'shell'
  ]
  const capabilityKinds = [
    'browser_use', 'computer_use', 'bind_project', 'enable_mcp_server', 'enable_skill',
    'enable_local_agent', 'set_model', 'auth_mode', 'completion_policy', 'workspace_write',
    'extra_folder', 'other'
  ]
  const railKeys = [
    'handoffs', 'handoffSent', 'handoffReceived', 'handoffResponse',
    'handoffStatus_queued', 'handoffStatus_delivered', 'handoffStatus_completed',
    'handoffStatus_failed', 'handoffStatus_cancelled',
    'localWrite', 'extraFoldersCount', 'acceptanceCount'
  ]
  const keys = [
    ...preferencesKeys.map(key => `chatUi.bot.preferences.${key}`),
    ...botKeys.map(key => `chatUi.bot.${key}`),
    ...capabilityKinds.map(key => `chatUi.bot.capabilityKinds.${key}`),
    ...railKeys.map(key => `chatUi.botRail.${key}`)
  ]
  for (const locale of ['zh-CN', 'en-US']) {
    for (const key of keys) {
      const value = key.split('.').reduce((node, part) => node && node[part], messages[locale])
      assert.equal(typeof value, 'string', `${locale} missing ${key}`)
      assert.ok(value.length > 0, `${locale} empty ${key}`)
    }
  }
})

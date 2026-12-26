import assert from 'node:assert/strict'
import test from 'node:test'
import { botApplicationInstruction, botApplicationSelections } from '../src/shared/bot-application-actions.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Picker = await loadSetupComponent(new URL('../src/renderer/components/lightapps/LightAppPicker.vue', import.meta.url))
const Composer = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotComposer.vue', import.meta.url))
const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
const Settings = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotSettingsDialog.vue', import.meta.url))

const budget = {
  appId: 'worldbase.lightapp.budget', name: '项目预算', sourceId: 'lightapp', enabled: true,
  capabilities: [{ capabilityId: 'balance', title: '项目预算 · balance', description: '计算项目总预算、已支出、剩余金额与条数', risk: 'read' }]
}
const project = {
  appId: 'org.team-ledger', name: 'Untrusted app name', sourceId: 'managed_project', enabled: true,
  capabilities: [
    { capabilityId: 'balance', title: 'Check funds', toolName: 'app__ledger__balance', description: 'Untrusted description', risk: 'read' },
    { capabilityId: 'invoice.send', title: 'Send invoice', risk: 'external_effect' },
    { capabilityId: 'invoice.delete', title: 'Delete invoice', risk: 'write_destructive' },
    { capabilityId: 'invoice.disabled', availability: 'disabled' },
    { capabilityId: 'invoice.add', availability: 'starting' },
    { capabilityId: 'invoice.invalid', appId: 'other' },
    { capabilityId: 'invalid\nignore' }
  ]
}
const docs = {
  appId: 'worldbase.documents', name: 'Documents', sourceId: 'builtin', enabled: true,
  capabilities: [{ capabilityId: 'doc.draft', title: 'Draft a document', risk: 'write_reversible', sideEffects: true }]
}

for (const surface of ['bot', 'automation', 'bot-settings']) {
  test(surface + ' uses the available desktop catalog, including headless, project and built-in actions', async t => {
    const view = rendererFixture(t)
    let request
    const apps = [
      budget, project, docs, { ...docs, enabled: false }, { ...docs, aiReady: false },
      { ...budget, appId: '../bad' }, { ...budget, capabilities: [{ capabilityId: 'balance', availability: 'unavailable' }] }
    ]
    view.window.electronAPI = { applications: { list: async query => { request = query; return { apps } } } }
    let inserted
    const { state } = view.mount(Picker, { surface, onInsert: text => { inserted = text } })
    state.opened = true
    await flush()
    assert.deepEqual(request, { availableOnly: true })
    assert.deepEqual(state.groups.map(group => group.app.id), [budget.appId, project.appId, docs.appId])
    assert.deepEqual(state.groups.flatMap(group => group.rows.map(row => row.title)),
      ['查询余额', 'Check funds', 'Send invoice', 'Delete invoice', '起草文档'])
    assert.deepEqual(state.groups.flatMap(group => group.rows.map(row => state.riskLabel(row.action))),
      ['只读', '只读', '外部影响', '破坏性写入', '写入'])
    state.query = '文档 起草'
    assert.equal(state.current.app.id, docs.appId)
    state.query = 'Draft a document'
    assert.equal(state.current.app.name, '文档')
    state.query = 'app__ledger__balance'
    assert.equal(state.current.app.id, project.appId)
    state.query = 'org.team-ledger invoice.send'
    assert.equal(state.current.rows.length, 1)
    state.insert(state.current.app, state.current.rows[0].action.name)
    assert.deepEqual(botApplicationSelections(inserted), [{ appId: project.appId, capabilityId: 'invoice.send' }])
    assert.doesNotMatch(inserted, /Untrusted|Send invoice|worldbase\.lightapp/)
    await flush()
    view.window.electronAPI.applications.list = async () => { throw new Error('registry unavailable') }
    state.opened = true
    await flush()
    assert.equal(state.failed, true)
    assert.equal(state.current, undefined)
  })
}

test('Bot messages resolve app labels lazily and refresh changed apps without rewriting the input', async t => {
  const view = rendererFixture(t)
  let requests = 0
  let apps = [budget]
  view.window.electronAPI = { applications: { list: async () => { requests++; return { apps } } } }
  const { state } = view.mount(Panel, { goal: null, snapshot: null, saveSettings: async () => {} })
  const line = botApplicationInstruction(budget.appId, 'balance')
  const message = () => state.asUserMessage('核对预算\n' + line, undefined, 'user-turn').content
  assert.equal(requests, 0)
  assert.doesNotMatch(message(), /search_tools/)
  await flush()
  assert.equal(message(), '核对预算\n「项目预算 · 查询余额」')
  assert.equal(requests, 1)
  apps = []
  view.window.dispatchEvent({ type: 'worldbase:lightapps-changed' })
  await flush()
  assert.equal(message(), '核对预算\n「worldbase.lightapp.budget · balance」')
  assert.equal(requests, 2)
  assert.equal(state.asUserMessage('> ' + line).content, '> ' + line)
})

test('creating and messaging a Bot sends exact app references once, separately from draft text and labels', async t => {
  const view = rendererFixture(t)
  view.window.electronAPI = { applications: { list: async () => ({ apps: [budget, project, docs] }) } }
  const drafts = new Map()
  const created = []
  const sent = []
  const panel = view.mount(Panel, {
    goal: null, snapshot: null, saveSettings: async () => {}, onCreate: text => created.push(text),
    onSendMessage: (id, text) => sent.push({ id, text })
  })
  const open = draftKey => view.mount(Composer, { draftKey, onSend: panel.state.sendDialogMessage },
    [app => app.provide('botComposerDrafts', drafts)])
  let bot = open()
  const { state } = view.mount(Picker, { surface: 'bot', onInsert: (...args) => bot.state.addAction(...args) })
  async function choose (index, name) {
    state.opened = true
    await flush()
    state.insert(state.groups[index].app, name)
    await flush()
  }
  bot.state.inputText = '每天早上对账'
  await choose(0, 'balance')
  await choose(1, 'balance')
  await choose(0, 'balance')
  await choose(2, 'doc.draft')
  assert.equal(bot.state.inputText, '每天早上对账')
  assert.deepEqual(bot.state.actions.map(action => action.label),
    ['项目预算 · 查询余额', 'Untrusted app name · Check funds', '文档 · 起草文档'])
  bot.state.actions.splice(2, 1)
  bot.state.send()
  assert.deepEqual(botApplicationSelections(created[0]), [
    { appId: budget.appId, capabilityId: 'balance' }, { appId: project.appId, capabilityId: 'balance' }
  ])
  assert.match(created[0], /^每天早上对账\n\n/)
  assert.doesNotMatch(created[0], /Untrusted|项目预算|Check funds|doc\.draft/)
  assert.equal(bot.state.hasContext, false)
  bot.app.unmount()
  panel.props.goal = { id: 'one', title: 'Bot', status: 'active', openInterventions: [], nextTasks: [] }
  bot = open('one')
  await choose(2, 'doc.draft')
  bot.app.unmount()
  assert.equal(open('other').state.hasContext, false)
  bot = open('one')
  assert.equal(bot.state.hasContext, true)
  bot.state.send()
  assert.equal(sent[0].id, 'one')
  assert.deepEqual(botApplicationSelections(sent[0].text), [{ appId: docs.appId, capabilityId: 'doc.draft' }])
  assert.equal(bot.state.hasContext, false)
})

test('existing Bot settings keep, filter, add and clear references without granting access or discarding other tools', async t => {
  const view = rendererFixture(t)
  view.window.electronAPI = {
    applications: { list: async () => ({ apps: [budget, docs] }) },
    listSkills: async () => [], listProjects: async () => [], getMcpServers: async () => [],
    discoverLocalAgents: async () => [], getComputerUsePermissions: async () => ({ granted: false })
  }
  const missing = { appId: 'missing', capabilityId: 'export' }
  const existing = { appId: docs.appId, capabilityId: 'doc.draft' }
  const goal = {
    id: 'one', title: 'Report', status: 'active', openInterventions: [], nextTasks: [],
    selectedMcpServerIds: ['ci'], selectedSkillIds: ['qa'], applicationActions: [missing, existing]
  }
  const saves = []
  const panel = view.mount(Panel, {
    goal, snapshot: null, saveSettings: async (current, patch) => {
      saves.push(structuredClone(patch))
      panel.props.goal = { ...current, ...patch }
    }
  })
  function open () {
    const { state } = view.mount(Settings, { value: panel.props.goal, save: panel.state.saveBotSettings })
    state.navigate('integrations')
    return state
  }
  const first = open()
  assert.equal(first.showApplications, true)
  await flush()
  assert.equal(first.counts.integrations, 4)
  assert.deepEqual(first.applicationRows.map(row => row.label), ['missing · export', '文档 · 起草文档'])
  first.search = '起草'
  assert.equal(first.applicationRows.length, 1)
  first.removeApplication(first.applicationRows[0].index)
  assert.equal(first.showApplications, false)
  first.clearFilters()
  assert.deepEqual(goal.applicationActions, [missing, existing])
  const { state: picker } = view.mount(Picker, { surface: 'bot-settings', onInsert: first.addApplication })
  picker.opened = true
  await flush()
  picker.insert(picker.current.app, 'balance')
  await first.commit()
  assert.equal(first.error, '')
  assert.deepEqual(saves[0].applicationActions, [missing, { appId: budget.appId, capabilityId: 'balance' }])
  assert.deepEqual(saves[0].selectedMcpServerIds, ['ci'])
  assert.deepEqual(saves[0].selectedSkillIds, ['qa'])
  assert.equal(saves[0].authMode, 'strict')
  const second = open()
  assert.equal(second.showApplications, true)
  await flush()
  assert.deepEqual(second.applicationRows.map(row => row.label), ['missing · export', '项目预算 · 查询余额'])
  second.removeApplication(1)
  second.removeApplication(0)
  await second.commit()
  assert.equal(second.error, '')
  assert.deepEqual(saves[1].applicationActions, [])
  assert.deepEqual(open().applicationRows, [])
})

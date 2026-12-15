import test from 'node:test'
import assert from 'node:assert/strict'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { agentTemplates } from '../src/renderer/components/settings/agent-creation.ts'

const workspace = await loadSetupComponent(new URL('../src/renderer/components/settings/AgentWorkspacePanel.vue', import.meta.url))
const builder = await loadSetupComponent(new URL('../src/renderer/components/settings/AgentBuilder.vue', import.meta.url))

function existingAgent () {
  return {
    ...agentTemplates('zh-CN')[0], id: 'saved', providerId: 'main', modelId: 'specific',
    skillIds: ['stored-skill'], allowedTools: ['stored-tool'], deniedTools: ['blocked-tool'],
    memoryScopes: ['project'], memoryWritePolicy: { allowUserTraits: false, allowAgentSkills: false, allowSteps: true, allowKnowledge: true }
  }
}

for (const [section, expected] of Object.entries({
  agents: ['agents', 'providers', 'skills', 'tools', 'provider subscription', 'skill subscription'],
  groups: ['agents', 'groups'],
  bindings: ['agents', 'groups', 'bindings', 'connectors']
})) {
  test(section + ' page loads only its own catalogs and guards unsaved changes', async t => {
    const view = rendererFixture(t)
    const calls = []
    const list = (name, records = []) => async () => { calls.push(name); return records }
    let notify
    view.window.electronAPI = {
      listAgents: list('agents', [existingAgent()]),
      getProviders: list('providers', { providers: [], enabledProviderIds: [] }),
      listSkills: list('skills'),
      listAgentToolDefinitions: list('tools'),
      listAgentGroups: list('groups'),
      listChannelBindings: list('bindings'),
      listImConnectors: list('connectors'),
      discoverLocalAgents: list('local agents'),
      onProvidersChanged: () => { calls.push('provider subscription') },
      onSkillsChanged: () => { calls.push('skill subscription') },
      onAgentWorkspaceChanged: fn => { notify = fn }
    }
    const { state } = view.mount(workspace, { section })
    await flush()
    assert.deepEqual(calls.sort(), expected.sort())
    assert.equal(state.canLeave(), true)
    view.window.confirm = () => false
    const draft = { agents: state.draftAgent, groups: state.draftGroup, bindings: state.draftBinding }[section]
    draft.name = 'Unfinished'
    assert.equal(state.canLeave(), false)
    state.createEntry()
    assert.equal(state.showBuilder, false)
    assert.equal(draft.name, 'Unfinished')
    calls.length = 0
    notify({ entity: 'binding' })
    await flush()
    assert.deepEqual(calls, section === 'bindings' ? ['bindings'] : [])
    await state.loadPage()
    assert.equal(draft.name, 'Unfinished')
    if (section !== 'bindings') assert.ok(!calls.includes('bindings'))
    view.window.confirm = () => true
    assert.equal(state.canLeave(), true)
    state.createEntry()
    assert.equal(state.canLeave(), true)
    if (section === 'agents') {
      view.window.confirm = () => false
      state.brief = 'Help me file invoices'
      assert.equal(state.canLeave(), false)
      state.entries[0].select()
      assert.equal(state.showBuilder, true)
      assert.equal(state.brief, 'Help me file invoices')
      state.editBlueprint()
      assert.equal(state.canLeave(), false)
    }
  })
}

test('group editor validates limits, keeps member updates alongside local edits and resets after deletion', async t => {
  const view = rendererFixture(t)
  let groups = []
  view.window.electronAPI = {
    listAgentGroups: async () => groups,
    saveAgentGroup: async group => {
      groups = [{ ...group, id: 'team' }]
      return groups[0]
    },
    joinLocalAgentGroup: async id => {
      groups = [{ ...groups[0], memberAgentIds: [id] }]
      return { group: groups[0], agent: { name: 'Local' } }
    },
    deleteAgentGroup: async id => { groups = groups.filter(group => group.id !== id); return true }
  }
  const { state } = view.mount(workspace, { section: 'groups' })
  await flush()
  await state.saveGroup()
  assert.equal(groups.length, 0)
  state.draftGroup.name = ' Team '
  state.draftGroup.maxRounds = 6
  await state.saveGroup()
  assert.equal(groups.length, 0)
  state.draftGroup.maxRounds = 3
  await state.saveGroup()
  assert.equal(state.draftGroup.name, 'Team')
  assert.equal(state.canLeave(), true)
  state.draftGroup.description = 'In progress'
  await state.joinLocalAgent('local')
  assert.deepEqual(state.draftGroup.memberAgentIds, ['local'])
  assert.equal(state.draftGroup.description, 'In progress')
  state.draftGroup.description = ''
  assert.equal(state.canLeave(), true, 'externally added members are already saved')
  await state.removeGroup()
  assert.equal(state.draftGroup.id, '')
  assert.equal(state.entries.length, 0)
  assert.equal(state.canLeave(), true)
})

test('IM editor tests only saved bindings and never shows another binding’s reply', async t => {
  const view = rendererFixture(t)
  const response = Promise.withResolvers()
  let bindings = []
  const tested = []
  view.window.electronAPI = {
    listChannelBindings: async () => bindings,
    saveChannelBinding: async binding => {
      bindings = [{ ...binding, id: 'saved' }]
      return bindings[0]
    },
    testChannelBinding: async id => { tested.push(id); return response.promise },
    deleteChannelBinding: async id => { bindings = bindings.filter(item => item.id !== id); return true }
  }
  const { state } = view.mount(workspace, { section: 'bindings' })
  await flush()
  state.draftBinding.externalChannelId = ' '
  await state.saveBinding()
  assert.equal(bindings.length, 0)
  state.draftBinding.externalChannelId = ' channel '
  await state.saveBinding()
  assert.equal(state.draftBinding.externalChannelId, 'channel')
  assert.equal(state.canLeave(), true)
  state.draftBinding.autoReply = true
  await state.testBindingReply()
  assert.deepEqual(tested, [])
  state.draftBinding.autoReply = false
  const testReply = state.testBindingReply()
  assert.deepEqual(tested, ['saved'])
  state.createEntry()
  response.resolve({ reply: 'Old response' })
  await testReply
  assert.equal(state.bindingTest.result, '')
  state.entries[0].select()
  await state.removeBinding()
  assert.equal(state.entries.length, 0)
  assert.equal(state.canLeave(), true)
})

test('starting from the sidebar preserves a new draft across catalog changes and opens chat only once saved', async t => {
  const view = rendererFixture(t)
  const opened = []
  const saved = Promise.withResolvers()
  const writes = []
  let notify
  view.window.electronAPI = {
    listAgents: async () => [existingAgent()],
    onAgentWorkspaceChanged: handler => { notify = handler },
    saveAgent: agent => { writes.push(agent); return saved.promise },
    getProviders: async () => ({
      providers: [{ id: 'main', activeModel: 'default', models: ['default', 'specific'] }],
      activeProviderId: 'main', enabledProviderIds: ['main']
    })
  }
  const { state } = view.mount(workspace, { createAgent: true, onStartChat: id => opened.push(id) })
  await flush()
  assert.equal(state.showBuilder, true)
  state.brief = '整理每周用户反馈'
  state.editBlueprint()
  assert.equal(state.draftAgent.systemPrompt, state.brief)
  state.draftAgent.name = ' 我的助手 '
  notify({ entity: 'agent' })
  await flush()
  assert.equal(state.draftAgent.id, '')
  assert.equal(state.draftAgent.name, ' 我的助手 ')
  const saving = state.runAction(() => state.saveAgent(true))
  await state.runAction(() => state.saveAgent(true))
  assert.equal(writes.length, 1)
  assert.equal(writes[0].name, '我的助手')
  assert.equal(writes[0].modelId, 'default')
  assert.deepEqual(opened, [])
  saved.resolve({ ...writes[0], id: 'new' })
  await saving
  assert.deepEqual(opened, ['new'])
  assert.equal(state.agentModified, false)
})

test('switching agents preserves the saved model and access lists even without installed catalogs', async t => {
  const view = rendererFixture(t)
  const agents = [{ ...existingAgent(), id: 'first', providerId: 'first', modelId: 'one' }, existingAgent()]
  view.window.electronAPI = {
    listAgents: async () => agents,
    getProviders: async () => ({
      providers: [
        { id: 'first', models: ['one'], activeModel: 'one' },
        { id: 'main', models: ['default', 'specific'], activeModel: 'default' }
      ],
      activeProviderId: 'first', enabledProviderIds: ['first', 'main']
    }),
    listSkills: async () => [],
    listAgentToolDefinitions: async () => []
  }
  const { state } = view.mount(workspace)
  await flush()
  state.entries[1].select()
  await flush()
  assert.equal(state.draftAgent.modelId, 'specific')
  assert.deepEqual(state.draftAgent.allowedTools, ['stored-tool'])
  assert.deepEqual(state.draftAgent.deniedTools, ['blocked-tool'])
  assert.deepEqual(state.skillOptions.map(option => option.value), ['stored-skill'])
  assert.deepEqual(state.toolOptions.map(option => option.value), ['stored-tool', 'blocked-tool'])
  state.duplicateAgent()
  assert.equal(state.draftAgent.id, '')
  assert.equal(agents[1].id, 'saved')
  state.draftAgent.providerId = 'first'
  assert.equal(state.draftAgent.modelId, 'one')
})

test('AI failure keeps the brief, and stopping a request prevents it overwriting a retry', async t => {
  const view = rendererFixture(t)
  const slow = Promise.withResolvers()
  const fast = Promise.withResolvers()
  const replies = [Promise.resolve({ ok: false, error: 'model unavailable' }), slow.promise, fast.promise]
  view.window.electronAPI = { quickAsk: () => replies.shift() }
  const edits = []
  const { state } = view.mount(builder, {
    modelValue: 'Summarize documents', selection: { providerId: 'main', modelId: 'one' },
    onEdit: draft => edits.push(draft)
  })
  await state.generate()
  assert.equal(state.brief, 'Summarize documents')
  assert.equal(state.error, 'model unavailable')
  const abandoned = state.generate()
  state.stopWaiting()
  const retry = state.generate()
  const [first, second] = agentTemplates('en-US')
  slow.resolve({ ok: true, answer: JSON.stringify(first) })
  await abandoned
  assert.equal(state.generating, true)
  assert.deepEqual(edits, [])
  fast.resolve({ ok: true, answer: JSON.stringify(second) })
  await retry
  assert.deepEqual(edits, [second])
  assert.equal(state.generating, false)
})

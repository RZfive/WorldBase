import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const setup = name => loadSetupComponent(new URL('../src/renderer/components/settings/' + name + '.vue', import.meta.url))
const Panel = await setup('MemorySettingsPanel')
const Editor = await setup('MemoryEditorDialog')
const Models = await setup('MemoryModelSettings')
const first = {
  id: 'preference', scopeType: 'user', scopeId: 'local-user', memoryType: 'user_trait',
  title: '用户喜欢咖啡', summary: '用户喜欢咖啡', sourceText: '我喜欢咖啡', details: '我喜欢咖啡',
  tags: ['user-stated', 'preference'], sourceConversationId: 'chat', sourceSessionId: 's1',
  sourceMessageIds: ['msg-1'], origin: 'automatic', evidenceCount: 3, pinned: false,
  updatedAt: '2026-01-02T00:00:00Z', createdAt: '2026-01-01T00:00:00Z'
}
const manual = {
  ...first, id: 'manual', scopeType: 'project', scopeId: 'lighthouse', memoryType: 'knowledge', pinned: true,
  origin: 'manual', title: 'Release', summary: '核对交付清单', tags: ['QA'], details: '负责人 Grace', sourceText: undefined
}

test('catalog filters the full loaded set with independent counts, literal matching and lifecycle labels', async t => {
  const fixture = rendererFixture(t)
  const catalog = [first, manual, { ...first, id: 'expired', expiresAt: '2001-01-01T00:00:00Z' }, { ...first, id: 'old', status: 'superseded' }]
  fixture.window.electronAPI = {
    listMemory: async () => catalog,
    listProjects: async () => [{ id: 'lighthouse', name: '灯塔' }]
  }
  const { state } = fixture.mount(Panel)
  await flush()
  const ids = () => state.matches.map(row => row.entry.id)
  assert.deepEqual(ids(), ['manual', 'preference', 'expired', 'old'])
  assert.deepEqual(state.groups.map(group => group.count), [4, 3, 1, 2])
  state.query = '灯塔 ＱＡ gRacE'
  assert.deepEqual(ids(), ['manual'])
  state.filters.scope = 'user'
  assert.deepEqual(ids(), [])
  state.resetFilters()
  state.active = 'inactive'
  assert.deepEqual(state.matches.map(row => row.state), ['expired', 'superseded'])
  state.resetFilters()
  state.filters.origin = 'automatic'
  state.query = '我喜欢'
  assert.deepEqual(ids(), ['preference', 'expired', 'old'])
  assert.deepEqual(state.groups.map(group => group.count), [4, 3, 1, 2])
  assert.equal(state.shown, 24)
})

test('an unresolved mask stays visible in the inactive filter for correction', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    listMemory: async () => [first, { ...manual, needsRepair: true }]
  }
  const { state } = fixture.mount(Panel)
  await flush()
  state.active = 'inactive'
  assert.deepEqual(state.matches.map(row => row.state), ['needs_repair'])
  assert.equal(state.matches[0].entry.id, manual.id)
})

test('bounded catalog marks partial results and a slow reload cannot overwrite newer data', async t => {
  const fixture = rendererFixture(t)
  const { promise, resolve } = Promise.withResolvers()
  const entries = Array.from({ length: 501 }, (_, index) => ({ ...first, id: String(index) }))
  let calls = 0
  fixture.window.electronAPI = { listMemory: async ({ limit }) => ++calls === 1 ? promise : entries.slice(0, limit) }
  const { state } = fixture.mount(Panel)
  await state.loadMemory()
  assert.equal(state.partial, true)
  assert.equal(state.catalog.length, 500)
  await state.loadMemory(1000)
  resolve([first])
  await flush()
  assert.equal(state.partial, false)
  assert.equal(state.catalog.length, 501)
})

test('confirmation identifies exact target and mutations are blocked during cleanup', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  const prompts = []
  fixture.window.confirm = message => prompts.push(message) > 1
  fixture.window.electronAPI = {
    listMemory: async () => [manual],
    deleteMemory: async id => calls.push(id),
    pinMemory: async (id, pinned) => calls.push([id, pinned])
  }
  const { state } = fixture.mount(Panel)
  state.compacting = true
  await state.mutate(manual, true)
  state.compacting = false
  await state.mutate(manual, true)
  assert.deepEqual(calls, [])
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Release/)
  assert.match(prompts[0], /lighthouse/)
  await state.mutate(manual, true)
  await state.mutate(manual)
  assert.deepEqual(calls, ['manual', ['manual', false]])
})

test('edits preserve revision and provenance, while corrected facts cannot cite old quotes or titles', async t => {
  const fixture = rendererFixture(t)
  const writes = []
  fixture.window.electronAPI = { saveMemory: async item => writes.push(structuredClone(item)) }
  const { state } = fixture.mount(Editor, { entry: first, scopeLabel: 'Authorized chats', compacting: false })
  assert.equal(state.draft.details, '')
  state.draft.pinned = true
  await state.submit()
  assert.equal(writes[0].sourceText, first.sourceText)
  assert.equal(writes[0].details, first.details)
  assert.deepEqual(writes[0].tags, first.tags)
  state.draft.summary = '用户喜欢茶'
  await state.submit()
  const next = writes[1]
  assert.equal(next.id, first.id)
  assert.equal(next.updatedAt, first.updatedAt)
  assert.equal(next.createdAt, first.createdAt)
  assert.equal(next.title, next.summary)
  assert.equal(next.sourceText, undefined)
  assert.equal(next.details, undefined)
  assert.equal(next.tags.includes('user-stated'), false)
  assert.equal(next.sourceConversationId, first.sourceConversationId)
  assert.deepEqual(next.sourceMessageIds, first.sourceMessageIds)
})

test('the editor only corrects identified memories and cannot move them to another scope', async t => {
  const fixture = rendererFixture(t)
  const writes = []
  fixture.window.electronAPI = { saveMemory: async item => {
    writes.push(structuredClone(item))
    throw new Error('memory changed while editing')
  } }
  const edit = entry => fixture.mount(Editor, { entry, scopeLabel: 'Project · Lighthouse', compacting: false }).state
  for (const entry of [{ ...manual, id: '' }, { ...manual, scopeId: '' }]) {
    const invalid = edit(entry)
    invalid.draft.summary = '无目标的记忆不能写入'
    assert.equal(invalid.canSubmit, false)
    await invalid.submit()
  }
  const state = edit(manual)
  assert.equal(state.canSubmit, false)
  await state.submit()
  assert.equal(writes.length, 0)
  assert.equal('scopeType' in state.draft, false)
  assert.equal('scopeId' in state.draft, false)
  state.draft.summary = '发布前核对桌面端和命令行版本'
  assert.equal(state.canSubmit, true)
  await state.submit()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].id, manual.id)
  assert.equal(writes[0].scopeType, manual.scopeType)
  assert.equal(writes[0].scopeId, manual.scopeId)
  assert.equal(writes[0].updatedAt, manual.updatedAt)
  assert.equal(state.dirty, true)
  assert.ok(state.error && !state.error.includes('memory changed while editing'))
})

test('the memory catalog opens without a dialog and keeps filters after a correction', async t => {
  const fixture = rendererFixture(t)
  let catalog = []
  const writes = []
  fixture.window.electronAPI = { listMemory: async () => catalog, saveMemory: async item => writes.push(item) }
  const { state } = fixture.mount(Panel)
  await flush()
  assert.equal(state.editor, undefined)
  assert.deepEqual(state.matches, [])
  catalog = [first]
  await state.loadMemory()
  state.query = '用户'
  state.filters.scope = 'user'
  state.editor = first
  catalog = [{ ...first, summary: '用户喜欢茶' }]
  await state.saved()
  assert.equal(state.editor, undefined)
  assert.equal(state.query, '用户')
  assert.equal(state.filters.scope, 'user')
  assert.equal(state.matches[0].entry.summary, '用户喜欢茶')
  assert.deepEqual(writes, [])
})

test('model settings protect unsaved choices, do not probe providers on mount, and separate consent for cleanup', async t => {
  const fixture = rendererFixture(t)
  const writes = []
  let confirmed = false
  fixture.window.confirm = () => confirmed
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [{ id: 'p', name: 'test', models: ['chat'], embeddingModels: [{ id: 'v' }] }] }),
    getMemoryEmbeddingSettings: async () => ({ enabled: false }),
    getMemoryCompactionSettings: async () => ({}),
    getMemoryCompactionStatus: async () => ({ status: 'idle' }),
    testEmbeddingModel: async () => writes.push('probe'),
    saveMemoryEmbeddingSettings: async settings => { writes.push('settings'); return settings },
    compactMemory: async () => writes.push('cleanup')
  }
  const { state, props } = fixture.mount(Models, { eligible: true, visible: true, busy: false })
  await flush()
  state.embedding.enabled = true
  await state.save()
  assert.deepEqual(writes, [])
  assert.equal(state.canLeave(), false)
  state.embedding.providerId = 'p'
  state.embedding.modelId = 'v'
  await state.organize()
  assert.deepEqual(writes, [])
  await state.save()
  assert.equal(state.dirty, false)
  await state.organize()
  assert.deepEqual(writes, ['settings'])
  confirmed = true
  props.eligible = false
  await state.organize()
  assert.deepEqual(writes, ['settings'])
  props.eligible = true
  await state.organize()
  assert.deepEqual(writes, ['settings', 'cleanup'])
})

test('a subscription error stays actionable without presenting the index as ready or requiring a remote retry', async t => {
  const fixture = rendererFixture(t)
  let checks = 0
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [{ id: 'p', name: 'test', models: [], embeddingModels: [{ id: 'v' }, { id: 'other' }] }] }),
    getMemoryEmbeddingSettings: async () => ({ enabled: true, providerId: 'p', modelId: 'v' }),
    getMemoryCompactionSettings: async () => ({}),
    getMemoryCompactionStatus: async () => ({ status: 'idle' }),
    getMemoryIndexStatus: async () => {
      checks++
      return { configured: true, providerId: 'p', modelId: 'v', state: 'failed', lastError: '403 InvalidSubscription', documents: { total: 1, failed: 1 } }
    }
  }
  const { state } = fixture.mount(Models, { eligible: false, visible: true, busy: false })
  await flush()
  assert.equal(checks, 1)
  assert.equal(state.phase, 'failed')
  assert.equal(state.hasIssue, true)
  assert.equal(state.subscriptionIssue, true)
  state.embedding.modelId = 'other'
  assert.equal(state.phase, 'unsaved')
  assert.equal(state.subscriptionIssue, false)
})

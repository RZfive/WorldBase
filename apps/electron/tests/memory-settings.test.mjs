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

test('terminal queries need an explicit endpoint grant and never follow a new gateway', async t => {
  const { SettingsStore } = await import('../src/main/settings/settings-store.ts')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const directory = await mkdtemp(join(tmpdir(), 'worldbase-cli-query-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SettingsStore(directory)
  function provider (baseUrl, key = 'test-key', enabled = true) {
    store.saveProviders({ providers: [{ id: 'p', name: 'test', models: ['chat'], apiKey: key, baseUrl, activeModel: 'chat',
      embeddingModels: [{ id: 'v', enabled }] }], enabledProviderIds: ['p'], activeProviderId: 'p' })
  }
  const initial = { enabled: true, providerId: 'p', modelId: 'v' }
  const active = { ...initial, cliQueries: true }
  const safe = 'https://index.example.test/v1'
  provider(safe)
  store.saveMemoryEmbeddingSettings(initial)
  assert.deepEqual(store.getMemoryEmbeddingSettings(), initial)
  store.saveMemoryEmbeddingSettings(active)
  const reload = () => new SettingsStore(directory).getMemoryEmbeddingSettings()
  assert.deepEqual(reload(), active)
  assert.deepEqual(store.read().memoryEmbeddingSettings, { ...active, cliEndpoint: safe })
  provider(safe)
  assert.deepEqual(reload(), active)
  provider('https://changed.example.test/v1')
  assert.deepEqual(reload(), initial)
  provider(safe)
  assert.deepEqual(reload(), initial)
  store.saveMemoryEmbeddingSettings(active)
  provider(safe, 'a-new-account')
  assert.deepEqual(reload(), initial)
  for (const base of ['http://remote.test', 'https://user:password@remote.test', 'https://example.test/?k=secret', 'broken']) {
    provider(base)
    assert.throws(() => store.saveMemoryEmbeddingSettings(active))
    assert.deepEqual(reload(), initial)
  }
  provider('http://127.0.0.1:3210/v1')
  store.saveMemoryEmbeddingSettings(active)
  assert.deepEqual(reload(), active)
  provider('http://127.0.0.1:3210/v1', 'test-key', false)
  assert.deepEqual(reload(), initial)
  assert.throws(() => store.saveMemoryEmbeddingSettings(active))
  store.saveMemoryEmbeddingSettings({ ...active, enabled: false })
  assert.deepEqual(reload(), { ...initial, enabled: false })
})

test('a terminal query grant is unsaved until confirmed and resets with model selection', async t => {
  const fixture = rendererFixture(t)
  const writes = []
  fixture.window.electronAPI = {
    getProviders: async () => ({ providers: [{ id: 'p', models: ['chat'], embeddingModels: [{ id: 'v' }, { id: 'other' }] }] }),
    getMemoryEmbeddingSettings: async () => ({ enabled: true, providerId: 'p', modelId: 'v', cliQueries: true }),
    getMemoryCompactionSettings: async () => ({}),
    getMemoryCompactionStatus: async () => ({ status: 'idle' }),
    saveMemoryEmbeddingSettings: async settings => { writes.push(settings); return settings }
  }
  const { state } = fixture.mount(Models, { eligible: true, visible: true, busy: false })
  await flush()
  assert.equal(state.dirty, false)
  assert.equal(state.embedding.cliQueries, true)
  state.embedding.cliQueries = false
  assert.equal(state.dirty, true)
  assert.equal(writes.length, 0)
  await state.save()
  assert.deepEqual(writes[0], { enabled: true, providerId: 'p', modelId: 'v' })
  state.embedding.cliQueries = true
  await state.save()
  assert.equal(writes[1].cliQueries, true)
  state.embedding.modelId = 'other'
  assert.ok(!state.embedding.cliQueries)
  state.embedding.cliQueries = true
  state.embedding.enabled = false
  assert.ok(!state.embedding.cliQueries)
  assert.equal(writes.length, 2)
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

test('display labels are searchable and disappear with their catalog, learning-only is explicit', async t => {
  const fixture = rendererFixture(t)
  const entry = { ...manual, scopeId: 'folder-phbpiegnnkahfocpfjfcdcgidbgdhnkd' }
  let folderNames = { [entry.scopeId]: 'Notebook' }
  fixture.window.electronAPI = {
    listMemory: async () => [],
    memoryPreferences: async patch => ({ useMemory: false, updateMemory: true, device: {}, ...patch }),
    getMemoryLibrary: async () => ({ entries: [entry], insights: [], folderNames })
  }
  const { state } = fixture.mount(Panel)
  await flush()
  assert.match(state.scopeLabel(entry), /Notebook · gdhnkd/)
  assert.equal(state.summary, '仅更新')
  state.query = 'notebook'
  assert.equal(state.matches.length, 1)
  folderNames = {}
  await state.loadMemory()
  assert.equal(state.matches.length, 0)
  assert.match(state.scopeLabel(entry), /gdhnkd/)
  await state.configure({ updateMemory: false })
  assert.equal(state.summary, '记忆已暂停')
  await state.configure({ useMemory: true, updateMemory: false })
  assert.equal(state.summary, '只读')
})

const Traces = await setup('MemoryTraceOrganizer')
const traceGroup = {
  scopeType: 'project', scopeId: 'remote-scope', sequence: ['find', 'edit', 'check'],
  count: 3, observations: 6, sources: 3, similar: 1, format: 'completed'
}
const previousBatch = {
  batchId: 'batch-from-cli', createdAt: '2026-12-01T00:00:00Z', archived: 5, scopeType: 'agent', scopeId: 'reviewer'
}
const traceProps = {
  visible: true, busy: false, entries: [], scopeLabel: entry => entry.scopeId, dateLabel: date => date
}
const traceReport = {
  action: 'preview', token: 'from-rust', scanned: 5, archived: 3, protected: 2, duplicates: 2,
  groups: [traceGroup], history: [previousBatch]
}

test('trace preview scans past the loaded catalog, confirms scope and submits only the current Rust token', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  const prompts = []
  const busy = []
  let refreshed = 0
  fixture.window.confirm = text => prompts.push(text) > 1
  fixture.window.electronAPI = {
    organizeMemoryTraces: async request => {
      calls.push(request)
      return { ...traceReport, token: 'token-' + calls.length, action: request.action }
    }
  }
  fixture.mount(Traces, { ...traceProps, visible: false })
  assert.equal(calls.length, 0)
  const { state } = fixture.mount(Traces, { ...traceProps, onBusy: v => busy.push(v), onRefresh: () => refreshed++ })
  await flush()
  assert.deepEqual(calls, [{ action: 'preview' }])
  state.kind = 'project'
  await flush()
  assert.deepEqual(state.targets, ['remote-scope'])
  state.target = 'remote-scope'
  await flush()
  const selected = { scopeType: 'project', scopeId: 'remote-scope' }
  assert.deepEqual(calls.at(-1), { action: 'preview', ...selected })
  await state.commit()
  assert.match(prompts[0], /remote-scope/)
  assert.equal(calls.length, 3)
  await Promise.all([state.commit(), state.commit()])
  assert.deepEqual(calls.slice(3), [{ action: 'apply', token: 'token-3', ...selected }, { action: 'preview', ...selected }])
  assert.deepEqual(busy, [true, false])
  assert.equal(refreshed, 1)
  assert.equal(state.result.action, 'apply')
  state.kind = 'agent'
  await flush()
  assert.deepEqual(calls.at(-1), { action: 'preview', scopeType: 'agent' })
  assert.equal(state.target, '')
})

test('an earlier CLI batch can be undone from a fresh view independently of the selected scope', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  let prompt
  fixture.window.confirm = text => { prompt = text; return true }
  fixture.window.electronAPI = {
    organizeMemoryTraces: async request => {
      calls.push(request)
      return request.action === 'undo'
        ? { ...traceReport, action: 'undo', archived: previousBatch.archived, history: [] }
        : { ...traceReport, archived: 0, groups: [], history: calls.length < 3 ? [previousBatch] : [] }
    }
  }
  const { state } = fixture.mount(Traces, traceProps)
  await flush()
  await state.commit()
  assert.equal(calls.length, 1)
  await state.commit(state.batches[0])
  assert.match(prompt, /reviewer/)
  assert.deepEqual(calls[1], { action: 'undo', batchId: previousBatch.batchId })
  assert.equal(state.result.count, 5)
  assert.deepEqual(state.batches, [])
})

test('archive inspection cannot authorize a write and preserves the separate preview token', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  fixture.window.electronAPI = {
    organizeMemoryTraces: async request => {
      calls.push(request)
      return request.action === 'inspect'
        ? { ...traceReport, action: 'inspect', token: '', archived: 5 }
        : traceReport
    }
  }
  const { state } = fixture.mount(Traces, traceProps)
  await flush()
  await state.inspect(previousBatch)
  assert.equal(state.inspection.report.archived, 5)
  assert.equal(state.preview.token, traceReport.token)
  assert.equal(state.preview.archived, 3)
  await state.inspect(previousBatch)
  assert.equal(state.inspection, undefined)
  assert.deepEqual(calls, [{ action: 'preview' }, { action: 'inspect', batchId: previousBatch.batchId }])
})

test('trace conflicts and full undo history invalidate the preview without retrying writes or showing raw RPC text', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  fixture.window.confirm = () => true
  let code
  fixture.window.electronAPI = {
    organizeMemoryTraces: async request => {
      if (request.action === 'preview') return traceReport
      calls.push(request)
      throw Error('rpc: ' + code + ' /local/private/path')
    }
  }
  const { state } = fixture.mount(Traces, traceProps)
  for (code of ['trace_preview_changed', 'trace_history_full', 'trace_undo_conflict', 'trace_batch_unavailable', 'offline']) {
    await flush()
    await state.commit(code.includes('undo') || code.includes('batch') ? state.batches[0] : undefined)
    assert.equal(state.error, code === 'offline' ? 'failed' : code)
    assert.equal(state.pending, false)
    assert.equal(state.preview, undefined)
    assert.equal(state.result, undefined)
    await state.commit()
    await state.refresh()
  }
  assert.equal(calls.length, 5)
})

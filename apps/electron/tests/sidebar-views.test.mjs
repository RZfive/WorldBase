import assert from 'node:assert/strict'
import test from 'node:test'
import {
  botBucket, lastVisits, loadSidebarPreferences, quickRows, recordVisit, saveSidebarPreferences,
  shortcuts, viewStorageKey
} from '../src/renderer/components/chat/layout/sidebar-views.ts'

function storage (t) {
  const values = new Map()
  const previous = globalThis.window
  globalThis.window = { localStorage: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value)
  } }
  t.after(() => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  return values
}

test('view customizations have no authority over old project, folder or pin records', t => {
  const data = storage(t)
  const old = ['layout', 'grouping', 'sections', 'project-groups', 'workspace-folders']
    .map(key => ['conversation-sidebar-' + key, JSON.stringify({ key, order: ['z', 'a'] })])
  for (const [key, value] of old) data.set(key, value)
  const defaults = { sections: ['pinned'], shortcuts: [], foldedPins: false, hidden: [] }
  for (const value of [undefined, 'null', '{', '"bad"', '42']) {
    data.set(viewStorageKey, value)
    assert.deepEqual(loadSidebarPreferences(), defaults)
  }
  data.set(viewStorageKey, JSON.stringify({
    hidden: ['all', 'groups', 'groups', 'missing'], sections: ['agents', 'agents', 'missing'],
    shortcuts: ['chat:a', 'agent:a', 'group:a', 'online:a', 'bot:a', 'agent:a', 'x:a', 'agent:', 42, null],
    foldedPins: '1'
  }))
  const prefs = loadSidebarPreferences()
  assert.deepEqual(prefs, { hidden: ['groups'], sections: ['agents'], foldedPins: false,
    shortcuts: ['agent:a', 'group:a', 'online:a', 'bot:a'] })
  saveSidebarPreferences({ ...prefs, sections: [] })
  assert.deepEqual(loadSidebarPreferences().sections, [])
  recordVisit('chat:a')
  for (const [key, value] of old) assert.equal(data.get(key), value)
  window.localStorage.setItem = () => { throw Error('quota') }
  window.localStorage.getItem = () => { throw Error('unavailable') }
  saveSidebarPreferences(prefs)
  recordVisit('agent:a')
  assert.deepEqual(loadSidebarPreferences(), defaults)
  assert.deepEqual(lastVisits(), [])
})

test('history preserves the last 32 distinct IDs and never caches chat or search contents', t => {
  const data = storage(t)
  for (let i = 0; i < 36; i++) recordVisit('chat:' + i)
  recordVisit('chat:5')
  recordVisit('chat:5')
  assert.equal(lastVisits().length, 32)
  assert.equal(new Set(lastVisits()).size, 32)
  assert.deepEqual(lastVisits().slice(0, 3), ['chat:5', 'chat:35', 'chat:34'])
  const chat = { kind: 'chat', key: 'chat:5', item: { id: '5', title: 'private title', searchText: 'private content' } }
  assert.deepEqual(quickRows([chat], lastVisits(), 'private content'), [chat])
  assert.deepEqual([...data.values()], [JSON.stringify(lastVisits())])
})

test('empty switcher skips stale visits and does not build the search text of 5000 items', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    kind: 'chat', key: 'chat:' + i,
    item: { id: String(i), updatedAt: new Date(1e12 + i * 1000).toISOString(), isActive: i === 81,
      get searchText () { throw Error('lazy text should not be read') } }
  }))
  assert.deepEqual(quickRows(rows, ['group:deleted', 'chat:14', 'chat:17'], '   ').map(r => r.key),
    ['chat:14', 'chat:17', 'chat:81', 'chat:4999', 'chat:4998', 'chat:4997', 'chat:4996'])
})

test('search matches title before subtitle, project and folder labels across ID namespaces', () => {
  const item = (title, subtitle = '') => ({ title, subtitle, id: 'a', isActive: false })
  const rows = shortcuts({ agentItems: [item('Doc  AI  助手')], groupItems: [item('分享 Doc AI')],
    longTermGoalItems: [item('计划', 'DOC ai')], conversationItems: [] }, [item('Doc AI')])
  rows.push({ kind: 'chat', key: 'chat:a', item: item('收集素材') })
  const labels = new Map([['chat:a', '项目 Doc AI   拍摄资料']])
  const results = query => quickRows(rows, ['chat:a'], query, labels).map(row => row.key)
  assert.deepEqual(results('  DOC  ai  '), ['online:a', 'agent:a', 'group:a', 'chat:a', 'bot:a'])
  assert.deepEqual(results('项目'), ['chat:a'])
  assert.deepEqual(results('拍摄资料'), ['chat:a'])
  assert.deepEqual(results('不存在'), [])
})

test('Bot buckets give pending decisions precedence, without promoting auto review to a decision', () => {
  const active = { status: 'active', isRunning: true, pendingAuthCount: 1 }
  assert.equal(botBucket({ ...active, pending: { reviewing: 1 } }), 'running')
  assert.equal(botBucket({ ...active, pending: { ask: 1 } }), 'waiting')
  assert.equal(botBucket({ needsUserInput: true, status: 'paused' }), 'waiting')
  assert.equal(botBucket({ status: 'draft' }), 'waiting')
  assert.equal(botBucket({ status: 'paused' }), 'paused')
  for (const status of ['completed', 'archived']) assert.equal(botBucket({ status }), 'done')
})

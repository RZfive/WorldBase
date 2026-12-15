import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
const Dialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotMemoryDialog.vue', import.meta.url))
const goal = { id: 'a', title: 'Track releases', status: 'active', openInterventions: [] }
const entry = {
  id: 'first', goalId: goal.id, kind: 'decision', title: 'Release window', content: '周三 10 点发布',
  updatedAt: '2026-12-01T02:00:00Z', importance: 0.96
}
const memories = [
  { ...entry, id: 'second', kind: 'plan', title: 'Launch', content: 'Check QA logs', updatedAt: '2026-12-12T00:00:00Z' },
  entry,
  { ...entry, id: 'third', kind: 'artifact', title: 'Notes', content: 'Changelog.md', updatedAt: '2026-12-15T00:00:00Z' }
]
const stats = {
  entryCount: memories.length, entryLimit: 64, selectedIds: [entry.id],
  storedBytes: Buffer.byteLength(JSON.stringify(memories)), storageLimitBytes: 48 * 1024,
  contextBytes: Buffer.byteLength('周三发布'), contextLimitBytes: 6 * 1024
}
const running = { goalId: goal.id, status: 'running', stage: 'Merge', percent: 42, detail: 'Checking duplicates' }

test('memory entries, budgets and organization progress are scoped to the open Bot', async t => {
  const other = { ...entry, goalId: 'b', id: 'foreign' }
  const { state, props } = rendererFixture(t).mount(Panel, {
    goal, saveSettings: async () => {}, memoryCompaction: running,
    snapshot: { memories: [...memories, other], memoryStats: { a: stats } }
  })
  assert.deepEqual(state.memories, memories)
  assert.deepEqual(state.memoryStats, stats)
  assert.deepEqual(state.activeMemoryCompaction, running)
  state.activeDialog = 'memory'
  props.goal = { ...goal, id: 'b' }
  await flush()
  assert.equal(state.activeDialog, null)
  assert.deepEqual(state.memories, [other])
  assert.equal(state.memoryStats, undefined)
  assert.equal(state.activeMemoryCompaction, null)
})

test('storage and run context show the backend byte counts independently of full entry text or search', t => {
  const { state, props } = rendererFixture(t).mount(Dialog, { botTitle: goal.title, memories, stats })
  state.search = 'missing'
  assert.equal(state.visible.length, 0)
  assert.deepEqual(state.meters.map(({ key, used, limit }) => [key, used, limit]), [
    ['storage', stats.storedBytes, 49152], ['context', 12, 6144]
  ])
  assert.equal(state.meters[1].percent, 12 / 6144 * 100)
  assert.equal(state.formatBytes(stats.contextLimitBytes), '6 KiB')
  assert.equal(state.formatBytes(stats.contextBytes), '12 B')
  props.stats = { ...stats, contextBytes: stats.contextLimitBytes + 1 }
  assert.equal(state.meters[1].percent, 100)
  assert.equal(state.meters[1].used, stats.contextLimitBytes + 1)
})

test('memory filters search titles, localized kinds and full text while keeping selected entries first', async t => {
  const { state, props } = rendererFixture(t).mount(Dialog, { botTitle: goal.title, memories, stats })
  const ids = () => state.visible.map(item => item.memory.id)
  assert.deepEqual(ids(), ['first', 'third', 'second'])
  assert.deepEqual(memories.map(item => item.id), ['second', 'first', 'third'])
  assert.equal(state.selectedCount, 1)
  state.search = '  LAUNCH '
  assert.deepEqual(ids(), ['second'])
  state.search = 'qa LOGS'
  assert.deepEqual(ids(), ['second'])
  state.search = state.rows[1].kind
  assert.deepEqual(ids(), ['third'])
  state.selectedOnly = true
  assert.deepEqual(ids(), [])
  state.search = ''
  assert.deepEqual(ids(), ['first'])
  state.expanded = entry.id
  props.memories = memories.filter(memory => memory.id !== entry.id)
  await flush()
  assert.equal(state.expanded, null)
  assert.equal(state.selectedCount, 0)
  state.resetFilters()
  assert.deepEqual(ids(), ['third', 'second'])
  state.selectedOnly = true
  props.memories = []
  await flush()
  assert.equal(state.selectedOnly, false)
})

test('older snapshots remain searchable without inventing a budget or trapping a previous selection filter', async t => {
  const { state, props } = rendererFixture(t).mount(Dialog, { botTitle: goal.title, memories, stats })
  state.selectedOnly = true
  props.stats = undefined
  await flush()
  assert.deepEqual(state.meters, [])
  assert.equal(state.selectedOnly, false)
  assert.equal(state.visible.length, 3)
  state.search = '周三'
  assert.deepEqual(state.visible.map(item => item.memory.id), [entry.id])
})

test('manual organization blocks concurrent edits, allows retry after failure and confirms the exact memory before deletion', t => {
  const fixture = rendererFixture(t)
  const confirmations = []
  const deleted = []
  let attempts = 0
  fixture.window.confirm = message => confirmations.push(message) === 2
  const { state, props } = fixture.mount(Dialog, {
    botTitle: goal.title, memories, stats,
    onCompact: () => attempts++, onDelete: id => deleted.push(id)
  })
  state.compact()
  props.compaction = running
  assert.equal(state.progress, 42)
  assert.equal(state.progressDetail, running.detail)
  state.compact()
  state.deleteMemory(entry.id)
  assert.equal(attempts, 1)
  assert.deepEqual(confirmations, [])
  props.compaction = { ...running, status: 'failed', error: 'Offline', percent: 100 }
  assert.equal(state.progressDetail, 'Offline')
  state.deleteMemory('foreign')
  state.deleteMemory(entry.id)
  assert.deepEqual(deleted, [])
  state.deleteMemory(entry.id)
  assert.equal(confirmations.length, 2)
  assert.ok(confirmations.every(message => message.includes(entry.title)))
  assert.deepEqual(deleted, [entry.id])
  state.compact()
  assert.equal(attempts, 2)
  props.compaction = { ...running, status: 'completed', percent: 100, detail: 'Done' }
  assert.equal(state.progressDetail, 'Done')
  props.memories = []
  state.compact()
  assert.equal(attempts, 2)
})

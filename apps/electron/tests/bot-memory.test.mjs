import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  clipBytes, curateMemory, MEMORY_LIMITS, remember
} from '../src/main/long-term-goals/bot-memory.ts'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'

const now = Date.parse('2026-12-15T10:00:00Z')
const day = 86400000
const goal = {
  id: 'bot-a', title: '跟踪', objective: '核实发布', nextTasks: [], schedule: { kind: 'daily', timeOfDay: '09:00' }
}
function note (id, kind, content, age = 0) {
  const at = new Date(now - age * day).toISOString()
  return {
    id, goalId: goal.id, kind, title: kind, content, importance: 0.6,
    sourceRunId: 'run-' + id, createdAt: at, updatedAt: at
  }
}

test('UTF-8 budgets respect boundaries, preserve suffixes, and count escaped JSON bytes', () => {
  const text = '中🌎⌚é'.repeat(50) + ' ending'
  for (let limit = 0; limit < 705; limit++) {
    const result = clipBytes(text, limit)
    assert.ok(Buffer.byteLength(result) <= limit)
    assert.ok(result.isWellFormed() && !result.includes('\uFFFD'))
    if (limit > 40) assert.ok(result.endsWith(' ending'))
  }
  const entries = Array.from({ length: 90 }, (_, index) => note('id-' + index, 'artifact', index + '\u0000"'.repeat(800)))
  const { stats, memories } = curateMemory(goal, entries, now)
  assert.ok(memories.length > 0 && memories.length < 10)
  assert.equal(stats.storedBytes, Buffer.byteLength(JSON.stringify(memories)))
  assert.ok(stats.storedBytes <= MEMORY_LIMITS.storage)
  assert.ok(stats.contextBytes <= MEMORY_LIMITS.context)
})

test('upserts keep stable IDs, replace rolling observations, and preserve case-sensitive artifacts and distinct techniques', () => {
  const entries = []
  remember(entries, note('p1', 'progress_summary', '1.0', 2))
  remember(entries, note('p2', 'progress_summary', '2.0'))
  remember(entries, note('a', 'artifact', '/notes/foo'))
  remember(entries, note('b', 'artifact', '/notes/Foo'))
  remember(entries, note('c', 'skill', 'use strategy A'))
  remember(entries, note('d', 'skill', 'use strategy B'))
  remember(entries, note('e', 'skill', 'use  strategy B'))
  const view = curateMemory(goal, entries, now)
  assert.equal(view.memories.length, 5)
  assert.equal(view.memories.find(item => item.id === 'p1').content, '2.0')
  assert.equal(view.memories.find(item => item.id === 'd').sourceRunId, 'run-e')
  assert.deepEqual(curateMemory(goal, view.memories, now), view)
})

test('old confirmed constraints survive competing self-reported decisions, noisy artifacts and inactivity', () => {
  const decision = { ...note('user', 'decision', 'Do not publish', 700), sourceRunId: null }
  const entries = [decision, note('progress', 'progress_summary', '最新版 2.0'), note('skill', 'skill', '本地复现', 400)]
  remember(entries, note('mimic', 'decision', decision.content))
  for (let i = 0; i < 500; i++) {
    entries.push({ ...note('noise' + i, i % 2 ? 'decision' : 'artifact', 'artifact-' + i), importance: 1 })
  }
  const { stats, memories, context } = curateMemory(goal, entries, now)
  assert.equal(memories.length, MEMORY_LIMITS.entries)
  assert.equal(memories[0].id, 'user')
  assert.match(context, /已确认决定.*Do not publish/)
  assert.ok(stats.selectedIds.includes('progress'))
  assert.ok(stats.selectedIds.includes('skill'))
  assert.equal(memories.filter(item => item.content === decision.content).length, 1)
})

test('an old method re-enters the prompt when it becomes relevant, without copying the current evidence or expired plans', () => {
  const entries = Array.from({ length: 25 }, (_, i) => note(String(i), 'skill', '方法' + i + ' abc '.repeat(150)))
  entries.push(note('old', 'skill', '核查编译配置和缓存目录' + ' 资料'.repeat(128), 200))
  entries.push(note('echo', 'artifact', 'evidence-v1'))
  entries.push(note('stale', 'plan', 'STALE', 4))
  const before = curateMemory(goal, entries, now)
  assert.ok(before.memories.some(item => item.id === 'old'))
  assert.ok(!before.stats.selectedIds.includes('old'))
  const focused = { ...goal, todayFocus: '编译配置和缓存目录', lastEvidence: ['evidence-v1'] }
  const after = curateMemory(focused, before.memories, now)
  assert.ok(after.stats.selectedIds.includes('old'))
  assert.doesNotMatch(after.context, /STALE|evidence-v1/)
})

function manualFixture (t, chatStream) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-memory-manual-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new LongTermGoalStore(root)
  const records = Array.from({ length: 21 }, (_, i) => note('m' + i, 'skill', '发布清单 ' + i + '📦'.repeat(290), i))
  records.push({ ...note('decision', 'decision', 'NEVER_SEND_TO_ORGANIZER'), sourceRunId: null })
  store.saveSnapshot({ ...store.getSnapshot(), goals: [{ ...goal, status: 'active' }], memories: records })
  const bot = new LongTermGoalService({
    store, aiEngine: { chatStream, getAvailableTools: () => [] },
    scheduledTaskService: { listAllReports: () => [], listTasks: () => [], saveTaskWhenIdle: task => task },
    buildBotCapabilities: () => ({})
  })
  bot.start()
  return bot
}

test('manual organization uses a complete bounded batch, preserves omitted records and rejects invented source IDs', async t => {
  let batch
  const bot = manualFixture(t, async function * (messages, _progress, options) {
    const input = messages.at(-1).content.split('\n').at(-1)
    assert.ok(Buffer.byteLength(input) <= MEMORY_LIMITS.organization)
    assert.doesNotMatch(input, /NEVER_SEND_TO_ORGANIZER/)
    batch = JSON.parse(input)
    assert.ok(batch.length >= 2 && batch.length < 21)
    const item = { kind: 'skill', title: '发布', content: '核查清单', importance: 0.9 }
    await options.customTools[0].handler({ summary: '合并', memories: [
      { ...item, source_memory_ids: [batch[0].id, batch[1].id] },
      { ...item, content: 'invented', source_memory_ids: ['fake-id'] },
      { ...item, content: 'out-of-batch', source_memory_ids: ['decision'] },
      { ...item, content: 'reuse', source_memory_ids: [batch[1].id] }
    ] })
    yield { type: 'done' }
  })
  const before = bot.getSnapshot(goal.id).memories
  const { memories } = await bot.compactGoalMemoryWithAI(goal.id)
  assert.equal(memories.length, before.length - 1)
  assert.ok(memories.some(item => item.content === '核查清单'))
  assert.doesNotMatch(JSON.stringify(memories), /invented|out-of-batch|reuse/)
  for (const prior of before) {
    if (!batch.slice(0, 2).some(item => item.id === prior.id)) assert.deepEqual(memories.find(item => item.id === prior.id), prior)
  }
})

test('an empty AI organization result cannot delete memories and a concurrent deletion cannot be undone', async t => {
  let race = false
  const bot = manualFixture(t, async function * (messages, _progress, options) {
    const [item] = JSON.parse(messages.at(-1).content.split('\n').at(-1))
    if (race) bot.deleteGoalMemory(goal.id, item.id)
    await options.customTools[0].handler({ summary: '无', memories: race ? [{ ...item, source_memory_ids: [item.id] }] : [] })
    yield { type: 'done' }
  })
  const before = bot.getSnapshot(goal.id).memories
  assert.deepEqual((await bot.compactGoalMemoryWithAI(goal.id)).memories, before)
  race = true
  await assert.rejects(bot.compactGoalMemoryWithAI(goal.id), /记忆已变化/)
  assert.equal(bot.getSnapshot(goal.id).memories.length, before.length - 1)
})

test('planning history has a rolling byte bound and excludes previous thinking, tool streams and repeated user input', async t => {
  const calls = []
  const bot = manualFixture(t, async function * (messages) {
    calls.push(messages)
    yield { type: 'thinking', content: 'NEVER_REPLAY_THINKING' }
    yield { type: 'tool_start', name: 'NEVER_REPLAY_TOOL' }
    yield { type: 'tool_end', name: 'NEVER_REPLAY_TOOL' }
    yield { type: 'done', message: { role: 'assistant', content: '答复'.repeat(4000) } }
  })
  for (let i = 0; i < 9; i++) await bot.appendGoalMessage(goal.id, 'user-' + i + '🌱'.repeat(3000))
  const last = calls.at(-1)
  const history = last.at(-2).content
  assert.ok(Buffer.byteLength(history) < 6144)
  assert.doesNotMatch(history, /NEVER_REPLAY_|user-[08]/)
  assert.match(history, /user-7/)
  assert.ok(last.at(-1).content.startsWith('user-8'))
  assert.equal(bot.getSnapshot(goal.id).conversations.length, 18)
})

test('the newest answer is in the prompt even when older confirmed answers score higher', () => {
  const entries = Array.from({ length: 80 }, (_, i) => ({
    ...note('answer-' + i, 'decision', '核实发布 ' + i + 'xyz'.repeat(700), i + 1),
    sourceRunId: null, importance: 1
  }))
  entries.push({ ...note('new-answer', 'decision', '改用内部周报'), sourceRunId: null })
  const view = curateMemory(goal, entries, now)
  assert.equal(view.stats.selectedIds[0], 'new-answer')
  assert.ok(view.stats.contextBytes <= MEMORY_LIMITS.context)
  assert.ok(view.stats.storedBytes <= MEMORY_LIMITS.storage)
})

test('long progress, evidence, task and project history cannot expand the automatic prompt without bound', t => {
  const bot = manualFixture(t, async function * () { throw new Error('Unexpected model call') })
  const text = '旧报告📜'.repeat(12000)
  const current = bot.getGoal(goal.id)
  const updated = bot.saveGoal({
    ...current, gapSummary: text, progressSummary: text, todayFocus: text, currentPhase: text,
    nextTasks: Array.from({ length: 30 }, (_, i) => ({
      id: 'task-' + i, title: text + i, reason: text, status: 'todo', priority: 'high'
    })),
    targetProjectIds: Array.from({ length: 80 }, (_, i) => 'project-' + i)
  })
  for (const id of [updated.scheduleTaskId, updated.reviewScheduleTaskId]) {
    const prompt = bot.resolveScheduledTaskPrompt({ id })
    assert.ok(Buffer.byteLength(prompt) <= 24 * 1024)
    assert.equal(prompt.split(updated.memorySummary).length, 2)
    assert.match(prompt, /long_term_goal_record_run_result/)
    assert.ok(prompt.isWellFormed())
  }
})

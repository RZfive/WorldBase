import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  autoCompactMemory, clipBytes, curateMemory, MEMORY_LIMITS, remember, searchMemory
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
  assert.ok(memories.length > 0 && memories.length < entries.length / 2)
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

function manualFixture (t, chatStream, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-memory-manual-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new LongTermGoalStore(root)
  const records = Array.from({ length: 21 }, (_, i) => note('m' + i, 'skill', '发布清单 ' + i + '📦'.repeat(290), i))
  records.push({ ...note('decision', 'decision', 'NEVER_SEND_TO_ORGANIZER'), sourceRunId: null })
  store.saveSnapshot({ ...store.getSnapshot(), goals: [{ ...goal, status: 'active' }], memories: records })
  const bot = new LongTermGoalService({
    store, aiEngine: { chatStream, getAvailableTools: () => [] },
    prepareMemoryEmbedding: async texts => ({
      texts, protected: texts.map(() => false), identityGroups: texts.map(() => [])
    }),
    ...options,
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
  const recent = last.slice(0, -1).filter(message => message.role !== 'system')
  assert.deepEqual(recent.map(message => message.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  const history = recent.map(message => message.content).join('\n')
  for (const message of last.filter(message => message.role === 'system')) {
    assert.doesNotMatch(message.content, /user-7|NEVER_REPLAY_/)
  }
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

test('memory limits match the expanded P0-3 budget', () => {
  assert.deepEqual(MEMORY_LIMITS, {
    entries: 256,
    storage: 192 * 1024,
    context: 6 * 1024,
    organization: 24 * 1024
  })
})

test('semantic search combines cosine and keyword hits, keeps thresholds, and falls back to keyword search', () => {
  const entries = [
    note('a', 'skill', 'alpha deployment runbook'),
    note('b', 'skill', 'release checklist'),
    note('c', 'skill', 'unrelated notes'),
    note('p', 'goal_profile', 'release profile'),
    note('x', 'execution_brief', 'release brief'),
    note('e', 'artifact', 'release selected'),
    { ...note('z', 'skill', 'release other goal'), goalId: 'bot-other' }
  ]
  const vectors = {
    a: [1, 0], b: [0.6, 0.8], c: [0, 1], p: [1, 0], x: [1, 0], e: [1, 0], z: [1, 0]
  }
  const vectorFor = entry => vectors[entry.id] ?? null
  const options = { queryVector: [1, 0], vectorFor }
  const semantic = searchMemory(entries, goal.id, ['e'], 'release', options)
  assert.equal(semantic.length, 2)
  assert.match(semantic[0], /alpha deployment runbook/)
  assert.match(semantic[1], /release checklist/)

  // Vector-only query finds close entries; entries below threshold with no keyword hit are excluded.
  const vectorOnly = searchMemory(entries, goal.id, ['e'], '', options)
  assert.equal(vectorOnly.length, 2)
  assert.match(vectorOnly[0], /alpha deployment runbook/)

  // Keyword-only matches with zero cosine still enter and rank below stronger combined scores.
  const keywordOnly = searchMemory(entries, goal.id, ['e'], 'unrelated', options)
  assert.equal(keywordOnly.length, 3)
  assert.match(keywordOnly[2], /unrelated notes/)

  const fallback = searchMemory(entries, goal.id, ['e'], 'release')
  assert.equal(fallback.length, 3)
  assert.match(fallback[0], /release checklist/)
  assert.match(fallback[1], /release profile/)
  assert.match(fallback[2], /release brief/)
  assert.deepEqual(searchMemory(entries, goal.id, ['e'], 'release', { queryVector: null, vectorFor }), fallback)
  assert.deepEqual(searchMemory(entries, goal.id, ['e'], 'release', { queryVector: [], vectorFor }), fallback)
  assert.deepEqual(searchMemory(entries, goal.id, ['e'], 'release', { queryVector: [1, Number.NaN], vectorFor }), fallback)
  assert.deepEqual(searchMemory(entries, goal.id, ['e'], 'release', { queryVector: [1, 0] }), fallback)
  assert.deepEqual(searchMemory(entries, goal.id, ['e'], '', { queryVector: null, vectorFor }), [])

  const faulty = searchMemory(entries, goal.id, ['e'], 'release', {
    queryVector: [1, 0],
    vectorFor: entry => {
      if (entry.id === 'a') throw new Error('vector missing')
      if (entry.id === 'b') return [1, 0, 0]
      return null
    }
  })
  assert.equal(faulty.length, 1)
  assert.match(faulty[0], /release checklist/)
})

test('curateMemory applies semantic weighting only when a valid query vector is supplied', () => {
  const focused = { ...goal, todayFocus: 'deploy release' }
  const entries = [
    { ...note('decision', 'decision', 'never deploy on friday', 10), sourceRunId: null },
    note('keyword', 'skill', 'deploy release checklist'),
    note('semantic', 'skill', 'rollback verification steps'),
    note('other', 'skill', 'unrelated notes')
  ]
  const baseline = curateMemory(focused, entries, now)
  assert.deepEqual(curateMemory(focused, entries, now, {}), baseline)
  assert.deepEqual(curateMemory(focused, entries, now, { queryVector: [], vectorFor: () => [1, 0] }), baseline)
  assert.deepEqual(curateMemory(focused, entries, now, { queryVector: [1, 0] }), baseline)
  const baselineOrder = baseline.memories.map(item => item.id)
  assert.ok(baselineOrder.indexOf('keyword') < baselineOrder.indexOf('semantic'))
  const weighted = curateMemory(focused, entries, now, {
    queryVector: [1, 0],
    vectorFor: entry => entry.id === 'semantic' ? [1, 0] : [0, 1]
  })
  const weightedOrder = weighted.memories.map(item => item.id)
  assert.equal(weightedOrder[0], 'decision')
  assert.ok(weightedOrder.indexOf('semantic') < weightedOrder.indexOf('keyword'))
  for (const id of ['decision', 'semantic', 'keyword']) assert.ok(weighted.stats.selectedIds.includes(id))
  assert.ok(weighted.stats.contextBytes <= MEMORY_LIMITS.context)
})

test('autoCompactMemory returns shallow copies without a summary when nothing changes', () => {
  const entries = [note('skill-1', 'skill', 'alpha'), note('skill-2', 'skill', 'beta', 1)]
  const result = autoCompactMemory(entries, goal.id, { now })
  assert.deepEqual(result.memories, entries)
  assert.notEqual(result.memories, entries)
  for (const [index, item] of result.memories.entries()) assert.notEqual(item, entries[index])
  assert.equal(result.removed, 0)
  assert.equal(result.merged, 0)
  assert.equal('summary' in result, false)
})

test('autoCompactMemory expires stale transient notes, dedupes, and never drops decisions', () => {
  const entries = [
    { ...note('decision-1', 'decision', 'Do not publish without review', 40), sourceRunId: null, importance: 1 },
    note('decision-2', 'decision', 'Run tests before release', 200),
    note('plan-stale', 'plan', 'old plan', 7),
    note('blocker-old', 'blocker', 'still relevant', 10),
    note('skill-old', 'skill', 'release runbook', 20),
    note('skill-new', 'skill', 'release runbook', 1),
    note('progress-kept', 'progress_summary', '版本 1.0', 2),
    note('progress-older', 'progress_summary', '版本 0.9', 3)
  ]
  const before = structuredClone(entries)
  const result = autoCompactMemory(entries, goal.id, { now })
  assert.equal(result.merged, 0)
  assert.equal(result.removed, 3)
  assert.equal(typeof result.summary, 'string')
  assert.ok(result.summary.length > 0)
  assert.deepEqual(entries, before)
  const ids = result.memories.map(item => item.id)
  assert.equal(result.memories.length, entries.length - 3)
  assert.ok(ids.includes('decision-1') && ids.includes('decision-2'))
  assert.ok(!ids.includes('plan-stale'))
  assert.ok(ids.includes('blocker-old'))
  assert.ok(!ids.includes('skill-old') && ids.includes('skill-new'))
  assert.ok(ids.includes('progress-kept') && !ids.includes('progress-older'))
  for (const item of result.memories) {
    assert.notEqual(item, entries.find(raw => raw.id === item.id))
  }
})

test('autoCompactMemory merges old low-value history under pressure and shrinks bytes', () => {
  const entries = [
    { ...note('decision-1', 'decision', 'keep decision A', 30), sourceRunId: null, importance: 1 },
    { ...note('decision-2', 'decision', 'keep decision B', 30), sourceRunId: 'run-x', importance: 0.8 },
    ...Array.from({ length: 8 }, (_, i) => ({
      ...note('old-' + i, 'daily_review', `旧复盘 ${i} 内容 ${'资料'.repeat(20)}`, 8 + i),
      title: '复盘 ' + i
    }))
  ]
  const before = structuredClone(entries)
  const result = autoCompactMemory(entries, goal.id, { now, maxEntries: 5 })
  assert.equal(result.merged, 8)
  assert.equal(result.removed, 7)
  assert.equal(result.memories.length, 3)
  const summary = result.memories.find(item => item.kind === 'progress_summary')
  assert.ok(summary)
  assert.equal(summary.title, '自动整理的历史摘要')
  assert.equal(summary.importance, 0.35)
  assert.equal(summary.sourceRunId, null)
  assert.equal(summary.createdAt, new Date(now).toISOString())
  assert.equal(summary.updatedAt, new Date(now).toISOString())
  assert.ok(Buffer.byteLength(summary.content) <= 6 * 1024)
  assert.match(summary.content, /旧复盘 0/)
  assert.equal(typeof result.summary, 'string')
  assert.match(result.summary, /合并 8 条/)
  const mergedBytes = entries.filter(item => item.id.startsWith('old-'))
    .reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item)), 0)
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < mergedBytes)
  assert.ok(result.memories.some(item => item.id === 'decision-1'))
  assert.ok(result.memories.some(item => item.id === 'decision-2'))
  assert.deepEqual(entries, before)
})

test('autoCompactMemory applies default pressure limits and reports merged count', () => {
  const entries = Array.from({ length: 200 }, (_, i) => ({
    ...note('blocker-' + i, 'blocker', `遗留问题 ${i}`, 8),
    title: '遗留 ' + i
  }))
  const result = autoCompactMemory(entries, goal.id, { now })
  assert.equal(result.merged, 200)
  assert.equal(result.removed, 199)
  assert.equal(result.memories.length, 1)
  const [summary] = result.memories
  assert.equal(summary.kind, 'progress_summary')
  assert.equal(summary.title, '自动整理的历史摘要')
  assert.ok(Buffer.byteLength(summary.content) <= 6 * 1024)
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= Math.floor(MEMORY_LIMITS.storage * 0.8))
})

test('autoCompactMemory evicts unprotected entries by low importance then age until within limits', () => {
  const entries = [
    { ...note('decision', 'decision', 'protected decision', 30), sourceRunId: null, importance: 1 },
    { ...note('low-old', 'skill', 'low old', 5), importance: 0.2 },
    { ...note('low-new', 'skill', 'low new', 1), importance: 0.2 },
    { ...note('high-old', 'skill', 'high old', 6), importance: 0.9 }
  ]
  const result = autoCompactMemory(entries, goal.id, { now, maxEntries: 2 })
  assert.equal(result.merged, 0)
  assert.equal(result.removed, 2)
  assert.deepEqual(result.memories.map(item => item.id).sort(), ['decision', 'high-old'].sort())
  assert.equal(typeof result.summary, 'string')
  assert.match(result.summary, /淘汰 2 条/)
})

test('autoCompactMemory evicts by maxBytes without touching decisions', () => {
  const big = '数据'.repeat(400)
  const entries = [
    { ...note('decision', 'decision', 'keep', 30), sourceRunId: null, importance: 1 },
    { ...note('big-1', 'artifact', big + '1', 1), importance: 0.5 },
    { ...note('big-2', 'artifact', big + '2', 1), importance: 0.5 }
  ]
  const maxBytes = Buffer.byteLength(JSON.stringify(entries[0])) +
    Buffer.byteLength(JSON.stringify(entries[1])) + 50
  const result = autoCompactMemory(entries, goal.id, { now, maxBytes })
  assert.ok(result.memories.some(item => item.id === 'decision'))
  assert.equal(result.memories.length, 2)
  assert.ok(Buffer.byteLength(JSON.stringify(result.memories)) <= maxBytes)
  assert.equal(result.removed, 1)
  assert.equal(result.merged, 0)
})

test('autoCompactMemory only compacts the requested goal and preserves other goals', () => {
  const other = { ...note('other-1', 'plan', 'other plan', 40), goalId: 'bot-other' }
  const entries = [note('stale', 'plan', 'stale plan', 7), other, note('keep', 'skill', 'keep me', 1)]
  const result = autoCompactMemory(entries, goal.id, { now })
  assert.equal(result.removed, 1)
  assert.equal(result.merged, 0)
  assert.ok(result.memories.some(item => item.id === 'other-1' && item.goalId === 'bot-other'))
  assert.ok(result.memories.some(item => item.id === 'keep'))
  assert.ok(!result.memories.some(item => item.id === 'stale'))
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

test('stopping memory organization before the reply discards the proposed changes', async t => {
  const ready = Promise.withResolvers()
  const blocked = Promise.withResolvers()
  const bot = manualFixture(t, async function * (messages, _progress, options) {
    const [item] = JSON.parse(messages.at(-1).content.split('\n').at(-1))
    await options.customTools[0].handler({ summary: 'update', memories: [
      { ...item, content: 'uncommitted change', source_memory_ids: [item.id] }
    ] })
    ready.resolve(options.abortSignal)
    await blocked.promise
    yield { type: 'done' }
  })
  const before = bot.getSnapshot(goal.id).memories
  const controller = new AbortController()
  const result = bot.compactGoalMemoryWithAI(goal.id, undefined, controller.signal)
  const signal = await ready.promise
  controller.abort(new Error('stop compaction'))
  await assert.rejects(result, /stop compaction/)
  assert.equal(signal.aborted, true)
  blocked.resolve()
  assert.deepEqual(bot.getSnapshot(goal.id).memories, before)
})

test('chat aliases cannot replace real notes or become keyword or automatic context hits', () => {
  const valid = note('valid', 'plan', '真实联系人')
  const broken = note('invalid', 'plan', '错误联系人 [WB_email_1234567890abcdef_2]')
  const entries = [valid]
  remember(entries, broken)
  assert.deepEqual(entries, [valid])
  assert.deepEqual(searchMemory([broken], goal.id, [], '联系人'), [])
  assert.deepEqual(searchMemory([valid], goal.id, [], '联系人 [REDACTED_email]'), [])
  const view = curateMemory(goal, [broken], now)
  assert.equal(view.memories.length, 1)
  assert.equal(view.context, '')
})

test('organization skips private input and rejects a masked rewrite before replacing its source', async t => {
  let submitted = false
  const bot = manualFixture(t, async function * (messages, _progress, options) {
    const batch = JSON.parse(messages.at(-1).content.split('\n').at(-1))
    assert.ok(batch.length && !batch.some(item => item.id === 'm20'))
    submitted = true
    await options.customTools[0].handler({ memories: [{
      kind: 'skill', title: '发布', content: '联系 [REDACTED_email]', source_memory_ids: [batch[0].id]
    }] })
    yield { type: 'done' }
  }, {
    prepareMemoryEmbedding: async (texts, inspectOnly) => {
      assert.equal(inspectOnly, true)
      const flags = texts.map(text => text.includes('"id":"m20"') || text.includes('[REDACTED_email]'))
      return {
        texts: texts.map((text, i) => flags[i] ? '[REDACTED]' : text),
        protected: flags, identityGroups: texts.map(() => [])
      }
    }
  })
  const before = bot.getSnapshot(goal.id).memories
  assert.ok(before.some(item => item.id === 'm20'))
  await assert.rejects(bot.compactGoalMemoryWithAI(goal.id), /记忆整理结果无效/)
  assert.equal(submitted, true)
  assert.deepEqual(bot.getSnapshot(goal.id).memories, before)
})

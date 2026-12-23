import assert from 'node:assert/strict'
import test from 'node:test'
import { reactive, ref } from 'vue'
import { BOT_RUN_CANCELLED } from '../src/shared/long-term-goal-types.ts'
import { createLongTermGoalState } from '../src/renderer/components/chat/panel/long-term-goal-state.ts'
import { useConversationReadState } from '../src/renderer/components/chat/panel/conversation-results.ts'
import { ensureSharedChatPanelLifecycleBindings } from '../src/renderer/components/chat/panel/lifecycle-bindings.ts'
import { cleanupSharedChatPanelResources } from '../src/renderer/components/chat/panel/shared-state.ts'
import { flush, rendererFixture } from './helpers/renderer-fixture.mjs'

function snapshot (id, title = id) {
  return { goals: [{ id, title }], runs: [], reviews: [], activities: [], memories: [], conversations: [], changeSets: [] }
}

function goalFixture (t, api) {
  const environment = rendererFixture(t)
  environment.window.electronAPI = { getLongTermGoalSnapshot: async id => snapshot(id), ...api }
  const options = {
    t: key => key,
    conversationsLoaded: ref(true),
    botReportRequest: ref(null),
    longTermGoals: ref([{ id: 'a' }, { id: 'b' }]),
    longTermGoalSnapshot: ref(null),
    selectedLongTermGoalId: ref(null),
    longTermGoalWorkspaceActive: ref(false),
    streamingConversationIds: reactive(new Set()),
    conversationResults: reactive(new Map()),
    activeProviderId: ref(''),
    selectedModel: ref(''),
    prepareGoalWorkspace () { options.longTermGoalWorkspaceActive.value = true },
    startNewConversation () {
      options.selectedLongTermGoalId.value = null
      options.longTermGoalWorkspaceActive.value = false
    }
  }
  const state = createLongTermGoalState(options)
  const readingLatest = ref(true)
  environment.mount({
    setup () {
      useConversationReadState(options.conversationResults, state.readableBotConversationId, () => readingLatest.value)
      return () => null
    }
  })
  return { ...options, ...state, readingLatest }
}

function cancellableBotFixture (t) {
  const calls = new Map()
  const listeners = new Map()
  const stops = []
  function start (name, streamId) {
    const deferred = Promise.withResolvers()
    calls.set(name, { ...deferred, streamId })
    return deferred.promise
  }
  const goals = goalFixture(t, {
    streamLongTermGoalMessage: (id, _, streamId) => start(id, streamId),
    streamLongTermGoalCreate: (seed, _, streamId) => start(seed, streamId),
    compactLongTermGoalMemory: (_, streamId) => start('memory', streamId),
    answerLongTermGoalIntervention: (_goal, _id, _answers, streamId) => start('replan', streamId),
    onLongTermGoalStreamEvent (streamId, handler) {
      listeners.set(streamId, handler)
      return () => listeners.delete(streamId)
    },
    async stopLongTermGoalStream (streamId) {
      stops.push(streamId)
      const call = [...calls.values()].find(item => item.streamId === streamId)
      assert.ok(call)
      call.reject(new Error('Error invoking remote method: Error: ' + BOT_RUN_CANCELLED))
      return true
    }
  })
  return { goals, calls, listeners, stops }
}

test('stopping a Bot reply targets the visible stream, unregisters its events and allows an immediate new message', async t => {
  const { goals, calls, listeners, stops } = cancellableBotFixture(t)
  await goals.openLongTermGoal('a')
  const first = goals.sendLongTermGoalMessage('a', 'Run CLI')
  const id = calls.get('a').streamId
  listeners.get(id)({ type: 'tool_start', name: 'run_shell_command' })
  listeners.get(id)({ type: 'tool_end', name: 'run_shell_command', error: 'command failed' })
  const tool = goals.streamingAdjust.value.message.toolRuns[0]
  assert.equal(tool.status, 'failed')
  assert.equal(tool.progress.at(-1).detail, 'command failed')
  await goals.openLongTermGoal('b')
  const second = goals.sendLongTermGoalMessage('b', 'Other')
  await goals.openLongTermGoal('a')
  assert.deepEqual(stops, [])
  await Promise.all([goals.stopLongTermGoalStream('reply'), goals.stopLongTermGoalStream('reply'), first])
  assert.deepEqual(stops, [id])
  assert.deepEqual([...listeners.keys()], [calls.get('b').streamId])
  assert.equal(goals.streamingAdjust.value, null)
  assert.deepEqual([...goals.streamingConversationIds], ['bot:b'])
  assert.deepEqual(goals.conversationResults.get('bot:a'), { outcome: 'stopped', unread: false })
  assert.equal(goals.botError.value, '')
  const retry = goals.sendLongTermGoalMessage('a', 'New question')
  assert.notEqual(calls.get('a').streamId, id)
  calls.get('a').resolve({ goal: { id: 'a' }, assistantTurn: { id: 'new' } })
  calls.get('b').resolve({ goal: { id: 'b' }, assistantTurn: { id: 'other' } })
  await Promise.all([retry, second])
  assert.equal(listeners.size, 0)
  assert.equal(goals.streamingConversationIds.size, 0)
})

test('a stopped Bot draft keeps user input without a failed badge, and deleting another active draft cancels only its own stream', async t => {
  const { goals, calls, listeners, stops } = cancellableBotFixture(t)
  goals.startLongTermGoalCreation()
  const first = goals.createLongTermGoal('first')
  const firstId = goals.creationDraft.value.id
  goals.startLongTermGoalCreation()
  const next = goals.createLongTermGoal('second')
  await goals.deleteLongTermGoal(firstId)
  await first
  assert.equal(goals.streamingCreate.value.userContent, 'second')
  await goals.stopLongTermGoalStream('reply')
  await next
  assert.deepEqual(stops, [calls.get('first').streamId, calls.get('second').streamId])
  assert.equal(goals.streamingCreate.value, null)
  assert.equal(goals.draftSidebarItems.value.length, 1)
  assert.equal(goals.draftSidebarItems.value[0].outcome, undefined)
  assert.deepEqual(goals.createConversationHistory.value.map(row => row.content), ['second', 'chatUi.stoppedMessage'])
  assert.equal(listeners.size, 0)
})

test('parallel CLI tools and out-of-order tool results stay distinct, including a persisted error response', async t => {
  const { goals, calls, listeners } = cancellableBotFixture(t)
  await goals.openLongTermGoal('a')
  const reply = goals.sendLongTermGoalMessage('a', 'Check both')
  const send = listeners.get(calls.get('a').streamId)
  send({ type: 'token', content: 'Stale text' })
  send({ type: 'tool_start', name: 'run_shell_command', callId: 'first' })
  send({ type: 'token', content: 'Unflushed text' })
  send({ type: 'reset' })
  send({ type: 'tool_start', name: 'run_shell_command', callId: 'second' })
  send({ type: 'tool_end', name: 'run_shell_command', callId: 'first', error: 'command failed' })
  send({ type: 'tool_end', name: 'get_command_status', error: 'unavailable' })
  const message = goals.streamingAdjust.value.message
  assert.equal(message.content, '')
  assert.deepEqual(message.blocks.map(block => block.kind), ['tool', 'tool', 'tool'])
  assert.deepEqual(message.toolRuns.map(tool => [tool.name, tool.status]), [
    ['run_shell_command', 'failed'], ['run_shell_command', 'running'], ['get_command_status', 'failed']
  ])
  send({ type: 'error', error: 'Provider failed' })
  calls.get('a').resolve({ goal: { id: 'a' }, assistantTurn: { id: 'error', content: 'Provider failed' } })
  await reply
  assert.equal(message.toolRuns[1].status, 'failed')
  assert.equal(goals.conversationResults.get('bot:a').outcome, 'failed')
  assert.equal(goals.botError.value, 'Provider failed')
})

test('a replan and memory compaction remain separately stoppable after returning to a Bot', async t => {
  const { goals, calls, listeners, stops } = cancellableBotFixture(t)
  await goals.openLongTermGoal('a')
  const decision = goals.answerLongTermGoalIntervention('a', 'question', [])
  const memory = goals.compactLongTermGoalMemory('a')
  await goals.openLongTermGoal('b')
  await goals.stopLongTermGoalStream('reply')
  await goals.stopLongTermGoalStream('memory')
  assert.deepEqual(stops, [])
  await goals.openLongTermGoal('a')
  assert.equal(goals.streamingReplan.value.goalId, 'a')
  assert.equal(goals.memoryCompaction.value.status, 'running')
  await goals.stopLongTermGoalStream('memory')
  await memory
  assert.equal(goals.memoryCompaction.value, null)
  assert.equal(goals.streamingReplan.value.goalId, 'a')
  await goals.stopLongTermGoalStream('reply')
  await decision
  assert.equal(goals.streamingReplan.value, null)
  assert.deepEqual(stops, [calls.get('memory').streamId, calls.get('replan').streamId])
  assert.equal(listeners.size, 0)
  assert.equal(goals.botError.value, '')
})

test('pausing while manual startup is still resolving prevents a stale progress event from reopening the report', async t => {
  const start = Promise.withResolvers()
  const goal = { id: 'a', status: 'active', openInterventions: [] }
  const run = { id: 'job', goalId: 'a', status: 'running' }
  const goals = goalFixture(t, {
    runLongTermGoalNow: () => start.promise,
    setLongTermGoalStatus: async (id, status) => ({ ...goal, id, status }),
    getLongTermGoalSnapshot: async id => ({ ...snapshot(id), runs: [run] })
  })
  goals.longTermGoals.value = [goal]
  await goals.openLongTermGoal('a')
  const starting = goals.runLongTermGoalNow('a')
  goals.streamingRun.value = { goalId: 'a', run }
  await goals.pauseLongTermGoal(goal)
  start.resolve()
  await starting
  assert.equal(goals.streamingRun.value, null)
  assert.equal(goals.goalAutoOpenRunId.value, null)
  assert.equal(goals.longTermGoals.value[0].status, 'paused')
})

test('Bot replies survive navigation, stay scoped to one desk and wait for the matching snapshot', async t => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const calls = []
  let saved = null
  const goals = goalFixture(t, {
    getLongTermGoalSnapshot: async id => ({
      ...snapshot(id), conversations: [saved ?? { id: 'older', goalId: id, role: 'assistant' }]
    }),
    streamLongTermGoalMessage (id) { calls.push(id); return id === 'a' ? first.promise : second.promise }
  })
  await goals.openLongTermGoal('a')
  const sending = goals.sendLongTermGoalMessage('a', 'First')
  assert.ok(goals.streamingConversationIds.has('bot:a'))
  await goals.openLongTermGoal('b')
  assert.equal(goals.streamingAdjust.value, null)
  const other = goals.sendLongTermGoalMessage('b', 'Second')
  await goals.openLongTermGoal('a')
  assert.equal(goals.streamingAdjust.value.userContent, 'First')
  await goals.sendLongTermGoalMessage('a', 'Duplicate')
  assert.deepEqual(calls, ['a', 'b'])
  await goals.openLongTermGoal('b')
  const answer = { id: 'answer', goalId: 'a', role: 'assistant', content: 'Ready' }
  first.resolve({ goal: { id: 'a' }, assistantTurn: answer })
  await sending
  assert.deepEqual([...goals.streamingConversationIds], ['bot:b'])
  assert.equal(goals.streamingAdjust.value.userContent, 'Second')
  assert.deepEqual(goals.conversationResults.get('bot:a'), { outcome: 'completed', unread: true })
  await goals.openLongTermGoal('a')
  await flush()
  assert.ok(goals.conversationResults.get('bot:a').unread, 'an older snapshot is not the new reply')
  goals.readingLatest.value = false
  saved = answer
  await goals.loadLongTermGoalSnapshot('a')
  await flush()
  assert.ok(goals.conversationResults.get('bot:a').unread, 'viewing an activity feed does not read the chat')
  goals.readingLatest.value = true
  await flush()
  assert.equal(goals.conversationResults.has('bot:a'), false)
  second.resolve({ goal: { id: 'b' }, assistantTurn: { ...answer, id: 'second', goalId: 'b' } })
  await other
  assert.ok(goals.conversationResults.get('bot:b').unread)
})

test('a failed background Bot reply shows its error only on that desk and a retry replaces it', async t => {
  const failed = Promise.withResolvers()
  const retry = Promise.withResolvers()
  const goals = goalFixture(t, {
    streamLongTermGoalMessage: (_, text) => text === 'Retry' ? retry.promise : failed.promise,
    getLongTermGoalSnapshot: async id => ({
      ...snapshot(id), conversations: [{ id: 'retry', goalId: id, role: 'assistant' }]
    })
  })
  await goals.openLongTermGoal('a')
  const sending = goals.sendLongTermGoalMessage('a', 'First')
  await goals.openLongTermGoal('b')
  failed.reject(new Error('offline'))
  await sending
  assert.equal(goals.botError.value, '')
  assert.deepEqual(goals.conversationResults.get('bot:a'), { outcome: 'failed', unread: true })
  await goals.openLongTermGoal('a')
  await flush()
  assert.equal(goals.botError.value, 'offline')
  assert.deepEqual(goals.conversationResults.get('bot:a'), { outcome: 'failed', unread: false })
  const retrying = goals.sendLongTermGoalMessage('a', 'Retry')
  assert.equal(goals.botError.value, '')
  assert.equal(goals.conversationResults.has('bot:a'), false)
  retry.resolve({ goal: { id: 'a' }, assistantTurn: { id: 'retry', goalId: 'a', role: 'assistant' } })
  await retrying
  await flush()
  assert.equal(goals.conversationResults.has('bot:a'), false)
})

test('a deleted Bot cannot regain a badge from a late reply', async t => {
  const reply = Promise.withResolvers()
  const goals = goalFixture(t, {
    streamLongTermGoalMessage: () => reply.promise,
    deleteLongTermGoal: async () => {}
  })
  await goals.openLongTermGoal('a')
  const sending = goals.sendLongTermGoalMessage('a', 'First')
  await goals.deleteLongTermGoal('a')
  reply.resolve({ goal: { id: 'a' }, assistantTurn: { id: 'late' } })
  await sending
  assert.equal(goals.streamingConversationIds.size, 0)
  assert.equal(goals.conversationResults.size, 0)
  assert.equal(goals.selectedLongTermGoalId.value, 'b')
})

test('a notification waits for startup, opens the matching Bot run and keeps pending decisions visible', async t => {
  const a = { id: 'a', scheduleTaskId: 'task_goal_a', openInterventions: [] }
  const b = { id: 'b', reviewScheduleTaskId: 'task_goal_review_b', openInterventions: [{ status: 'open' }] }
  const goals = goalFixture(t, {
    getLongTermGoalSnapshot: async id => ({
      ...snapshot(id), goals: [id === 'a' ? a : b],
      runs: [{ id: 'run-' + id, goalId: id, scheduledReportId: 'report-' + id }]
    })
  })
  goals.conversationsLoaded.value = false
  goals.botReportRequest.value = { taskId: 'task_goal_a', reportId: 'report-a' }
  goals.longTermGoals.value = [b, a]
  await flush()
  assert.equal(goals.selectedLongTermGoalId.value, null)
  goals.conversationsLoaded.value = true
  await flush()
  assert.equal(goals.selectedLongTermGoalId.value, 'a')
  assert.equal(goals.goalAutoOpenRunId.value, 'run-a')
  assert.equal(goals.botReportRequest.value, null)
  goals.botReportRequest.value = { taskId: 'task_goal_review_b', reportId: 'report-b' }
  await flush()
  assert.equal(goals.selectedLongTermGoalId.value, 'b')
  assert.equal(goals.goalAutoOpenRunId.value, null)
})

test('a save completing in chat updates the goal list without reopening the goal', async t => {
  const save = Promise.withResolvers()
  const goals = goalFixture(t, { saveLongTermGoal: () => save.promise })
  await goals.openLongTermGoal('a')
  const saving = goals.saveLongTermGoalPatch({ id: 'a' }, { objective: 'changed' })
  goals.startNewConversation()
  save.resolve({ id: 'a', objective: 'changed' })
  await saving
  assert.equal(goals.longTermGoals.value[0].objective, 'changed')
  assert.equal(goals.selectedLongTermGoalId.value, null)
  assert.equal(goals.longTermGoalSnapshot.value, null)
})

test('late snapshots cannot replace another goal or a newer refresh of the same goal', async t => {
  const requests = []
  const goals = goalFixture(t, {
    getLongTermGoalSnapshot () {
      const request = Promise.withResolvers()
      requests.push(request)
      return request.promise
    }
  })
  const a = goals.openLongTermGoal('a')
  const b = goals.openLongTermGoal('b')
  const refresh = goals.loadLongTermGoalSnapshot('b')
  requests[2].resolve(snapshot('b', 'latest'))
  await refresh
  requests[1].resolve(snapshot('b', 'old'))
  requests[0].resolve(snapshot('a'))
  await Promise.all([a, b])
  assert.deepEqual(goals.longTermGoalSnapshot.value, snapshot('b', 'latest'))
  goals.startLongTermGoalCreation()
  assert.equal(goals.longTermGoalSnapshot.value, null)
})

test('confirming a goal only opens it while the same creation is still active', async t => {
  const listing = Promise.withResolvers()
  const confirmations = []
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: async id => ({ goal: { id }, changeSet: { id }, proposal: { title: id } }),
    applyLongTermGoalCreation: async id => { confirmations.push(id); return { id: 'new' } },
    listLongTermGoals: () => listing.promise
  })
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('draft-1')
  const confirming = goals.applyLongTermGoalCreation('draft-1')
  await flush()
  goals.startNewConversation()
  goals.startLongTermGoalCreation()
  await goals.applyLongTermGoalCreation('draft-1')
  assert.deepEqual(confirmations, ['draft-1'])
  await goals.createLongTermGoal('draft-2')
  listing.resolve([{ id: 'new' }])
  await confirming
  assert.equal(goals.selectedLongTermGoalId.value, null)
  assert.equal(goals.longTermGoals.value[0].id, 'new')
  await goals.applyLongTermGoalCreation('draft-2')
  assert.equal(goals.selectedLongTermGoalId.value, 'new')
  assert.deepEqual(goals.longTermGoalSnapshot.value, snapshot('new'))
})

test('creation opens the exact first report after a fast run without a second start request', async t => {
  const calls = []
  const saved = { id: 'saved', status: 'active', openInterventions: [] }
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: async id => ({ goal: { id }, changeSet: { id }, proposal: { title: id } }),
    applyLongTermGoalCreation: async (...args) => {
      calls.push(structuredClone(args))
      return { ...saved, launchReportId: 'manual' }
    },
    runLongTermGoalNow: async () => { calls.push('duplicate') },
    getLongTermGoalSnapshot: async id => ({
      ...snapshot(id), goals: [saved],
      runs: [
        { id: 'other', goalId: id, status: 'running', scheduledReportId: 'timer' },
        { id: 'first', goalId: id, status: 'completed', scheduledReportId: 'manual' }
      ]
    })
  })
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('plan')
  const launch = reactive({ runNow: true, automationMode: 'scheduled', schedule: { kind: 'weekly', weekdays: [1, 3], timeOfDay: '09:00' } })
  const started = goals.applyLongTermGoalCreation('plan', ['approved'], launch)
  await goals.applyLongTermGoalCreation('plan', ['approved'], launch)
  await started
  assert.deepEqual(calls, [['plan', ['approved'], launch]])
  assert.equal(goals.selectedLongTermGoalId.value, 'saved')
  assert.equal(goals.goalAutoOpenRunId.value, 'first')
  assert.equal(goals.longTermGoals.value.find(goal => goal.id === 'saved').launchReportId, undefined)
})

test('launch errors belong to the saved Bot and background confirmations never hijack another desk', async t => {
  const hold = Promise.withResolvers()
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: async id => ({ goal: { id }, changeSet: { id }, proposal: { title: id } }),
    applyLongTermGoalCreation: async id => id === 'one' ? { id: 'saved', launchError: 'Busy' } : hold.promise
  })
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('one')
  await goals.applyLongTermGoalCreation('one', [], { runNow: true })
  assert.equal(goals.selectedLongTermGoalId.value, 'saved')
  assert.equal(goals.botError.value, 'Busy')
  assert.equal(goals.pendingCreationConfirm.value, null)
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('two')
  const joining = goals.applyLongTermGoalCreation('two', [], { runNow: true })
  await goals.openLongTermGoal('b')
  hold.resolve({ id: 'second', launchReportId: 'background' })
  await joining
  assert.equal(goals.selectedLongTermGoalId.value, 'b')
  assert.equal(goals.goalAutoOpenRunId.value, null)
  assert.equal(goals.botError.value, '')
})

test('a proposal finishing after a new draft starts stays with the original draft', async t => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const calls = []
  const goals = goalFixture(t, {
    streamLongTermGoalCreate (seed, options) {
      calls.push(structuredClone(options))
      if (seed === 'first') return first.promise
      if (seed === 'second') return second.promise
      return { goal: { id: 'draft-a' }, assistantTurn: { content: 'Revised' } }
    }
  })
  goals.startLongTermGoalCreation()
  const creating = goals.createLongTermGoal('first', { modelId: 'one', browserUseEnabled: false })
  const firstId = goals.draftSidebarItems.value[0].id
  goals.startLongTermGoalCreation()
  const other = goals.createLongTermGoal('second', { modelId: 'two' })
  const secondId = goals.draftSidebarItems.value[0].id
  first.resolve({ goal: { id: 'draft-a' }, changeSet: { id: 'old' }, proposal: { title: 'old' } })
  await creating
  assert.equal(goals.pendingCreationConfirm.value, null)
  assert.deepEqual(goals.createConversationHistory.value, [])
  assert.equal(goals.streamingCreate.value.userContent, 'second')
  await goals.openLongTermGoal(firstId)
  assert.equal(goals.pendingCreationConfirm.value.changeSet.id, 'old')
  goals.reviseBotCreation()
  await goals.createLongTermGoal('revise')
  assert.equal(calls[2].draftGoalId, 'draft-a')
  assert.equal(calls[2].modelId, 'one')
  assert.equal(calls[2].browserUseEnabled, false)
  assert.equal(goals.createConversationHistory.value.length, 4)
  second.resolve({ goal: { id: 'draft-b' }, assistantTurn: { content: 'Which version?' } })
  await other
  await goals.openLongTermGoal(secondId)
  assert.deepEqual(goals.createConversationHistory.value.map(turn => turn.content), ['second', 'Which version?'])
  assert.equal(goals.creationDraft.value.settings.modelId, 'two')
})

test('discarding an unfinished Bot drops its late reply without deleting a saved Bot or clearing another draft', async t => {
  const first = Promise.withResolvers()
  const cancelled = []
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: seed => seed === 'first' ? first.promise : {
      goal: { id: 'draft-b' }, changeSet: { id: 'plan-b' }, proposal: { title: 'Second' }
    },
    cancelLongTermGoalCreation: async id => cancelled.push(id),
    deleteLongTermGoal: () => assert.fail('a draft is not a saved Bot')
  })
  goals.startLongTermGoalCreation()
  const sending = goals.createLongTermGoal('first')
  const id = goals.draftSidebarItems.value[0].id
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('second')
  await goals.deleteLongTermGoal(id)
  first.resolve({ goal: { id: 'draft-a' }, assistantTurn: { content: 'Late question' } })
  await sending
  assert.deepEqual(cancelled, ['draft-a'])
  assert.equal(goals.draftSidebarItems.value.length, 1)
  assert.equal(goals.pendingCreationConfirm.value.changeSet.id, 'plan-b')
  await goals.cancelLongTermGoalCreation('plan-b')
  assert.deepEqual(cancelled, ['draft-a', 'plan-b'])
  assert.equal(goals.draftSidebarItems.value.length, 0)
  assert.deepEqual(goals.createConversationHistory.value, [])
})

test('a failed first reply remains in the draft and can be retried after switching chats', async t => {
  const reply = Promise.withResolvers()
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: seed => seed === 'first' ? reply.promise : {
      goal: { id: 'retried' }, assistantTurn: { content: 'Which version?' }
    }
  })
  goals.startLongTermGoalCreation()
  const sending = goals.createLongTermGoal('first')
  const id = goals.draftSidebarItems.value[0].id
  goals.startNewConversation()
  reply.reject(new Error('offline'))
  await sending
  assert.equal(goals.draftSidebarItems.value[0].outcome, 'failed')
  await goals.openLongTermGoal(id)
  assert.equal(goals.streamingCreate.value, null)
  assert.equal(goals.createConversationHistory.value[1].content, 'offline')
  await goals.createLongTermGoal('retry')
  assert.equal(goals.draftSidebarItems.value.length, 1)
  assert.equal(goals.draftSidebarItems.value[0].outcome, undefined)
  assert.equal(goals.createConversationHistory.value.at(-1).content, 'Which version?')
})

test('a background creation failure remains retryable only on the matching draft', async t => {
  const confirm = Promise.withResolvers()
  let attempt = 0
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: async () => ({
      goal: { id: 'draft' }, changeSet: { id: 'plan' }, proposal: { title: 'Release Bot' }
    }),
    applyLongTermGoalCreation: async () => ++attempt === 1 ? confirm.promise : { id: 'saved' }
  })
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('track releases')
  const id = goals.draftSidebarItems.value[0].id
  const confirming = goals.applyLongTermGoalCreation('plan')
  await goals.openLongTermGoal('a')
  confirm.reject(new Error('save failed'))
  await confirming
  assert.equal(goals.botError.value, '')
  await goals.openLongTermGoal(id)
  assert.equal(goals.botError.value, 'save failed')
  assert.equal(goals.pendingCreationConfirm.value.changeSet.id, 'plan')
  await goals.applyLongTermGoalCreation('plan')
  assert.equal(goals.draftSidebarItems.value.length, 0)
  assert.equal(goals.selectedLongTermGoalId.value, 'saved')
  assert.equal(goals.botError.value, '')
})

test('background snapshot and run events respect the visible goal', async t => {
  let pushSnapshot, pushRun
  const finished = Promise.withResolvers()
  t.after(cleanupSharedChatPanelResources)
  const goals = goalFixture(t, {
    onLongTermGoalSnapshotChanged (callback) { pushSnapshot = callback },
    onLongTermGoalRunProgress (callback) { pushRun = callback },
    getLongTermGoalSnapshot: id => id === 'a' ? finished.promise : Promise.resolve(snapshot(id))
  })
  ensureSharedChatPanelLifecycleBindings(goals)
  goals.startLongTermGoalCreation()
  pushSnapshot(snapshot('a', 'updated'))
  assert.equal(goals.longTermGoals.value[0].title, 'updated')
  assert.equal(goals.longTermGoalSnapshot.value, null)
  const opening = goals.openLongTermGoal('a')
  pushRun({ goalId: 'a', run: { id: 'run-a', status: 'completed' } })
  await goals.openLongTermGoal('b')
  pushRun({ goalId: 'b', run: { id: 'run-b', status: 'running' } })
  finished.resolve(snapshot('a'))
  await opening
  await flush()
  assert.equal(goals.streamingRun.value?.run.id, 'run-b')
  assert.deepEqual(goals.longTermGoalSnapshot.value, snapshot('b'))
})

test('Bot creation keeps the same draft through revisions and starts fresh for a new Bot', async t => {
  const requests = []
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: async (content, options) => {
      requests.push({ content, options: structuredClone(options) })
      return {
        goal: { id: 'draft-a' }, assistantTurn: { content: 'Ready' },
        changeSet: { id: 'preview' }, proposal: { title: 'Plan' }
      }
    }
  })
  goals.startLongTermGoalCreation()
  const settings = { completionPolicy: 'until_verified', selectedLocalAgentIds: ['cli'], browserUseEnabled: false, selectedMcpServerIds: ['mcp'] }
  await goals.createLongTermGoal('first', settings)
  goals.reviseBotCreation()
  assert.equal(goals.pendingCreationConfirm.value, null)
  await goals.createLongTermGoal('keep the same objective', settings)
  assert.equal(requests[1].options.draftGoalId, 'draft-a')
  assert.deepEqual(requests[1].options.selectedLocalAgentIds, ['cli'])
  assert.equal(requests[1].options.browserUseEnabled, false)
  assert.equal(goals.createConversationHistory.value.length, 4)
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('unrelated')
  assert.equal(requests[2].options.draftGoalId, undefined)
  assert.equal(requests[2].options.selectedLocalAgentIds, undefined)
})

test('requesting a creation preview applies to only one turn of the owning draft', async t => {
  const calls = []
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: async (content, options) => {
      calls.push(structuredClone(options))
      return { goal: { id: 'draft' }, assistantTurn: { content: 'Reply' } }
    }
  })
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('Make a news Bot')
  await goals.createLongTermGoal('Draft it', { requestProposal: true, browserUseEnabled: false })
  await goals.createLongTermGoal('Actually, let’s discuss the options')
  assert.equal(calls[1].draftGoalId, 'draft')
  assert.equal(calls[1].requestProposal, true)
  assert.equal(calls[2].requestProposal, undefined)
  assert.equal(calls[2].browserUseEnabled, false)
})

test('editing Bot settings sends a cloneable patch without stale runtime fields', async t => {
  let saved
  const goals = goalFixture(t, {
    saveLongTermGoal: async input => (saved = structuredClone(input))
  })
  const current = { id: 'a', title: 'Bot', objective: 'Latest', lastEvidence: ['new'], status: 'completed' }
  goals.longTermGoals.value = [current]
  await goals.saveLongTermGoalPatch({ ...current, objective: 'Old', lastEvidence: ['old'], status: 'active' }, ref({ selectedSkillIds: ['reports'] }).value)
  assert.deepEqual(saved, { id: 'a', title: 'Bot', objective: 'Latest', selectedSkillIds: ['reports'] })
})

test('Bot run now guards duplicate clicks, decisions, reviews and terminal states', async t => {
  let runs = 0
  const started = Promise.withResolvers()
  const goals = goalFixture(t, { runLongTermGoalNow: async () => { runs++; await started.promise } })
  const active = { id: 'a', status: 'active', openInterventions: [] }
  for (const patch of [
    { status: 'completed' }, { status: 'paused' }, { status: 'archived' },
    { lastRunStatus: 'running' }, { lastRunStatus: 'reviewing' }, { openInterventions: [{ status: 'open' }] }
  ]) {
    goals.longTermGoals.value = [{ ...active, ...patch }]
    await goals.runLongTermGoalNow('a')
  }
  assert.equal(runs, 0)
  goals.longTermGoals.value = [active]
  const first = goals.runLongTermGoalNow('a')
  await goals.runLongTermGoalNow('a')
  assert.equal(runs, 1)
  assert.ok(goals.startingBotIds.has('a'))
  started.resolve()
  await first
  assert.equal(goals.startingBotIds.size, 0)
})

test('Bot chat forwards image attachments and supports image-only creation and adjustments', async t => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const creates = []
  const sends = []
  const goals = goalFixture(t, {
    streamLongTermGoalCreate: async (content, options) => {
      creates.push({ content, options: structuredClone(options) })
      return { goal: { id: 'draft-a' }, assistantTurn: { content: 'Ready' } }
    },
    streamLongTermGoalMessage: async (...args) => {
      sends.push(structuredClone(args))
      return { goal: { id: 'a' } }
    }
  })
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('', { images: [png], providerId: 'p1', modelId: 'm1', reasoningEffort: 'high', temperature: 0.4 })
  assert.equal(creates.length, 1)
  assert.equal(creates[0].content, '')
  assert.deepEqual(creates[0].options.images, [png])
  assert.equal(creates[0].options.reasoningEffort, 'high')
  assert.equal(creates[0].options.temperature, 0.4)
  const history = goals.createConversationHistory.value
  assert.equal(history.length, 2)
  assert.equal(Array.isArray(history[0].content), true)
  assert.deepEqual(history[0].content.filter(part => part.type === 'image_url'), [{ type: 'image_url', image_url: { url: png } }])
  assert.ok(history[0].blocks.some(block => Array.isArray(block.content) && block.content.some(part => part.type === 'image_url')))

  await goals.createLongTermGoal('text only')
  assert.equal(creates[1].content, 'text only')
  assert.equal(Object.hasOwn(creates[1].options, 'images'), false)
  goals.startLongTermGoalCreation()
  await goals.createLongTermGoal('')
  assert.equal(creates.length, 2)

  await goals.sendLongTermGoalMessage('a', '', [png])
  assert.equal(sends[0].length, 4)
  assert.equal(sends[0][0], 'a')
  assert.equal(sends[0][1], '')
  assert.equal(typeof sends[0][2], 'string')
  assert.ok(sends[0][2].length > 0)
  assert.deepEqual(sends[0][3], [png])
  await goals.sendLongTermGoalMessage('a', 'hello')
  assert.equal(sends[1].length, 3)
  assert.equal(sends[1][0], 'a')
  assert.equal(sends[1][1], 'hello')
  assert.equal(typeof sends[1][2], 'string')
  assert.ok(sends[1][2].length > 0)
  assert.notEqual(sends[1][2], sends[0][2])
})

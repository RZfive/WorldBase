import assert from 'node:assert/strict'
import test from 'node:test'
import { ref } from 'vue'
import { createLongTermGoalState } from '../src/renderer/components/chat/panel/long-term-goal-state.ts'
import { flush, rendererFixture } from './helpers/renderer-fixture.mjs'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function snapshot (id) {
  return { goals: [{ id, title: id }], runs: [], reviews: [], activities: [], memories: [], conversations: [], changeSets: [] }
}

function goalStateFixture (t, api) {
  const environment = rendererFixture(t)
  environment.window.electronAPI = {
    getLongTermGoalSnapshot: async id => snapshot(id),
    ...api
  }
  const options = {
    t: key => key,
    conversationsLoaded: ref(true),
    botReportRequest: ref(null),
    longTermGoals: ref([{ id: 'a', title: 'A' }]),
    longTermGoalSnapshot: ref(null),
    selectedLongTermGoalId: ref(null),
    longTermGoalWorkspaceActive: ref(false),
    activeProviderId: ref('p1'),
    selectedModel: ref('gpt-4o'),
    prepareGoalWorkspace () {},
    startNewConversation () {}
  }
  return { ...options, ...createLongTermGoalState(options) }
}

test('creating a Bot with images forwards normalized images, keeps them on the streaming turn and the history', async t => {
  const calls = []
  const gate = Promise.withResolvers()
  const state = goalStateFixture(t, {
    streamLongTermGoalCreate: async (content, options, streamId) => {
      calls.push({ content, options: structuredClone(options), streamId })
      await gate.promise
      return { goal: { id: 'draft_goal' }, assistantTurn: { content: 'Planned' }, changeSet: null, proposal: null }
    }
  })
  const images = [PNG, '', null, 42, PNG, PNG, PNG, PNG, PNG]
  const pending = state.createLongTermGoal('   ', {
    providerId: 'p1', modelId: 'gpt-4o', reasoningEffort: 'high', temperature: 0.6, images
  })
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].content, '')
  assert.equal(calls[0].options.providerId, 'p1')
  assert.equal(calls[0].options.modelId, 'gpt-4o')
  assert.equal(calls[0].options.reasoningEffort, 'high')
  assert.equal(calls[0].options.temperature, 0.6)
  assert.deepEqual(calls[0].options.images, [PNG, PNG, PNG, PNG])
  assert.deepEqual(state.streamingCreate.value.images, [PNG, PNG, PNG, PNG])

  gate.resolve()
  await pending
  assert.equal(state.streamingCreate.value, null)
  assert.equal(state.pendingCreationConfirm.value, null)
  assert.equal(state.createConversationHistory.value.length, 2)
  const userTurn = state.createConversationHistory.value[0]
  assert.equal(Array.isArray(userTurn.content), true)
  assert.deepEqual(userTurn.content, [PNG, PNG, PNG, PNG].map(url => ({ type: 'image_url', image_url: { url } })))
  assert.equal(userTurn.blocks.length, 1)
  assert.deepEqual(userTurn.blocks[0].content, userTurn.content)
  assert.equal(state.createConversationHistory.value[1].content, 'Planned')
})

test('Bot chat messages forward images on the message call and drop invalid entries', async t => {
  const messageCalls = []
  const gate = Promise.withResolvers()
  const state = goalStateFixture(t, {
    streamLongTermGoalMessage: async (...args) => {
      messageCalls.push(structuredClone(args))
      await gate.promise
      return { goal: { id: 'a', title: 'A' }, assistantTurn: { content: 'ok' } }
    }
  })
  const pending = state.sendLongTermGoalMessage('a', '', [PNG, '', null, PNG, PNG, PNG, PNG])
  await flush()
  assert.equal(messageCalls.length, 1)
  assert.equal(messageCalls[0].length, 4)
  assert.equal(messageCalls[0][0], 'a')
  assert.equal(messageCalls[0][1], '')
  assert.deepEqual(messageCalls[0][3], [PNG, PNG, PNG, PNG])
  assert.deepEqual(state.streamingAdjust.value.images, [PNG, PNG, PNG, PNG])
  gate.resolve()
  await pending
  assert.equal(state.streamingAdjust.value, null)

  await state.sendLongTermGoalMessage('a', 'plain text')
  assert.equal(messageCalls[1].length, 3)
  assert.equal(messageCalls[1][1], 'plain text')
})

test('image-only Bot creation with no usable images falls back to the creation workspace', async t => {
  let called = 0
  const state = goalStateFixture(t, {
    streamLongTermGoalCreate: async () => {
      called++
      return { goal: { id: 'draft_goal' }, assistantTurn: { content: 'ok' } }
    }
  })
  await state.createLongTermGoal('   ', { images: ['', null, 42] })
  assert.equal(called, 0)
  assert.equal(state.streamingCreate.value, null)
  assert.equal(state.createConversationHistory.value.length, 0)
})

test('proposal request ids reach the host on creation and adjustment, with recoverable failed changes', async t => {
  const calls = []
  const requests = [{ id: 'folder' }, { id: 'trigger' }]
  const state = goalStateFixture(t, {
    streamLongTermGoalCreate: async () => ({
      goal: { id: 'draft' }, assistantTurn: { content: 'Ready' }, changeSet: { id: 'proposal' },
      capabilityRequests: requests, proposal: { title: 'Track' }
    }),
    applyLongTermGoalCreation: async (...args) => { calls.push(structuredClone(args)); return { id: 'a' } },
    applyLongTermGoalChangeSet: async (...args) => {
      calls.push(structuredClone(args))
      if (calls.length === 2) throw new Error('Rule changed')
      return { goalId: 'a' }
    }
  })
  await state.createLongTermGoal('Track the file')
  assert.deepEqual(state.pendingCreationConfirm.value.requests, requests)
  await state.applyLongTermGoalCreation('proposal', ref(['trigger']).value)
  state.selectedLongTermGoalId.value = 'a'
  await state.applyLongTermGoalChangeSet('change', ['folder'])
  assert.equal(state.botError.value, 'Rule changed')
  await state.applyLongTermGoalChangeSet('change', [])
  assert.equal(state.botError.value, '')
  assert.deepEqual(calls, [['proposal', ['trigger']], ['change', ['folder']], ['change', []]])
})

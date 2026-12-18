import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BotAskUserBroker,
  BOT_ASK_USER_TIMEOUT_MS,
  normalizeBotAskUserAnswers
} from '../src/main/long-term-goals/bot-ask-user-broker.ts'

const questions = [
  { id: 'q1', question: 'Which channel?', options: ['stable', 'beta'] },
  { id: 'q2', question: 'Anything else?', options: [] }
]

test('normalizeBotAskUserAnswers validates every question and prefers custom text', () => {
  assert.deepEqual(normalizeBotAskUserAnswers(questions, []), {
    ok: false,
    error: 'Please answer every question.'
  })
  assert.deepEqual(normalizeBotAskUserAnswers(questions, [
    { questionId: 'q1', selectedOption: 'invalid' },
    { questionId: 'q2', customAnswer: 'note' }
  ]), { ok: false, error: 'Please answer every question.' })
  assert.deepEqual(normalizeBotAskUserAnswers(questions, [
    { questionId: 'q1', selectedOption: 'stable', customAnswer: 'beta please' },
    { questionId: 'q2', customAnswer: '  only weekdays  ' }
  ]), {
    ok: true,
    answers: [
      { questionId: 'q1', selectedOption: null, customAnswer: 'beta please' },
      { questionId: 'q2', selectedOption: null, customAnswer: 'only weekdays' }
    ]
  })
  assert.deepEqual(normalizeBotAskUserAnswers(questions, [
    { questionId: 'q1', selectedOption: 'beta' },
    { questionId: 'q2', selectedOption: '' }
  ]), { ok: false, error: 'Please answer every question.' })
})

test('broker exposes pending requests, resolves validated answers and notifies handlers', async t => {
  const broker = new BotAskUserBroker()
  const requests = []
  const changes = []
  const cancelled = []
  let goalTitle = 'Release Bot'
  broker.setHandlers({
    resolveGoalTitle: () => goalTitle,
    onRequest: request => requests.push(request),
    onCancelled: payload => cancelled.push(payload.requestId),
    onChanged: pending => changes.push(pending)
  })
  const pending = broker.ask({
    requestId: 'req-1',
    goalId: 'goal-1',
    questions: questions.map(item => ({ ...item, options: [...item.options] }))
  })
  assert.deepEqual(requests.map(item => item.requestId), ['req-1'])
  assert.equal(requests[0].goalTitle, 'Release Bot')
  assert.equal(broker.list().length, 1)
  assert.equal(broker.get('req-1').goalId, 'goal-1')
  assert.equal(changes.at(-1).length, 1)
  // Returned values are clones; mutating them cannot alter pending state.
  broker.list()[0].questions[0].question = 'mutated'
  assert.equal(broker.get('req-1').questions[0].question, 'Which channel?')

  assert.equal(broker.answer('missing', []).ok, false)
  assert.equal(broker.answer('req-1', [{ questionId: 'q1', selectedOption: 'stable' }]).ok, false)
  assert.equal(broker.list().length, 1)
  assert.deepEqual(broker.answer('req-1', [
    { questionId: 'q1', selectedOption: 'beta' },
    { questionId: 'q2', customAnswer: 'weekly report' }
  ]), { ok: true })
  assert.deepEqual(await pending, [
    { questionId: 'q1', selectedOption: 'beta', customAnswer: null },
    { questionId: 'q2', selectedOption: null, customAnswer: 'weekly report' }
  ])
  assert.equal(broker.list().length, 0)
  assert.equal(changes.at(-1).length, 0)
  assert.equal(broker.answer('req-1', []).ok, false)

  goalTitle = ''
  const fallback = broker.ask({ requestId: 'req-2', goalId: 'goal-2', questions: [questions[0]] })
  assert.equal(broker.get('req-2').goalTitle, 'goal-2')
  assert.equal(broker.cancel('req-2'), true)
  assert.equal(broker.cancel('req-2'), false)
  assert.equal(await fallback, null)
  assert.deepEqual(cancelled, ['req-2'])
})

test('abort signals, duplicate request ids and cancelAll resolve waiting runs as cancelled', async () => {
  const broker = new BotAskUserBroker()
  const cancelled = []
  broker.setHandlers({ onCancelled: payload => cancelled.push(payload.requestId) })
  const controller = new AbortController()
  const first = broker.ask({
    requestId: 'req-abort',
    goalId: 'goal-1',
    questions: [questions[0]],
    signal: controller.signal
  })
  controller.abort()
  assert.equal(await first, null)
  assert.deepEqual(cancelled, ['req-abort'])
  assert.equal(broker.list().length, 0)

  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  const second = broker.ask({
    requestId: 'req-pre-aborted',
    goalId: 'goal-1',
    questions: [questions[0]],
    signal: alreadyAborted.signal
  })
  assert.equal(await second, null)
  assert.deepEqual(cancelled, ['req-abort', 'req-pre-aborted'])

  const duplicateOld = broker.ask({ requestId: 'req-dup', goalId: 'goal-1', questions: [questions[0]] })
  const duplicateNew = broker.ask({ requestId: 'req-dup', goalId: 'goal-1', questions: [questions[0]] })
  assert.equal(await duplicateOld, null)
  assert.equal(broker.list().length, 1)
  broker.cancelAll()
  assert.equal(await duplicateNew, null)
  assert.deepEqual(cancelled.slice(-2), ['req-dup', 'req-dup'])
  assert.equal(broker.list().length, 0)
})

test('pending ask times out as cancelled after the configured bound', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 1_000 })
  const broker = new BotAskUserBroker()
  const cancelled = []
  broker.setHandlers({ onCancelled: payload => cancelled.push(payload.requestId) })
  const pending = broker.ask({
    requestId: 'req-timeout',
    goalId: 'goal-1',
    questions: [questions[0]],
    timeoutMs: BOT_ASK_USER_TIMEOUT_MS
  })
  t.mock.timers.tick(BOT_ASK_USER_TIMEOUT_MS - 1)
  assert.deepEqual(cancelled, [])
  t.mock.timers.tick(1)
  assert.equal(await pending, null)
  assert.deepEqual(cancelled, ['req-timeout'])
  assert.equal(broker.list().length, 0)
})

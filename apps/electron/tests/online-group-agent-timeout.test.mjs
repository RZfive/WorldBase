import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ONLINE_GROUP_AGENT_TIMEOUT_MESSAGE,
  ONLINE_GROUP_AGENT_TIMEOUT_MS,
  onlineGroupAgentTimeout
} from '../src/main/local-agents/online-group-timeout.ts'

// Must stay in step with AGENT_REQUEST_TIMEOUT in harness-rs/crates/lan.
const HARNESS_AGENT_REQUEST_TIMEOUT_MS = 21 * 60_000

test('an online-group Agent is allowed nearly as long as the harness waits', () => {
  assert.equal(ONLINE_GROUP_AGENT_TIMEOUT_MS, 20 * 60_000)
  assert.ok(
    ONLINE_GROUP_AGENT_TIMEOUT_MS < HARNESS_AGENT_REQUEST_TIMEOUT_MS,
    'the host must give up before the harness does, so the group receives the reason'
  )
  assert.ok(HARNESS_AGENT_REQUEST_TIMEOUT_MS - ONLINE_GROUP_AGENT_TIMEOUT_MS >= 60_000)
})

test('a timed-out Agent reports the timeout instead of the AbortSignal text', async () => {
  const timeout = onlineGroupAgentTimeout(25)
  await new Promise(resolve => timeout.signal.addEventListener('abort', resolve, { once: true }))
  timeout.cancel()

  assert.equal(timeout.signal.aborted, true)
  assert.ok(timeout.signal.reason instanceof Error)
  assert.equal(timeout.signal.reason.message, ONLINE_GROUP_AGENT_TIMEOUT_MESSAGE)
  assert.notEqual(timeout.signal.reason.message, 'This operation was aborted')
})

test('cancelling the clock leaves a finished run un-aborted', async () => {
  const timeout = onlineGroupAgentTimeout(10)
  timeout.cancel()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(timeout.signal.aborted, false)
})

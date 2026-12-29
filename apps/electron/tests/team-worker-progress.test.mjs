import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { parseLocalAgentCliLine } from '../src/main/local-agents/cli-parser.ts'
import { TextWorkerError } from '../src/main/local-agents/runtime.ts'
import { invalidLeafEvent, leafCommand } from '../src/main/teams/leaf-command.ts'
import { fixture, info, makeTask, root } from './team-fixture.mjs'

const stream = event => ({ type: 'stream_event', event, session_id: 'worker' })
const delta = value => stream({ type: 'content_block_delta', index: 0, delta: value })

test('text worker exits expose a fixed reason and exit code without CLI diagnostics', () => {
  const cases = [
    ['The local CLI temporary directory is unavailable.', [
      "EPERM: operation not permitted, open '/tmp/claude-501'",
      "EACCES: permission denied, mkdir '/private/tmp/claude-998'",
      "ENOSPC: no space left, mkdir '/wb-task-example/claude-1001'",
      'Failed to create temporary directory'
    ]],
    ['The local CLI sandbox could not start.', [
      'sandbox-exec: sandbox_apply: Operation not permitted',
      'Error: cannot start sandbox',
      'Error: sandbox backend unavailable; command not run directly'
    ]],
    ['The local CLI needs valid credentials.', [
      'Not logged in · Please run /login', 'Missing API key', 'ANTHROPIC_API_KEY is not set',
      'Could not resolve authentication method', 'API key is required'
    ]],
    ['The local CLI does not support the requested options.', [
      "error: unknown option '--safe-mode'", "error: unexpected argument '--strict-mcp-config' found",
      "error: option '--permission-mode <mode>' argument 'dontAsk' is invalid"
    ]],
    ['Local text worker did not exit normally.', [
      'worker failed', 'EPERM: operation not permitted, open /project/claude-501', 'API key quota exceeded'
    ]]
  ]
  for (const [message, diagnostics] of cases) {
    for (const diagnostic of diagnostics) {
      const error = TextWorkerError.fromExit(`${diagnostic}\n/private/project/secret.txt Bearer synthetic-private-value`, 17)
      assert.ok(error instanceof TextWorkerError)
      assert.equal(error.message, message)
      assert.equal(error.exitCode, 17)
      assert.deepEqual(JSON.parse(JSON.stringify(error)), { exitCode: 17 })
      assert.doesNotMatch(error.stack, /secret\.txt|synthetic-private-value|claude-501|--safe-mode/)
    }
  }
  const signaled = TextWorkerError.fromExit('', null)
  assert.equal(signaled.message, 'Local text worker did not exit normally.')
  assert.equal(signaled.exitCode, null)
})

function leaf (event, kind = 'claude') {
  const line = JSON.stringify(event)
  assert.equal(invalidLeafEvent(kind, line), false)
  return parseLocalAgentCliLine(kind, line, true)
}

test('Claude leaf requests partial messages on first contact and resume with tools disabled', () => {
  for (const session of [undefined, 'worker']) {
    const { args, stdin } = leafCommand('claude', 'Private material', session)
    for (const flag of ['-p', '--verbose', '--include-partial-messages', '--safe-mode', '--strict-mcp-config']) {
      assert.ok(args.includes(flag))
    }
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
    assert.equal(args[args.indexOf('--tools') + 1], '')
    assert.equal(args.includes('--resume'), !!session)
    assert.equal(stdin, 'Private material')
    assert.ok(!args.includes(stdin))
  }
})

test('only multipart GLM reviews set per-turn effort, without changing the model or binding', () => {
  const model = 'zhipu/glm-5.4[1m]'
  for (const [stage, expected] of [['receipt', 'low'], ['report', 'medium']]) {
    const { args } = leafCommand('claude', 'text', 'bound', model, stage)
    assert.equal(args[args.indexOf('--effort') + 1], expected)
    assert.ok(args.includes('--model=' + model))
    assert.equal(args[args.indexOf('--resume') + 1], 'bound')
  }
  assert.ok(!leafCommand('claude', 'text', undefined, model).args.includes('--effort'))
  for (const other of [undefined, 'sonnet', 'glm-5.40', 'other/glm-5.4']) {
    assert.ok(!leafCommand('claude', 'text', 'bound', other, 'report').args.includes('--effort'))
  }
})

test('Claude streams only public progress counters until the complete answer arrives', () => {
  const events = [
    { type: 'system', subtype: 'init', tools: [], session_id: 'worker' },
    stream({ type: 'message_start', message: { content: [] } }),
    delta({ type: 'thinking_delta', thinking: 'private thought' }),
    delta({ type: 'signature_delta', signature: 'private signature' }),
    stream({ type: 'content_block_start', content_block: { type: 'text', text: '' } }),
    delta({ type: 'text_delta', text: 'private' }),
    delta({ type: 'text_delta', text: ' 回答🌏' }),
    stream({ type: 'message_stop' })
  ].map(event => leaf(event))
  assert.deepEqual(events.map(event => event.workerProgress), [
    { stage: 'ready' }, { stage: 'responding' }, { stage: 'responding' }, undefined, undefined,
    { stage: 'writing', chars: 7 }, { stage: 'writing', chars: 4 }, undefined
  ])
  assert.ok(events.every(event => event.sessionId === 'worker' && !event.responseComplete && !event.text && !event.thinking))
  assert.doesNotMatch(JSON.stringify(events), /private|回答|🌏/)
  const answer = 'private 回答🌏'
  const assistant = leaf({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: 'private thought' }, { type: 'text', text: answer }
  ] } })
  assert.equal(assistant.thinking, undefined)
  assert.equal(assistant.text, answer)
  assert.equal(assistant.workerProgress, undefined)
  const result = leaf({ type: 'result', subtype: 'success', is_error: false, result: answer })
  assert.equal(result.text, answer)
  assert.equal(result.responseComplete, true)
  assert.equal(result.workerProgress, undefined)
})

test('a response limit followed by CLI continuation is progress, not a terminal failure or a second assignment', async t => {
  const { dir, prepare, run, journal } = await fixture(t)
  const limit = stream({ type: 'message_delta', delta: { stop_reason: 'max_tokens', text: 'private' } })
  assert.deepEqual(leaf(limit).workerProgress, { stage: 'outputLimit' })
  assert.equal(leaf(limit).truncated, undefined)
  const task = makeTask(1, root, 'claude', ['note.md'])
  const events = [
    limit, stream({ type: 'message_start', message: {} }), limit, delta({ type: 'text_delta', text: 'draft' }),
    { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'Complete' }
  ].map(event => JSON.stringify({ ...event, session_id: 'bound' })).join('\n')
  await writeFile(path.join(dir, 'claude'),
    `#!/usr/bin/env node\nrequire('node:fs').readFileSync(0)\nprocess.stdout.write(${JSON.stringify(events)})\n`)
  assert.ok((await prepare(task)).approved)
  assert.equal((await run(task)).text, 'Complete')
  const records = journal.read(info.conversationId, root, info.senderId).records
  const progress = records.filter(r => r.action === 'workerProgress')
  assert.match(progress.at(-1).detail, /workerWriting.*workerLimits.*2/)
  assert.doesNotMatch(JSON.stringify(progress), /private|draft/)
})

test('Claude text workers need a successful nonempty result even after an assistant message and exit 0', async t => {
  const { dir, prepare, run, registry, files } = await fixture(t)
  const assistant = { type: 'assistant', message: { content: [{ type: 'text', text: 'unfinished' }] } }
  const result = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: 'Final report' }
  const cases = [
    [undefined, /final result/],
    [{ ...result, result: '  ' }, /final result/],
    [{ ...result, is_error: true, result: 'private diagnostic' }, /model request failure/],
    [{ ...result, subtype: 'error_during_execution' }, /model request failure/],
    [{ ...result, stop_reason: 'max_tokens' }, /shorter report/],
    [{ ...result, stop_reason: 'model_context_window_exceeded' }, /shorter report/],
    [{ ...result, result: 'x'.repeat(24001) }, /shorter report/],
    [{ ...result, result: 'x'.repeat(24000) }, null],
    [result, null]
  ]
  for (const [index, [terminal, failure]] of cases.entries()) {
    const task = makeTask(index + 1, root, 'claude', ['note.md'])
    const stream = [assistant, terminal].filter(Boolean)
      .map(event => JSON.stringify({ session_id: 'worker-' + index, ...event })).join('\n')
    await writeFile(path.join(dir, 'claude'),
      `#!/usr/bin/env node\nrequire('node:fs').readFileSync(0)\nprocess.stdout.write(${JSON.stringify(stream)})\n`)
    assert.equal((await prepare(task)).approved, true)
    const reply = await run(task)
    if (failure) {
      assert.match(reply.error, failure)
      assert.doesNotMatch(JSON.stringify(reply), /unfinished|private diagnostic/)
      const cwd = await files.workingDirectory(root, task.taskId)
      assert.equal(registry.getSession('team:' + root, 'local_cli_claude', cwd), null)
    } else assert.equal(reply.text, terminal.result)
  }
})

test('only isolated Claude workers reject explicitly truncated terminal text', () => {
  const line = JSON.stringify({ type: 'result', stop_reason: 'max_tokens', result: 'partial' })
  assert.equal(parseLocalAgentCliLine('claude', line).text, 'partial')
  assert.equal(parseLocalAgentCliLine('claude', line, true).truncated, true)
  assert.equal(parseLocalAgentCliLine('claude', line, true).text, undefined)
})

test('Claude retry notices keep bounded numbers only and cannot count as failures or results', () => {
  const retry = { type: 'system', subtype: 'api_retry', attempt: 2, retry_delay_ms: 1300, error_status: 429, error: 'provider secret' }
  const parsed = leaf(retry)
  assert.deepEqual(parsed.workerProgress, { stage: 'retrying', attempt: 2, delayMs: 1300, status: 429 })
  assert.doesNotMatch(JSON.stringify(parsed), /secret|error|text/)
  assert.deepEqual(leaf({ ...retry, attempt: -3, retry_delay_ms: 'secret', error_status: 99999 }).workerProgress, { stage: 'retrying' })
  for (const failure of [{ is_error: true }, { subtype: 'error_during_execution' }]) {
    const result = leaf({ type: 'result', result: 'failure', ...failure })
    assert.equal(result.error, 'failure')
    assert.equal(result.text, undefined)
    assert.equal(result.responseComplete, undefined)
  }
})

test('Claude rejects tool content at stream start, during argument delivery and in mixed final responses', () => {
  const tool = { type: 'tool_use', name: 'Read' }
  for (const event of [
    { type: 'system', subtype: 'init', tools: ['Read'] },
    stream({ type: 'message_start', message: { content: [tool] } }),
    stream({ type: 'content_block_start', content_block: tool }),
    stream({ type: 'content_block_start', content_block: { type: 'server_tool_use' } }),
    delta({ type: 'input_json_delta', partial_json: 'private arguments' }),
    stream({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }, tool] } }
  ]) assert.ok(invalidLeafEvent('claude', JSON.stringify(event)))
})

test('Codex and OpenCode leaf progress preserves session and failure handling without sharing reasoning', () => {
  const ready = leaf({ type: 'thread.started', thread_id: 'thread' }, 'codex')
  assert.equal(ready.sessionId, 'thread')
  assert.equal(ready.workerProgress.stage, 'ready')
  assert.equal(leaf({ type: 'turn.started' }, 'codex').workerProgress.stage, 'responding')
  assert.equal(leaf({ type: 'step_start', sessionID: 'worker' }, 'opencode').workerProgress.stage, 'responding')
  for (const [kind, event] of [
    ['codex', { type: 'item.completed', item: { type: 'reasoning', text: 'private' } }],
    ['opencode', { type: 'reasoning', part: { text: 'private' } }],
    ['claude', { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'private' }] } }]
  ]) {
    const parsed = leaf(event, kind)
    assert.deepEqual(parsed.workerProgress, { stage: 'responding' })
    assert.doesNotMatch(JSON.stringify(parsed), /private/)
    assert.equal(parseLocalAgentCliLine(kind, JSON.stringify(event)).thinking, 'private')
  }
  assert.equal(leaf({ type: 'turn.failed', error: { message: 'failure' } }, 'codex').error, 'failure')
  assert.equal(leaf({ type: 'error', error: { data: { message: 'failure' } } }, 'opencode').error, 'failure')
})

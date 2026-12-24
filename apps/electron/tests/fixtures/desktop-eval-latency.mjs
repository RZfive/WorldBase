// Preload in the isolated evaluation child only. The Rust app server still
// speaks HTTP to the loopback relay. Upstream traffic stays in this process.
import assert from 'node:assert/strict'

assert.equal(process.env.WORLDBASE_E2E_BASE_URL, 'https://desktop.invalid/v1')
const slow = process.env.WORLDBASE_EVAL_HEADER_TIMEOUT_PROBE === '1'
const steps = [
  ['read_workspace_file', { file_path: 'settings.json' }],
  ['edit_workspace_file', { file_path: 'settings.json', old_string: '"limit":10', new_string: '"limit":16' }],
  ['finish_task', { task_summary: '已更新为 16。', status: 'completed' }]
]
let firstRequest
let attempts = 0
globalThis.fetch = async (url, options) => {
  assert.equal(url.href, 'https://desktop.invalid/v1/chat/completions')
  assert.equal(options.headers.authorization, 'Bearer synthetic-fixture')
  const body = JSON.parse(options.body)
  const i = body.messages.filter(m => m.role === 'tool').length
  const [name, args] = steps[i]
  assert.ok(body.tools.some(t => t.function.name === name))
  const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + i, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }
  const data = { id: 'msg-' + i, choices: [{ delta, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 10, completion_tokens: 2 } }
  firstRequest ??= options.body
  const first = options.body === firstRequest
  // On a buffering regression, let the retry finish within the task deadline.
  const delay = slow && first ? (++attempts === 1 ? 63_000 : 4000) : 1
  const bytes = new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n')
  return new Response(new ReadableStream({
    start (controller) {
      const timer = setTimeout(() => { controller.enqueue(bytes); controller.close() }, delay)
      options.signal.addEventListener('abort', () => {
        clearTimeout(timer)
        controller.error(options.signal.reason)
      }, { once: true })
    }
  }), { headers: { 'content-type': 'text/event-stream' } })
}

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { dirname, resolve } from 'node:path'
import { fromGemini, geminiRoute, toGemini } from './gemini-wire.mjs'

const endpoint = 'https://opencode.ai/inference/go/openai/v1'
export const model = 'deepseek-v4.1-flash'

// null keeps each client's own output settings. The per-task budget is separate.
export function parseMaxOutput (value) {
  if (value == null) return null
  const limit = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!Number.isInteger(limit) || limit < 1 || limit > 32768) throw new RangeError('--max-output must be an integer from 1 to 32768')
  return limit
}

// The last usage frame is cumulative within this response. Cache reads and
// reasoning are already included. Never add either to the provider totals.
export function readUsage (payload, stream, flags) {
  let usage
  const lines = stream ? payload.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()) : [payload]
  for (const line of lines) {
    if (!line || line === '[DONE]') continue
    const frame = JSON.parse(line)
    usage = frame.response?.usage ?? frame.usage ?? usage
    if (flags) {
      const choice = frame.choices?.[0]
      // Only fixed categories. Unknown tool names, arguments, reasoning,
      // response text and provider diagnostics never enter the measurements.
      if (['length', 'max_tokens', 'stop', 'content_filter', 'tool_calls'].includes(choice?.finish_reason)) {
        flags.finish = choice.finish_reason
      }
      const calls = choice?.delta?.tool_calls ?? choice?.message?.tool_calls
      if (Array.isArray(calls)) {
        for (const call of calls) {
          const name = call.function?.name
          if (['read_workspace_file', 'grep_workspace', 'list_workspace_files', 'read', 'grep', 'ls', 'find'].includes(name)) flags.read = true
          if (['write_workspace_file', 'edit_workspace_file', 'patch_workspace_file', 'doc_write', 'local_write_file', 'write', 'edit'].includes(name)) flags.write = true
          if (name === 'finish_task') flags.finishTask = true
        }
      }
    }
  }
  const input = usage?.prompt_tokens ?? usage?.input_tokens
  const output = usage?.completion_tokens ?? usage?.output_tokens
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? null
  if (![input, output].every(n => Number.isSafeInteger(n) && n >= 0) || input === 0) return null
  return { input, output, cached }
}

// In the native cohort the only destination is a file in the workspace
// root. Compare the wire path locally, without capturing it or checking the
// answer. A difference can also result from a provider-side placeholder.
export function officeSignals (messages, workspace) {
  const signals = {}
  if (!workspace) return signals
  const last = messages.findLast(m => m.role === 'assistant')
  for (const call of last?.tool_calls ?? []) {
    const name = call.function?.name
    if (name !== 'local_write_file' && name !== 'doc_write') continue
    try {
      const args = JSON.parse(call.function.arguments)
      const local = name === 'local_write_file'
      const path = local ? args.file_path : args.path
      if (typeof path !== 'string' || dirname(resolve(workspace, path)) !== workspace) signals.unmatchedDirectory = true
      const data = local ? args.office_data : args
      const type = local ? data?.type : data.kind
      if (!['docx', 'xlsx', 'pptx'].includes(type)) signals.invalidOfficeType = true
      if (type === 'pptx' && Number.isInteger(data.expected_slide_count)) signals.slideCountDeclared = true
    } catch { signals.invalidOfficeInput = true }
  }
  return signals
}

// Only the parent has the Go credential. Bind each job to a private ephemeral
// loopback endpoint, one model, one session and a bounded number of requests.
export async function relay ({ apiKey, agent, budget, maxOutput, signal, send = fetch, officeWorkspace }) {
  maxOutput = parseMaxOutput(maxOutput)
  const key = randomUUID()
  const session = randomUUID()
  const steps = []
  let queue = Promise.resolve()
  let failure
  let limit = false
  let closing = false
  async function forward (req, res) {
    const gemini = agent === 'gemini' && geminiRoute(req.url)
    const authorized = agent === 'gemini'
      ? gemini && req.headers['x-goog-api-key'] === key
      : ['/v1/chat/completions', '/v1/responses'].includes(req.url) && req.headers.authorization === 'Bearer ' + key
    if (req.method !== 'POST' || !authorized) return res.writeHead(403).end()
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      if ((size += chunk.length) > 2_000_000) throw new Error()
      chunks.push(chunk)
    }
    const request = JSON.parse(Buffer.concat(chunks))
    if (closing) return res.writeHead(400).end()
    const body = gemini ? fromGemini(request, model) : request
    if (body.model !== model) return res.writeHead(400).end()
    if (failure || steps.length >= 10 || steps.reduce((sum, s) => sum + (s.input || 0) + (s.output || 0), 0) >= budget) {
      limit = !failure
      return res.writeHead(400).end()
    }
    const step = { protocol: gemini ? 'gemini-to-chat' : req.url.endsWith('responses') ? 'responses' : 'chat' }
    steps.push(step)
    if (maxOutput !== null) {
      if (step.protocol !== 'responses') {
        body.max_tokens = maxOutput
        delete body.max_completion_tokens
      } else {
        body.max_output_tokens = maxOutput
      }
    }
    if (step.protocol === 'chat' && body.stream) body.stream_options = { ...body.stream_options, include_usage: true }
    if (agent === 'worldbase' || agent === 'baseline') {
      step.localSums = (body.messages || []).some(m => typeof m.content === 'string' && m.content.includes('local_sums'))
      // Flags only. Never store the prompt, model output, or file contents.
      const messages = body.messages || []
      if (officeWorkspace) Object.assign(step, officeSignals(messages, officeWorkspace))
      const tail = messages.at(-1)?.content
      if (typeof tail === 'string' && tail.includes('local_change')) step.localChange = true
      if (typeof tail === 'string' && tail.includes('local_versions')) step.localVersions = true
      if (typeof tail === 'string' && tail.includes('output_review')) step.outputReview = true
      if (typeof tail === 'string' && tail.includes('group_comparison')) step.groupComparison = true
      if (typeof tail === 'string' && tail.includes('row_comparison')) step.rowComparison = true
      if (typeof tail === 'string' && tail.includes('key_field_comparison')) step.keyFieldComparison = true
      if (typeof tail === 'string' && tail.includes('by_date_interval')) step.localIntervals = true
      const recent = messages.slice(messages.findLastIndex(m => m.role === 'assistant') + 1)
      if (recent.some(m => m.role === 'tool' && typeof m.content === 'string' &&
        m.content.includes('"after_content":{"exact_copy_of_this_call_argument":"content"}'))) step.writeReference = true
      if (recent.some(m => typeof m.content === 'string' && m.content.includes('[WB_OUTPUT_LIMIT_RECOVERY]'))) step.lengthRecovery = true
      if (typeof tail === 'string' && tail.includes('For a stable key k the supplied example requires')) step.orderChecks = true
      if (recent.some(m => typeof m.content === 'string' && m.content.includes('[FINISH_TASK_NUDGE]'))) step.finishReminder = true
      if (typeof tail === 'string' && tail.includes('"readback_checked":true')) step.officeReadback = true
    }
    const response = await send(endpoint + (gemini ? '/chat/completions' : req.url.slice(3)), {
      method: 'POST', signal, redirect: 'error', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'user-agent': 'WorldBase-Agent-Matrix/1.0 (' + agent + ')',
        'x-opencode-session': session, authorization: 'Bearer ' + apiKey }
    })
    step.http = response.status
    if (!response.ok) {
      failure = 'http_' + response.status
      await response.body?.cancel()
      return res.writeHead(400).end()
    }
    if (!res.destroyed) res.writeHead(200, { 'content-type': body.stream || gemini?.stream ? 'text/event-stream' : 'application/json' })
    const parts = []
    for await (const part of response.body) {
      parts.push(part)
      if (!gemini && !res.destroyed) res.write(part)
    }
    const payload = Buffer.concat(parts).toString()
    const usage = readUsage(payload, body.stream, step)
    // Preserve the known input and output even if cache accounting is absent.
    if (usage) Object.assign(step, usage)
    if (!usage || !Number.isSafeInteger(usage.cached) || usage.cached < 0 || usage.cached > usage.input) {
      step.cached = null
      failure = 'usage_missing'
    } else if (maxOutput !== null && usage.output > maxOutput) failure = 'output_limit_ignored'
    if (gemini && !failure && !res.destroyed) res.write(toGemini(JSON.parse(payload), gemini, usage))
    res.end()
  }
  const server = createServer((req, res) => {
    // Settle concurrent helper requests before admitting more for the same job.
    queue = queue.then(() => {
      if (!closing && !res.destroyed) return forward(req, res)
    }).catch(() => {
      failure ??= 'transport'
      if (!res.headersSent) res.writeHead(400)
      res.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    port, key, baseURL: 'http://127.0.0.1:' + port + '/v1',
    async close () {
      closing = true
      server.close()
      server.closeAllConnections()
      await queue
      const total = field => steps.length && steps.every(step => Number.isSafeInteger(step[field]))
        ? steps.reduce((sum, step) => sum + step[field], 0) : null
      const input = total('input')
      const output = total('output')
      return { input, output, cached: total('cached'), requests: steps.length, steps, maxOutput,
        failure, over: limit || (input !== null && input + output > budget) }
    }
  }
}

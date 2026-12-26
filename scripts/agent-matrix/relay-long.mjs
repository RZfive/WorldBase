import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fromGemini, geminiRoute, toGemini } from './gemini-wire.mjs'

import { model, parseMaxOutput, readUsage } from './relay.mjs'

// The original protocol and its fixed limit are part of published manifests.
// Keep its three wire formats and usage parser, but make the request ceiling
// explicit for separately registered long-running jobs. No aggregate cap.
const endpoint = 'https://opencode.ai/inference/go/openai/v1'

export async function longRelay ({ apiKey, agent, requests, maxOutput, signal, send = fetch }) {
  if (!Number.isInteger(requests) || requests < 1 || requests > 32) throw new RangeError('Invalid request limit')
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
    if (failure || steps.length >= requests) {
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
        failure, over: limit }
    }
  }
}

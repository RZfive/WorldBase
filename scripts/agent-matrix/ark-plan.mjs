// Separate cohort. The frozen OpenCode Go relay and client configurations still
// see the logical name. The injected transport never sends an HTTP request to Go.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { model } from './relay.mjs'

export const ark = Object.freeze({
  provider: 'volcengine-ark-agent-plan',
  base: 'https://ark.cn-beijing.volces.com/api/plan/v3',
  logical: model,
  model: 'deepseek-v4.1-flash-1214',
  served: 'deepseek-v4-1-flash-261214'
})

export function readArkKey (desktop) {
  if (!desktop) {
    const key = process.env.WORLDBASE_ARK_PLAN_KEY
    if (!key?.trim()) throw new Error('Set WORLDBASE_ARK_PLAN_KEY or use --worldbase-ark')
    return key.trim()
  }
  const file = join(homedir(), 'Library/Application Support/WorldBase/app.sqlite')
  const json = execFileSync('/usr/bin/sqlite3', ['-readonly', file, "SELECT value FROM settings WHERE key='providers'"],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const providers = JSON.parse(json).providers.filter(v =>
    v.baseUrl?.replace(/\/$/, '') === ark.base && JSON.stringify(v.models ?? []).includes(ark.model) && v.apiKey?.trim())
  if (providers.length !== 1) throw new Error('Expected one matching Ark Agent Plan provider')
  return providers[0].apiKey.trim()
}

const alias = 'https://opencode.ai/inference/go/openai/v1'
const routes = new Map(['/chat/completions', '/responses'].map(path => [alias + path, path]))
const marker = 'ark-local-placeholder'

// Inspect only the model identifier. Never persist the prompt, content,
// tool arguments, reasoning or credential, even on HTTP/stream errors.
function verifyStream (response, stream, record) {
  const decoder = new TextDecoder()
  let pending = ''
  function inspect (line) {
    if (stream && !line.startsWith('data:')) return
    const text = stream ? line.slice(5).trim() : line
    if (!text || text === '[DONE]') return
    const frame = JSON.parse(text)
    for (const name of [frame.model, frame.response?.model]) {
      if (name == null) continue
      if (name !== ark.served) {
        record.mismatch = true
        throw new Error('Unexpected Ark model revision')
      }
      record.served = name
    }
  }
  const checked = response.body.pipeThrough(new TransformStream({
    transform (part, controller) {
      pending += decoder.decode(part, { stream: true })
      if (stream) {
        const lines = pending.split('\n')
        pending = lines.pop()
        for (const line of lines) inspect(line)
      }
      controller.enqueue(part)
    },
    flush () {
      inspect(pending + decoder.decode())
      if (!record.served) throw new Error('No Ark model revision in response')
    }
  }))
  return new Response(checked, { status: response.status, headers: response.headers })
}

export function arkTransport (key, upstream = fetch) {
  assert.ok(typeof key === 'string' && key.length)
  const trace = []
  async function send (url, init) {
    const path = routes.get(url)
    const userAgent = init.headers['user-agent']
    const agent = /^WorldBase-Agent-Matrix\/1\.0 \(([a-z]+)\)$/.exec(userAgent)?.[1]
    assert.ok(path && agent && init.method === 'POST' && init.headers.authorization === 'Bearer ' + marker)
    const body = JSON.parse(init.body)
    assert.equal(body.model, ark.logical)
    body.model = ark.model
    const record = { agent, path }
    trace.push(record)
    const response = await upstream(ark.base + path, {
      method: 'POST', signal: init.signal, redirect: 'error', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'user-agent': userAgent, authorization: 'Bearer ' + key }
    })
    record.http = response.status
    if (response.ok) return verifyStream(response, body.stream === true, record)
    // The relay receives only a status code. Do not send provider diagnostics
    // to clients or let them become task feedback.
    const code = await response.json().then(j => j.error?.code).catch(() => null)
    if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9._-]{0,69}$/.test(code)) record.code = code
    return new Response(null, { status: response.status })
  }
  return { apiKey: marker, send, trace }
}

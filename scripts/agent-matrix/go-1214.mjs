// Validate the public Go alias before admitting requests. Go emits its
// logical model name on the wire. The dated canonical ID comes from the
// provider's catalogue. No fallback to Zen, fast, or another provider.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { model } from './relay.mjs'

export const go = Object.freeze({
  provider: 'opencode-go',
  directory: 'https://opencode.ai/inference/go/v1/models',
  base: 'https://opencode.ai/inference/go/openai/v1',
  model: 'deepseek-v4.1-flash',
  title: 'DeepSeek V4.1 Flash 1214',
  canonical: 'deepseek/deepseek-v4.1-flash-1214',
  release: '2026-12-14'
})
assert.equal(model, go.model)

export async function confirmRevision (send = fetch) {
  const response = await send(go.directory, { redirect: 'error', signal: AbortSignal.timeout(20000) })
  if (!response.ok) throw new Error('Go model catalogue HTTP ' + response.status)
  const { data } = await response.json()
  const found = data.filter(v => v.id === go.model)
  assert.equal(found.length, 1)
  const entry = found[0]
  assert.equal(entry.name, go.title)
  assert.equal(entry.canonical_id, go.canonical)
  assert.equal(entry.release_date, go.release)
  assert.equal(entry.api?.['chat-completions']?.base_url, go.base)
  const date = response.headers.get('date')
  assert.ok(date && Date.parse(date) >= Date.parse(go.release))
  const checked = new Date(date).toISOString()
  return { model: entry.id, canonical: entry.canonical_id, release: entry.release_date, checked }
}

export function readKey (local) {
  let key
  try {
    key = local ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))[go.provider]?.key
      : process.env.WORLDBASE_E2E_API_KEY
  } catch { /* Never disclose local configuration or parser errors. */ }
  if (!key || typeof key !== 'string' || /\s/.test(key)) throw new Error('Provide a Go key or use --opencode-auth')
  return key
}

function examine (result, streamed, item) {
  const decoder = new TextDecoder()
  let buffer = ''
  function frame (line) {
    if (streamed && !line.startsWith('data:')) return
    const value = (streamed ? line.slice(5) : line).trim()
    if (!value || value === '[DONE]') return
    let data
    try { data = JSON.parse(value) } catch { throw new Error('Invalid Go response frame') }
    for (const name of [data.model, data.response?.model]) {
      if (name == null) continue
      if (name !== go.model && name !== go.canonical) {
        item.mismatch = true
        throw new Error('Go returned a different model')
      }
      item.served = name
    }
  }
  return result.body.pipeThrough(new TransformStream({
    transform (chunk, stream) {
      buffer += decoder.decode(chunk, { stream: true })
      if (streamed) {
        const lines = buffer.split('\n')
        buffer = lines.pop()
        lines.forEach(frame)
      }
      stream.enqueue(chunk)
    },
    flush () {
      frame(buffer + decoder.decode())
      if (!item.served) throw new Error('Missing Go response model')
    }
  }))
}

export function transport (key, upstream = fetch) {
  const apiKey = 'go-1214-local-only'
  const trace = []
  async function send (url, init) {
    const agent = /^WorldBase-Agent-Matrix\/1\.0 \(([a-z]+)\)$/.exec(init.headers['user-agent'])?.[1]
    const path = agent === 'codex' ? '/responses' : '/chat/completions'
    const body = JSON.parse(init.body)
    assert.ok(agent && init.method === 'POST' && url === go.base + path)
    assert.ok(init.headers.authorization === 'Bearer ' + apiKey && init.headers['x-opencode-session'])
    assert.equal(body.model, go.model)
    const record = { agent, path }
    trace.push(record)
    const result = await upstream(url, { ...init, redirect: 'error',
      headers: { ...init.headers, authorization: 'Bearer ' + key } })
    record.http = result.status
    if (!result.ok) {
      await result.body?.cancel()
      return new Response(null, { status: result.status })
    }
    return new Response(examine(result, body.stream === true, record), { status: result.status, headers: result.headers })
  }
  return { apiKey, send, trace }
}

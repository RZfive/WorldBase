// A private pipe, never a listening service. Only this process gets the key.
// Reuse the project's revision checks; do not log prompts or responses.
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { confirmRevision, go, readKey, transport } from '../agent-matrix/go-1214.mjs'
import { allowance } from '../agent-matrix/go-usage.mjs'
import { readUsage } from '../agent-matrix/relay.mjs'

const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
async function metadata (load) {
  for (const delay of [0, 2000, 6000]) {
    if (delay) await pause(delay)
    try { return await load() } catch (error) {
      if (delay === 6000 || error.name === 'AssertionError') throw error
    }
  }
}
async function main () {
  if (process.env.WORLDBASE_MEMORY_GO !== '1') throw new Error()
  const key = readKey(true)
  const revision = await metadata(() => confirmRevision())
  // Pace jobs even when the service answers immediately. A real rolling
  // quota or a long Retry-After ends this run without a provider switch.
  let next = 0
  const client = transport(key, async (url, init) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (Date.now() < next) await pause(next - Date.now())
      next = Date.now() + 3400
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(105000) })
      if (response.status !== 429 || attempt === 2) return response
      const hint = response.headers.get('retry-after')
      const ms = hint == null ? NaN
        : /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now()
      const wait = Math.max(30000, Number.isFinite(ms) ? ms : 60000 * (attempt + 1))
      if (wait > 120000 || !(await metadata(() => allowance(key))).available) return response
      await response.body?.cancel()
      console.error('Go rate limited. Waiting', Math.ceil(wait / 1000), 'seconds')
      await pause(wait)
    }
  })
  let steps = 0
  async function check () {
    const { available, meters } = await metadata(() => allowance(key))
    if (!available) {
      emit({ error: 'subscription_limit', meters })
      return false
    }
    return true
  }
  if (!await check()) return
  emit(revision)
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (++steps % 48 === 0 && !await check()) return
    const { body, limit, session } = JSON.parse(line)
    if (session && !/^[0-9a-f-]{36}$/.test(session)) throw new Error()
    if (line.length > 4000000 || body.model !== go.model || !Array.isArray(body.messages) ||
        !Number.isInteger(limit) || limit < 1 || limit > 1024 || (body.n ?? 1) !== 1) throw new Error()
    body.max_tokens = limit
    delete body.max_completion_tokens
    delete body.reasoning_effort
    body.thinking = { type: 'disabled' }
    body.temperature = 0
    if (body.stream) body.stream_options = { include_usage: true }
    try {
      const result = await client.send(go.base + '/chat/completions', {
        method: 'POST', body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json', 'user-agent': 'WorldBase-Agent-Matrix/1.0 (worldbase)',
          'x-opencode-session': session || randomUUID(), authorization: 'Bearer ' + client.apiKey
        }
      })
      const meta = client.trace.at(-1)
      if (!result.ok) {
        emit({ error: 'go_http_' + result.status })
        continue
      }
      const text = await result.text()
      const flags = {}
      const usage = readUsage(text, body.stream, flags)
      if (!meta.served || meta.mismatch) return emit({ error: 'wrong_serving_model' })
      if (!usage) return emit({ error: 'missing_provider_usage' })
      if (usage.output > limit) return emit({ error: 'output_limit_exceeded' })
      emit({ text, served: meta.served, usage, finish: flags.finish ?? null })
    } catch (error) {
      const failure = client.trace.at(-1)?.mismatch ? 'wrong_serving_model'
        : error.name === 'TimeoutError' ? 'go_timeout'
          : error.name === 'TypeError' ? 'go_network' : 'invalid_go_response'
      emit({ error: failure })
    }
  }
}
main().catch(() => {
  emit({ error: 'go_catalogue_transport_or_usage_check_failed' })
  process.exitCode = 1
})

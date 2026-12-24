// The desktop must receive the provider's response headers promptly, but no
// model output until every tool call has passed the evaluation allowlist.
import assert from 'node:assert/strict'

function inspect (payload, stream, tools, step, metrics, target, ids) {
  const calls = new Map()
  let usage
  const lines = stream
    ? payload.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/)
      .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'))
    : [payload]
  for (const line of lines) {
    if (!line || line.trim() === '[DONE]') continue
    const obj = JSON.parse(line)
    if (obj.usage) usage = obj.usage
    assert.ok(!obj.error && !(obj.choices?.length > 1))
    const choice = obj.choices?.[0]
    const delta = choice?.delta || choice?.message
    assert.ok(!delta?.function_call)
    for (const [index, call] of (delta?.tool_calls || []).entries()) {
      // Match the Rust SSE parser, including its default index.
      const id = call.index ?? (stream ? 0 : index)
      assert.ok(Number.isSafeInteger(id) && id >= 0)
      const partial = calls.get(id) || { name: '', args: '' }
      partial.name += call.function?.name || ''
      partial.args += call.function?.arguments || ''
      calls.set(id, partial)
    }
  }
  // Never log upstream strings, raw arguments or identifiers. Usage frames
  // are cumulative, so count only the final usage per HTTP request.
  step.input = Number.isSafeInteger(usage?.prompt_tokens) ? usage.prompt_tokens : 0
  step.output = Number.isSafeInteger(usage?.completion_tokens) ? usage.completion_tokens : 0
  metrics.input += step.input
  metrics.output += step.output
  for (const { name } of calls.values()) assert.ok(tools.has(name))
  for (const { name, args } of calls.values()) {
    const balance = name.endsWith('__balance')
    const selected = balance && name === 'app__wb_' + ids[target] + '__balance'
    step.calls.push(balance ? (selected ? 'read_target' : 'read_other') : name)
    if (target) metrics.calls++
    if (name === 'edit_workspace_file') metrics.writes++
    if (name === 'search_tools') metrics.searches++
    if (name === 'read_lightweight_app') {
      metrics.sourceReads++
      if (JSON.parse(args).id === ids[target === 'A' ? 'B' : 'A']) metrics.otherSource = true
    }
    if (balance) {
      if (selected) metrics.targetReads++
      else metrics.otherReads++
    }
  }
}

export function createDesktopEvalRelay ({ url, headers, signal, metrics, target }) {
  // Per job, at most eight requests. Compare exactly what goes on the wire
  // within this one session. Only the first matching index leaves the relay.
  const first = new Map()
  const pending = new Set()
  const origin = performance.now()
  if (metrics.trace) metrics.replays = 0

  async function forward (body, res, tools, ids) {
    const encoded = JSON.stringify(body)
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    const step = { start_ms: Math.round(start - origin), calls: [] }
    if (metrics.trace) {
      step.kind = !body.tools?.length ? 'helper' : body.messages.some(m => typeof m.content === 'string' &&
        m.content.includes('次完成信号校验')) ? 'completion_check' : 'main'
      if (body.messages.some(m => m.role === 'system' && String(m.content).startsWith('Extract run-state evidence'))) step.kind = 'extract'
      if (target) step.available = body.tools?.some(t => t.function.name === 'app__wb_' + ids[target] + '__balance') || false
      if (first.has(encoded)) {
        step.replay_of = first.get(encoded)
        metrics.replays++
      } else first.set(encoded, metrics.trace.length)
      metrics.trace.push(step)
    }

    const controller = new AbortController()
    const disconnected = () => { if (!res.writableFinished) controller.abort() }
    res.once('close', disconnected)
    const active = AbortSignal.any([signal, controller.signal])
    let failure = 'transport'
    try {
      if (res.destroyed) disconnected()
      active.throwIfAborted()
      const upstream = await fetch(url, { method: 'POST', headers, body: encoded, signal: active, redirect: 'error' })
      step.headers_ms = elapsed()
      step.http_status = upstream.status
      if (upstream.status !== 200) {
        failure = 'upstream_http'
        await upstream.body?.cancel()
        throw new Error('Upstream request failed')
      }
      if (body.stream) {
        // No heartbeats or synthetic content. A delayed upstream header is
        // still a real header timeout. Generation now uses the stream timeout.
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
      }
      const chunks = []
      for await (const chunk of upstream.body) {
        active.throwIfAborted()
        step.first_byte_ms ??= elapsed()
        if (metrics.trace) chunks.push(chunk)
        else res.write(chunk)
      }
      step.upstream_ms = elapsed()
      active.throwIfAborted()
      if (metrics.trace) {
        failure = 'rejected'
        const payload = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
        inspect(payload, body.stream, tools, step, metrics, target, ids)
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/json' })
        res.end(payload)
      } else res.end()
      step.status = 'ok'
    } catch {
      step.status = signal.aborted ? 'timeout' : controller.signal.aborted ? 'client_cancelled' : failure
      if (step.status !== 'client_cancelled') metrics.transportError = true
      if (!res.destroyed) {
        if (!res.headersSent) res.writeHead(400).end()
        else res.end('data: {"error":{"message":"Evaluation relay failed"}}\n\n')
      }
    } finally {
      step.elapsed_ms = elapsed()
      res.off('close', disconnected)
    }
  }

  return {
    async send (...args) {
      const task = forward(...args)
      pending.add(task)
      try { await task } finally { pending.delete(task) }
    },
    async close (server) {
      server.close()
      server.closeAllConnections()
      // Let disconnected background requests record their final status.
      await Promise.allSettled(pending)
      first.clear()
    }
  }
}

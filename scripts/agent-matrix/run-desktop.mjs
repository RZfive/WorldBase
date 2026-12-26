// Exercise chat.send in the Rust integration test. Only this process sees
// the provider credential. Keep the real stream timing (including aborts).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { createDesktopEvalRelay } from '../../apps/electron/scripts/eval-desktop-proxy.mjs'
import { desktopSummary, project } from './desktop.mjs'
import { model } from './relay.mjs'

const tools = new Set(['read_workspace_file', 'write_workspace_file', 'edit_workspace_file', 'finish_task', 'search_tools'])

export function requestBody (body) {
  if (body.model !== model || !Array.isArray(body.messages) ||
      !(body.tools ?? []).every(t => t.type === 'function' && tools.has(t.function.name))) {
    throw new Error('Unexpected evaluation request')
  }
  body.max_tokens = 8192
  delete body.max_completion_tokens
  if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true }
  return body
}

async function run () {
  const { values } = parseArgs({ options: {
    bin: { type: 'string' }, out: { type: 'string' }, live: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }
  } })
  if (!values.live || !values.out || !/^harness_eval-[0-9a-f]+$/.test(basename(values.bin || ''))) {
    throw new Error('Use --live --bin <compiled harness_eval test> --out <new local log> [--opencode-auth]')
  }
  const bin = resolve(values.bin)
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Missing OpenCode Go credential')
  const localKey = randomUUID()
  const metrics = { input: 0, output: 0 }
  const relay = createDesktopEvalRelay({
    url: new URL('https://opencode.ai/inference/go/openai/v1/chat/completions'),
    headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json',
      'user-agent': 'WorldBase-Agent-Matrix/1.0 (chat.send)', 'x-opencode-session': randomUUID() },
    signal: AbortSignal.timeout(3600000), metrics
  })
  let requests = 0
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + localKey) {
      return res.writeHead(403).end()
    }
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        if ((size += chunk.length) > 2_000_000) throw new Error()
        chunks.push(chunk)
      }
      const body = requestBody(JSON.parse(Buffer.concat(chunks)))
      // The test enforces the individual 12 or 24 request cap as well.
      if (requests >= 7 * 12 + 4 * 24) throw new Error()
      requests++
      await relay.send(body, res, tools)
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  writeFileSync(values.out, '', { flag: 'wx', mode: 0o600 })
  const home = mkdtempSync(join(tmpdir(), 'wb-eval-'))
  const rows = []
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const proc = spawn(bin, ['--exact', 'live_harness_eval', '--ignored', '--nocapture'], {
      cwd: home, stdio: ['ignore', 'pipe', 'ignore'], env: {
        HOME: home, TMPDIR: home, PATH: process.env.PATH, LANG: 'en_US.UTF-8',
        WORLDBASE_E2E_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
        WORLDBASE_E2E_API_KEY: localKey, WORLDBASE_E2E_MODEL: model, WORLDBASE_E2E_PROTOCOL: 'openai-chat',
        WORLDBASE_EVAL_CASE: 'all', WORLDBASE_EVAL_TRIALS: '1'
      }
    })
    const done = once(proc, 'close')
    const lines = createInterface({ input: proc.stdout })
    for await (const line of lines) {
      if (!line.startsWith('harness_eval ')) continue
      const row = project(JSON.parse(line.slice(13)))
      rows.push(row)
      // The test emits only fixed categories and numbers. Save a local
      // diagnostic log, then use desktop.mjs --project before publishing.
      appendFileSync(values.out, line + '\n')
      console.log(row.task, row.scores, row.steps.length)
    }
    const [code] = await done
    const { total } = desktopSummary(rows)
    console.log({ total, requests, transportError: Boolean(metrics.transportError) })
    if (code !== 0 || total.requests !== requests || metrics.transportError) process.exitCode = 1
  } finally {
    await relay.close(server)
    rmSync(home, { recursive: true, force: true })
  }
}

if (process.argv[1] === import.meta.filename) await run()

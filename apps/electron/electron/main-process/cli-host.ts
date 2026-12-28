// Explicitly enabled, local-only adapter for the terminal's Rust host calls.
// There is no generic RPC endpoint. Never forward or log the discovery token.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import path from 'node:path'
import type { JsonRpcResult, RustHostRequest } from './rust-harness-client.js'

const ALLOWED = new Set([
  'page_automation', 'terminal_automation', 'open_project_app', 'open_workspace_tab',
  'manage_workspace_tabs', 'creative.media.generate', 'document.draftStaged'
])
const MAX_REQUEST = 1024 * 1024
const MAX_RESPONSE = 8 * 1024 * 1024

interface CliHost {
  userData: string
  confirm: (request: RustHostRequest, detail: string) => Promise<boolean>
  dispatch: (request: RustHostRequest) => Promise<JsonRpcResult>
}

function record (value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function identifier (value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function parseRequest (line: Buffer, token: string, signal: AbortSignal): RustHostRequest | undefined {
  const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line))
  if (!record(input) || typeof input.token !== 'string' || !/^[a-f0-9]{64}$/.test(input.token) ||
      !timingSafeEqual(Buffer.from(input.token, 'hex'), Buffer.from(token, 'hex')) ||
      typeof input.requestKind !== 'string' || !ALLOWED.has(input.requestKind) ||
      !identifier(input.requestId) || !identifier(input.streamId) ||
      !identifier(input.conversationId) || !record(input.payload)) return
  return {
    requestId: input.requestId, streamId: input.streamId, conversationId: input.conversationId,
    requestKind: input.requestKind, payload: input.payload, signal
  }
}

function describe (request: RustHostRequest): string | undefined {
  let payload = request.payload
  // A Markdown draft can be much larger than a native dialog. Never abbreviate
  // executable parameters, page actions, destinations or text being sent.
  if (request.requestKind === 'open_workspace_tab' && payload.kind === 'document' &&
      typeof payload.markdown === 'string' && payload.markdown.length > 600) {
    payload = { ...payload, markdown: payload.markdown.slice(0, 600) + '… (' + payload.markdown.length + ' chars)' }
  }
  const details = JSON.stringify(payload).replace(/[\u2028-\u202e\u2066-\u2069]/g,
    char => '\\u' + char.charCodeAt(0).toString(16))
  if (details.length > (request.requestKind === 'creative.media.generate' ? 6000 : 2400)) return
  return request.requestKind + ' · ' + request.conversationId + '\n\n' + details
}

export async function startCliHost (host: CliHost): Promise<() => void> {
  const dir = process.platform === 'win32' ? undefined : mkdtempSync(path.join(realpathSync('/tmp'), 'wb-cli-'))
  const address = dir ? path.join(dir, 'host.sock') : '\\\\.\\pipe\\worldbase-cli-' + randomBytes(16).toString('hex')
  const file = path.join(host.userData, 'cli-host.json')
  const clients = new Set<Socket>()
  let token = ''
  let published = ''
  let active: Socket | undefined
  let closed = false

  function rotate (): void {
    const next = randomBytes(32).toString('hex')
    const metadata = JSON.stringify({ path: address, token: next })
    const temp = file + '.' + randomBytes(12).toString('hex') + '.tmp'
    try {
      writeFileSync(temp, metadata, { mode: 0o600, flag: 'wx' })
      renameSync(temp, file)
      published = metadata
      token = next
    } finally {
      try { unlinkSync(temp) } catch {}
    }
  }

  const server = createServer(socket => {
    if (closed) return socket.destroy()
    clients.add(socket)
    const controller = new AbortController()
    const { signal } = controller
    let received = false
    const chunks: Buffer[] = []
    let size = 0
    let deadline = setTimeout(expire, 5000)
    function cancel (): void {
      clearTimeout(deadline)
      controller.abort()
      if (active === socket) active = undefined
    }
    function finish (response: { result: JsonRpcResult } | { error: string }): void {
      if (signal.aborted || socket.destroyed) return
      const line = JSON.stringify(response)
      cancel()
      deadline = setTimeout(() => socket.destroy(), 5000)
      socket.end((Buffer.byteLength(line) < MAX_RESPONSE ? line : '{"error":"Response too large"}') + '\n', () => socket.destroy())
    }
    function expire (): void { finish({ error: 'Desktop request timed out' }) }
    async function handle (line: Buffer): Promise<void> {
      const request = parseRequest(line, token, signal)
      if (!request) return finish({ error: 'Invalid or unauthorized desktop request' })
      if (active) return finish({ error: 'Another desktop request is pending' })
      active = socket
      // Consume this token synchronously before awaiting approval. A replay,
      // including a concurrent one, must not summon a second approval dialog.
      rotate()
      const detail = describe(request)
      if (!detail) return finish({ error: 'Request too long to display safely. Split it into smaller operations.' })
      clearTimeout(deadline)
      deadline = setTimeout(expire, 60_000)
      const approved = await host.confirm(request, detail)
      if (signal.aborted || closed || socket.destroyed) return
      if (!approved) return finish({ error: 'Desktop user denied this operation' })
      clearTimeout(deadline)
      deadline = setTimeout(expire, request.requestKind === 'creative.media.generate' ? 600_000 : 150_000)
      const result = await host.dispatch(request)
      finish({ result })
    }
    socket.on('error', () => socket.destroy())
    socket.on('end', cancel)
    socket.on('close', () => {
      clients.delete(socket)
      cancel()
    })
    socket.on('data', (chunk: Buffer) => {
      if (signal.aborted) return
      size += chunk.length
      const end = chunk.indexOf(10)
      if (received || size > MAX_REQUEST || (end >= 0 && end !== chunk.length - 1)) {
        return finish({ error: 'Expected a single bounded JSON line' })
      }
      chunks.push(chunk)
      if (end === -1) return
      received = true
      // Parser and callback errors may include secrets. Do not serialize them.
      void handle(Buffer.concat(chunks)).catch(() => finish({ error: 'Desktop request failed' }))
    })
  })
  server.maxConnections = 8

  function close (): void {
    if (closed) return
    closed = true
    for (const socket of clients) socket.destroy()
    server.close()
    try {
      if (published && readFileSync(file, 'utf8') === published) unlinkSync(file)
    } catch {}
    if (dir) {
      try { unlinkSync(address) } catch {}
      try { rmdirSync(dir) } catch {}
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ path: address }, () => {
        server.removeListener('error', reject)
        server.on('error', close)
        resolve()
      })
    })
    if (dir) chmodSync(address, 0o600)
    rotate()
    return close
  } catch (error) {
    close()
    throw error
  }
}

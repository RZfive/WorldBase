// A text worker has no access to the user's Claude home, client keys or
// unrestricted localhost. One short-lived listener serves one worker only.
import { randomBytes } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'

interface Route {
  port: number
  headers: Record<string, string>
  model?: string
}

function field (value: unknown): string | undefined {
  return typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value) ? value : undefined
}

// Never mix an endpoint from one configuration with a token from another.
// In particular, do not search the project, import hooks or merge CLI configs.
async function localRoute (): Promise<Route | undefined> {
  let source: Record<string, unknown> = process.env
  let model: unknown
  if (!process.env.ANTHROPIC_BASE_URL) {
    if (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_CONFIG_DIR) return
    try {
      const file = path.join(await realpath(homedir()), '.claude', 'settings.json')
      const info = await lstat(file)
      if (!info.isFile() || info.size > 1024 * 1024 || await realpath(file) !== file) return
      const settings = JSON.parse(await readFile(file, 'utf8'))
      if (!settings?.env || typeof settings.env !== 'object') return
      source = settings.env
      model = settings.model
    } catch { return }
  }
  const base = field(source.ANTHROPIC_BASE_URL)
  if (!base) {
    if (source.ANTHROPIC_BASE_URL) throw new Error('Invalid Claude text worker gateway.')
    return
  }
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/?$/.exec(base)
  if (!match || +match[1] < 1024 || +match[1] > 65535) {
    if (!/^https:\/\/api\.anthropic\.com\/?$/.test(base)) {
      throw new Error('Unsupported Claude text worker gateway.')
    }
    return
  }
  const token = field(source.ANTHROPIC_AUTH_TOKEN)
  const key = field(source.ANTHROPIC_API_KEY)
  if (!token && !key) throw new Error('Missing Claude gateway credentials.')
  const headers: Record<string, string> = {}
  if (token) headers.authorization = 'Bearer ' + token
  if (key) headers['x-api-key'] = key
  return { port: +match[1], headers, model: field(source.ANTHROPIC_MODEL) || field(model) }
}

export async function startClaudeRelay () {
  const route = await localRoute()
  if (!route) return
  const proof = randomBytes(32).toString('hex')
  const nonce = randomBytes(32).toString('hex')
  let verified = false
  let onVerified!: () => void
  const ready = new Promise<void>(resolve => { onVerified = resolve })
  let remaining = 128
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const reject = (code: number) => { res.writeHead(code, { connection: 'close' }).end() }
    if (!verified && req.method === 'HEAD' && req.url === '/_worldbase/verify' &&
        req.headers['x-worldbase-challenge'] === proof.slice(0, 32)) {
      verified = true
      res.writeHead(204, { 'X-WorldBase-Proof': proof, connection: 'close' }).end()
      onVerified()
      return
    }
    if (!verified || req.method !== 'POST' || !/^\/v1\/messages(?:\/count_tokens)?(?:\?beta=true)?$/.test(req.url || '') ||
        (req.headers.authorization !== 'Bearer ' + nonce && req.headers['x-api-key'] !== nonce)) return reject(403)
    if (--remaining < 0) return reject(429)
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of req) {
      length += chunk.length
      if (length > 8 * 1024 * 1024) return reject(413)
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks)
    const input = JSON.parse(body.toString('utf8'))
    const absentOrEmpty = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0)
    if (!Array.isArray(input?.messages) || !absentOrEmpty(input.tools) || !absentOrEmpty(input.mcp_servers) ||
        (input.tool_choice !== undefined && input.tool_choice?.type !== 'none')) return reject(400)
    const headers: Record<string, string> = {
      ...route.headers, 'content-type': 'application/json', 'content-length': String(length)
    }
    for (const name of ['anthropic-version', 'anthropic-beta', 'accept']) {
      const value = req.headers[name]
      if (typeof value === 'string') headers[name] = value
    }
    // No caller-controlled destination, redirects, cookies or proxy headers.
    const upstream = request({
      hostname: '127.0.0.1', port: route.port, path: req.url, method: 'POST',
      headers, agent: false
    }, reply => {
      const code = reply.statusCode || 502
      if (code < 200 || code >= 300) {
        reply.resume()
        return reject(code >= 400 && code < 600 ? code : 502)
      }
      res.writeHead(code, { 'content-type': reply.headers['content-type'] || 'application/json' })
      reply.on('error', () => res.destroy())
      reply.pipe(res)
    })
    // Bound TCP setup only. A gateway may buffer the entire model response
    // before sending headers. Cancelling the worker still closes both sides.
    const connecting = setTimeout(() => upstream.destroy(), 120_000)
    const connected = () => clearTimeout(connecting)
    upstream.once('socket', socket => {
      if (socket.connecting) socket.once('connect', connected)
      else connected()
    })
    upstream.once('close', connected)
    res.once('close', () => upstream.destroy())
    upstream.on('error', () => {
      if (!res.headersSent && !res.destroyed) reject(502)
      else res.destroy()
    })
    upstream.end(body)
  }
  const server = createServer((req, res) => {
    serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    })
  })
  server.maxConnections = 8
  server.headersTimeout = 5000
  server.requestTimeout = 30000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Claude relay unavailable.')
  }
  return {
    model: route.model,
    ready,
    env: { WORLD_BASE_CLAUDE_RELAY: address.port + ':' + proof, ANTHROPIC_AUTH_TOKEN: nonce },
    close () { server.close(); server.closeAllConnections() }
  }
}

// Run with `node scripts/test-cli-headless.mjs` after a debug build.
// Requires the adjacent worldbase-admin checkout and its installed dependencies.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const binary = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../harness-rs/target/debug/worldbase', import.meta.url))
const fixture = new URL('../../worldbase-admin/scripts/connect-fixture.mjs', import.meta.url)
const issuer = 'https://identity.example.test'
const client = 'worldbase-test'
const root = await mkdtemp(join(tmpdir(), 'worldbase-cli-login-'))
const children = new Set()
let worker, origin, stage = 'debug CLI login --help must include --headless'

// Never log a CLI transcript, worker response, grant or error object. Even a
// failed parser assertion could otherwise print a one-time authorization URL.
function check (ok, description) {
  if (!ok) {
    stage = description
    throw Error('check failed')
  }
}

// OIDC metadata requires a public HTTPS origin. The debug CLI and Miniflare
// communicate over local HTTP. Translate only the advertised URL's scheme,
// leaving the native device proofs and all Worker decisions intact.
const bridge = createServer(async (req, res) => {
  try {
    const route = req.url
    if (!worker || !/^\/(v1\/(bindings\/(challenge|confirm)|me|account-name)|oauth\/(authorize|callback))(\?|$)/.test(route)) {
      res.writeHead(404).end()
      return
    }
    const headers = {}
    for (const key of ['content-type', 'cookie', 'origin', 'authorization']) {
      if (req.headers[key]) headers[key] = req.headers[key]
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const upstream = await fetch(worker.base + route, {
      method: req.method, headers, redirect: 'manual',
      body: chunks.length ? Buffer.concat(chunks) : undefined
    })
    for (const key of ['content-type', 'set-cookie', 'location']) {
      if (upstream.headers.has(key)) res.setHeader(key, upstream.headers.get(key))
    }
    let payload = await upstream.text()
    if (route === '/v1/bindings/confirm' && upstream.ok) {
      const data = JSON.parse(payload)
      if (data.loginUrl) {
        if (data.loginUrl !== publicOrigin() + '/oauth/authorize?state=' + data.state) throw Error()
        data.loginUrl = data.loginUrl.replace(/^https:/, 'http:')
        payload = JSON.stringify(data)
      }
    }
    res.writeHead(upstream.status).end(payload)
  } catch {
    res.writeHead(502).end()
  }
})
const publicOrigin = () => origin.replace(/^http:/, 'https:')
const grants = new Map()

async function startFixture () {
  const { startWorker, WorkerResponse: Response } = await import(fixture)
  const jose = pathToFileURL(createRequire(fixture).resolve('jose'))
  const { generateKeyPair, exportJWK, SignJWT } = await import(jose)
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  const key = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'ES256' }
  bridge.listen(0, '127.0.0.1')
  await once(bridge, 'listening')
  origin = 'http://127.0.0.1:' + bridge.address().port
  // Miniflare directs all Worker fetches here, including discovery and JWKS.
  worker = await startWorker(0, {
    bindings: { PUBLIC_ORIGIN: publicOrigin(), OIDC_ISSUER: issuer, OIDC_CLIENT_ID: client },
    async outboundService (req) {
      const url = new URL(req.url)
      if (url.origin !== issuer) return new Response(null, { status: 404 })
      if (url.pathname === '/.well-known/openid-configuration') {
        return Response.json({ issuer, authorization_endpoint: issuer + '/auth',
          token_endpoint: issuer + '/exchange', jwks_uri: issuer + '/keys' })
      }
      if (url.pathname === '/keys') return Response.json({ keys: [key] })
      if (url.pathname !== '/exchange') return new Response(null, { status: 404 })
      const form = new URLSearchParams(await req.text())
      const code = form.get('code')
      const grant = grants.get(code)
      grants.delete(code)
      if (!grant || form.get('client_id') !== client ||
          form.get('redirect_uri') !== publicOrigin() + '/oauth/callback' ||
          createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== grant.challenge) {
        return new Response(null, { status: 401 })
      }
      const token = await new SignJWT({ nonce: grant.nonce })
        .setProtectedHeader({ alg: key.alg, kid: key.kid })
        .setIssuer(issuer).setSubject('local-cli-account').setAudience(client)
        .setIssuedAt().setExpirationTime('3m').sign(privateKey)
      return Response.json({ id_token: token })
    }
  })
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(worker.base), 'fixture must use loopback')
}

function run (home, ...args) {
  // The debug transport explicitly bypasses proxies for 127.0.0.1. An
  // accidental non-loopback HTTP(S) target must fail at a closed local port.
  const proxy = 'http://127.0.0.1:0'
  const env = { HOME: home, USERPROFILE: home, TMPDIR: home, WORLDBASE_HOME: home,
    WORLDBASE_CONNECT_ORIGIN: origin, NO_COLOR: '1', PATH: process.env.PATH,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy }
  const child = spawn(binary, args, { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 25000 })
  children.add(child)
  let stdout = '', stderr = '', ready
  const link = new Promise(resolve => { ready = resolve })
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', text => {
    stderr += text
    const url = stderr.match(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?state=[\w-]{43}$/m)?.[0]
    if (url) ready({ url, stderr })
  })
  const done = new Promise(resolve => {
    child.on('error', () => ready(null))
    child.on('close', code => {
      children.delete(child)
      ready(null)
      resolve({ code, stdout, stderr })
    })
  })
  return { link, done }
}

async function whoami (home) {
  const result = await run(home, 'whoami', '--json').done
  check(result.code === 0 && !/loginUrl|safetyCode|token|certificate/i.test(result.stdout), 'private whoami output')
  return JSON.parse(result.stdout)
}

async function authorize ({ url, stderr }, name) {
  const link = new URL(url)
  check(link.origin === origin, 'authorization must be local')
  const state = link.searchParams.get('state')
  const page = await fetch(url, { redirect: 'manual' })
  const html = await page.text()
  const safety = stderr.match(/\b[A-F0-9]{4} [A-F0-9]{4} [A-F0-9]{4}\b/)?.[0]
  const browser = html.match(/name="browser" value="([^"]+)"/)?.[1]
  const cookie = page.headers.get('set-cookie')?.split(';')[0]
  check(page.ok && browser && cookie && safety && html.includes(safety) && html.includes(name),
    'device name and safety code on the other device')
  const consent = await fetch(origin + '/oauth/authorize', {
    method: 'POST', headers: { cookie, origin: publicOrigin() },
    body: new URLSearchParams({ state, browser }), redirect: 'manual'
  })
  check(consent.status === 303, 'browser approval')
  const location = new URL(consent.headers.get('location'))
  const params = location.searchParams
  check(location.origin === issuer && params.get('state') === state &&
    params.get('code_challenge_method') === 'S256' && params.get('nonce'), 'OIDC request')
  const code = randomUUID()
  grants.set(code, { nonce: params.get('nonce'), challenge: params.get('code_challenge') })
  const callback = await fetch(origin + '/oauth/callback?' + new URLSearchParams({ state, code }),
    { headers: { cookie }, redirect: 'manual' })
  check(callback.ok && !grants.has(code), 'OIDC confirmation')
}

async function verify (resume) {
  const home = await mkdtemp(join(root, 'device-'))
  const name = resume ? 'Deferred terminal' : 'Waiting terminal'
  stage = 'start signed-out login'
  check((await whoami(home)).accounts.length === 0, 'expected new profile')
  // Exercise both explicit headless mode and automatic non-interactive fallback.
  const login = run(home, 'login', '--name', name, ...(resume ? ['--no-wait'] : ['--headless']))
  const request = await login.link
  check(request, 'expected single-use link from debug CLI')
  if (resume) check((await login.done).code === 0, 'deferred login should exit')
  const pending = await whoami(home)
  check(pending.pending?.browserLogin && !pending.accounts.length, 'pending login before approval')
  stage = 'second device approval'
  await authorize(request, name)
  const result = await (resume ? run(home, 'login', '--headless') : login).done
  check(result.code === 0 && result.stdout.includes(name), 'automatic completion after browser authorization')
  check(!result.stdout.includes(request.url) && (!resume || !result.stderr.includes('/oauth/authorize')),
    'no login link on stdout or resume')
  const status = await whoami(home)
  const binding = status.accounts[0]
  check(!status.pending && status.accounts.length === 1 && binding.device.name === name &&
    binding.device.id && binding.account.id, 'persisted signed-in identity')
  if (!resume) {
    check(binding.account.name !== name, 'new account gets its own name')
    const rename = await run(home, 'connect', 'rename', '  云端烤面包的海獭  ', '--json').done
    check(rename.code === 0 && JSON.parse(rename.stdout).name === '云端烤面包的海獭', 'rename account')
    const updated = (await whoami(home)).accounts[0]
    check(updated.account.id === binding.account.id && updated.account.name === '云端烤面包的海獭' &&
      updated.device.id === binding.device.id && updated.device.name === name, 'renamed offline account')
    return updated
  }
  return binding
}

try {
  // Release builds ignore the test origin. Never send them a login command.
  check(/[\\/]debug[\\/]worldbase(?:\.exe)?$/.test(binary), 'expected a debug build')
  const help = spawnSync(binary, ['login', '--help'], { cwd: root, encoding: 'utf8',
    env: { HOME: root, WORLDBASE_HOME: root }, timeout: 5000 })
  check(help.status === 0 && help.stdout.includes('--headless'), stage)
  process.env.HOME = process.env.TMPDIR = root
  process.env.WB_TRACE = '0'
  process.env.WRANGLER_SEND_METRICS = 'false'
  stage = 'start local Connect fixture (worldbase-admin and its dependencies required)'
  await startFixture()
  const first = await verify(false)
  const second = await verify(true)
  check(first.account.id === second.account.id && first.account.name === second.account.name &&
    first.device.id !== second.device.id,
    'same account on two distinct CLI devices')
  console.log('WorldBase headless login, automatic completion, --no-wait resume, rename and whoami passed')
} catch {
  console.error('Headless CLI smoke failed at ' + stage)
  process.exitCode = 1
} finally {
  for (const child of children) child.kill()
  bridge.close()
  bridge.closeAllConnections()
  await worker?.mf.dispose()
  await rm(root, { recursive: true, force: true })
}

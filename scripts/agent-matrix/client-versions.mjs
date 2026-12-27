// Fingerprint the eight common client entry points without reading client
// configurations, spawning clients or contacting any upstream service.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { labels } from './reliability.mjs'
import { data } from './tasks.mjs'

const manifest = new URL('../../docs/evals/agent-clients-2026-12-26.json', import.meta.url)
const command = name => realpathSync(process.env.PATH.split(':').map(dir => join(dir, name)).find(existsSync))
const expected = name => labels[name].split(' ').at(-1)
const moduleRoot = (name, pkg) => join(data, name, 'node_modules', pkg)

async function hash (path) {
  const sha = createHash('sha256')
  for await (const part of createReadStream(path)) sha.update(part)
  return sha.digest('hex')
}

export function snapshot () {
  const stored = JSON.parse(readFileSync(manifest))
  assert.equal(stored.platform, 'darwin-arm64')
  const agents = ['pi', 'opencode', 'zcode', 'codex', 'gemini', 'kilo', 'qwen', 'kimi']
  assert.deepEqual(Object.keys(stored.clients), agents)
  for (const [name, { version, sha256 }] of Object.entries(stored.clients)) {
    assert.equal(version, expected(name))
    assert.equal(sha256.length, ['codex', 'opencode'].includes(name) ? 2 : 1)
    for (const s of sha256) assert.match(s, /^[0-9a-f]{64}$/)
  }
  return stored
}

// Ark was run with a different Codex executable. Keep both releases
// independently pinned and leave the original Go verification unchanged.
export async function inspect ({ codexVersion = expected('codex') } = {}) {
  const version = name => name === 'codex' ? codexVersion : expected(name)
  assert.equal(process.platform + '-' + process.arch, 'darwin-arm64')
  const installed = {
    pi: moduleRoot('pi', '@earendil-works/pi-coding-agent'),
    codex: resolve(dirname(command('codex')), '..'),
    gemini: moduleRoot('gemini', '@google/gemini-cli'),
    kilo: moduleRoot('kilo', '@kilocode/cli-darwin-arm64'),
    qwen: moduleRoot('qwen', '@qwen-code/qwen-code'),
    kimi: moduleRoot('kimi', '@moonshot-ai/kimi-code')
  }
  for (const [name, folder] of Object.entries(installed)) {
    assert.equal(JSON.parse(readFileSync(join(folder, 'package.json'))).version, version(name), name + ' version changed')
  }
  const opencode = command('opencode')
  const paths = {
    pi: [realpathSync(moduleRoot('pi', '.bin/pi'))],
    opencode: [opencode, join(dirname(opencode), 'opencode.bin')],
    zcode: [process.env.ZCODE_BIN || '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'],
    codex: [command('codex'), join(installed.codex, 'node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex')],
    gemini: [join(installed.gemini, 'bundle/gemini.js')],
    kilo: [join(installed.kilo, 'bin/kilo')],
    qwen: [realpathSync(moduleRoot('qwen', '.bin/qwen'))],
    kimi: [join(installed.kimi, 'dist/main.mjs')]
  }
  // ZCode and OpenCode use the release labels checked with --version at
  // capture. Subsequent comparisons check both launchers' exact bytes.
  const clients = {}
  for (const [name, files] of Object.entries(paths)) {
    clients[name] = { version: version(name), sha256: await Promise.all(files.map(hash)) }
  }
  return { platform: 'darwin-arm64', clients }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv.includes('--ark')) {
    const path = new URL('../../docs/evals/agent-clients-ark-2026-12-27.json', import.meta.url)
    const recorded = JSON.parse(readFileSync(path))
    const go = snapshot()
    for (const [name, entry] of Object.entries(go.clients)) {
      if (name !== 'codex') assert.deepEqual(recorded.clients[name], entry)
    }
    assert.deepEqual(await inspect({ codexVersion: '0.180.0' }), recorded)
  } else assert.deepEqual(await inspect(), snapshot())
  console.log('8 peer entry points match the recorded macOS arm64 versions and SHA-256 digests')
}

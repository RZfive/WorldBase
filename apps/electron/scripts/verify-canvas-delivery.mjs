import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createServer } from 'vite'

// Run with a disposable profile, real sandboxed preload and an isolated
// Studio. The fixture has no providers, generation jobs or user projects.
const root = fileURLToPath(new URL('..', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'worldbase-canvas-'))
let server
try {
  await build({
    absWorkingDir: root,
    entryPoints: { main: 'tests/ui/canvas-delivery.cjs', preload: 'electron/preload.ts' },
    outdir: temp, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'],
  })
  server = await createServer({
    root, logLevel: 'error', server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
    optimizeDeps: { entries: ['tests/ui/canvas-delivery.html'] },
  })
  await server.listen()
  const env = { ...process.env, CANVAS_TEST_URL: 'http://127.0.0.1:' + server.httpServer.address().port + '/tests/ui/canvas-delivery.html' }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(createRequire(import.meta.url)('electron'), [join(temp, 'main.js')], { env, stdio: 'inherit', timeout: 90000 })
  const [code] = await once(child, 'exit')
  process.exitCode = code ?? 1
} finally {
  await server?.close()
  await rm(temp, { recursive: true, force: true, maxRetries: 3 })
}

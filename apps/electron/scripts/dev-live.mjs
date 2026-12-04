import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const require = createRequire(import.meta.url)
const server = await createServer({ root, server: { host: '127.0.0.1', port: 5173 } })
await server.listen()
const { port } = server.httpServer.address()
const url = `http://127.0.0.1:${port}`
const env = { ...process.env, VITE_DEV_SERVER_URL: url }
delete env.ELECTRON_RUN_AS_NODE
console.log(`[dev-live] Electron renderer: ${url} (Vite HMR enabled)`)
const electron = spawn(require('electron'), ['.'], { cwd: root, env, stdio: 'inherit' })
let closing = false
async function close(code) {
  if (closing) return
  closing = true
  await server.close()
  process.exitCode = code
}
electron.once('error', async error => {
  console.error('[dev-live] Failed to launch Electron:', error.message)
  await close(1)
})
electron.once('exit', (code, signal) => void close(code ?? (signal ? 1 : 0)))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    electron.kill(signal)
    void close(0)
  })
}

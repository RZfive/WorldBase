// Disposable four-host fixture for integration_test/connect_hosts.dart.
// Run the Connect worker on 127.0.0.1:18791 separately. No user profiles,
// device keys, production services or shell commands are exposed to clients.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../apps/electron/', import.meta.url))
const path = new URL('../apps/mobile/.dart_tool/worldbase-connect-e2e.json', import.meta.url)
const proof = randomBytes(32).toString('hex')
const defines = JSON.stringify({ CONNECT_DEVICE_TEST: proof })
const operations = new Set([
  'register', 'link', 'pair', 'finish', 'decide', 'directory', 'grant', 'executions',
  'renameAccount', 'preferences', 'savePreferences', 'models', 'projects', 'groups', 'unshare', 'vault', 'vaultCheck',
  'trustPhone', 'claim', 'revokeGroupLink', 'removeMember', 'seedChats', 'inspectWebChats'
])
let child
let accepted = false
let completed = false
let timeout
const server = createServer(socket => {
  socket.setTimeout(10000, () => socket.destroy())
  socket.on('error', () => socket.destroy())
  const lines = createInterface({ input: socket })
  let connected = false
  socket.on('close', () => {
    if (connected && child) child.stdin.end()
  })
  lines.on('line', line => {
    if (socket.destroyed) return
    if (!connected) {
      if (accepted || line !== proof) return socket.destroy()
      connected = accepted = true
      server.close()
      clearTimeout(timeout)
      socket.setTimeout(120000)
      child = spawn(process.execPath, [
        '--experimental-strip-types', '--import', './tests/register-ts-hooks.mjs', 'tests/connect-host.mjs'
      ], {
        cwd,
        stdio: ['pipe', 'pipe', 'inherit'],
        env: { ...process.env, WORLDBASE_CONNECT_ORIGIN: 'http://127.0.0.1:18791' }
      })
      child.stdout.pipe(socket, { end: false })
      child.stdin.on('error', () => socket.destroy())
      child.on('close', code => {
        const ok = code === 0 && completed
        if (!ok) socket.write('fixture failed\n')
        socket.end()
        process.exitCode = ok ? 0 : 1
        console.log(ok ? 'Desktop fixtures closed.' : 'Device test interrupted.')
      })
      console.log('One test device connected.')
      return
    }
    if (completed || line.length > 16384) return socket.destroy()
    if (line === 'done') {
      completed = true
      child.stdin.end()
      return
    }
    try {
      const { id, input } = JSON.parse(line)
      if (!/^[abcd]$/.test(id) || !operations.has(input.op)) return socket.destroy()
      child.stdin.write(line + '\n')
    } catch {
      socket.destroy()
    }
  })
})
server.listen(18792, '127.0.0.1')
await once(server, 'listening')
// Do not overwrite or remove a different run's file. Flutter reads it only
// when the developer explicitly builds this integration test.
writeFileSync(path, defines, { flag: 'wx', mode: 0o600 })
process.on('exit', () => {
  try {
    if (readFileSync(path, 'utf8') === defines) unlinkSync(path)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
})
function stop () {
  clearTimeout(timeout)
  server.close()
  child?.stdin.end()
  process.exitCode = 1
}
timeout = setTimeout(stop, 600000)
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
console.log('Ready on 127.0.0.1:18792. Use --dart-define-from-file=.dart_tool/worldbase-connect-e2e.json in apps/mobile.')

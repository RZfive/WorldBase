import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export async function listCodexSessions (executablePath: string, workspaceRoot: string): Promise<string> {
  return JSON.stringify(await readCodexAppServer(executablePath, workspaceRoot, 'thread/list', {
    cwd: workspaceRoot,
    limit: 100,
    modelProviders: [],
    sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
    sortKey: 'updated_at'
  }))
}

export async function readCodexAppServer (executablePath: string, cwd: string, method: string, params: Record<string, unknown>, timeoutMs = 8000): Promise<unknown> {
  const child = spawn(executablePath, ['app-server', '--listen', 'stdio://'], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true
  })
  const reader = createInterface({ input: child.stdout })
  return await new Promise((resolve, reject) => {
    let settled = false
    const finish = (error: Error | null, result?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      reader.close()
      child.stdin.end()
      child.kill()
      if (error) reject(error)
      else resolve(result)
    }
    const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`)
    const deadline = setTimeout(() => finish(new Error(`Codex ${method} timed out.`)), timeoutMs)
    child.once('error', finish)
    child.stdin.on('error', finish)
    child.once('close', code => finish(new Error(`Codex ${method} exited (${code}).`)))
    reader.on('line', line => {
      let response
      try {
        response = JSON.parse(line)
      } catch {
        return
      }
      if (response?.id !== 1 && response?.id !== 2) return
      if (response.error) {
        finish(new Error(String(response.error.message || `Codex ${method} failed.`)))
        return
      }
      if (response.id === 2) {
        finish(null, response.result)
        return
      }
      send({ method: 'initialized' })
      send({ id: 2, method, params })
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'worldbase', version: '1' }, capabilities: null } })
  })
}

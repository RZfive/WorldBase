import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { constants, accessSync, realpathSync, statSync } from 'node:fs'
import { safeAgentRoot } from './agent-files.js'
import path from 'node:path'

export type AgentProfile = 'workspace' | 'read-only' | 'agent' | 'agent-read-only'

let resolveBinary: (() => string | null) | undefined

/** Install the same resolver used for the long-lived desktop harness. The
 * renderer never supplies a helper, arguments, environment or policy. */
export function setSandboxLauncher (resolver: () => string | null): void {
  resolveBinary = resolver
}

function launcher (): string {
  // Standalone source tools may point at a development build. The installed
  // app must stay on the path selected by its verified resources directory.
  let binary = resolveBinary?.()
  if (!resolveBinary && !process.versions.electron) {
    binary = process.env.WORLDBASE_RUST_HARNESS
    if (!binary && import.meta.dirname) {
      binary = path.resolve(import.meta.dirname, '../../../../../harness-rs/target/debug',
        process.platform === 'win32' ? 'worldbase-app-server.exe' : 'worldbase-app-server')
    }
  }
  if (!binary || !path.isAbsolute(binary)) throw new Error('The sandbox launcher is unavailable.')
  return verifySandboxLauncher(binary)
}

let verified: string | undefined

/** Older RPC-only binaries ignore subcommands. Never pipe a user's input
 * to such a binary. Cache the probe until the file or active payload changes. */
export function verifySandboxLauncher (binary: string): string {
  const resolved = realpathSync(binary)
  accessSync(resolved, constants.X_OK)
  const st = statSync(resolved)
  if (!st.isFile()) throw new Error('Invalid sandbox launcher.')
  const identity = JSON.stringify([resolved, st.dev, st.ino, st.size, st.ctimeMs])
  if (identity !== verified) {
    const probe = spawnSync(resolved, ['sandbox-version'], {
      cwd: path.dirname(resolved), env: minimalEnvironment(), windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 4096, timeout: 3000
    })
    if (probe.status !== 0 || probe.stdout?.trim() !== 'worldbase-sandbox-v1') {
      throw new Error('The installed harness does not support secure sandbox execution. Update worldbase-app-server.')
    }
    verified = identity
  }
  return resolved
}

/** The helper must start with clean loader settings too. In particular never
 * give it NODE_OPTIONS, DYLD_*, LD_*, shell startup files or IPC handles. */
export function minimalEnvironment (): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  env.PATH = (process.env.PATH || '').split(path.delimiter)
    .filter(entry => path.isAbsolute(entry) && !/(^|[\\/])node_modules([\\/]|$)/i.test(entry))
    .join(path.delimiter)
  return env
}

export function sandboxCommand (root: string, profile: AgentProfile, program: string, args: string[]) {
  if (!path.isAbsolute(root) || !path.isAbsolute(program)) throw new Error('Sandbox paths must be absolute.')
  const directory = realpathSync(root)
  if (!statSync(directory).isDirectory() || !safeAgentRoot(directory)) {
    throw new Error('Select a dedicated folder for this task.')
  }
  const binary = launcher()
  return { binary, cwd: directory, args: ['sandbox-run', '--root', directory, '--profile', profile, '--', program, ...args] }
}

export function systemShell (): string {
  return process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
    : '/bin/sh'
}

/** Only for detached Unix process groups and dedicated sandbox PTYs. */
export function stopProcessTree (child: Pick<ChildProcess, 'pid' | 'kill'>, signal: 'SIGTERM' | 'SIGKILL' = 'SIGKILL'): void {
  if (!child.pid || child.pid < 2) return
  const stopDirectly = () => {
    try { child.kill(signal) } catch { /* Already exited. */ }
  }
  try {
    if (process.platform === 'win32') {
      const binary = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      const stop = spawn(binary, ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
      stop.once('error', stopDirectly)
      stop.once('exit', code => { if (code !== 0) stopDirectly() })
    } else {
      process.kill(-child.pid, signal)
    }
  } catch {
    stopDirectly()
  }
}

// Metadata probes need the same process-tree cleanup as streamed runs.
// execFile's timeout kills only the launcher and can leave the CLI running.
export async function runSandboxProbe (
  command: ReturnType<typeof sandboxCommand> & { env?: NodeJS.ProcessEnv },
  timeoutMs: number, maxBytes = 1024 * 1024
): Promise<string> {
  const child = spawn(command.binary, command.args, {
    cwd: command.cwd, env: command.env ?? minimalEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true
  })
  return await new Promise<string>((resolve, reject) => {
    let failed = false
    let bytes = 0
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const fail = (error: Error) => {
      if (failed) return
      failed = true
      clearTimeout(timer)
      stopProcessTree(child)
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error('CLI probe timed out.')), timeoutMs)
    for (const [stream, output] of [[child.stdout, stdout], [child.stderr, stderr]] as const) {
      stream.on('data', (chunk: Buffer) => {
        if (failed) return
        bytes += chunk.length
        if (bytes > maxBytes) fail(new Error('CLI probe exceeded the output limit.'))
        else output.push(chunk)
      })
      stream.once('error', fail)
    }
    child.once('error', fail)
    if (process.platform !== 'win32') child.once('exit', () => stopProcessTree(child))
    child.once('close', code => {
      clearTimeout(timer)
      if (failed) return
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'))
      else reject(new Error(Buffer.concat(stderr).toString('utf8').trim().slice(-1000) || 'CLI probe failed.'))
    })
  })
}

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

export interface CliSystem {
  platform: NodeJS.Platform
  home: string
  env: NodeJS.ProcessEnv
  windowsPath?: {
    read: () => Promise<string>
    write: (before: string, after: string) => Promise<void>
  }
}

// Keep the raw registry value, including unexpanded variables, its type and
// every unrelated separator. setx can expand variables and truncate PATH.
async function userPath (before?: string, after?: string) {
  if (process.platform !== 'win32') throw new Error('Windows only')
  const powerShell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
if (!$key) { throw 'Cannot open user environment' }
$raw = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if ($raw -isnot [string]) { throw 'Unexpected registry type' }
if (!$env:WORLDBASE_PATH_EDIT) { [Console]::Write($raw); exit 0 }
$edit = ConvertFrom-Json $env:WORLDBASE_PATH_EDIT
if ($raw -cne $edit.before) { throw 'User PATH changed' }
$kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
if ($key.GetValueNames() -contains 'Path') { $kind = $key.GetValueKind('Path') }
if ($edit.after.Length -gt 32767) { throw 'User PATH too long' }
if ($edit.after) { $key.SetValue('Path', $edit.after, $kind) } else { $key.DeleteValue('Path', $false) }
$key.Close()
try {
  Add-Type -Namespace WorldBase -Name Settings -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr handle, uint message, IntPtr a, string b, uint flags, uint timeout, out IntPtr result);
'@
  $result = [IntPtr]::Zero
  [void][WorldBase.Settings]::SendMessageTimeout([IntPtr]65535, 26, [IntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
} catch { }
`
  const { stdout } = await promisify(execFile)(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, WORLDBASE_PATH_EDIT: before === undefined ? '' : JSON.stringify({ before, after }) }
  })
  return stdout
}

const windowsPath = {
  read: () => userPath(),
  write: async (before: string, after: string) => { await userPath(before, after) }
}

const fish = '.config/fish/config.fish'
const profiles = ['.zshrc', '.bashrc', '.bash_profile', '.bash_login', '.profile', fish]
export interface PathChanges {
  profiles: { name: string, created: boolean }[]
  windows: boolean
}

export async function statEntry (file: string) {
  try { return await fs.lstat(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// Never follow a symlink when creating an install directory or editing a shell profile.
export async function privateDir (dir: string) {
  try { await fs.mkdir(dir, { mode: 0o700 }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Unsafe CLI directory')
}

async function shellProfiles ({ home, env, platform }: CliSystem) {
  switch (path.basename(env.SHELL || (platform === 'darwin' ? 'zsh' : 'bash'))) {
    case 'zsh': return env.ZDOTDIR && env.ZDOTDIR !== home ? [] : ['.zshrc']
    case 'fish': return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== path.join(home, '.config') ? [] : [fish]
    case 'bash': {
      for (const name of ['.bash_profile', '.bash_login']) {
        if (await statEntry(path.join(home, name))) return ['.bashrc', name]
      }
      return ['.bashrc', '.profile']
    }
    case 'sh':
    case 'dash':
    case 'ksh': return ['.profile']
    default: return []
  }
}

function block (name: string, id: string) {
  const script = name === fish
    ? 'if not contains -- "$HOME/.worldbase/bin" $PATH\n  set -gx PATH $PATH "$HOME/.worldbase/bin"\nend'
    : 'case ":$PATH:" in\n  *":$HOME/.worldbase/bin:"*) ;;\n  *) export PATH="${PATH:+$PATH:}$HOME/.worldbase/bin" ;;\nesac'
  return `\n# >>> WorldBase CLI ${id} >>>\n${script}\n# <<< WorldBase CLI ${id} <<<\n`
}

async function profile (home: string, name: string, create: boolean) {
  if (!profiles.includes(name)) throw new Error('Unknown shell profile')
  if (name === fish) {
    for (const part of ['.config', '.config/fish']) {
      const dir = path.join(home, part)
      if (create) await privateDir(dir)
      else if (!(await statEntry(dir))?.isDirectory()) throw new Error('Unsafe fish directory')
    }
  }
  const file = path.join(home, name)
  const entry = await statEntry(file)
  if (entry && (!entry.isFile() || entry.nlink !== 1 || entry.size > 4 * 1024 * 1024)) throw new Error('Unsafe shell profile')
  return { file, content: entry ? await fs.readFile(file) : undefined }
}

function expand (system: CliSystem, dir: string) {
  return dir.trim().replace(/^"(.*)"$/, '$1').replace(/%([^%]+)%/g, (token, key) => system.env[key] || token)
}

function pathKey (system: CliSystem, dir: string) {
  if (system.platform !== 'win32') return path.normalize(dir).replace(/\/$/, '')
  return path.win32.normalize(expand(system, dir)).replace(/\\$/, '').toLowerCase()
}

export async function inspectPath (system: CliSystem, bin: string, id?: string, changes?: PathChanges) {
  const windows = system.platform === 'win32'
  const names = windows ? ['worldbase.ps1', 'worldbase.com', 'worldbase.exe', 'worldbase.bat', 'worldbase.cmd'] : ['worldbase']
  const environment = (system.env.PATH || '').split(windows ? ';' : ':')
  if (windows) environment.push(...(await (system.windowsPath ?? windowsPath).read()).split(';'))
  const key = pathKey(system, bin)
  const included = environment.some(dir => dir && pathKey(system, dir) === key)
  let ready = included
  if (!ready && !windows && id && changes) {
    const needed = await shellProfiles(system)
    ready = needed.length > 0
    for (const name of needed) {
      const { content } = await profile(system.home, name, false).catch(() => ({ content: undefined }))
      if (!changes.profiles.some(p => p.name === name) || !content?.includes(block(name, id))) ready = false
    }
  }
  // Check actual commands, never run a discovered program. Ignore relative
  // PATH entries, which may resolve to untrusted files in the working tree.
  for (let dir of new Set(environment)) {
    if (windows) dir = expand(system, dir)
    if (!path.isAbsolute(dir)) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      const info = await fs.stat(candidate).catch(() => null)
      if (!info?.isFile() || (!windows && !(info.mode & 0o111))) continue
      if (pathKey(system, dir) === key && name === (windows ? 'worldbase.exe' : 'worldbase')) return { ready }
      return { ready, conflict: candidate }
    }
  }
  return { ready }
}

export async function configurePath (system: CliSystem, bin: string, id: string, changes: PathChanges) {
  const { home } = system
  if (system.platform === 'win32') {
    const registry = system.windowsPath ?? windowsPath
    const before = await registry.read()
    if (before.split(';').some(dir => dir && pathKey(system, dir) === pathKey(system, bin))) return
    if (/[;\r\n%]/.test(bin)) throw new Error('Unsupported PATH')
    await registry.write(before, before ? before + ';' + bin : bin)
    changes.windows = true
    return
  }
  if (system.env.PATH?.split(':').some(dir => dir && pathKey(system, dir) === pathKey(system, bin))) return
  if (/[:\r\n]/.test(home)) throw new Error('Unsupported PATH')
  for (const name of await shellProfiles(system)) {
    const { file, content } = await profile(home, name, true)
    if (content?.includes('# >>> WorldBase CLI ')) continue
    const flags = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW |
      (content ? fs.constants.O_APPEND : fs.constants.O_CREAT | fs.constants.O_EXCL)
    const handle = await fs.open(file, flags, 0o600)
    try { await handle.writeFile(block(name, id)) } finally { await handle.close() }
    changes.profiles.push({ name, created: !content })
  }
}

export async function removePath (system: CliSystem, bin: string, id: string, changes: PathChanges) {
  if (system.platform === 'win32') {
    if (!changes.windows) return
    const registry = system.windowsPath ?? windowsPath
    const before = await registry.read()
    const parts = before.split(';')
    const index = parts.indexOf(bin)
    if (index < 0 || index !== parts.lastIndexOf(bin)) return
    parts.splice(index, 1)
    await registry.write(before, parts.join(';'))
    return
  }
  for (const { name, created } of changes.profiles) {
    const { file, content } = await profile(system.home, name, false)
    const inserted = Buffer.from(block(name, id))
    const offset = content?.indexOf(inserted) ?? -1
    if (!content || offset < 0 || offset !== content.lastIndexOf(inserted)) continue
    if (created && content.length === inserted.length) {
      await fs.unlink(file)
      continue
    }
    // Remove only our exact bytes, retaining encoding, permissions and edits.
    const handle = await fs.open(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW)
    try {
      if (!(await handle.readFile()).equals(content)) throw new Error('Shell profile changed')
      const tail = content.subarray(offset + inserted.length)
      let written = 0
      while (written < tail.length) {
        const result = await handle.write(tail, written, tail.length - written, offset + written)
        if (!result.bytesWritten) throw new Error('Unable to write shell profile')
        written += result.bytesWritten
      }
      await handle.truncate(content.length - inserted.length)
    } finally { await handle.close() }
  }
}

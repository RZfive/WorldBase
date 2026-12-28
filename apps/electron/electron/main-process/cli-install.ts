import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron'
import type { CliInstallStatus } from '../../src/shared/cli-install.js'
import { configurePath, inspectPath, privateDir, removePath, statEntry, type CliSystem, type PathChanges } from './cli-path.js'

interface Receipt {
  version: 1
  id: string
  identity: string
  digest: string
  changes: PathChanges
  updating?: { identity: string, digest: string }
}

interface CliHost {
  getMainWindow: () => BrowserWindow | null
  rendererUrl: string
  resources: string
}

// The hot loader runs the main bundle in <payload>/app.asar/dist-electron/electron.
// Derive that payload from the module itself, never from a PATH or binary override.
export function cliResources (moduleDir: string, packagedResources: string, hotRoot: string) {
  const root = path.resolve(moduleDir, '../../..')
  return path.dirname(root) === hotRoot && moduleDir === path.join(root, 'app.asar', 'dist-electron', 'electron')
    ? root
    : packagedResources
}

async function digest (file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

// A matching digest alone must never claim a manually reinstalled copy.
async function identity (file: string) {
  const info = await fs.lstat(file, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n) return undefined
  return [info.dev, info.ino, info.birthtimeNs, info.size].join(':')
}

function description (error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'EBUSY' || code === 'EPERM') return '请关闭正在运行的 worldbase 命令，检查安装目录权限后重试。'
  if (code === 'ENOSPC') return '磁盘空间不足，清理空间后重试。'
  return '请检查 ~/.worldbase 和 bin 目录是否可写、是否为符号链接，然后刷新重试。'
}

function installer (resources: string, system: CliSystem) {
  const name = system.platform === 'win32' ? 'worldbase.exe' : 'worldbase'
  const source = path.join(resources, 'harness', name)
  const directory = path.join(system.home, '.worldbase')
  const bin = path.join(directory, 'bin')
  const target = path.join(bin, name)
  const receiptFile = path.join(directory, 'cli-install.json')
  const manualPath = `请手动将 ${bin} 加入用户 PATH 并重新打开终端。`
  let updateError: string | undefined

  async function load () {
    for (const dir of [directory, bin]) {
      const info = await statEntry(dir)
      if (!info) break
      if (!info.isDirectory() || (system.platform !== 'win32' &&
        (Boolean(info.mode & 0o022) || info.uid !== process.getuid?.()))) throw new Error('Unsafe CLI directory')
    }
    const info = await statEntry(receiptFile)
    if (!info) return
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error('Invalid CLI receipt')
    const r: Receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'))
    if (r.version !== 1 || typeof r.id !== 'string' || !/^[a-f0-9-]{36}$/.test(r.id) ||
      typeof r.digest !== 'string' || !/^[a-f0-9]{64}$/.test(r.digest) || typeof r.identity !== 'string' ||
      !Array.isArray(r.changes?.profiles) || typeof r.changes.windows !== 'boolean' ||
      !r.changes.profiles.every(p => typeof p.name === 'string' && typeof p.created === 'boolean')) {
      throw new Error('Invalid CLI receipt')
    }
    // If the desktop stopped between replacing the executable and committing
    // the receipt, keep recognising the copy we actually put on disk.
    if (r.updating && typeof r.updating.identity === 'string' && typeof r.updating.digest === 'string' &&
      await statEntry(target) && await identity(target) === r.updating.identity) {
      r.identity = r.updating.identity
      r.digest = r.updating.digest
    }
    delete r.updating
    return r
  }

  async function save (receipt: Receipt, existing: boolean) {
    if (!existing) {
      await fs.writeFile(receiptFile, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' })
      return
    }
    if ((await load())?.id !== receipt.id) throw new Error('CLI receipt changed')
    const temp = receiptFile + '.' + randomUUID()
    await fs.writeFile(temp, JSON.stringify(receipt), { mode: 0o600, flag: 'wx' })
    try { await fs.rename(temp, receiptFile) } finally { await fs.rm(temp, { force: true }) }
  }

  async function owns (receipt: Receipt) {
    return (await identity(target)) === receipt.identity && await digest(target) === receipt.digest
  }

  async function available () {
    if (!(await statEntry(path.dirname(source)))?.isDirectory()) return false
    const info = await statEntry(source)
    return Boolean(info?.isFile() && info.size)
  }

  async function status (error?: string): Promise<CliInstallStatus> {
    const result: CliInstallStatus = { installed: false, managed: false, available: false, pathReady: false, path: target }
    try {
      result.available = await available().catch(() => false)
      const receipt = await load()
      const entry = await statEntry(target)
      result.managed = Boolean(entry && receipt && await owns(receipt))
      result.installed = Boolean(entry)
      if (entry && !result.managed) result.conflict = target
      const found = await inspectPath(system, bin, receipt?.id, receipt?.changes).catch(() => {
        error ??= result.managed ? manualPath : '无法读取用户 PATH，请检查用户环境变量权限后刷新重试。'
      })
      if (found?.conflict) {
        result.conflict ??= found.conflict
        result.installed = true
      }
      result.pathReady = Boolean(result.installed && found?.ready && !result.conflict)
      if (result.managed) error ??= updateError
    } catch (e) { error ??= description(e) }
    if (error) result.error = error
    return result
  }

  async function copy (previous: Receipt | undefined, replacing: boolean) {
    const temp = target + '.' + randomUUID()
    await fs.copyFile(source, temp, fs.constants.COPYFILE_EXCL)
    try {
      if (system.platform !== 'win32') await fs.chmod(temp, 0o755)
      const fileId = await identity(temp)
      if (!fileId) throw new Error('Invalid CLI copy')
      const receipt: Receipt = {
        version: 1,
        id: previous?.id ?? randomUUID(),
        identity: fileId,
        digest: await digest(temp),
        changes: previous?.changes ?? { profiles: [], windows: false }
      }
      if (replacing) {
        if (!previous) throw new Error('Missing CLI receipt')
        await save({ ...previous, updating: { identity: fileId, digest: receipt.digest } }, true)
        if (!await owns(previous)) throw new Error('CLI changed during update')
        await fs.rename(temp, target)
      } else {
        // Unlike rename, link cannot overwrite a competing installer.
        await fs.link(temp, target)
        await fs.unlink(temp)
      }
      try { await save(receipt, Boolean(previous)) } catch (e) {
        if (!replacing && await owns(receipt)) await fs.unlink(target)
        throw e
      }
      return receipt
    } finally { await fs.rm(temp, { force: true }) }
  }

  async function sync () {
    // Skip all PATH, registry and bundle checks when the user has not opted in.
    try {
      const receipt = await load()
      if (!receipt || !await statEntry(target) || !await owns(receipt) || !await available()) return
      if (await digest(source) !== receipt.digest) await copy(receipt, true)
    } catch (e) { updateError = 'CLI 未能自动更新。' + description(e) }
  }

  async function change (enabled: boolean) {
    try {
      const before = await status()
      if (enabled) {
        if (before.installed || before.error || !before.available) return before
        await privateDir(directory)
        await privateDir(bin)
        const receipt = await copy(await load(), false)
        let warning: string | undefined
        try { await configurePath(system, bin, receipt.id, receipt.changes) } catch { warning = manualPath }
        await save(receipt, true)
        updateError = undefined
        return status(warning)
      }
      if (!before.managed) return before
      const receipt = await load()
      if (!receipt || !await owns(receipt)) return status()
      let warning: string | undefined
      try { await removePath(system, bin, receipt.id, receipt.changes) } catch {
        warning = `请检查用户 PATH 或终端启动文件，手动移除 ${bin}。`
      }
      if (!await owns(receipt)) return status()
      await fs.unlink(target)
      await fs.unlink(receiptFile)
      updateError = undefined
      return status(warning)
    } catch (e) { return status(description(e)) }
  }

  return { sync, status, change }
}

export function registerCliInstallIpc (ipc: Pick<IpcMain, 'handle'>, host: CliHost, system: CliSystem) {
  const cli = installer(host.resources, system)
  let pending = cli.sync()
  function invoke (event: IpcMainInvokeEvent, action: () => Promise<CliInstallStatus>) {
    const request = pending.then(() => {
      const owner = host.getMainWindow()
      if (!owner || owner.isDestroyed() || owner.webContents !== event.sender || !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== host.rendererUrl) {
        throw new Error('Only the main window can manage the CLI')
      }
      return action()
    })
    pending = request.then(() => {}, () => {})
    return request
  }
  ipc.handle('settings:getCliInstallStatus', event => invoke(event, cli.status))
  ipc.handle('settings:setCliInstalled', (event, enabled: unknown) => invoke(event, () => {
    if (typeof enabled !== 'boolean') throw new Error('A boolean is required')
    return cli.change(enabled)
  }))
}

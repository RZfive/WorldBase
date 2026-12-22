import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, NativeImage } from 'electron'
import { projectEditors, type ProjectOpenTarget } from '../../src/shared/project-open-targets.js'

type AppId = Exclude<ProjectOpenTarget, 'file-manager'>
const appIds = [...Object.keys(projectEditors), 'terminal'] as AppId[]

interface ProjectOpenHost {
  getMainWindow: () => BrowserWindow | null
  rendererUrl: string
  openPath: (folder: string) => Promise<string>
  getFileIcon: (file: string) => Promise<NativeImage>
}

const native = {
  platform: process.platform,
  home: os.homedir(),
  env: process.env,
  async installed (file: string) {
    try {
      if (process.platform === 'darwin') return (await fs.stat(path.join(file, 'Contents/Info.plist'))).isFile()
      await fs.access(file, fs.constants.X_OK)
      return (await fs.stat(file)).isFile()
    } catch { return false }
  },
  async launch (file: string, args: string[], cwd?: string) {
    if (process.platform === 'darwin') {
      await promisify(execFile)(file, args)
      return
    }
    // The editor may run much longer than this app. Only wait for startup.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(file, args, { cwd, detached: true, stdio: 'ignore', shell: false })
      child.once('error', reject)
      child.once('spawn', () => { child.unref(); resolve() })
    })
  }
}

// Keep all executable paths under known installation roots. Never resolve a
// command relative to the project or take an executable from the renderer.
function candidates (id: AppId, { platform, home, env }: typeof native): string[] {
  if (platform === 'darwin') {
    if (id === 'terminal') return ['/System/Applications/Utilities/Terminal.app', '/Applications/Utilities/Terminal.app']
    const name = projectEditors[id]
    const names = id === 'idea' || id === 'pycharm' ? [name, name + ' CE'] : [name]
    return ['/Applications', home + '/Applications', home + '/Applications/JetBrains Toolbox']
      .flatMap(root => names.map(app => path.posix.join(root, app + '.app')))
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
    if (id === 'terminal') return [path.win32.join(local, 'Microsoft', 'WindowsApps', 'wt.exe')]
    const files = {
      vscode: 'Microsoft VS Code/Code.exe', cursor: 'cursor/Cursor.exe',
      zed: 'Zed/Zed.exe', windsurf: 'Windsurf/Windsurf.exe',
      idea: 'IntelliJ IDEA/bin/idea64.exe', webstorm: 'WebStorm/bin/webstorm64.exe',
      pycharm: 'PyCharm/bin/pycharm64.exe', goland: 'GoLand/bin/goland64.exe', rustrover: 'RustRover/bin/rustrover64.exe'
    }
    return [path.win32.join(local, 'Programs'), env.ProgramFiles || 'C:\\Program Files']
      .map(root => path.win32.join(root, files[id]))
  }
  const commands: Partial<Record<AppId, string[]>> = {
    vscode: ['code'], zed: ['zed', 'zeditor'], idea: ['idea', 'intellij-idea-ultimate', 'intellij-idea-community'],
    pycharm: ['pycharm', 'pycharm-professional', 'pycharm-community'],
    terminal: ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']
  }
  return ['/usr/bin', '/usr/local/bin', '/snap/bin', home + '/.local/bin', home + '/.local/share/JetBrains/Toolbox/scripts']
    .flatMap(root => (commands[id] || [id]).map(name => path.posix.join(root, name)))
}

export function registerProjectOpenIpc (ipc: Pick<IpcMain, 'handle'>, host: ProjectOpenHost, system = native) {
  const icons = new Map<string, string>()
  function checkSender (event: IpcMainInvokeEvent) {
    const owner = host.getMainWindow()
    if (!owner || owner.isDestroyed() || owner.webContents !== event.sender || !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== host.rendererUrl) {
      throw new Error('Project directories can only be opened from the main window')
    }
  }
  async function installedApp (id: AppId) {
    for (const file of candidates(id, system)) {
      if (await system.installed(file)) return file
    }
  }

  async function withIcon (id: ProjectOpenTarget, file?: string) {
    if (!file || system.platform === 'linux') return { id }
    if (!icons.has(file)) {
      try {
        const icon = await host.getFileIcon(file)
        if (!icon.isEmpty()) icons.set(file, icon.toDataURL())
      } catch { /* The renderer has a fallback for unavailable icons. */ }
    }
    const icon = icons.get(file)
    return icon ? { id, icon } : { id }
  }

  ipc.handle('projects:listOpenTargets', async event => {
    checkSender(event)
    const finder = system.platform === 'darwin' ? '/System/Library/CoreServices/Finder.app' : undefined
    const targets = await Promise.all([
      withIcon('file-manager', finder),
      ...appIds.map(async id => {
        const file = await installedApp(id)
        return file ? withIcon(id, file) : undefined
      })
    ])
    return targets.filter(Boolean)
  })

  ipc.handle('projects:openDirectory', async (event, rootPath: unknown, target: unknown) => {
    checkSender(event)
    if (typeof rootPath !== 'string' || !path.isAbsolute(rootPath) || /^[\\/]{2}|[\0\r\n]/.test(rootPath)) {
      throw new Error('Invalid project directory')
    }
    const id = appIds.find(id => id === target)
    if (!id && target !== 'file-manager') throw new Error('Invalid project application')
    const folder = await fs.realpath(rootPath)
    // On macOS an application bundle is a directory that openPath would execute.
    if (!(await fs.stat(folder)).isDirectory() || (system.platform === 'darwin' && /\.app$/i.test(folder))) {
      throw new Error('Invalid project directory')
    }
    if (!id) {
      checkSender(event)
      const error = await host.openPath(folder)
      if (error) throw new Error(error)
      return
    }
    const app = await installedApp(id)
    if (!app) throw new Error('Project application is unavailable')
    checkSender(event)
    if (system.platform === 'darwin') return system.launch('/usr/bin/open', ['-a', app, folder])
    if (id === 'terminal') return system.launch(app, system.platform === 'win32' ? ['-d', '.'] : [], folder)
    return system.launch(app, [folder])
  })
}

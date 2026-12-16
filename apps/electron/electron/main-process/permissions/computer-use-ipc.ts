import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, NativeImage } from 'electron'
import type { ComputerUsePermissionTarget } from '../../../src/shared/computer-use-permissions.js'
import type { createComputerUsePermissionService } from './computer-use.js'

interface ComputerUseIpcHost {
  windows: () => (BrowserWindow | null)[]
  rendererUrl: string
  backendAccess: () => Promise<{ screenGranted: boolean; accessibility: boolean } | null>
  fallbackIcon: () => NativeImage
  getFileIcon: (file: string) => Promise<NativeImage>
  showItemInFolder: (file: string) => void
}

export function registerComputerUsePermissionIpc (
  ipc: Pick<IpcMain, 'handle' | 'on'>,
  permissions: ReturnType<typeof createComputerUsePermissionService>,
  host: ComputerUseIpcHost
) {
  // Project windows use the same renderer document with a projectWindow query.
  const renderer = host.rendererUrl.split(/[?#]/, 1)[0]
  function isAppFrame ({ sender, senderFrame }: IpcMainInvokeEvent) {
    return !!senderFrame && !sender.isDestroyed() && senderFrame === sender.mainFrame &&
      senderFrame.url.split(/[?#]/, 1)[0] === renderer &&
      host.windows().some(win => win && !win.isDestroyed() && win.webContents === sender)
  }
  function checkSender (event: IpcMainInvokeEvent) {
    if (!isAppFrame(event)) throw new Error('Computer Use requires an application window')
  }

  ipc.handle('permissions:getComputerUse', event => {
    checkSender(event)
    return permissions.get()
  })
  ipc.handle('permissions:refreshComputerUse', event => {
    checkSender(event)
    const status = permissions.refresh()
    if (status.platform !== 'darwin' || !status.granted) return status

    // A newly granted switch may not have taken effect in the already-running
    // app-server. Do not launch it just to check a setting.
    return host.backendAccess().then(backend => {
      const inactive: ComputerUsePermissionTarget[] = []
      if (backend?.screenGranted === false) inactive.push('screen')
      if (backend?.accessibility === false) inactive.push('accessibility')
      return inactive.length ? { ...status, inactive, granted: false } : status
    })
  })
  ipc.handle('permissions:requestComputerUse', (event, target?: ComputerUsePermissionTarget) => {
    checkSender(event)
    return permissions.request(target)
  })

  // AppKit needs a nonempty icon during dragstart. Never await I/O in that
  // handler, or accept a path or image supplied by the renderer.
  const file = permissions.appBundlePath
  let icon: NativeImage | undefined
  if (file) {
    icon = host.fallbackIcon()
    void host.getFileIcon(file).then(image => {
      if (!image.isEmpty()) icon = image
    }).catch(error => console.warn('[permissions] Could not load app icon', error))
  }
  ipc.on('permissions:startComputerUseAppDrag', event => {
    if (!file || !icon || icon.isEmpty() || !isAppFrame(event)) return
    try {
      event.sender.startDrag({ file, icon })
    } catch (error) {
      console.warn('[permissions] Could not start app drag', error)
    }
  })
  ipc.handle('permissions:revealComputerUseApp', event => {
    if (!file || !isAppFrame(event)) return false
    try {
      host.showItemInFolder(file)
      return true
    } catch (error) {
      console.warn('[permissions] Could not reveal app', error)
      return false
    }
  })
}

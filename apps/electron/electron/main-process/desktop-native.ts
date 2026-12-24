import {
  app, BrowserWindow, globalShortcut, Menu, powerMonitor, screen, Tray,
  type MenuItemConstructorOptions, type Rectangle
} from 'electron'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { focusMainWindow } from '../../src/main/notifications.js'
import type { DesktopSnapshot, DesktopTarget } from '../../src/shared/desktop-notifications.js'
import { desktopIcon, keepBotWindowInTray, releaseBotTray, trayIcon } from './bot-background.js'
import { desktopBadge, desktopPanelBounds, desktopPanelHeight } from './desktop-native-layout.js'
import { mainState } from './state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const mac = process.platform === 'darwin'

interface DesktopGlass {
  install(handle: Buffer): boolean
  layout(handle: Buffer, x: number, y: number, width: number, height: number): void
}

let glassAddon: DesktopGlass | null | undefined
function loadDesktopGlass (): DesktopGlass | null {
  if (glassAddon !== undefined) return glassAddon
  glassAddon = null
  if (!mac) return null
  try {
    glassAddon = createRequire(import.meta.url)(path.join(__dirname, 'desktop-glass.node')) as DesktopGlass
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') console.warn('[desktop] Liquid Glass unavailable', error)
  }
  return glassAddon
}
type Mode = 'tasks' | 'chat'
interface DesktopNativeOptions {
  getMainWindow: () => BrowserWindow | null
  onOpen: (target: DesktopTarget) => void
  onVisible: (visible: boolean, mode: Mode) => void
  onToggleQuiet: () => void
  onSettings: () => void
}

let desktop: DesktopNative | undefined

export function minimizeOnClose (win: BrowserWindow): void {
  // On macOS a visible window can lose focus without completing the Dock
  // animation. Ordering it out first also lets AppKit minimize it immediately.
  if (mac) win.hide()
  win.minimize()
}

/** Only an explicit quit may close the main window, after before-quit has drained writes. */
export function installMainWindowCloseHandler (win: BrowserWindow): void {
  let leavingFullScreen = false
  const minimizeOrHide = () => {
    leavingFullScreen = false
    if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup || win.isDestroyed()) return
    const keepBot = mainState.longTermGoalService?.shouldKeepAppOpen() ?? false
    if (desktop) desktop.backgroundWindow(win, keepBot)
    else if (keepBot && process.platform !== 'linux') keepBotWindowInTray(win)
    else minimizeOnClose(win)
  }
  win.on('close', event => {
    if (mainState.hasFinishedQuitCleanup) return
    event.preventDefault()
    if (mainState.isQuitCleanupRunning || leavingFullScreen || win.isMinimized() || !win.isVisible()) return
    // AppKit cannot minimize a window while it occupies a full-screen Space.
    if (mac && win.isFullScreen()) {
      leavingFullScreen = true
      win.once('leave-full-screen', minimizeOrHide)
      win.setFullScreen(false)
    } else {
      minimizeOrHide()
    }
  })
}

export class DesktopNative {
  private readonly options: DesktopNativeOptions
  private state?: DesktopSnapshot
  private tray?: Tray
  private trayMenu?: Menu
  private main: BrowserWindow | null = null
  private background = false
  private shortcut = ''
  private popup: BrowserWindow | null = null
  private loaded = false
  private hasGlass = false
  private mode: Mode = 'tasks'
  private requested = false
  private visible = false
  private locked = false
  private disposed = false
  private blurTimer?: NodeJS.Timeout
  private placement?: { area: Rectangle, icon?: Rectangle }
  private readonly heights = { tasks: 520, chat: 480 }
  private menuKey = ''
  private badgeKey = ''
  private alert = false

  constructor (options: DesktopNativeOptions) {
    this.options = options
    desktop?.dispose()
    releaseBotTray()
    desktop = this
    powerMonitor.on('lock-screen', this.lock)
    powerMonitor.on('unlock-screen', this.unlock)
    powerMonitor.on('suspend', this.dismiss)
    powerMonitor.on('user-did-resign-active', this.dismiss)
    screen.on('display-removed', this.dismiss)
    screen.on('display-metrics-changed', this.reposition)
  }

  get panel (): BrowserWindow | null {
    return this.popup
  }

  private lock = () => {
    this.locked = true
    this.hide()
  }

  private unlock = () => { this.locked = false }
  private dismiss = () => this.hide()

  setShortcut (shortcut: string): boolean {
    if (this.disposed) return false
    if (this.shortcut === shortcut) return true
    // Acquire the replacement before releasing the previous binding. A conflict
    // must not disable a working shortcut or unregister another feature's keys.
    try {
      if (shortcut && !globalShortcut.register(shortcut, () => this.show('chat'))) return false
      if (this.shortcut) globalShortcut.unregister(this.shortcut)
      this.shortcut = shortcut
      return true
    } catch (error) {
      console.warn('[desktop] Shortcut unavailable', error)
      return false
    }
  }

  update (state: DesktopSnapshot): void {
    if (this.disposed) return
    const old = this.state?.preferences
    this.state = state
    const main = this.options.getMainWindow()
    if (main !== this.main) {
      this.main?.removeListener('show', this.restored)
      this.main?.removeListener('restore', this.restored)
      this.main = main
      this.main?.on('show', this.restored)
      this.main?.on('restore', this.restored)
      this.badgeKey = ''
      this.background = false
    }
    if (this.background && !state.preferences.tray &&
      (old?.tray || (old?.background && !state.preferences.background))) {
      // Never remove the last restore command from a hidden application.
      focusMainWindow(main)
    }
    this.syncBadge()
    this.syncTray()
  }

  private restored = () => {
    this.background = false
    // Windows removes the overlay when its taskbar button is hidden.
    if (process.platform === 'win32') this.badgeKey = ''
    this.syncBadge()
    this.syncTray()
  }

  private syncBadge (clear = false): void {
    const state = this.state
    const badge = desktopBadge(!clear && state?.preferences.badge ? state.badgeCount : 0)
    const key = badge.total + ':' + state?.locale
    if (key === this.badgeKey) return
    try {
      if (mac) app.dock?.setBadge(badge.dock)
      else if (process.platform === 'linux') app.setBadgeCount(badge.total)
      else if (process.platform === 'win32' && this.main && !this.main.isDestroyed()) {
        const overlay = badge.overlay ? desktopIcon('taskbar-counts.png').crop(badge.overlay) : null
        const label = state?.locale === 'zh-CN' ? `${badge.total} 项待处理或未读` : `${badge.total} pending or unread`
        this.main.setOverlayIcon(overlay, overlay ? label : '')
      }
      this.badgeKey = key
    } catch (error) {
      console.warn('[desktop] Application badge unavailable', error)
    }
  }

  private destroyTray (): void {
    if (this.tray && !this.tray.isDestroyed()) this.tray.destroy()
    this.tray = undefined
    this.trayMenu = undefined
    this.menuKey = ''
  }

  private syncTray (): void {
    const state = this.state
    if (!state || this.disposed) return
    if (this.tray?.isDestroyed()) this.destroyTray()
    const wanted = state.preferences.tray || this.background
    const quiet = state.preferences.quietUntil > Date.now()
    const key = [wanted, state.locale, quiet, state.attentionCount, state.unreadCount, state.runningCount].join(':')
    if (this.menuKey === key) return
    const zh = state.locale === 'zh-CN'
    const tasks = zh ? '查看动态' : 'View activity'
    const commands: MenuItemConstructorOptions[] = [
      { label: zh ? '快速对话' : 'Quick chat', click: () => this.show('chat') },
      { label: tasks + (state.badgeCount ? ` (${state.badgeCount})` : ''), click: () => this.show('tasks') }
    ]
    try {
      if (mac) app.dock?.setMenu(Menu.buildFromTemplate(commands))
      if (!wanted) {
        this.destroyTray()
        this.menuKey = key
        return
      }
      const alert = state.attentionCount > 0
      if (!this.tray) {
        const tray = this.tray = new Tray(trayIcon(alert))
        tray.on('click', () => {
          if (this.requested) this.hide()
          else this.show('tasks')
        })
        if (mac) {
          // A permanently attached macOS context menu intercepts the primary click.
          tray.setIgnoreDoubleClickEvents(true)
          tray.on('right-click', () => {
            this.hide()
            tray.popUpContextMenu(this.trayMenu)
          })
        }
      } else if (this.alert !== alert) {
        this.tray.setImage(trayIcon(alert))
      }
      this.alert = alert
      const summary = zh
        ? `待处理 ${state.attentionCount} · 未读 ${state.unreadCount} · 进行中 ${state.runningCount}`
        : `${state.attentionCount} pending · ${state.unreadCount} unread · ${state.runningCount} running`
      this.tray.setToolTip('WorldBase · ' + summary)
      this.trayMenu = Menu.buildFromTemplate([
        { label: summary, enabled: false },
        ...commands,
        { type: 'separator' },
        { id: 'open-main', label: zh ? '打开 WorldBase' : 'Open WorldBase', click: () => this.openMain() },
        {
          label: quiet ? (zh ? '恢复提醒' : 'Resume notifications') : (zh ? '暂停提醒 1 小时' : 'Pause notifications for 1 hour'),
          click: this.options.onToggleQuiet
        },
        { label: zh ? '通知设置…' : 'Notification settings…', click: () => { this.hide(); this.options.onSettings() } },
        { type: 'separator' },
        { id: 'quit', label: zh ? '退出 WorldBase' : 'Quit WorldBase', click: () => app.quit() }
      ])
      if (!mac) this.tray.setContextMenu(this.trayMenu)
      this.menuKey = key
    } catch (error) {
      this.destroyTray()
      if (this.background && this.main && !this.main.isVisible() && !this.main.isMinimized()) this.openMain()
      console.warn('[desktop] System tray unavailable', error)
    }
  }

  private openMain (): void {
    this.hide()
    focusMainWindow(this.options.getMainWindow())
  }

  backgroundWindow (win: BrowserWindow, keepBot: boolean): void {
    this.hide()
    // Linux desktop shells may accept a status item without ever showing it.
    const hideToTray = process.platform !== 'linux' && (keepBot || this.state?.preferences.background)
    // macOS already has Quit in the Dock. Elsewhere keep a temporary tray
    // menu until restore, even if the persistent icon was turned off.
    if (hideToTray || !mac) {
      this.background = true
      this.syncTray()
    }
    if (hideToTray && this.tray && !this.tray.isDestroyed()) win.hide()
    else minimizeOnClose(win)
  }

  private reposition = () => {
    if (!this.requested) return
    let display = screen.getPrimaryDisplay()
    let icon
    try {
      display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const rect = process.platform !== 'linux' ? this.tray?.getBounds() : undefined
      if (rect?.width && rect.height && screen.getDisplayMatching(rect).id === display.id) icon = rect
    } catch {
      // Wayland may not expose the global cursor or the status item position.
    }
    this.placement = { area: display.workArea, icon }
    this.applyBounds()
  }

  private applyBounds (): void {
    if (!this.popup || !this.placement) return
    const { area, icon } = this.placement
    this.popup.setBounds(desktopPanelBounds(area, icon, this.heights[this.mode]), false)
  }

  resize (height: number, composer?: unknown): void {
    const next = desktopPanelHeight(height)
    if (this.heights[this.mode] !== next) {
      this.heights[this.mode] = next
      this.applyBounds()
    }
    const panel = this.popup
    if (!panel || !this.hasGlass || !glassAddon || !Array.isArray(composer) || composer.length !== 4) return
    const [x, y, width, heightPx] = composer
    if (![x, y, width, heightPx].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)) return
    const size = panel.getContentBounds()
    // CSS and AppKit both use points here. Measuring from the lower edge
    // keeps the native input anchored when the popup grows or shrinks.
    if (!width || !heightPx || x + width > size.width || y + heightPx > size.height) return
    glassAddon.layout(panel.getNativeWindowHandle(), x, y, width, heightPx)
  }

  show (mode: Mode): void {
    if (this.disposed || this.locked) return
    clearTimeout(this.blurTimer)
    this.mode = mode
    this.requested = true
    if (this.popup) {
      if (this.loaded) this.present()
      return
    }
    void this.loadPanel().catch(error => {
      if (this.disposed) return
      console.warn('[desktop] Unable to open status panel', error)
      this.popup?.destroy()
      this.openMain()
    })
  }

  private async loadPanel (): Promise<void> {
    const panel = this.popup = new BrowserWindow({
      show: false,
      width: 368,
      height: this.heights[this.mode],
      title: 'WorldBase',
      frame: false,
      resizable: false,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: true,
      ...(mac ? { type: 'panel', transparent: true, visualEffectState: 'active' as const } : {}),
      webPreferences: {
        partition: 'worldbase-desktop-panel',
        preload: path.join(__dirname, 'desktop-preload.js'),
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webviewTag: false,
        navigateOnDragDrop: false
      }
    })
    this.hasGlass = mac && (loadDesktopGlass()?.install(panel.getNativeWindowHandle()) ?? false)
    const material = this.hasGlass ? 'glass' : mac ? 'vibrancy' : 'solid'
    if (mac) {
      // Liquid Glass draws its own edge and soft shadow. The AppKit window
      // shadow follows a different curve and leaves a second rim at the corners.
      if (this.hasGlass) panel.setHasShadow(false)
      else panel.setVibrancy('popover')
      panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    } else panel.setMenu(null)
    const contents = panel.webContents
    contents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
    contents.session.setPermissionCheckHandler(() => false)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', event => event.preventDefault())
    contents.on('will-redirect', event => event.preventDefault())
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.key !== 'Escape' || input.isComposing) return
      event.preventDefault()
      this.hide()
    })
    panel.on('blur', () => {
      // A second click on the status item can blur the panel before tray.click.
      clearTimeout(this.blurTimer)
      this.blurTimer = setTimeout(() => {
        if (panel === this.popup && !panel.isFocused()) this.hide()
      }, 160)
    })
    panel.on('focus', () => clearTimeout(this.blurTimer))
    panel.on('close', event => {
      if (this.disposed) return
      event.preventDefault()
      this.hide()
    })
    panel.on('hide', () => this.didHide())
    panel.on('closed', () => {
      this.popup = null
      this.loaded = false
      this.hasGlass = false
      this.didHide()
    })
    contents.on('render-process-gone', () => panel.destroy())
    const dev = !app.isPackaged && process.env.VITE_DEV_SERVER_URL
    try {
      if (dev) {
        const url = new URL('/desktop-panel.html', dev)
        url.searchParams.set('material', material)
        await panel.loadURL(url.href)
      } else await panel.loadFile(path.join(__dirname, '../../dist/desktop-panel.html'), { query: { material } })
    } catch (error) {
      if (this.popup !== panel) return
      throw error
    }
    if (this.popup !== panel) return
    this.loaded = true
    if (this.requested) this.present()
  }

  private present (): void {
    const panel = this.popup
    if (!panel || this.disposed || this.locked) return
    this.reposition()
    panel.show()
    panel.focus()
    this.visible = true
    this.options.onVisible(true, this.mode)
  }

  private didHide (): void {
    clearTimeout(this.blurTimer)
    this.requested = false
    if (!this.visible) return
    this.visible = false
    this.options.onVisible(false, this.mode)
  }

  hide (): void {
    this.didHide()
    if (this.popup?.isVisible()) this.popup.hide()
  }

  dispose (): void {
    if (this.disposed) return
    this.setShortcut('')
    this.disposed = true
    if (desktop === this) desktop = undefined
    this.main?.removeListener('show', this.restored)
    this.main?.removeListener('restore', this.restored)
    powerMonitor.removeListener('lock-screen', this.lock)
    powerMonitor.removeListener('unlock-screen', this.unlock)
    powerMonitor.removeListener('suspend', this.dismiss)
    powerMonitor.removeListener('user-did-resign-active', this.dismiss)
    screen.removeListener('display-removed', this.dismiss)
    screen.removeListener('display-metrics-changed', this.reposition)
    this.hide()
    this.popup?.destroy()
    this.destroyTray()
    this.syncBadge(true)
    if (mac) app.dock?.setMenu(Menu.buildFromTemplate([]))
  }
}

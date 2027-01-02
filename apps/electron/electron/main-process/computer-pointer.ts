import { BrowserWindow, screen, type Point, type Rectangle } from 'electron'
import { computerPointerHtml } from './computer-pointer-view.js'

type PointerKind = 'click' | 'double_click' | 'scroll'
interface Move {
  id: string
  kind: PointerKind
  point: Point
}

// The native adapter has already scaled screenshot pixels to OS coordinates.
// Electron positions windows in device-independent pixels, including on Retina.
function pointerTarget (payload: Record<string, unknown>, bounds: Rectangle): Move | null {
  const { id, kind, x, y, width, height } = payload
  if (typeof id !== 'string' || !id ||
      (kind !== 'click' && kind !== 'double_click' && kind !== 'scroll') ||
      typeof width !== 'number' || !(width > 0 && width <= 65536) ||
      typeof height !== 'number' || !(height > 0 && height <= 65536) ||
      typeof x !== 'number' || !(x >= 0 && x < width) ||
      typeof y !== 'number' || !(y >= 0 && y < height)) return null
  return {
    id, kind,
    point: {
      x: bounds.x + Math.floor(x * bounds.width / width),
      y: bounds.y + Math.floor(y * bounds.height / height)
    }
  }
}

function desktopBounds (scope: unknown): Rectangle | null {
  if (scope === 'primary_display') return screen.getPrimaryDisplay().bounds
  if (scope !== 'x11_root') return null
  const displays = screen.getAllDisplays().map(display => display.bounds)
  const x = Math.min(...displays.map(d => d.x))
  const y = Math.min(...displays.map(d => d.y))
  return {
    x, y,
    width: Math.max(...displays.map(d => d.x + d.width)) - x,
    height: Math.max(...displays.map(d => d.y + d.height)) - y
  }
}

interface Overlay {
  streamId: string
  win: BrowserWindow
  dispose: () => void
  timer?: NodeJS.Timeout
  current?: Move
  previous?: Point
}

// Rust serializes desktop operations. Keep one hidden renderer between clicks
// in the same stream, never a permanent desktop window or an input source.
let overlay: Overlay | undefined

function createOverlay (streamId: string, bounds: Rectangle, signal: AbortSignal): Overlay {
  const win = new BrowserWindow({
    ...bounds, show: false, transparent: true, frame: false, focusable: false,
    hasShadow: false, skipTaskbar: true, fullscreenable: false, enableLargerThanScreen: true,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    webPreferences: {
      partition: 'worldbase-computer-pointer', sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false, navigateOnDragDrop: false
    }
  })
  const entry: Overlay = {
    streamId, win,
    dispose () {
      clearTimeout(entry.timer)
      signal.removeEventListener('abort', entry.dispose)
      if (overlay === entry) overlay = undefined
      if (!win.isDestroyed()) win.destroy()
    }
  }
  overlay = entry
  signal.addEventListener('abort', entry.dispose, { once: true })
  win.once('closed', entry.dispose)
  win.webContents.once('render-process-gone', entry.dispose)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  return entry
}

function expire (entry: Overlay, ms: number): void {
  clearTimeout(entry.timer)
  entry.timer = setTimeout(entry.dispose, ms)
}

// Destroying a renderer mid-animation can leave executeJavaScript pending.
// Always release the host callback when the window closes, including on abort.
async function whileOpen (entry: Overlay, animate: () => Promise<boolean>): Promise<boolean> {
  let cancel!: () => void
  const closed = new Promise<false>(resolve => { cancel = () => resolve(false) })
  entry.win.once('closed', cancel)
  try {
    return await Promise.race([closed, animate()])
  } catch {
    entry.dispose()
    return false
  } finally {
    entry.win.removeListener('closed', cancel)
  }
}

async function move (entry: Overlay, bounds: Rectangle, target: Move): Promise<boolean> {
  const { win } = entry
  entry.current = target
  // Stay inside the native host deadline even on renderer startup failure.
  expire(entry, 1500)
  if (!win.webContents.getURL()) {
    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    } else {
      win.setMenu(null)
    }
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(computerPointerHtml))
    if (overlay !== entry) return false
    win.webContents.setZoomFactor(1)
  } else {
    win.setBounds(bounds)
  }
  if (overlay !== entry || entry.current !== target) return false
  const { x, y, width, height } = win.getContentBounds()
  const toX = target.point.x - x
  const toY = target.point.y - y
  // Start near the first target, independent of the user's physical cursor.
  const fromX = entry.previous ? entry.previous.x - x : toX + (toX >= 120 ? -120 : 120)
  const fromY = entry.previous ? entry.previous.y - y : toY + (toY >= 72 ? -72 : 72)
  const args = [Math.max(0, Math.min(width - 1, fromX)), Math.max(0, Math.min(height - 1, fromY)), toX, toY]
  win.showInactive()
  await win.webContents.executeJavaScript('window.movePointer(...' + JSON.stringify(args) + ')')
  if (overlay !== entry || entry.current !== target) return false
  expire(entry, 5000) // A lost finish message must not strand a visible cursor.
  return true
}

async function finish (entry: Overlay, target: Move, completed: boolean): Promise<boolean> {
  expire(entry, 780)
  const { win } = entry
  if (completed) {
    entry.previous = target.point
    await win.webContents.executeJavaScript('window.pulsePointer(' + JSON.stringify(target.kind) + ')')
    if (overlay !== entry) return false
  }
  win.hide()
  await win.webContents.executeJavaScript('window.clearPointer()')
  if (overlay !== entry) return false
  entry.current = undefined
  expire(entry, 30000)
  return completed
}

export async function showComputerPointer (
  streamId: string, payload: Record<string, unknown>, signal: AbortSignal
): Promise<{ shown: boolean }> {
  if (!streamId || signal.aborted) return { shown: false }
  try {
    if (payload.phase === 'move') {
      const bounds = desktopBounds(payload.scope)
      const target = bounds && pointerTarget(payload, bounds)
      if (target) {
        if (overlay && (overlay.streamId !== streamId || overlay.current)) overlay.dispose()
        const active = overlay ?? createOverlay(streamId, bounds, signal)
        return { shown: await whileOpen(active, () => move(active, bounds, target)) }
      }
    }
    if (payload.phase === 'finish' && overlay?.streamId === streamId &&
        overlay.current && overlay.current.id === payload.id) {
      const target = overlay.current
      const active = overlay
      return { shown: await whileOpen(active, () => finish(active, target, payload.completed === true)) }
    }
  } catch {
    // Rendering is best-effort. Never cause a retry of a native click.
    return { shown: false }
  }
  return { shown: false }
}

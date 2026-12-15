import { app, type BrowserWindow, Menu, nativeImage, Tray } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { focusMainWindow } from '../../src/main/notifications.js'
import { t } from '../../src/main/i18n/main-i18n.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// A hidden renderer still owns Bot approvals, tabs and page automation.
// Keep a visible way to restore or quit, including on Windows without a dock.
export function keepBotWindowInTray (win: BrowserWindow): void {
  let tray: Tray | undefined
  const restore = () => focusMainWindow(win)
  const clear = () => {
    tray?.destroy()
    tray = undefined
    win.removeListener('show', clear)
    win.removeListener('closed', clear)
  }
  try {
    const iconPath = path.join(__dirname, '../../dist/icon-small.png')
    const icon = nativeImage.createFromPath(fs.existsSync(iconPath) ? iconPath : path.join(app.getAppPath(), 'public/icon-small.png'))
    if (icon.isEmpty()) throw new Error('Missing tray icon')
    const size = process.platform === 'darwin' ? 18 : 24
    tray = new Tray(icon.resize({ width: size, height: size }))
    tray.setToolTip('WorldBase · Bot')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: t('chatUi.bot.trayShow'), click: restore },
      { type: 'separator' },
      { label: t('chatUi.bot.trayQuit'), click: () => app.quit() }
    ]))
    if (process.platform !== 'darwin') tray.on('click', restore)
    win.once('show', clear)
    win.once('closed', clear)
    win.hide()
  } catch (error) {
    clear()
    console.warn('[bot] Tray unavailable. Keeping the window minimized.', error)
    win.minimize()
  }
}

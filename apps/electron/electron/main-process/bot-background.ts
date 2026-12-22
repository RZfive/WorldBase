import { app, type BrowserWindow, Menu, nativeImage, Tray } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { focusMainWindow } from '../../src/main/notifications.js'
import { t } from '../../src/main/i18n/main-i18n.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export function desktopIcon (file: string) {
  const built = path.join(__dirname, '../../dist', file)
  const icon = nativeImage.createFromPath(fs.existsSync(built) ? built : path.join(app.getAppPath(), 'public', file))
  if (icon.isEmpty()) throw new Error('Missing desktop icon ' + file)
  return icon
}

export function trayIcon (attention: boolean) {
  if (process.platform !== 'darwin') return desktopIcon(attention ? 'trayAlert.png' : 'icon-small.png')
  const icon = desktopIcon(attention ? 'trayAlertTemplate.png' : 'trayTemplate.png')
  icon.setTemplateImage(true)
  return icon
}

// The application tray normally handles Bot background mode. Keep the old
// minimal restore/quit menu if desktop notifications did not initialize.
let clearFallback: (() => void) | undefined

export function releaseBotTray (): void {
  clearFallback?.()
}

export function keepBotWindowInTray (win: BrowserWindow): void {
  if (clearFallback) return
  let tray: Tray | undefined
  const restore = () => focusMainWindow(win)
  const clear = () => {
    clearFallback = undefined
    tray?.destroy()
    win.removeListener('show', clear)
    win.removeListener('closed', clear)
  }
  try {
    tray = new Tray(trayIcon(false))
    tray.setToolTip('WorldBase · Bot')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: t('chatUi.bot.trayShow'), click: restore },
      { type: 'separator' },
      { label: t('chatUi.bot.trayQuit'), click: () => app.quit() }
    ]))
    if (process.platform !== 'darwin') tray.on('click', restore)
    clearFallback = clear
    win.once('show', clear)
    win.once('closed', clear)
    win.hide()
  } catch (error) {
    clear()
    console.warn('[bot] Tray unavailable. Keeping the window minimized.', error)
    win.minimize()
  }
}

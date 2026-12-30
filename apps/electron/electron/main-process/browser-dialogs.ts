import { BrowserWindow, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { t } from '../../src/main/i18n/main-i18n.js'
import { onRendererGone } from '../../src/main/renderer-lifetime.js'
import { watchBrowserConsent, whileBrowserActive } from './browser-lifetime.js'
import { automationOrigin } from '../../src/shared/page-automation-security.js'
import type { BrowserDialogBlocked } from '../../src/shared/browser-control.js'

// The owning shell alone can grant control. Site code cannot grant it by
// claiming to be visible or by supplying another guest's id.
export function registerBrowserDialogs (ownedGuest: (event: IpcMainInvokeEvent, id: number) => WebContents) {
  const manual = new WeakMap<WebContents, { owner: WebContents; revoke: () => void }>()
  const pending = new WeakMap<WebContents, AbortController>()
  const notifications = new WeakMap<WebContents, Map<BrowserDialogBlocked['type'], number>>()
  // Site answers are never part of pageAutomation responses, logs or chat state.
  const prompts = new Map<string, { owner: WebContents; answer: (value: string | null) => void }>()
  ipcMain.on('browserSite:promptAnswer', (event, requestId: string, answer: unknown) => {
    const prompt = prompts.get(requestId)
    if (!prompt || event.sender !== prompt.owner || prompt.owner.isDestroyed() || event.senderFrame !== prompt.owner.mainFrame) return
    prompt.answer(typeof answer === 'string' && answer.length <= 4096 ? answer : null)
  })
  function promptUser (owner: WebContents, origin: string, question: string, defaultValue: string, signal: AbortSignal) {
    return new Promise<string | null>(resolve => {
      const requestId = randomUUID()
      const answer = (value: string | null) => {
        if (!prompts.delete(requestId)) return
        signal.removeEventListener('abort', close)
        resolve(value)
      }
      const close = () => {
        answer(null)
        try {
          if (!owner.isDestroyed()) owner.send('browserSite:prompt', { requestId, cancelled: true })
        } catch { /* The window may be closing. */ }
      }
      prompts.set(requestId, { owner, answer })
      signal.addEventListener('abort', close, { once: true })
      try {
        owner.send('browserSite:prompt', {
          requestId, cancelled: false, origin, question: question.slice(0, 2000), defaultValue: defaultValue.slice(0, 4096)
        })
      } catch { answer(null) }
    })
  }
  ipcMain.handle('pageAutomation:manualControl', (event, id: number, enabled: boolean) => {
    const guest = ownedGuest(event, id)
    const owner = guest.hostWebContents
    const current = manual.get(guest)
    if (enabled === true && current && owner === current.owner) return
    current?.revoke()
    if (enabled !== true || !owner || owner.isDestroyed() || guest.isDestroyed()) return
    // A host reload reuses the same WebContents. Never let its new document
    // inherit a takeover, or a delayed reply to a previous site's prompt.
    const revoke = () => {
      manual.delete(guest)
      pending.get(guest)?.abort()
      guest.removeListener('destroyed', revoke)
      guest.removeListener('render-process-gone', revoke)
      stopHost()
    }
    const stopHost = onRendererGone(owner, revoke)
    guest.once('destroyed', revoke)
    guest.once('render-process-gone', revoke)
    manual.set(guest, { owner, revoke })
  })
  function source (event: IpcMainEvent) {
    const guest = event.sender
    if (guest.isDestroyed() || guest.getType() !== 'webview' || event.senderFrame !== guest.mainFrame) return
    const host = guest.hostWebContents
    if (!host || host.isDestroyed()) return
    try {
      return { guest, host, origin: automationOrigin(guest.getURL()) }
    } catch { return }
  }
  function blocked (event: IpcMainEvent, type: BrowserDialogBlocked['type']) {
    const site = source(event)
    if (!site || !['alert', 'confirm', 'prompt'].includes(type)) return
    const now = Date.now()
    // An alert must not hide a decision immediately requested by the page.
    const last = notifications.get(site.guest) ?? new Map<BrowserDialogBlocked['type'], number>()
    if (now - (last.get(type) ?? -Infinity) < 1000) return
    last.set(type, now)
    notifications.set(site.guest, last)
    try {
      site.host.send('pageAutomation:dialogBlocked', { webContentsId: site.guest.id, type, origin: site.origin })
    } catch { /* Closed while the guest was being detached. */ }
  }
  ipcMain.on('browserSite:dialogBlocked', blocked)
  async function respond (event: IpcMainEvent, type: BrowserDialogBlocked['type'], message: string, initial = '') {
    const site = source(event)
    if (!site || !['alert', 'confirm', 'prompt'].includes(type) || typeof message !== 'string' || typeof initial !== 'string') return false
    const { host, guest, origin } = site
    const owner = BrowserWindow.fromWebContents(host)
    if (manual.get(guest)?.owner !== host || pending.has(guest) || !owner?.isVisible() || !owner.isFocused() || !guest.isFocused()) {
      blocked(event, type)
      return false
    }
    const controller = new AbortController()
    const abort = () => controller.abort()
    const stillOwned = () => !controller.signal.aborted && manual.get(guest)?.owner === host &&
      guest.hostWebContents === host && source(event)?.origin === origin && owner.isVisible() && owner.isFocused()
    pending.set(guest, controller)
    const stop = watchBrowserConsent(guest, host, abort)
    const timer = setTimeout(abort, 120_000)
    try {
      if (type === 'prompt') {
        const value = await promptUser(host, origin, message, initial, controller.signal)
        return stillOwned() ? value : null
      }
      const result = await whileBrowserActive(controller.signal, () => dialog.showMessageBox(owner, {
        type: type === 'confirm' ? 'question' : 'info',
        message: t('mainDialog.browserSiteMessage', { origin }),
        detail: message.slice(0, 2000),
        buttons: type === 'confirm' ? [t('common.cancel'), t('common.confirm')] : [t('common.close')],
        defaultId: 0, cancelId: 0, signal: controller.signal
      }))
      return type === 'confirm' && result.response === 1 && stillOwned()
    } finally {
      pending.delete(guest)
      clearTimeout(timer)
      stop()
    }
  }
  ipcMain.on('browserSite:dialog', (event, type, message, initial) => {
    const reply = (value: string | boolean | null) => {
      try { event.returnValue = value } catch { /* Guest renderer already exited. */ }
    }
    void respond(event, type, message, initial).then(reply, () => reply(false))
  })
}

// Only for sandboxed, disableDialogs webviews. No application API is exposed.
// A site can ask for a dialog, never set the user's takeover flag or authorize
// one. Missing/failed IPC always has the same effect as dismissing the dialog.
import { contextBridge, ipcRenderer } from 'electron'

if (process.isMainFrame) {
  const lastNotification = new Map<string, number>()
  contextBridge.exposeInMainWorld('__worldbaseSiteDialog', (type: string, text: string, initial = '') => {
    const declined = type === 'prompt' ? null : false
    if (!['alert', 'confirm', 'prompt'].includes(type) || typeof text !== 'string' || typeof initial !== 'string') return declined
    const activation = (navigator as { userActivation?: { isActive?: boolean } }).userActivation
    if (!activation?.isActive) {
      const now = Date.now()
      if (now - (lastNotification.get(type) ?? -Infinity) >= 1000) {
        lastNotification.set(type, now)
        ipcRenderer.send('browserSite:dialogBlocked', type)
      }
      return declined
    }
    try {
      // Only the guest pauses. The main process awaits a cancellable native
      // sheet and remains able to service other guests, including cancellation.
      const answer = ipcRenderer.sendSync('browserSite:dialog', type, text.slice(0, 2000), initial.slice(0, 4096))
      return type === 'prompt' ? (typeof answer === 'string' ? answer : null) : answer === true
    } catch { return declined }
  })
  contextBridge.executeInMainWorld({
    func: () => {
      const site = globalThis as unknown as {
        __worldbaseSiteDialog: (type: string, text: string, initial?: string) => boolean | string | null
        alert: (message?: string) => void
        confirm: (message?: string) => boolean
        prompt: (message?: string, initial?: string) => string | null
      }
      const ask = site.__worldbaseSiteDialog
      site.alert = message => { ask('alert', String(message ?? '')) }
      site.confirm = message => ask('confirm', String(message ?? '')) === true
      site.prompt = (message, initial) => {
        const result = ask('prompt', String(message ?? ''), String(initial ?? ''))
        return typeof result === 'string' ? result : null
      }
    }
  })
}

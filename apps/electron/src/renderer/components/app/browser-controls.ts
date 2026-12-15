import { reactive } from 'vue'
import { normalizeWebUrlInput } from '../../utils/web-app.js'

/** Address-bar input only. Keep the shared automation URL contract unchanged. */
export function browserAddress (raw: string): string | null {
  const text = raw.trim()
  if (!text || /[\u0000-\u001f]/.test(text)) return null
  // URL() treats a hostname followed by a port as a scheme. Bare loopback
  // addresses are commonly local dev servers, other addresses default to HTTPS.
  const local = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(text)
  const hostnameWithPort = /^[\p{L}\d-]+(?:\.[\p{L}\d-]+)+:\d+(?:[/?#]|$)/u.test(text)
  return normalizeWebUrlInput(local ? `http://${text}` : hostnameWithPort ? `https://${text}` : text)
}

const ZOOM_STEPS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300]

export function nextZoomPercent (current: number, direction: -1 | 0 | 1): number {
  if (!direction) return 100
  if (direction < 0) return ZOOM_STEPS.slice().reverse().find(step => step < current) ?? ZOOM_STEPS[0]
  return ZOOM_STEPS.find(step => step > current) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]
}

export function browserLoadErrorCode (error: unknown): string {
  const description = error instanceof Error ? error.message : String(error || '')
  return description.match(/\bERR_[A-Z_0-9]+\b/)?.[0] ?? ''
}

export interface BrowserFindGuest {
  findInPage?: (text: string, options: { forward: boolean; findNext: boolean }) => number
  stopFindInPage?: (action: 'clearSelection') => void
}

interface FindResult {
  requestId: number
  activeMatchOrdinal: number
  matches: number
  finalUpdate: boolean
}

/** Electron delivers incremental counts asynchronously. Only the newest
 * request may update the toolbar, including during IME input or navigation. */
export function createBrowserFinder (guest: () => BrowserFindGuest | null) {
  const state = reactive({ text: '', total: 0, active: 0, pending: false, failed: false })
  let current: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear () {
    clearTimeout(timer)
    if (current != null) {
      try { guest()?.stopFindInPage?.('clearSelection') } catch { /* Page detached. */ }
    }
    current = undefined
    Object.assign(state, { text: '', total: 0, active: 0, pending: false, failed: false })
  }

  function search (forward = true) {
    clearTimeout(timer)
    if (!state.text) return
    try {
      const id = guest()?.findInPage?.(state.text, { forward, findNext: current == null })
      if (typeof id !== 'number') throw new Error('Find unavailable')
      current = id
      state.failed = false
      state.pending = true
    } catch {
      current = undefined
      state.failed = true
      state.pending = false
    }
  }

  function input (text: string) {
    clear()
    if (!text) return
    state.text = text
    state.pending = true
    timer = setTimeout(search, 120)
  }

  function receive (result?: FindResult) {
    if (!result || current == null || result.requestId !== current) return
    if (result.matches >= 0) state.total = result.matches
    if (result.activeMatchOrdinal >= 0) state.active = result.activeMatchOrdinal
    state.pending = !result.finalUpdate
  }

  return { state, input, search, receive, clear }
}

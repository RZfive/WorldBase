import type { WebContents } from 'electron'
import { onRendererGone } from '../../src/main/renderer-lifetime.js'

/** A consent belongs to one host document and one top-level guest document.
 * Cancel before a new guest page starts loading, even if it has the same origin.
 * Embedded frames (ads, video, etc.) can navigate independently. */
export function watchBrowserConsent (guest: WebContents, host: WebContents, abort: () => void): () => void {
  const stopHost = onRendererGone(host, abort)
  const stopGuest = onRendererGone(guest, abort)
  const navigate = (event: Electron.WebContentsDidStartNavigationEventParams) => {
    if (event?.isMainFrame !== false) abort()
  }
  guest.on('did-start-navigation', navigate)
  return () => {
    stopGuest()
    stopHost()
    guest.removeListener('did-start-navigation', navigate)
  }
}

// Native pickers and DevTools commands cannot always be dismissed. Stop
// waiting on cancellation and never apply a late answer to another document.
export async function whileBrowserActive<T> (signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort: () => void
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      start().then(resolve, reject)
    })
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}

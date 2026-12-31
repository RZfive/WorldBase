import type { WorkspaceBrowserHandle } from '../workspace/workspace-store'

interface Page {
  id: string
  lastUsed: number
  handle: WorkspaceBrowserHandle | null
}

// Keep tab metadata elsewhere. Only idle, reloadable guests count as candidates
// for suspension. A form or a page awaiting takeover may exceed the soft cap.
export function createBackgroundPageCache<T extends Page> (
  pages: Map<string, T>,
  limit: number,
  pinned: (page: T) => boolean,
  suspend: (page: T, url: string) => void
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let pending = false
  let disposed = false
  // Repeated actions in another tab shouldn't repeatedly traverse the same
  // protected document. Never cache a decision to discard a guest.
  const protectedUntil = new WeakMap<T, { lastUsed: number; version?: number; guest?: number | null; url: string; until: number }>()

  // Coalesce bursts from opening tabs and finishing a queue. If all candidates
  // are busy, the next transition requests another pass. No idle polling.
  function schedule () {
    if (disposed || pages.size <= limit || timer != null) return
    if (running) {
      pending = true
      return
    }
    timer = setTimeout(trim, 350)
  }

  async function trim () {
    timer = undefined
    running = true
    try {
      const candidates = [...pages.values()].sort((a, b) => a.lastUsed - b.lastUsed)
      for (const page of candidates) {
        if (disposed || pages.size <= limit) break
        const { handle, lastUsed } = page
        if (!handle?.canSuspend || pages.get(page.id) !== page || pinned(page) || handle.isLoading?.()) continue
        const version = handle.getDocumentVersion?.()
        const guest = handle.getWebContentsId?.()
        const url = handle.getURL?.()
        if (!url) continue
        const held = protectedUntil.get(page)
        if (held && held.lastUsed === lastUsed && held.version === version && held.guest === guest &&
            held.url === url && held.until > performance.now()) continue
        // No guest error, timeout or missing answer is permission to unload.
        let safe = false
        try {
          safe = await handle.canSuspend() === true
        } catch { /* Retain the guest when inspection fails. */ }
        if (disposed || pages.size <= limit) break
        if (pages.get(page.id) !== page || page.handle !== handle || page.lastUsed !== lastUsed ||
            pinned(page) || handle.isLoading?.() || handle.getDocumentVersion?.() !== version ||
            handle.getWebContentsId?.() !== guest || handle.getURL?.() !== url) continue
        if (safe) suspend(page, url)
        else protectedUntil.set(page, { lastUsed, version, guest, url, until: performance.now() + 3000 })
      }
    } finally {
      running = false
      if (pending) {
        pending = false
        schedule()
      }
    }
  }

  function dispose () {
    disposed = true
    clearTimeout(timer)
  }

  return { schedule, dispose }
}

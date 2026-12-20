import type { WebContents } from 'electron'

interface RendererLifetime {
  cleanups: Set<() => void>
  detach: () => void
}

const lifetimes = new WeakMap<WebContents, RendererLifetime>()

function watchRenderer (sender: WebContents): RendererLifetime {
  const cleanups = new Set<() => void>()
  const detach = () => {
    lifetimes.delete(sender)
    sender.removeListener('destroyed', dispose)
    sender.removeListener('render-process-gone', dispose)
    sender.removeListener('did-navigate', dispose)
  }
  const dispose = () => {
    detach()
    for (const release of cleanups) {
      try { release() } catch (error) {
        console.warn('[renderer] Failed to release a renderer resource:', error)
      }
    }
    cleanups.clear()
  }
  sender.once('destroyed', dispose)
  sender.once('render-process-gone', dispose)
  // Only committed main-frame navigations, not hash changes or SPA routes.
  sender.once('did-navigate', dispose)
  const lifetime = { cleanups, detach }
  lifetimes.set(sender, lifetime)
  return lifetime
}

/** A WebContents can survive a reload or renderer crash. Subscriptions owned by
 * the old document cannot. Share one set of listeners across concurrent IPCs. */
export function onRendererGone (sender: WebContents, cleanup: () => void): () => void {
  if (sender.isDestroyed()) {
    cleanup()
    return () => {}
  }
  const lifetime = lifetimes.get(sender) ?? watchRenderer(sender)
  lifetime.cleanups.add(cleanup)
  return () => {
    if (lifetime.cleanups.delete(cleanup) && !lifetime.cleanups.size && lifetimes.get(sender) === lifetime) {
      lifetime.detach()
    }
  }
}

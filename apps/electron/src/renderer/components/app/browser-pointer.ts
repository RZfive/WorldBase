export interface GuestPoint { x: number; y: number }
export interface AutomationPointer extends GuestPoint {
  phase: 'move' | 'down' | 'up' | 'click' | 'type' | 'drag'
  width: number
  height: number
}

export function interruptibleDelay (ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

// An unresponsive guest can leave a native event or the hit test pending.
// Let takeover release a held button immediately, even if that IPC never settles.
async function waitForGuest (pending: Promise<void> | void, signal?: AbortSignal): Promise<void> {
  if (!signal || !pending) return pending
  let onAbort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([pending, cancelled])
  } finally {
    signal.removeEventListener('abort', onAbort!)
  }
}

/** Dispatch only to the owning guest. Coordinates are CSS pixels until the
 * final conversion to Electron's zoomed webview client area. */
export async function dispatchGuestPointer (
  guest: { sendInputEvent?: (event: Record<string, unknown>) => Promise<void> | void },
  request: {
    type: 'click' | 'hover' | 'drag'
    start: GuestPoint
    end?: GuestPoint
    durationMs?: number
    zoom: number
    signal?: AbortSignal
    assertCurrent: () => void
    report: (point: GuestPoint, phase: AutomationPointer['phase']) => void
    confirmTarget: () => Promise<void>
  }
): Promise<void> {
  if (!guest.sendInputEvent) throw new Error('Real pointer input is unavailable on this page surface.')
  const { start, end, zoom, signal, assertCurrent, report } = request
  if (request.type === 'drag' && !end) throw new Error('Missing drag destination.')
  const clientPoint = ({ x, y }: GuestPoint) => ({ x: Math.round(x * zoom), y: Math.round(y * zoom) })
  const check = () => {
    signal?.throwIfAborted()
    assertCurrent()
  }
  check()
  const from = clientPoint(start)
  await waitForGuest(guest.sendInputEvent({ type: 'mouseMove', ...from }), signal)
  check()
  report(from, 'move')
  check()
  if (request.type === 'hover') return
  // Hover menus may have covered the target since it was measured.
  await waitForGuest(request.confirmTarget(), signal)
  check()
  let pressed = true
  try {
    await waitForGuest(guest.sendInputEvent({ type: 'mouseDown', ...from, button: 'left', clickCount: 1 }), signal)
    check()
    report(from, 'down')
    check()
    if (end) {
      const duration = Math.max(0, Math.min(request.durationMs ?? 380, 5000))
      const frames = Math.max(2, Math.ceil(duration / 16))
      for (let step = 1; step <= frames; step++) {
        await interruptibleDelay(duration / frames, signal)
        check()
        const fraction = step / frames
        const point = clientPoint({
          x: start.x + (end.x - start.x) * fraction,
          y: start.y + (end.y - start.y) * fraction
        })
        await waitForGuest(guest.sendInputEvent({ type: 'mouseMove', ...point, button: 'left', modifiers: ['leftButtonDown'] }), signal)
        check()
        report(point, 'drag')
        check()
      }
    }
    const to = end ? clientPoint(end) : from
    await waitForGuest(guest.sendInputEvent({ type: 'mouseUp', ...to, button: 'left', clickCount: 1 }), signal)
    pressed = false
    signal?.throwIfAborted()
    report(to, end ? 'up' : 'click')
  } finally {
    // Release outside the viewport on interruption, never on the old button.
    if (pressed) {
      try {
        const release = guest.sendInputEvent({ type: 'mouseUp', x: -1, y: -1, button: 'left', clickCount: 1 })
        void release?.catch(() => {})
      } catch { /* The guest may have gone away. */ }
    }
  }
}

import { shallowRef } from 'vue'

// A click can arrive before a conversation's messages or approval controls
// mount. Keep only the locator, never the request payload or response callback.
export type NotificationFocus =
  | { kind: 'request', panel: 'auth' | 'sudo' | 'ask', id: string, conversationId: string }
  | { kind: 'intervention', goalId: string, id: string }
  | { kind: 'mention' | 'delegation', groupId: string, id: string }

export const sidebarNotificationFocus = shallowRef<NotificationFocus | null>(null)
let expiry: ReturnType<typeof setTimeout> | undefined
let removeGuards: (() => void) | undefined

export function requestNotificationFocus (target?: NotificationFocus): void {
  clearTimeout(expiry)
  removeGuards?.()
  removeGuards = undefined
  sidebarNotificationFocus.value = target || null
  if (!target) return
  const cancel = () => consumeNotificationFocus(target)
  expiry = setTimeout(cancel, 8_000)
  // If the user moves on while a slow view loads, a late request must not
  // scroll or steal focus from their next selection or a new draft.
  if (typeof document !== 'undefined') {
    const doc = document
    const events = ['pointerdown', 'keydown', 'wheel', 'visibilitychange'] as const
    for (const event of events) doc.addEventListener(event, cancel, true)
    removeGuards = () => { for (const event of events) doc.removeEventListener(event, cancel, true) }
  }
}

export function consumeNotificationFocus (target: NotificationFocus): boolean {
  if (sidebarNotificationFocus.value !== target) return false
  requestNotificationFocus()
  return true
}

/** A cold conversation mounts its dock inert until the history read succeeds.
 * Watch that boundary only while the exact matching request remains mounted. */
export function revealNotificationTarget (target: NotificationFocus, element?: HTMLElement, opened?: () => void) {
  let observer: MutationObserver | undefined
  function show () {
    if (!element?.isConnected || sidebarNotificationFocus.value !== target) return
    const pending = element.closest('[inert],[aria-hidden="true"]')
    if (pending && typeof MutationObserver !== 'undefined') {
      observer ??= new MutationObserver(show)
      observer.observe(pending, { attributeFilter: ['inert', 'aria-hidden'] })
      return
    }
    if (markNotificationTarget(element) && consumeNotificationFocus(target)) opened?.()
  }
  show()
  return () => observer?.disconnect()
}

/** Highlight a neutral row. Never activate (or place focus on) a decision button. */
export function markNotificationTarget (element?: HTMLElement | null): boolean {
  if (!element?.isConnected || element.closest('[inert],[aria-hidden="true"]')) return false
  element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
  if (!element.matches('button,a,input,select,textarea,[role="button"]')) {
    if (!element.hasAttribute('tabindex')) {
      element.tabIndex = -1
      element.addEventListener('blur', () => element.removeAttribute('tabindex'), { once: true })
    }
    element.focus({ preventScroll: true })
  }
  const outline = 'inset 0 0 0 2px var(--ui-primary, #5466ef)'
  element.animate?.([{ boxShadow: outline }, { boxShadow: outline, offset: .68 }, { boxShadow: 'none' }], {
    duration: 1500, easing: 'ease-out'
  })
  return true
}

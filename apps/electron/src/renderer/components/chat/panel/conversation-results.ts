import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ConversationResult } from '../layout/conversation-activity'

const storageKey = 'worldbase.unread-conversations.v1'

// Only persist unseen outcomes. Live requests, replies and error text never
// go into localStorage, and a restart cannot revive a dead approval prompt.
export function loadConversationResults (): Map<string, ConversationResult> {
  const results = new Map<string, ConversationResult>()
  try {
    const entries: unknown = JSON.parse(window.localStorage.getItem(storageKey) || '[]')
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!Array.isArray(entry)) continue
        const [id, outcome] = entry
        if (typeof id === 'string' && (outcome === 'completed' || outcome === 'partial' || outcome === 'failed' || outcome === 'stopped')) {
          results.set(id, { outcome, unread: true })
        }
      }
    }
  } catch { /* Storage can be unavailable. Keep live results in memory. */ }
  return results
}

export function saveConversationResults (results: Map<string, ConversationResult>): void {
  try {
    const entries = Array.from(results).filter(([, result]) => result.unread).map(([id, result]) => [id, result.outcome])
    if (entries.length) window.localStorage.setItem(storageKey, JSON.stringify(entries))
    else window.localStorage.removeItem(storageKey)
  } catch { /* Reading a reply must still work when storage is full. */ }
}

export function useConversationWindowFocus (): Ref<boolean> {
  const hasFocus = () => document.visibilityState !== 'hidden' && (document.hasFocus?.() ?? true)
  const focused = ref(hasFocus())
  const syncFocus = () => { focused.value = hasFocus() }
  window.addEventListener('focus', syncFocus)
  window.addEventListener('blur', syncFocus)
  document.addEventListener('visibilitychange', syncFocus)
  onBeforeUnmount(() => {
    window.removeEventListener('focus', syncFocus)
    window.removeEventListener('blur', syncFocus)
    document.removeEventListener('visibilitychange', syncFocus)
  })
  return focused
}

export function useConversationReadState (
  results: Map<string, ConversationResult>,
  currentId: Ref<string | null>,
  canSeeReply: () => boolean
): Ref<boolean> {
  const focused = useConversationWindowFocus()
  watch(() => {
    const id = currentId.value
    return id && focused.value && canSeeReply() && results.get(id)?.unread ? id : null
  }, id => {
    if (!id) return
    const result = results.get(id)!
    if (result.outcome === 'completed') results.delete(id)
    else results.set(id, { ...result, unread: false })
  }, { immediate: true, flush: 'post' })
  return focused
}

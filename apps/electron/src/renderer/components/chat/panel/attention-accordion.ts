import { computed, ref, watch, type Ref } from 'vue'

export type AttentionPanelId = 'auth' | 'sudo' | 'ask' | 'todo'

/** Priority order for auto-expansion. Todo is passive background info and is
 * never auto-expanded; actionable requests surface in this order. */
const AUTO_EXPAND_PRIORITY: AttentionPanelId[] = ['auth', 'sudo', 'ask']

/**
 * One detail at a time for the shared approval, password, question and
 * progress controls. A new actionable request takes priority over progress.
 *
 * `pending` lists mounted controls. Only actionable requests change the
 * signature. A model review must leave an open answer or progress view alone.
 */
export function createAttentionAccordion (
  pending: () => AttentionPanelId[],
  signature: Ref<string> | (() => string),
  reviewId: () => string | undefined = () => undefined
) {
  /** null = follow the priority default; 'none' = user collapsed everything;
   * otherwise the panel the user picked on the strip. */
  const userPick = ref<AttentionPanelId | 'none' | null>(null)

  watch(signature, () => {
    userPick.value = null
  })
  watch(reviewId, () => {
    // Opening one review is not a request to open the next one.
    if (userPick.value === 'auth') userPick.value = null
  })

  const expandedPanel = computed<AttentionPanelId | null>(() => {
    const ids = pending()
    const pick = userPick.value
    if (pick === 'none') return null
    if (pick && ids.includes(pick)) return pick
    for (const id of AUTO_EXPAND_PRIORITY) {
      if (id === 'auth' && reviewId()) continue
      if (ids.includes(id)) return id
    }
    return null
  })

  function togglePanel (id: AttentionPanelId): void {
    userPick.value = expandedPanel.value === id ? 'none' : id
  }

  return { expandedPanel, togglePanel }
}

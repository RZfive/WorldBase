import { ref, watch } from 'vue'

/** Leave the last message and jump button above the floating dock. Reserve the
 * editor's full toolbar even while it animates, so focus doesn't scroll chat. */
export function useChatDock () {
  const dock = ref<HTMLElement | null>(null)
  watch(dock, (element, _, onCleanup) => {
    const chat = element?.parentElement
    const toolbar = element?.querySelector<HTMLElement>('.input-actions')
    const composer = element?.querySelector<HTMLElement>('.chat-input')
    if (!element || !chat || !toolbar || !composer || typeof ResizeObserver === 'undefined') return

    let lastInset = 0
    let lastLimit = 0
    const observer = new ResizeObserver(() => {
      const reserve = 44 - toolbar.getBoundingClientRect().height
      const inset = Math.round(element.getBoundingClientRect().height + reserve)
      if (inset !== lastInset) {
        chat.style.setProperty('--chat-input-card-inset', inset + 'px')
        lastInset = inset
      }
      // Keep room for the header, the controls and the gap above the editor.
      const limit = Math.max(120, Math.floor(chat.clientHeight - composer.getBoundingClientRect().height - reserve - 112))
      if (limit !== lastLimit) {
        element.style.setProperty('--chat-detail-limit', limit + 'px')
        lastLimit = limit
      }
    })
    observer.observe(element)
    observer.observe(chat)
    observer.observe(composer)
    onCleanup(() => {
      observer.disconnect()
      chat.style.removeProperty('--chat-input-card-inset')
    })
  }, { flush: 'post' })
  return dock
}

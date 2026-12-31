import { ref, watch } from 'vue'

const singleLineHeight = 44
const toolbarHeight = 44
const bottomPadding = 12

/** The transcript reserves only the single-line editor and toolbar. Every
 * other row floats over it and adds space for manual scrolling only. */
export function useChatDock () {
  const dock = ref<HTMLElement | null>(null)
  watch(dock, (element, _, onCleanup) => {
    const chat = element?.parentElement
    const composer = element?.querySelector<HTMLElement>('.chat-input')
    const toolbar = composer?.querySelector<HTMLElement>('.input-actions')
    const editor = composer?.querySelector<HTMLElement>('.textarea-shell')
    if (!element || !chat || !composer || !toolbar || !editor || typeof ResizeObserver === 'undefined') return

    let lastOverlap = 0
    let lastLimit = 0
    const observer = new ResizeObserver(() => {
      const animatedHeight = toolbar.getBoundingClientRect().height + editor.getBoundingClientRect().height
      const rows = Math.round(element.getBoundingClientRect().height - animatedHeight) - bottomPadding
      // Use ChatInput's measured target once per wrap, never the intermediate frames.
      const target = parseFloat(composer.style.getPropertyValue('--composer-textarea-height')) || singleLineHeight
      const overlap = Math.max(0, rows + target - singleLineHeight)
      // The control row is included in the dock. Leave the header clear.
      const limit = Math.max(120, chat.clientHeight - toolbarHeight - singleLineHeight - bottomPadding - overlap - 64)
      if (overlap !== lastOverlap) {
        chat.style.setProperty('--chat-dock-overlap', overlap + 'px')
        lastOverlap = overlap
      }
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
      chat.style.removeProperty('--chat-dock-overlap')
      element.style.removeProperty('--chat-detail-limit')
    })
  }, { flush: 'post' })
  return dock
}

import { ref, watch } from 'vue'

const singleLineHeight = 44
const toolbarHeight = 44

/** Reserve a single line and the open toolbar. Extra lines float over the
 * transcript without changing its observed viewport during the animation. */
export function useChatDock () {
  const dock = ref<HTMLElement | null>(null)
  watch(dock, (element, _, onCleanup) => {
    const chat = element?.parentElement
    const composer = element?.querySelector<HTMLElement>('.chat-input')
    const toolbar = composer?.querySelector<HTMLElement>('.input-actions')
    const editor = composer?.querySelector<HTMLElement>('.textarea-shell')
    if (!element || !chat || !composer || !toolbar || !editor || typeof ResizeObserver === 'undefined') return

    let lastInset = 0
    let lastOverlap = 0
    let lastLimit = 0
    const observer = new ResizeObserver(() => {
      const animatedHeight = toolbar.getBoundingClientRect().height + editor.getBoundingClientRect().height
      const reserve = toolbarHeight + singleLineHeight - animatedHeight
      const inset = Math.round(element.getBoundingClientRect().height + reserve)
      // Use ChatInput's measured target once per wrap, never the intermediate frames.
      const target = parseFloat(composer.style.getPropertyValue('--composer-textarea-height')) || singleLineHeight
      const overlap = Math.max(0, target - singleLineHeight)
      // Keep room for the header, the controls and the gap above the editor.
      const composerHeight = composer.getBoundingClientRect().height + reserve + overlap
      const limit = Math.max(120, Math.floor(chat.clientHeight - composerHeight - 112))
      if (inset !== lastInset) {
        chat.style.setProperty('--chat-input-card-inset', inset + 'px')
        lastInset = inset
      }
      if (overlap !== lastOverlap) {
        chat.style.setProperty('--chat-draft-overlap', overlap + 'px')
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
      chat.style.removeProperty('--chat-input-card-inset')
      chat.style.removeProperty('--chat-draft-overlap')
    })
  }, { flush: 'post' })
  return dock
}

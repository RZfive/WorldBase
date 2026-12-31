import { inject, type InjectionKey } from 'vue'

/** The nearest conversation or canvas owns the browser tab, including for teleported replies. */
export const openChatLinkKey: InjectionKey<(url: string) => void> = Symbol('openChatLink')

export function useChatLinkHandler () {
  const open = inject(openChatLinkKey, null)
  return (event: MouseEvent) => {
    if (!(event.target instanceof Element) || (event.type === 'auxclick' && event.button !== 1)) return
    const link = event.target.closest('.markdown-body a[href], a[data-chat-external]')
    const href = link?.getAttribute('href')?.trim()
    if (!href || href.startsWith('#')) return
    // Never navigate the app window to an unhandled local path or scheme.
    event.preventDefault()
    if (!/^https?:\/\//i.test(href)) return
    const url = URL.parse(href)
    if (url) open?.(url.href)
  }
}

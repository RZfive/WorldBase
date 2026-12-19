import { onBeforeUnmount, type ObjectDirective } from 'vue'
import type { MaterialResponse } from '../contracts/material-collection'

// Only assign local, decoded thumbnails to the renderer. Scrolling a result
// set into view must not start dozens of downloads at once.
export function useMaterialPreviews (
  send: (request: { type: 'thumbnail'; url: string }, signal: AbortSignal) => Promise<MaterialResponse>,
) {
  type Preview = { element: HTMLImageElement; url: string; controller: AbortController }
  const pending: Preview[] = []
  const targets = new Map<HTMLImageElement, Preview>()
  let inFlight = 0
  const observer = new IntersectionObserver(list => {
    for (const entry of list) {
      if (!entry.isIntersecting) continue
      const target = targets.get(entry.target as HTMLImageElement)
      if (!target) continue
      observer.unobserve(target.element)
      pending.push(target)
    }
    load()
  }, { rootMargin: '160px' })

  function load () {
    while (inFlight < 4 && pending.length) {
      const { element, url, controller } = pending.shift()!
      const signal = controller.signal
      if (signal.aborted) continue
      inFlight++
      void send({ type: 'thumbnail', url }, signal).then(result => {
        if (signal.aborted || result.type !== 'file' || !result.mime.startsWith('image/')) return
        element.src = URL.createObjectURL(new Blob([new Uint8Array(result.bytes)], { type: result.mime }))
        element.classList.add('loaded')
      }).finally(() => { inFlight--; load() })
    }
  }

  function forget (element: HTMLImageElement) {
    observer.unobserve(element)
    targets.get(element)?.controller.abort()
    targets.delete(element)
    if (element.src.startsWith('blob:')) URL.revokeObjectURL(element.src)
    element.removeAttribute('src')
    element.classList.remove('loaded')
  }

  function observe (element: HTMLImageElement, url: string) {
    targets.set(element, { element, url, controller: new AbortController() })
    observer.observe(element)
  }

  onBeforeUnmount(() => {
    observer.disconnect()
    for (const element of targets.keys()) forget(element)
  })

  const preview: ObjectDirective<HTMLImageElement, string> = {
    mounted: (element, binding) => observe(element, binding.value),
    updated (element, binding) {
      if (binding.value !== binding.oldValue) {
        forget(element)
        observe(element, binding.value)
      }
    },
    beforeUnmount: forget,
  }
  return preview
}

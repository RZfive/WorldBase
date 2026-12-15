import type { ObjectDirective } from 'vue'

// Only keep thumbnail decoders for shots near the visible part of the rail.
let posters: IntersectionObserver | undefined
export const vPoster: ObjectDirective<HTMLVideoElement, string> = {
  mounted (element, binding) {
    element.dataset.src = binding.value
    posters ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        const video = entry.target as HTMLVideoElement
        if (entry.isIntersecting && video.dataset.src) video.src = video.dataset.src
        else if (video.hasAttribute('src')) {
          video.removeAttribute('src')
          video.load()
        }
      }
    }, { rootMargin: '96px' })
    posters.observe(element)
  },
  updated (element, binding) {
    if (binding.value === binding.oldValue) return
    element.dataset.src = binding.value
    if (element.hasAttribute('src')) element.src = binding.value
  },
  unmounted (element) { posters?.unobserve(element) },
}

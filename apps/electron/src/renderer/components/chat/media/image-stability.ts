import type { Directive } from 'vue'

/**
 * Images inside chat messages (markdown `<img>` rendered via v-html, and the inline
 * image cards) have no intrinsic box until their bytes decode. In the virtual message
 * list a row is measured the moment it mounts, so an unsized image is measured at ~0px
 * and then jumps to its natural height on load — shifting every offset below it and
 * making the list jump while scrolling.
 *
 * We cache each image's natural size by URL and reserve the correct box up-front, so a
 * recycled row mounts at its final height and the list never has to re-measure it.
 */

interface ImageSize {
  width: number
  height: number
  bytes: number
}

const IMAGE_SIZE_CACHE_LIMIT = 600
/** Inline base64 images can be several MiB each; cap the total retained key text. */
const IMAGE_SIZE_CACHE_MAX_KEY_BYTES = 64 * 1024
const imageSizeCache = new Map<string, ImageSize>()
let imageSizeCacheBytes = 0

function fnv1a (value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/** Never use a multi-megabyte data: URL as the map key. */
function cacheKey (url: string): string {
  if (url.length <= 256) return url
  if (url.startsWith('data:')) return `data:${url.length}:${fnv1a(url)}`
  // A retained substring can keep the entire backing string alive in V8.
  return `u:${url.length}:${fnv1a(url)}:${fnv1a(url.slice(-64))}`
}

function evictOldestImageSize (): boolean {
  const oldest = imageSizeCache.keys().next().value
  if (oldest === undefined) return false
  const entry = imageSizeCache.get(oldest)
  imageSizeCache.delete(oldest)
  imageSizeCacheBytes = Math.max(0, imageSizeCacheBytes - (entry?.bytes || 0))
  return true
}

function sourceKey (img: HTMLImageElement): string {
  return img.currentSrc || img.getAttribute('src') || ''
}

function rememberImageSize (url: string, width: number, height: number): void {
  if (!url || !width || !height) return
  const key = cacheKey(url)
  const bytes = key.length * 2 + 32
  if (key.length <= 256 && bytes <= IMAGE_SIZE_CACHE_MAX_KEY_BYTES) {
    const previous = imageSizeCache.get(key)
    if (previous) {
      imageSizeCache.delete(key)
      imageSizeCacheBytes -= previous.bytes
    }
    imageSizeCache.set(key, { width, height, bytes })
    imageSizeCacheBytes += bytes
  }
  while (imageSizeCache.size > IMAGE_SIZE_CACHE_LIMIT || imageSizeCacheBytes > IMAGE_SIZE_CACHE_MAX_KEY_BYTES) {
    if (!evictOldestImageSize()) break
  }
}

/**
 * Reserve layout for a single image.
 *
 * - `reserveWidth: false` (image cards): the element already has a definite width via
 *   CSS, so only an `aspect-ratio` is needed to lock in the height.
 * - `reserveWidth: true` (markdown images): width is `auto`, so an unloaded image has no
 *   definite dimension for `aspect-ratio` to act on. Pin a responsive width too.
 */
function stabilizeImage (img: HTMLImageElement, reserveWidth: boolean): void {
  const url = sourceKey(img)

  const applySize = (width: number, height: number): void => {
    if (!width || !height) return
    img.style.aspectRatio = `${width} / ${height}`
    if (reserveWidth) {
      img.style.width = `min(${width}px, 100%)`
      img.style.height = 'auto'
    }
  }

  // Already decoded (memory/HTTP cache): record and size immediately.
  if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
    rememberImageSize(url, img.naturalWidth, img.naturalHeight)
    applySize(img.naturalWidth, img.naturalHeight)
    return
  }
  const cached = imageSizeCache.get(cacheKey(url))
  if (cached) applySize(cached.width, cached.height)

  if (img.dataset.stableBound === '1') return
  img.dataset.stableBound = '1'
  img.addEventListener(
    'load',
    () => {
      delete img.dataset.stableBound
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        rememberImageSize(sourceKey(img), img.naturalWidth, img.naturalHeight)
        applySize(img.naturalWidth, img.naturalHeight)
      }
    },
    { once: true }
  )
}

function stabilizeAll (root: HTMLElement, reserveWidth: boolean): void {
  if (root.tagName === 'IMG') {
    stabilizeImage(root as HTMLImageElement, reserveWidth)
    return
  }
  root.querySelectorAll('img').forEach(img => stabilizeImage(img, reserveWidth))
}

export function stabilizeMarkdownImages (root: HTMLElement): void {
  stabilizeAll(root, true)
}

/** Multi-image grids have fixed ratios. Skip hashing and measuring their
 * potentially large inline attachments until a card needs its own size. */
export const vStableImage: Directive<HTMLImageElement> = {
  mounted (el, binding) {
    if (binding?.value !== false) stabilizeImage(el, false)
  },
  updated (el, binding, vnode, previous) {
    if (binding.value === false) return
    // Streaming tokens update the row even if its multi-MiB image is unchanged.
    if (binding.oldValue !== false && previous && vnode.props?.src === previous.props?.src) return
    stabilizeImage(el, false)
  }
}

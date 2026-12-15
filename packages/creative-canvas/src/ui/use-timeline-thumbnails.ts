import { shallowReactive, watch } from 'vue'

interface Sample { key: string; src: string; time: number }

/** Sample only the visible strip. Keep two decoders at most, independent of
 * zoom and project size. Export never competes for decoders with this queue. */
export function useTimelineThumbnails (visible: () => Sample[]) {
  const cache = shallowReactive(new Map<string, string>())
  watch(visible, (samples, _, cleanup) => {
    const groups = new Map<string, Sample[]>()
    for (const sample of samples) {
      if (cache.has(sample.key)) continue
      const group = groups.get(sample.src) ?? []
      group.push(sample)
      groups.set(sample.src, group)
    }
    const keep = new Set(samples.map(sample => sample.key))
    for (const key of cache.keys()) {
      if (cache.size <= 100) break
      if (!keep.has(key)) cache.delete(key)
    }
    if (!groups.size) return
    const queue = [...groups.values()]
    const active = new Set<() => void>()
    function run () {
      const group = queue.shift()
      if (!group) return
      const player = document.createElement('video')
      const frame = document.createElement('canvas')
      const ctx = frame.getContext('2d')
      if (!ctx) return
      frame.width = 160
      frame.height = 90
      player.crossOrigin = 'anonymous'
      player.muted = true
      player.preload = 'auto'
      function dispose () {
        clearTimeout(timeout)
        active.delete(dispose)
        player.onloadeddata = player.onseeked = player.onerror = null
        player.removeAttribute('src')
        player.load()
      }
      function finish () { dispose(); run() }
      active.add(dispose)
      const timeout = setTimeout(finish, 12_000)
      player.onerror = finish
      player.onloadeddata = () => { player.currentTime = group[0].time }
      player.onseeked = () => {
        const sample = group.shift()!
        try {
          const scale = Math.max(frame.width / player.videoWidth, frame.height / player.videoHeight)
          const w = player.videoWidth * scale
          const h = player.videoHeight * scale
          ctx.drawImage(player, (frame.width - w) / 2, (frame.height - h) / 2, w, h)
          cache.set(sample.key, frame.toDataURL('image/jpeg', .77))
        } catch { return finish() }
        if (!group.length) finish()
        else player.currentTime = group[0].time
      }
      player.src = group[0].src
    }
    const timer = setTimeout(() => { run(); run() }, 65)
    cleanup(() => {
      clearTimeout(timer)
      active.forEach(dispose => dispose())
    })
  }, { immediate: true })
  return cache
}

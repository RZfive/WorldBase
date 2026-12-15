import { onBeforeUnmount, reactive, watch } from 'vue'

// Probe each source once, including clips which are not currently on the monitor.
// Release decoders immediately so large storyboards don't hold one per shot.
export function useClipDurations (sources: () => string[]) {
  const durations = reactive(new Map<string, number>())
  const pending = new Map<string, () => void>()
  let queue: string[] = []

  function probe (src: string) {
    const video = document.createElement('video')
    const timer = setTimeout(() => finish(0), 15_000)
    function finish (duration?: number) {
      clearTimeout(timer)
      video.onloadedmetadata = video.ondurationchange = video.onseeked = video.onerror = null
      video.removeAttribute('src')
      video.load()
      pending.delete(src)
      if (duration !== undefined) {
        durations.set(src, duration)
        run()
      }
    }
    function readDuration () {
      if (Number.isFinite(video.duration) && video.duration > 0) finish(video.duration)
    }
    pending.set(src, () => finish())
    video.ondurationchange = readDuration
    video.onloadedmetadata = () => {
      // MediaRecorder WebM files can have no duration header. Seek past EOF
      // to get the actual duration instead of using the generation request.
      if (video.duration === Infinity) video.currentTime = 1e9
      else readDuration()
    }
    video.onseeked = readDuration
    video.onerror = () => finish(0)
    video.preload = 'metadata'
    video.src = src
  }

  function run () {
    while (pending.size < 3 && queue.length) probe(queue.shift()!)
  }

  watch(sources, list => {
    const current = new Set(list)
    for (const [src, cancel] of pending) if (!current.has(src)) cancel()
    for (const src of durations.keys()) if (!current.has(src)) durations.delete(src)
    queue = [...current].filter(src => !durations.has(src) && !pending.has(src))
    run()
  }, { immediate: true })

  onBeforeUnmount(() => {
    queue = []
    for (const cancel of pending.values()) cancel()
  })
  return durations
}

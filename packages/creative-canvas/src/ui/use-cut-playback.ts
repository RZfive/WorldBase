import { onBeforeUnmount, onDeactivated, ref } from 'vue'

// A single clock for every layer, including time in gaps and still frames.
export function useCutPlayback (duration: () => number) {
  const position = ref(0)
  const playing = ref(false)
  let frame = 0

  function pause () {
    playing.value = false
    cancelAnimationFrame(frame)
  }
  function seek (time: number) {
    pause()
    position.value = Math.max(0, Math.min(time, duration()))
  }
  function toggle () {
    if (playing.value) return pause()
    if (duration() <= 0) return
    if (position.value >= duration()) position.value = 0
    playing.value = true
    const origin = performance.now() - position.value * 1000
    function tick () {
      if (!playing.value) return
      position.value = Math.min(duration(), (performance.now() - origin) / 1000)
      if (position.value >= duration()) pause()
      else frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
  }

  onDeactivated(pause)
  onBeforeUnmount(pause)
  return { playing, position, pause, seek, toggle }
}

export function formatTime (seconds: number) {
  const tenths = Math.round(seconds * 10)
  return Math.floor(tenths / 600).toString().padStart(2, '0') + ':' + ((tenths % 600) / 10).toFixed(1).padStart(4, '0')
}

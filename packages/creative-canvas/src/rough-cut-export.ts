/** A half-open interval in seconds on the original, unmodified video. */
export interface ExportClip {
  src: string
  start: number
  end: number
  muted: boolean
  title: string
}

interface ExportOptions {
  signal: AbortSignal
  onProgress: (fraction: number) => void
  aspect: '16:9' | '9:16' | '1:1'
  music?: { src: string; volume: number }
}

const SIZES = { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [720, 720] } as const
const FRAME_MS = 1000 / 30
const TIMEOUT_MS = 15_000

/** Bound calls that can hang, including play() when playback is blocked. */
function waitFor (task: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const fail = (error: unknown) => { cleanup(); reject(error) }
    const abort = () => fail(signal.reason)
    const timer = setTimeout(() => fail(new Error('Timed out preparing the video export.')), TIMEOUT_MS)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    task.then(() => { cleanup(); resolve() }, fail)
  })
}

async function prepare (media: HTMLMediaElement, src: string, start: number, signal: AbortSignal) {
  media.src = src
  await waitFor(new Promise<void>(resolve => { media.oncanplay = () => resolve() }), signal)
  if (!start) return
  // MediaRecorder WebM can report Infinity until playback reaches EOF. Seeking
  // directly to the in point also works for files without a duration header.
  if (start >= media.duration) throw new Error('The in point is past the end of the video.')
  media.currentTime = start
  await waitFor(new Promise<void>(resolve => { media.onseeked = () => resolve() }), signal)
  if (media.ended || Math.abs(media.currentTime - start) > .1) throw new Error('Could not seek to the video in point.')
}

function recordClip (
  video: HTMLVideoElement, clip: ExportClip, context: CanvasRenderingContext2D,
  signal: AbortSignal, progress: (seconds: number) => void,
) {
  const { width, height } = context.canvas
  if (!video.videoWidth || !video.videoHeight) throw new Error(`Missing video frames: ${clip.title}`)
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight)
  const w = video.videoWidth * scale
  const h = video.videoHeight * scale
  return new Promise<void>((resolve, reject) => {
    let lastTime = video.currentTime
    let lastAdvance = performance.now()
    let timer: ReturnType<typeof setTimeout>
    const cleanup = () => {
      clearTimeout(timer)
      video.pause()
      signal.removeEventListener('abort', abort)
    }
    const abort = () => { cleanup(); reject(signal.reason) }
    const draw = () => {
      try {
        signal.throwIfAborted()
        const time = video.currentTime
        if (video.ended || time >= clip.end) {
          cleanup()
          return resolve()
        }
        if (time > lastTime) {
          lastAdvance = performance.now()
          lastTime = time
        }
        if (performance.now() - lastAdvance > TIMEOUT_MS) throw new Error(`Video playback stalled: ${clip.title}`)
        context.fillRect(0, 0, width, height)
        context.drawImage(video, (width - w) / 2, (height - h) / 2, w, h)
        progress(Math.max(0, time - clip.start))
        if (!signal.aborted) timer = setTimeout(draw, Math.min(FRAME_MS, (clip.end - time) * 1000))
      } catch (error) {
        cleanup()
        reject(error)
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    draw()
  })
}

/** Render at playback speed. Two alternating decoders keep memory bounded and
 * allow the next clip to seek while the current clip is being recorded. */
export async function exportRoughCut (clips: ExportClip[], options: ExportOptions): Promise<Blob> {
  options.signal.throwIfAborted()
  if (!clips.length) throw new Error('No clips to export.')
  for (const clip of clips) {
    if (!clip.src || !Number.isFinite(clip.start) || !Number.isFinite(clip.end) || clip.start < 0 || clip.end <= clip.start) {
      throw new Error(`Invalid clip: ${clip.title}`)
    }
  }
  const duration = clips.reduce((total, clip) => total + clip.end - clip.start, 0)
  const { music, onProgress } = options
  const withAudio = Boolean(music) || clips.some(clip => !clip.muted)
  const mimeType = typeof MediaRecorder !== 'undefined' && [
    withAudio ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8', 'video/webm',
  ].find(type => MediaRecorder.isTypeSupported(type))
  if (!mimeType) throw new Error('WebM recording is unavailable.')
  const canvas = document.createElement('canvas')
  const [width, height] = SIZES[options.aspect]
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { alpha: false })
  if (!context || !canvas.captureStream) throw new Error('Canvas recording is unavailable.')

  const controller = new AbortController()
  const signal = AbortSignal.any([options.signal, controller.signal])
  const stream = canvas.captureStream(30)
  canvas.addEventListener('contextlost', () => controller.abort(new Error('Lost the video canvas.')), { signal })
  const elements: HTMLMediaElement[] = []
  let recorder: MediaRecorder | undefined
  let audio: AudioContext | undefined
  try {
    audio = withAudio ? new AudioContext() : undefined
    const mix = audio?.createMediaStreamDestination()
    if (audio && mix) {
      stream.addTrack(mix.stream.getAudioTracks()[0]!)
      await waitFor(audio.resume(), signal)
    }
    function createPlayer<T extends HTMLMediaElement> (element: T, volume: number) {
      elements.push(element)
      element.crossOrigin = 'anonymous'
      element.preload = 'auto'
      element.onerror = () => controller.abort(new Error(`Cannot decode media: ${element.title}`))
      if (audio && mix) {
        // Route only to the recording track, never to the device speakers.
        const gain = audio.createGain()
        gain.gain.value = volume
        audio.createMediaElementSource(element).connect(gain).connect(mix)
      } else element.muted = true
      return element
    }
    const musicPlayer = music && createPlayer(document.createElement('audio'), Math.min(1, Math.max(0, music.volume)))
    if (musicPlayer && music) {
      musicPlayer.title = 'Background music'
      musicPlayer.loop = true
      await prepare(musicPlayer, music.src, 0, signal)
    }
    const players = clips.slice(0, 2).map(() => createPlayer(document.createElement('video'), 1))
    const preload = async (index: number) => {
      const player = players[index % 2]!
      const clip = clips[index]!
      player.title = clip.title
      player.muted = clip.muted
      await prepare(player, clip.src, clip.start, signal)
    }
    await preload(0)
    const chunks: Blob[] = []
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4_000_000 })
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
    recorder.onerror = () => controller.abort(new Error('WebM recording failed.'))
    const stopped = new Promise<void>(resolve => { recorder!.onstop = () => resolve() })

    let elapsed = 0
    for (let index = 0; index < clips.length; index++) {
      signal.throwIfAborted()
      const clip = clips[index]!
      const video = players[index % 2]!
      let ready = index + 1 === clips.length
      const next = ready ? undefined : preload(index + 1).then(
        () => { ready = true },
        error => controller.abort(error),
      )
      await waitFor(Promise.all([video.play(), musicPlayer?.paused && musicPlayer.play()]), signal)
      if (index === 0) recorder.start(1000)
      else if (recorder.state === 'paused') recorder.resume()
      await recordClip(video, clip, context, signal, offset => onProgress((elapsed + offset) / duration))
      elapsed += clip.end - clip.start
      if (!ready) {
        recorder.pause()
        musicPlayer?.pause()
        await next
      }
    }
    recorder.stop()
    await waitFor(stopped, signal)
    const result = new Blob(chunks, { type: recorder.mimeType || mimeType })
    if (result.size < 128) throw new Error('No video was recorded.')
    onProgress(1)
    return result
  } finally {
    controller.abort()
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    stream.getTracks().forEach(track => track.stop())
    for (const player of elements) {
      player.oncanplay = player.onseeked = player.onerror = null
      player.pause()
      player.removeAttribute('src')
      player.load()
    }
    await audio?.close()
  }
}

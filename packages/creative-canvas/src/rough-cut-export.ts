/** A half-open interval in seconds on the original media. */
export interface ExportClip {
  src: string
  /** Timeline seconds. Omit to append after the preceding clips. */
  offset?: number
  track?: number
  audioOnly?: boolean
  volume?: number
  scale?: number
  x?: number
  y?: number
  opacity?: number
  still?: boolean
  assetId?: string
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
  loadStill?: (clip: ExportClip) => Promise<string>
}

const SIZES = { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [720, 720] } as const
const FRAME_MS = 1000 / 30
const TIMEOUT_MS = 15_000

/** Bound calls that can hang, including play() when playback is blocked. */
function waitFor<T> (task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const fail = (error: unknown) => { cleanup(); reject(error) }
    const abort = () => fail(signal.reason)
    const timer = setTimeout(() => fail(new Error('Timed out preparing the video export.')), TIMEOUT_MS)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    task.then(value => { cleanup(); resolve(value) }, fail)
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

interface Cue {
  clip: ExportClip
  offset: number
  until: number
}

interface Decoder {
  image?: HTMLImageElement
  player?: HTMLMediaElement
  gain?: GainNode
}

interface Track {
  cues: Cue[]
  index: number
  decoders: Decoder[]
  loading?: Promise<void>
  active?: { cue: Cue; decoder: Decoder }
}

function unit (value: number | undefined, fallback = 1) {
  return value !== undefined && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback
}

function audible (clip: ExportClip) {
  return !clip.still && !clip.muted && unit(clip.volume) > 0
}

function schedule (clips: ExportClip[]) {
  let duration = 0
  const boundaries = new Set([0])
  const lanes = new Map<string, Cue[]>()
  for (const clip of clips) {
    const offset = clip.offset ?? duration
    const track = clip.track ?? 0
    const until = offset + (clip.end - clip.start)
    if (!clip.src || !Number.isFinite(clip.start) || !Number.isFinite(clip.end) || clip.start < 0 ||
        !Number.isFinite(offset) || offset < 0 || !Number.isFinite(until) || until <= offset ||
        !Number.isInteger(track) || track < 0 || (clip.audioOnly && clip.still)) {
      throw new Error(`Invalid clip: ${clip.title}`)
    }
    // Disabled tracks still occupy time, but need no decoder.
    duration = Math.max(duration, until)
    if ((clip.audioOnly || unit(clip.opacity) === 0) && !audible(clip)) continue
    const key = (clip.audioOnly ? 'audio:' : 'video:') + track
    const cues = lanes.get(key) ?? []
    cues.push({ clip, offset, until })
    lanes.set(key, cues)
    boundaries.add(offset)
    boundaries.add(until)
  }
  boundaries.add(duration)
  const tracks: Track[] = [...lanes.values()].map(cues => ({
    cues: cues.sort((a, b) => a.offset - b.offset), index: 0, decoders: [{}, {}],
  }))
  tracks.sort((a, b) => (a.cues[0]!.clip.track ?? 0) - (b.cues[0]!.clip.track ?? 0))
  return { tracks, boundaries: [...boundaries].sort((a, b) => a - b), duration }
}

function drawLayer (context: CanvasRenderingContext2D, clip: ExportClip, decoder: Decoder) {
  if (clip.audioOnly) return
  const source = clip.still ? decoder.image : decoder.player
  if (!source || !(source instanceof HTMLImageElement || source instanceof HTMLVideoElement)) return
  const w = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth
  const h = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight
  if (!w || !h) throw new Error(`Missing frames: ${clip.title}`)
  const { width, height } = context.canvas
  const scale = clip.scale !== undefined && Number.isFinite(clip.scale) ? Math.min(3, Math.max(.1, clip.scale)) : 1
  const factor = Math.min(width / w, height / h) * scale
  const left = (1 - scale) * width * unit(clip.x, .5) + (width * scale - w * factor) / 2
  const top = (1 - scale) * height * unit(clip.y, .5) + (height * scale - h * factor) / 2
  context.globalAlpha = unit(clip.opacity)
  context.drawImage(source, left, top, w * factor, h * factor)
}

/** Draw continuously, including black gaps. All layers share one playback clock. */
function recordInterval (
  context: CanvasRenderingContext2D, tracks: Track[], origin: number, until: number,
  signal: AbortSignal, progress: (seconds: number) => void,
) {
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => { cleanup(); reject(signal.reason) }
    const draw = () => {
      try {
        signal.throwIfAborted()
        const time = (performance.now() - origin) / 1000
        if (time >= until) {
          cleanup()
          return resolve()
        }
        context.globalAlpha = 1
        context.fillRect(0, 0, context.canvas.width, context.canvas.height)
        for (const { active } of tracks) {
          if (active) drawLayer(context, active.cue.clip, active.decoder)
        }
        progress(time)
        if (!signal.aborted) timer = setTimeout(draw, Math.min(FRAME_MS, (until - time) * 1000))
      } catch (error) {
        cleanup()
        reject(error)
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    draw()
  })
}

export async function exportRoughCut (clips: ExportClip[], options: ExportOptions): Promise<Blob> {
  options.signal.throwIfAborted()
  if (!clips.length) throw new Error('No clips to export.')
  const { tracks, boundaries, duration } = schedule(clips)
  const { music, onProgress } = options
  const withAudio = Boolean(music) || clips.some(audible)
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
    function createPlayer (decoder: Decoder, audioOnly: boolean) {
      const element = document.createElement(audioOnly ? 'audio' : 'video')
      elements.push(element)
      element.crossOrigin = 'anonymous'
      element.preload = 'auto'
      element.onerror = () => controller.abort(new Error(`Cannot decode media: ${element.title}`))
      if (audio && mix) {
        // A gain per player keeps simultaneous placements independent.
        decoder.gain = audio.createGain()
        audio.createMediaElementSource(element).connect(decoder.gain).connect(mix)
      } else element.muted = true
      decoder.player = element
      return element
    }
    const backing: Decoder = {}
    if (music) {
      const player = createPlayer(backing, true)
      player.title = 'Background music'
      player.loop = true
      if (backing.gain) backing.gain.gain.value = unit(music.volume)
      await prepare(player, music.src, 0, signal)
    }
    async function load (decoder: Decoder, clip: ExportClip) {
      if (clip.still) {
        const image = decoder.image ??= new Image()
        image.crossOrigin = 'anonymous'
        image.src = options.loadStill ? await waitFor(options.loadStill(clip), signal) : clip.src
        await waitFor(image.decode(), signal)
      } else {
        const player = decoder.player ?? createPlayer(decoder, !!clip.audioOnly)
        player.title = clip.title
        if (decoder.gain) decoder.gain.gain.value = clip.muted ? 0 : unit(clip.volume)
        await prepare(player, clip.src, clip.start, signal)
      }
    }
    // Each track keeps only its active and next decoder, even for long edits.
    function preload (track: Track) {
      const next = track.cues[track.index]
      if (!next) return
      track.loading = load(track.decoders[track.index % 2]!, next.clip).then(
        () => { track.loading = undefined },
        error => controller.abort(error),
      )
    }
    for (const track of tracks) preload(track)
    const chunks: Blob[] = []
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4_000_000 })
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
    recorder.onerror = () => controller.abort(new Error('WebM recording failed.'))
    const stopped = new Promise<void>(resolve => { recorder!.onstop = () => resolve() })

    let origin = 0
    for (let index = 0; index < boundaries.length - 1; index++) {
      signal.throwIfAborted()
      const from = boundaries[index]!
      const until = boundaries[index + 1]!
      for (const track of tracks) {
        // The same cut can be expressed as 0.3 or as 0.1 + 0.2.
        if (track.active && track.active.cue.until <= from + 1e-7) {
          track.active.decoder.player?.pause()
          track.active = undefined
        }
      }
      const entering = tracks.filter(track => track.cues[track.index]?.offset === from)
      const loading = entering.flatMap(track => track.loading ?? [])
      // Pause every source together if a slow seek crosses a cut. Other tracks
      // (including looping music) must not advance during buffering.
      if (loading.length) {
        if (recorder.state === 'recording') recorder.pause()
        for (const player of elements) player.pause()
        await waitFor(Promise.all(loading), signal)
      }
      for (const track of entering) {
        track.active = { cue: track.cues[track.index]!, decoder: track.decoders[track.index % 2]! }
        track.index++
        preload(track)
      }
      const players = tracks.flatMap(({ active }) =>
        active && !active.cue.clip.still && active.decoder.player ? [active.decoder.player] : [])
      if (backing.player) players.push(backing.player)
      await waitFor(Promise.all(players.filter(player => player.paused && !player.ended).map(player => player.play())), signal)
      if (recorder.state !== 'recording') {
        origin = performance.now() - from * 1000
        if (!index) recorder.start(1000)
        else recorder.resume()
      }
      await recordInterval(context, tracks, origin, until, signal, time => onProgress(time / duration))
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
    for (const track of tracks) for (const decoder of track.decoders) decoder.image?.removeAttribute('src')
    for (const player of elements) {
      player.oncanplay = player.onseeked = player.onerror = null
      player.pause()
      player.removeAttribute('src')
      player.load()
    }
    await audio?.close()
  }
}

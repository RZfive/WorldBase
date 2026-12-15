import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

if (!process.versions.electron) {
  const { test } = await import('node:test')
  test('Electron exports sequential and layered edits with mixed audio and releases media streams', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'canvas-video-export-'))
    try {
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const { stdout } = await promisify(execFile)(createRequire(import.meta.url)('electron'),
        [fileURLToPath(import.meta.url), profile], { env, timeout: 45_000 })
      assert.match(stdout, /Rough cut OK/)
    } finally {
      await rm(profile, { recursive: true, force: true })
    }
  })
} else {
  const { app, BrowserWindow, protocol } = await import('electron')
  app.setPath('userData', process.argv[2])
  protocol.registerSchemesAsPrivileged(['creative-video', 'creative-audio'].map(scheme => ({
    scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  })))
  app.whenReady().then(() => runTest({ app, BrowserWindow, protocol }))
}

async function runTest ({ app, BrowserWindow, protocol }) {
  try {
    let sample
    for (const scheme of ['creative-video', 'creative-audio']) {
      protocol.handle(scheme, () => new Response(sample, { headers: {
        'Content-Type': 'video/webm', 'Content-Length': String(sample.length), 'Access-Control-Allow-Origin': '*',
      } }))
    }
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
    await win.loadURL('data:text/html,<html></html>')
    const evaluate = source => win.webContents.executeJavaScript(source, true)
    sample = Buffer.from(await evaluate(`(${recordSample})()`))
    const { stripTypeScriptTypes } = await import('node:module')
    const source = await readFile(new URL('../../../packages/creative-canvas/src/rough-cut-export.ts', import.meta.url), 'utf8')
    const url = 'data:text/javascript,' + encodeURIComponent(stripTypeScriptTypes(source))
    const result = await evaluate(`(${runExport})(${JSON.stringify(url)})`)
    console.log(result)
    assert.deepEqual(result.size, [720, 1280])
    assert.ok(result.duration > 1 && result.duration < 1.65)
    assert.deepEqual(result.colors, ['red', 'blue', 'red'])
    assert.ok(result.loud > .2 && result.quiet > .015 && result.quiet < .15)
    assert.equal(result.progress, true)
    assert.equal(result.abort, 'AbortError')
    assert.match(result.broken, /Cannot decode media: Missing/)
    assert.deepEqual(result.silentSize, [720, 720])
    assert.deepEqual(result.zoomPixels, ['blue', 'lime'], 'zooming 2× towards the bottom right crops the selected quadrant')
    assert.equal(result.tracksStopped, true)
    const { layers, tones, duration } = result.multi
    assert.deepEqual(layers, ['blue', 'red', 'cyan', 'blue', 'black', 'red', 'black'])
    assert.ok(duration > 1.5 && duration < 1.9, 'the audio tail determines the final duration')
    assert.ok(tones.original > .1 && tones.original < .35, 'video sound is mixed once, the repeated layer is muted')
    assert.ok(tones.voice > .05 && tones.voice < .17, 'the trimmed audio track plays at quarter volume')
    assert.ok(tones.score > .16 && tones.score < .4, 'a second audio track plays concurrently')
    assert.ok(tones.gap > .16 && tones.ended < .01, 'music continues across a black gap after the voice stops')
    assert.ok(tones.tail > .16, 'audio continues after the final image')
    console.log('Rough cut OK')
    app.quit()
  } catch (error) {
    console.error(error)
    app.exit(1)
  }
}

async function recordSample () {
  const canvas = document.createElement('canvas')
  canvas.width = 160
  canvas.height = 90
  const ctx = canvas.getContext('2d')
  const audio = new AudioContext()
  const source = audio.createOscillator()
  const dest = audio.createMediaStreamDestination()
  const gain = audio.createGain()
  gain.gain.value = .5
  source.connect(gain).connect(dest)
  source.start()
  const stream = canvas.captureStream(30)
  stream.addTrack(dest.stream.getAudioTracks()[0])
  const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8,opus' })
  const result = new Promise(resolve => { recorder.ondataavailable = event => resolve(event.data) })
  recorder.start()
  const start = performance.now()
  while (performance.now() - start < 1600) {
    ctx.fillStyle = performance.now() - start < 750 ? 'red' : 'blue'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  recorder.stop()
  const blob = await result
  stream.getTracks().forEach(track => track.stop())
  await audio.close()
  window.sample = URL.createObjectURL(blob)
  return [...new Uint8Array(await blob.arrayBuffer())]
}

async function runExport (url) {
  const { exportRoughCut } = await import(url)
  const streams = []
  const capture = HTMLCanvasElement.prototype.captureStream
  HTMLCanvasElement.prototype.captureStream = function (...args) {
    const stream = capture.apply(this, args)
    streams.push(stream)
    return stream
  }
  const clip = { src: 'creative-video://asset/test', start: .1, end: .5, muted: false, title: 'Test' }
  const clips = [clip, { ...clip, src: window.sample, start: .95, end: 1.35, muted: true }, clip]
  const progress = []
  const options = {
    signal: new AbortController().signal, onProgress: value => progress.push(value),
    aspect: '9:16', music: { src: 'creative-audio://asset/test', volume: .1 },
  }
  const output = await exportRoughCut(clips, options)
  // Distinguishable tones let the decoded mix prove that multiple independent
  // tracks were audible at the same time, rather than just the loudest source.
  function tone (frequency, leadIn = 0) {
    const rate = 24000
    const count = rate * 2
    const wav = new DataView(new ArrayBuffer(44 + count * 2))
    const word = (offset, value) => wav.setUint16(offset, value, true)
    const dword = (offset, value) => wav.setUint32(offset, value, true)
    const text = (offset, value) => new Uint8Array(wav.buffer).set(new TextEncoder().encode(value), offset)
    text(0, 'RIFF')
    dword(4, wav.byteLength - 8)
    text(8, 'WAVEfmt ')
    dword(16, 16)
    word(20, 1)
    word(22, 1)
    dword(24, rate)
    dword(28, rate * 2)
    word(32, 2)
    word(34, 16)
    text(36, 'data')
    dword(40, count * 2)
    for (let i = rate * leadIn; i < count; i++) {
      wav.setInt16(44 + i * 2, Math.sin(2 * Math.PI * frequency * i / rate) * 16384, true)
    }
    return URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))
  }
  const still = document.createElement('canvas')
  still.width = still.height = 100
  const paint = still.getContext('2d')
  paint.fillStyle = 'lime'
  paint.fillRect(0, 0, 100, 100)
  const layered = [
    { ...clip, track: 3, offset: 0, muted: true, opacity: 0, src: 'data:video/webm,hidden' },
    { ...clip, track: 2, offset: .18, still: true, src: still.toDataURL(), scale: .5, x: .2, y: 1, opacity: .5, start: 0, end: .5 },
    { ...clip, track: 1, offset: .18, start: .05, end: .6, scale: .5, x: 1, y: 0, muted: true },
    { ...clip, track: 0, offset: 1.05, start: .1, end: .45, muted: true },
    { ...clip, track: 0, offset: .15, start: .9, end: 1.5, volume: .5 },
    { ...clip, track: 0, offset: .2, audioOnly: true, src: tone(880, .5), start: .6, end: 1.2, volume: .25 },
    { ...clip, track: 1, offset: 0, audioOnly: true, src: tone(660), start: 0, end: 1.65, volume: .6 },
  ]
  const multitrack = await exportRoughCut(layered, { signal: options.signal, aspect: '16:9', onProgress: () => {} })
  const controller = new AbortController()
  const abort = await exportRoughCut(layered, { ...options, signal: controller.signal, onProgress: value => { if (value > .2) controller.abort() } })
    .catch(error => error.name)
  const silentOptions = { signal: options.signal, onProgress: () => {}, aspect: '1:1' }
  const broken = await exportRoughCut([clip, { ...clip, src: 'data:video/webm,invalid', title: 'Missing' }], silentOptions)
    .catch(error => error.message)
  // A 2× crop anchored at (1, 1) maps source x/y 50–100 to output 0–100%.
  paint.fillStyle = 'blue'
  paint.fillRect(50, 50, 30, 30)
  const silent = await exportRoughCut([
    { ...clip, muted: true },
    { ...clip, still: true, src: still.toDataURL(), scale: 2, x: 1, y: 1 },
  ], silentOptions)
  const video = document.createElement('video')
  video.muted = true
  const load = blob => new Promise((resolve, reject) => {
    video.oncanplay = resolve
    video.onerror = () => reject(new Error('Could not decode exported WebM'))
    video.src = URL.createObjectURL(blob)
  })
  await load(silent)
  const silentSize = [video.videoWidth, video.videoHeight]
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  video.currentTime = .6
  await new Promise(resolve => { video.onseeked = resolve })
  ctx.drawImage(video, 0, 0, 100, 100)
  const zoomPixels = [10, 80].map(point => {
    const [, g, b] = ctx.getImageData(point, point, 1, 1).data
    return b > 180 ? 'blue' : g > 180 ? 'lime' : 'other'
  })
  await load(multitrack)
  const layers = []
  for (const [time, points] of [[.38, [[20, 20], [75, 25], [35, 75], [13, 75]]], [.9, [[50, 50]]], [1.2, [[50, 50]]], [1.51, [[50, 50]]]]) {
    video.currentTime = time
    await new Promise(resolve => { video.onseeked = resolve })
    ctx.drawImage(video, 0, 0, 100, 100)
    for (const [x, y] of points) {
      const [r, g, b] = ctx.getImageData(x, y, 1, 1).data
      layers.push(r > 160 ? 'red' : b > 180 ? 'blue' : g > 90 && b > 90 ? 'cyan' : r + g + b < 60 ? 'black' : 'other')
    }
  }
  await load(output)
  const colors = []
  for (const time of [.2, .6, 1]) {
    video.currentTime = time
    await new Promise(resolve => { video.onseeked = resolve })
    ctx.drawImage(video, 0, 0, 100, 100)
    const [r, , b] = ctx.getImageData(50, 50, 1, 1).data
    colors.push(r > 150 ? 'red' : b > 150 ? 'blue' : 'black')
  }
  const audio = new AudioContext()
  const buffer = await audio.decodeAudioData(await output.arrayBuffer())
  const level = t => Math.max(...buffer.getChannelData(0).slice(t * buffer.sampleRate, (t + .1) * buffer.sampleRate))
  const mixed = await audio.decodeAudioData(await multitrack.arrayBuffer())
  function amplitude (time, frequency) {
    const samples = mixed.getChannelData(0).subarray(time * mixed.sampleRate, (time + .1) * mixed.sampleRate)
    let real = 0
    let imaginary = 0
    for (let i = 0; i < samples.length; i++) {
      const phase = 2 * Math.PI * frequency * i / mixed.sampleRate
      real += samples[i] * Math.cos(phase)
      imaginary += samples[i] * Math.sin(phase)
    }
    return Math.hypot(real, imaginary) * 2 / samples.length
  }
  const tones = {
    original: amplitude(.38, 440), voice: amplitude(.38, 880), score: amplitude(.38, 660),
    gap: amplitude(.9, 660), ended: amplitude(.9, 880), tail: amplitude(1.45, 660),
  }
  await audio.close()
  return {
    colors, size: [video.videoWidth, video.videoHeight], duration: buffer.duration, loud: level(.2), quiet: level(.6),
    progress: progress.at(-1) === 1 && progress.every((n, i) => i === 0 || n >= progress[i - 1]),
    abort, broken, silentSize, zoomPixels,
    multi: { layers, tones, duration: mixed.duration },
    tracksStopped: streams.length === 5 && streams.every(stream => stream.getTracks().every(track => track.readyState === 'ended')),
  }
}

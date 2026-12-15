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
  test('Electron exports a trimmed montage with mixed audio and frees its media streams', async () => {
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
    assert.equal(result.tracksStopped, true)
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
  const controller = new AbortController()
  const abort = await exportRoughCut(clips, { ...options, signal: controller.signal, onProgress: () => controller.abort() })
    .catch(error => error.name)
  const silentOptions = { signal: options.signal, onProgress: () => {}, aspect: '1:1' }
  const broken = await exportRoughCut([clip, { ...clip, src: 'data:video/webm,invalid', title: 'Missing' }], silentOptions)
    .catch(error => error.message)
  const silent = await exportRoughCut([{ ...clip, muted: true }], silentOptions)
  const video = document.createElement('video')
  video.muted = true
  const load = blob => new Promise((resolve, reject) => {
    video.oncanplay = resolve
    video.onerror = () => reject(new Error('Could not decode exported WebM'))
    video.src = URL.createObjectURL(blob)
  })
  await load(silent)
  const silentSize = [video.videoWidth, video.videoHeight]
  await load(output)
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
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
  await audio.close()
  return {
    colors, size: [video.videoWidth, video.videoHeight], duration: buffer.duration, loud: level(.2), quiet: level(.6),
    progress: progress.at(-1) === 1 && progress.every((n, i) => i === 0 || n >= progress[i - 1]),
    abort, broken, silentSize,
    tracksStopped: streams.length === 4 && streams.every(stream => stream.getTracks().every(track => track.readyState === 'ended')),
  }
}

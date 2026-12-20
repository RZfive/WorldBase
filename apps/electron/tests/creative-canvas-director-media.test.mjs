import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createServer } from 'vite'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const require = createRequire(import.meta.url)
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))

async function freePort () {
  const reservation = net.createServer()
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
  return port
}

async function cdpPage (port, electron) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (electron.exitCode !== null) throw new Error(`Electron exited before creating a preview page: ${electron.exitCode}`)
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(target => target.type === 'page')
      if (page) return page
    } catch {}
    await pause(50)
  }
  throw new Error('Electron did not create the director preview page.')
}

function connectCdp (page) {
  const websocket = new WebSocket(page.webSocketDebuggerUrl)
  const pending = new Map()
  let sequence = 0
  const open = new Promise((resolve, reject) => {
    websocket.addEventListener('open', resolve, { once: true })
    websocket.addEventListener('error', reject, { once: true })
  })
  websocket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.error) request.reject(new Error(JSON.stringify(message.error)))
    else request.resolve(message.result)
  })
  websocket.addEventListener('close', () => {
    for (const request of pending.values()) request.reject(new Error('Electron disconnected during director video playback.'))
    pending.clear()
  })
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence
    pending.set(id, { resolve, reject })
    websocket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    }
    return result.result.value
  }
  return { open, websocket, call, evaluate }
}

async function checkFloorSnapping (cdp, clickButton) {
  const snapButton = '.director-floor-snap'
  assert.equal(await cdp.evaluate("document.querySelector('.director-floor-snap').getAttribute('aria-pressed')"), 'true')
  const coords = () => cdp.evaluate("Array.from(document.querySelectorAll('.director-axis-field input'), input => input.valueAsNumber)")
  const dragBox = async (heightRatio, modifiers = 0) => {
    const { x, y } = await cdp.evaluate(`(() => {
      const rect = document.querySelector('.director-viewport canvas').getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height * ${heightRatio} }
    })()`)
    const mouse = (type, dx, buttons) => cdp.call('Input.dispatchMouseEvent', {
      type, x: x + dx, y, modifiers, button: 'left', buttons, clickCount: 1,
    })
    await mouse('mousePressed', 0, 1)
    await mouse('mouseMoved', 14, 1)
    await mouse('mouseReleased', 14, 0)
  }
  // The fixture box starts half submerged. A real canvas drag hits its
  // child mesh and must place the root at half the box height.
  await dragBox(.57)
  const moved = await coords()
  assert.equal(moved[1], .7)
  assert.ok(Math.abs(moved[0]) > .01)
  const setAxis = (index, value) => cdp.evaluate(`(() => {
    const input = document.querySelectorAll('.director-axis-field input')[${index}]
    input.value = ${value}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await setAxis(1, 1.5)
  assert.equal((await coords())[1], 1.5)
  await setAxis(1, .73)
  assert.equal((await coords())[1], .7)
  await setAxis(1, -.4)
  assert.equal((await coords())[1], .7)
  await clickButton(snapButton)
  await setAxis(1, -.4)
  assert.equal((await coords())[1], -.4)
  await clickButton(snapButton)
  await setAxis(0, 0)
  await setAxis(2, 0)
  await setAxis(1, 1.5)
  const deselect = () => cdp.evaluate(`(() => {
    const assets = document.querySelector('.director-object-tools select')
    assets.value = ''
    assets.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await deselect()
  await dragBox(.38, 1)
  assert.equal((await coords())[1], 1.5, 'holding Alt keeps the raised box at its current height')
  assert.ok(Math.abs((await coords())[0]) > .01)
  await deselect()
  await dragBox(.38)
  assert.equal((await coords())[1], .7, 'releasing Alt restores floor snapping for elevated objects')

  await clickButton('.director-keyframe-marker')
  await setAxis(1, 2)
  await cdp.evaluate("[...document.querySelectorAll('.director-timeline-controls button')].find(button => button.textContent.trim() === 'Replace keyframe').click()")
  await setAxis(0, -.5)
  assert.equal((await coords())[1], .7)
  await cdp.evaluate(`(() => {
    const scale = document.querySelector('.director-object-panel input[type=range][max="5"]')
    scale.value = 2
    scale.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  assert.equal((await coords())[1], 1.4, 'resizing a grounded object keeps the base on the floor')
}

test('Electron previews and restores AI staging, snaps assets to the floor, then exports and decodes a director WebM', { timeout: 120_000 }, async () => {
  const vite = await createServer({
    root,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0 },
    optimizeDeps: { entries: ['tests/ui/director-media.html'] },
  })
  let electron
  let cdp
  try {
    await vite.listen()
    const port = vite.httpServer.address().port
    const debugPort = await freePort()
    const environment = { ...process.env, WORLDBASE_UI_TEST_URL: `http://127.0.0.1:${port}/tests/ui/director-media.html` }
    delete environment.ELECTRON_RUN_AS_NODE
    electron = spawn(require('electron'), [
      path.join(root, 'tests/ui/electron-harness.cjs'),
      `--remote-debugging-port=${debugPort}`,
    ], { env: environment, stdio: ['ignore', 'ignore', 'pipe'] })
    let diagnostics = ''
    electron.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-8000) })

    const page = await cdpPage(debugPort, electron)
    cdp = connectCdp(page)
    await cdp.open
    await cdp.call('Runtime.enable')

    const waitFor = async (expression, message) => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        if (electron.exitCode !== null) throw new Error(`Electron exited: ${diagnostics}`)
        try {
          if (await cdp.evaluate(expression)) return
        } catch {}
        await pause(50)
      }
      throw new Error(`Timed out ${message}: ${await cdp.evaluate('document.body.innerText.slice(0, 800)')}`)
    }

    await waitFor('Boolean(window.__directorMediaTestReady && document.querySelector(".director-viewport canvas"))', 'mounting the director renderer')
    const clickButton = selector => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`)
    const keyCount = "document.querySelectorAll('.director-keyframe-marker').length"
    await waitFor("Boolean(document.querySelector('.director-dialog .test-composer .director-ai'))", 'moving the shared composer inside the director')
    assert.equal(await cdp.evaluate("document.querySelectorAll('textarea').length"), 1)
    assert.equal(await cdp.evaluate("(window.__composer = document.querySelector('.test-composer textarea')).value"), 'Follow the lead across the street.')
    assert.equal(await cdp.evaluate("document.querySelector('.test-composer > button').textContent"), 'Preview staging')
    await clickButton('.director-ai-ideas button')
    await clickButton('.director-tabs button:nth-child(2)')
    assert.match(await cdp.evaluate("window.__composer.value"), /Track the lead/)
    await clickButton('.director-ai-ideas button')
    await clickButton('.test-composer > button')
    await waitFor("document.querySelector('.director-ai [role=alert]')?.textContent.includes('Invalid scene')", 'rejecting an unusable AI proposal')
    const direction = await cdp.evaluate('JSON.parse(window.__directorMediaTest.directions[0])')
    assert.equal(direction.request, 'Follow the lead across the street.')
    assert.equal(direction.scene.objects[0].id, 'preview_asset')
    assert.equal(await cdp.evaluate(keyCount), 2)
    const proposal = {
      objects: [{ id: 'lead', kind: 'person', position: [0, 0, 0] }],
      pose: direction.scene.pose, duration: 4, lighting: { ambient: .4, key: 1, halo: .9 },
      keyframes: [0, 2, 4].map(time => ({ time, pose: direction.scene.pose, objects: { lead: [time, 0, 0] } })),
    }
    await cdp.evaluate(`window.__directorMediaTest.suggestion = ${JSON.stringify(JSON.stringify(proposal))}`)
    await clickButton('.test-composer > button')
    await waitFor("document.querySelector('.director-ai img')?.naturalWidth === 1280", 'rendering a local AI staging preview')
    const preview = await cdp.evaluate("document.querySelector('.director-ai img').src")
    assert.equal(await cdp.evaluate(keyCount), 2, 'preview leaves the original scene intact')
    await cdp.evaluate(`(() => {
      window.__composer.value = 'Soften the key light'
      window.__composer.dispatchEvent(new Event('input', { bubbles: true }))
      window.__directorMediaTest.suggestion = 'invalid'
    })()`)
    await clickButton('.test-composer > button')
    await waitFor("document.querySelector('.director-ai [role=alert]')?.textContent.includes('Invalid scene')", 'rejecting a failed refinement')
    assert.equal(await cdp.evaluate('JSON.parse(window.__directorMediaTest.directions[2]).scene.objects[0].id'), 'lead')
    assert.equal(await cdp.evaluate("document.querySelector('.director-ai img').src"), preview, 'keep prior staging available')
    assert.equal(await cdp.evaluate("document.querySelector('.test-composer textarea') === window.__composer"), true)
    await clickButton('.director-ai-apply')
    await waitFor(`${keyCount} === 3`, 'applying AI motion keys')
    assert.equal(await cdp.evaluate("document.querySelector('.director-object-tools select').options[1].value"), 'lead')
    assert.equal(await cdp.evaluate("document.querySelector('.director-lighting input').value"), '0.4')
    assert.equal(await cdp.evaluate("document.querySelector('.director-duration input').value"), '4')
    assert.equal(await cdp.evaluate(`window.__directorMediaTest.revokedUrls.includes(${JSON.stringify(preview)})`), true)
    await clickButton('.director-ai-undo')
    await waitFor(`${keyCount} === 2`, 'restoring manual edits')
    assert.equal(await cdp.evaluate("document.querySelector('.director-object-tools select').options[1].value"), 'preview_asset')
    assert.equal(await cdp.evaluate("document.querySelector('.director-lighting input').value"), '1')
    assert.equal(await cdp.evaluate("document.querySelector('.director-duration input').value"), '0.5')
    const turns = await cdp.evaluate('window.__directorMediaTest.turns')
    assert.equal(turns.length, 5)
    assert.equal(turns[0].scope, 'AI director · Opening shot')
    assert.match(turns[0].error, /Invalid scene/)
    assert.equal(turns[1].prompt, 'Follow the lead across the street.')
    assert.match(turns[1].reply, /3 keyframes/)
    assert.equal(turns[2].prompt, 'Soften the key light')
    assert.match(turns[3].reply, /applied/i)
    assert.match(turns[4].reply, /restored/i)
    assert.equal(await cdp.evaluate("window.__directorMediaTest.captureCount"), 0, 'AI staging never submits video exports')
    await checkFloorSnapping(cdp, clickButton)
    await clickButton('.director-tabs button:first-child')
    assert.equal(await cdp.evaluate("MediaRecorder.isTypeSupported('video/webm')"), true, 'Electron must support WebM recording for this regression test')
    await cdp.evaluate("[...document.querySelectorAll('.director-dialog button')].find(button => button.textContent.trim() === 'Export animation video to canvas').click()")
    await waitFor('window.__directorMediaTest.captureCount === 1 && Boolean(document.querySelector(".director-video-preview"))', 'exporting and previewing the director WebM')
    const exported = await cdp.evaluate('JSON.parse(window.__directorMediaTest.capturedState)')
    assert.equal(exported.objects[0].position[1], 1.4)
    assert.deepEqual(exported.keyframes.map(key => key.objects.preview_asset[1]), [2, 1.4], 'unrecorded movement leaves the raised keyframe intact')
    assert.equal(await cdp.evaluate("document.querySelector('.test-composer').getAttribute('aria-expanded')"), 'false')
    await waitFor('(() => { const video = document.querySelector(".director-video-preview"); return video?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth === 1280 && video.videoHeight === 720 })()', 'decoding director video frames in Electron')

    const playback = await cdp.evaluate(`(async () => {
      const video = document.querySelector('.director-video-preview');
      const blob = await (await fetch(video.currentSrc)).blob();
      if (!blob.type.startsWith('video/webm')) throw new Error('Unexpected director Blob MIME type: ' + blob.type);
      if (!video.canPlayType(blob.type)) throw new Error('Electron cannot decode WebM type: ' + blob.type);
      if (!document.querySelector('[role="status"]')?.textContent.includes('ready')) throw new Error('The director did not report a ready-to-play preview.');
      video.muted = true;
      await video.play();
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('The director preview did not advance during playback.')), 5000);
        const onTimeUpdate = () => {
          if (video.currentTime <= 0) return;
          clearTimeout(timeout);
          video.removeEventListener('error', onError);
          resolve();
        };
        const onError = () => {
          clearTimeout(timeout);
          video.removeEventListener('timeupdate', onTimeUpdate);
          reject(new Error('The exported director WebM raised a decoder error.'));
        };
        video.addEventListener('timeupdate', onTimeUpdate);
        video.addEventListener('error', onError);
      });
      video.pause();
      return {
        mime: blob.type,
        size: blob.size,
        width: video.videoWidth,
        height: video.videoHeight,
        duration: video.duration,
        currentTime: video.currentTime,
        previewUrl: video.currentSrc,
      };
    })()`)

    assert.ok(playback.mime.startsWith('video/webm'), 'the preview Blob keeps its recorder MIME type')
    assert.ok(playback.size > 128, 'the recorder emits a complete WebM Blob')
    assert.equal(playback.width, 1280)
    assert.equal(playback.height, 720)
    assert.ok(playback.duration > 0)
    assert.ok(playback.currentTime > 0, 'Electron plays and decodes the exported animation')
    assert.equal(await cdp.evaluate('window.__directorMediaTest.captureTracks.every(track => track.readyState === "ended")'), true, 'the capture stream stops when the recorder finishes')
    assert.equal(await cdp.evaluate('window.__directorMediaTest.captureCount'), 1, 'the existing capture-video event is emitted once')
    await cdp.evaluate("document.querySelector('.director-video-preview').dispatchEvent(new Event('error'))")
    assert.match(await cdp.evaluate("document.querySelector('[role=status]').textContent"), /could not play/i, 'decoder failures receive director preview feedback')
    await clickButton('.director-preview-overlay button')
    assert.equal(await cdp.evaluate("document.querySelector('.test-composer').getAttribute('aria-expanded')"), 'true')

    await cdp.evaluate(`(() => {
      const select = document.querySelector('.director-view-tools select')
      select.value = '9:16'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      document.querySelector('[data-framing="full"]').click()
    })()`)
    await waitFor(`(() => {
      const canvas = document.querySelector('.director-viewport canvas')
      return canvas.height > 100 && Math.abs(canvas.width / canvas.height - 9 / 16) < .01
    })()`, 'switching the rendered viewport to portrait')
    const click = label => cdp.evaluate(`[...document.querySelectorAll('.director-dialog button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`)
    await click('Apply from here')
    await waitFor("document.querySelectorAll('.director-keyframe-marker').length > 2", 'baking the camera move')
    await click('Undo move')
    assert.equal(await cdp.evaluate("document.querySelectorAll('.director-keyframe-marker').length"), 2)
    for (const [index, label] of ['first', 'last'].entries()) {
      await click(`Use view as ${label} frame`)
      await waitFor(`window.__directorMediaTest.assignments.length === ${index + 1}`, 'assigning the current view')
      const assignment = await cdp.evaluate(`(async () => {
        const { image, state, frame } = window.__directorMediaTest.assignments[${index}]
        const bitmap = await createImageBitmap(image)
        const result = [frame, JSON.parse(state).aspect, image.type, bitmap.width, bitmap.height]
        bitmap.close()
        return result
      })()`)
      assert.deepEqual(assignment, [index ? 'end' : 'start', '9:16', 'image/png', 720, 1280])
    }
    await cdp.evaluate("document.querySelector('.director-dialog header button').click()")
    await waitFor('!document.querySelector(".director-dialog") && window.__directorMediaTest.revokedUrls.includes(' + JSON.stringify(playback.previewUrl) + ')', 'disposing the director preview URL')
    assert.equal(await cdp.evaluate("document.querySelector('.test-composer textarea') === window.__composer && window.__composer.value"), 'Canvas draft')
    assert.equal(await cdp.evaluate("Boolean(document.querySelector('.director-ai'))"), false)

    console.log(`Director WebM decoded in Electron: ${playback.mime}, ${playback.width}x${playback.height}, ${playback.duration.toFixed(2)}s`)
  } finally {
    cdp?.websocket.close()
    if (electron && electron.exitCode === null) {
      electron.kill('SIGTERM')
      await Promise.race([once(electron, 'exit'), pause(2000)])
    }
    await vite.close()
  }
})

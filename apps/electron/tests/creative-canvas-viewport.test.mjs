import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'
import { parse } from 'vue/compiler-sfc'

const url = new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasViewport.vue', import.meta.url)
const source = await readFile(url, 'utf8')
const workbenchSource = await readFile(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasWorkbench.vue', import.meta.url), 'utf8')
const { descriptor } = parse(source, { filename: url.pathname })
const { outputText } = ts.transpileModule(descriptor.script.content, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
})
const camera = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

test('the first Pixi frame uses the expanded viewport even when initialization started at half width', () => {
  const sizes = []
  const renderer = {
    canvas: { width: 1144, height: 1316 },
    resolution: 2,
    resize (width, height, resolution) {
      sizes.push([width, height, resolution])
      this.canvas.width = Math.round(width * resolution)
      this.canvas.height = Math.round(height * resolution)
      this.resolution = resolution
    }
  }
  const full = { width: 1144, height: 658 }
  camera.syncCanvasRendererSize(renderer, full, 2)
  assert.deepEqual(renderer.canvas, { width: 2288, height: 1316 })
  camera.syncCanvasRendererSize(renderer, full, 2)
  camera.syncCanvasRendererSize(renderer, { width: 0, height: 0 }, 2)
  assert.deepEqual(sizes, [[1144, 658, 2]])

  // Moving displays while resizing can leave the same pixel dimensions
  // but change the logical coordinates used by the HTML node controls.
  camera.syncCanvasRendererSize(renderer, { width: 2288, height: 1316 }, 1)
  assert.equal(renderer.resolution, 1)
  const split = { width: 746.25, height: 658 }
  camera.syncCanvasRendererSize(renderer, split, 1.5)
  camera.syncCanvasRendererSize(renderer, split, 1.5)
  assert.deepEqual(renderer.canvas, { width: 1119, height: 987 })
  assert.equal(sizes.length, 3)
})

test('only node IDs added after the initial project load start an entry animation', () => {
  const entries = new Map()

  camera.updateNodeEntries(entries, undefined, ['loaded'], 100, false)
  assert.equal(entries.size, 0)
  camera.updateNodeEntries(entries, ['loaded'], ['loaded', 'first', 'second'], 120, false)
  assert.deepEqual([...entries], [['first', 120], ['second', 120]])
  camera.updateNodeEntries(entries, ['loaded', 'first', 'second'], ['second', 'loaded'], 150, false)
  assert.deepEqual([...entries], [['second', 120]])
})

test('reducing motion skips new entries and clears active entries', () => {
  const entries = new Map([['active', 120]])

  camera.updateNodeEntries(entries, ['active'], ['active', 'added-while-reduced'], 135, true)
  assert.equal(entries.size, 0)
  camera.updateNodeEntries(entries, ['active', 'added-while-reduced'], ['active', 'added-while-reduced', 'new'], 150, false)
  assert.deepEqual([...entries], [['new', 150]])
})

test('node entry grows and fades around its center and settles at its unchanged bounds', () => {
  const rect = { x: 10, y: 25, width: 120, height: 50 }
  const start = camera.nodeEntryAppearance(rect, 0)
  const middle = camera.nodeEntryAppearance(rect, camera.NODE_ENTRY_DURATION / 2)
  const end = camera.nodeEntryAppearance(rect, camera.NODE_ENTRY_DURATION)

  assert.ok(start.scale > 0.9 && start.scale < middle.scale && middle.scale < 1)
  assert.ok(start.alpha > 0 && start.alpha < middle.alpha && middle.alpha < 1)
  for (const { x, y, scale } of [start, middle, end]) {
    assert.ok(Math.abs(x + rect.width * scale / 2 - (rect.x + rect.width / 2)) < 1e-10)
    assert.ok(Math.abs(y + rect.height * scale / 2 - (rect.y + rect.height / 2)) < 1e-10)
  }
  assert.deepEqual(end, { x: rect.x, y: rect.y, scale: 1, alpha: 1 })
  assert.deepEqual(camera.nodeEntryAppearance(rect, -1), start)
  assert.deepEqual(camera.nodeEntryAppearance(rect, camera.NODE_ENTRY_DURATION * 2), end)
})

test('canvas zoom has no fixed minimum or maximum', () => {
  const zoomedIn = camera.zoomCameraAt({ x: 0, y: 0, zoom: 1 }, 320, 180, 24)
  const zoomedOut = camera.zoomCameraAt({ x: 0, y: 0, zoom: 1 }, 320, 180, 0.01)

  assert.equal(zoomedIn.zoom, 24)
  assert.equal(zoomedOut.zoom, 0.01)
})

test('blank-space insertion stays anchored to the click after pan and zoom and avoids nearby cards', () => {
  const view = { x: 50, y: 20, zoom: 2 }
  const point = camera.screenToWorld(view, 450, 320)
  const size = { width: 120, height: 80 }
  const place = occupied => camera.nodePositionAt(point, size, occupied)
  assert.deepEqual(place([]), { x: 140, y: 110 })
  const neighbor = { x: 50, y: 120, width: 125, height: 100 }
  const distantCard = { x: 2400, y: 100, ...size }
  const shifted = place([neighbor, distantCard])
  assert.ok(shifted.x >= neighbor.x + neighbor.width && shifted.x <= point.x)
  assert.equal(shifted.y, 110)
})

test('video playback stays anchored to the node on the canvas as camera zoom and position change', () => {
  const rect = { x: 100, y: 40, width: 320, height: 180 }
  assert.deepEqual(camera.nodePlaybackScreenRect({ x: 120, y: 80, zoom: 1.5 }, rect), {
    left: 270,
    top: 140,
    width: 480,
    height: 270
  })
  assert.deepEqual(camera.nodePlaybackScreenRect({ x: 20, y: -10, zoom: 0.5 }, rect), {
    left: 70,
    top: 10,
    width: 160,
    height: 90
  })
  assert.match(source, /class="cc-video-playback" :style="videoPlaybackStyle"/)
  assert.match(source, /class="cc-video-playback"[\s\S]*?<video[^>]+controls :autoplay="autoplay" playsinline/)
  assert.match(source, /function playVideo \(id: string, start = true\)/)
  assert.doesNotMatch(workbenchSource, /<video v-if="preview\.kind === 'video'"/)
})

test('grid spacing scales with the camera and dot centers stay anchored to world coordinates', () => {
  const start = { x: 100, y: -75, zoom: 1 }
  const zoomedIn = camera.zoomCameraAt(start, 320, 180, 2)
  const zoomedOut = camera.zoomCameraAt(start, 320, 180, 0.5)

  for (const [view, spacing] of [[start, 22], [zoomedIn, 44], [zoomedOut, 11]]) {
    const grid = camera.gridPatternForCamera(view)
    assert.equal(grid.spacing, spacing)
    const dot = camera.worldToScreen(view, 44, -22)
    assert.ok(Number.isInteger((dot.x - grid.offset.x - spacing / 2) / spacing))
    assert.ok(Number.isInteger((dot.y - grid.offset.y - spacing / 2) / spacing))
  }
  assert.equal(camera.gridPatternForCamera({ ...start, zoom: 0.01 }), null)
})

test('fit and focus can enlarge small content without a zoom cap', () => {
  const fitted = camera.cameraForBounds({ left: 0, top: 0, right: 100, bottom: 80 }, 1200, 800, 40)
  const focused = camera.focusCameraOnNode({ id: 'small', kind: 'note', title: 'Small', x: 0, y: 0, width: 100, height: 80 }, 1200, 800, 40)

  assert.ok(fitted.zoom > 2.5)
  assert.ok(focused.zoom > 2.5)
  const anchor = { x: 420, y: 310 }
  const before = camera.screenToWorld({ x: 15, y: 25, zoom: 3 }, anchor.x, anchor.y)
  const after = camera.screenToWorld(camera.zoomCameraAt({ x: 15, y: 25, zoom: 3 }, anchor.x, anchor.y, 12), anchor.x, anchor.y)
  assert.ok(Math.abs(before.x - after.x) < 1e-10)
  assert.ok(Math.abs(before.y - after.y) < 1e-10)
})

test('media nodes match the decoded aspect ratio without new padding or minimum sizes', () => {
  const image = { id: 'image', kind: 'image', title: 'Portrait', x: 20, y: 30, width: 320, height: 220 }
  const video = { ...image, id: 'video', kind: 'video', width: 360 }

  assert.deepEqual(camera.nodeRect(image, { width: 1080, height: 1920 }), { x: 20, y: 30, width: 123.75, height: 220 })
  assert.deepEqual(camera.nodeRect(video, { width: 1920, height: 240 }), { x: 20, y: 30, width: 360, height: 45 })
  assert.deepEqual(camera.nodeRect(image, { width: 0, height: 100 }), { x: 20, y: 30, width: 320, height: 220 })
  assert.deepEqual(camera.nodeRect({ ...image, kind: 'note' }, { width: 1080, height: 1920 }), { x: 20, y: 30, width: 320, height: 220 })
})

test('high zoom switches studio media from thumbnail to the original image', () => {
  const image = { id: 'image', kind: 'image', title: 'Portrait', x: 0, y: 0, width: 320, height: 220, src: 'studio-img://i/image/thumb' }
  assert.equal(camera.imageSourceForNode(image), 'studio-img://i/image/thumb')
  assert.equal(camera.imageSourceForNode(image, true), 'studio-img://i/image/full')
  assert.equal(camera.imageSourceForNode({ ...image, src: 'https://cdn.example.test/original.png' }, true), 'https://cdn.example.test/original.png')
})

test('individual connection strokes are hit-testable and independently deletable', () => {
  const source = { id: 'source', kind: 'image', title: 'Source', x: 0, y: 0, width: 100, height: 100 }
  const target = { id: 'target', kind: 'image', title: 'Target', x: 200, y: 0, width: 100, height: 100 }
  const edge = { id: 'edge', from: source.id, to: target.id, role: 'image-reference' }
  const edges = [edge]

  assert.equal(camera.hitTestCanvasEdges(edges, [source, target], 150, 50, 3), edge)
  assert.equal(camera.hitTestCanvasEdges(edges, [source, target], 150, 65, 3), null)
  assert.equal(camera.hitTestCanvasEdges([], [source, target], 150, 50, 3), null)
})

test('media bounds drive fitting, hit testing, and edge anchors', () => {
  const image = { id: 'image', kind: 'image', title: 'Portrait', x: 20, y: 30, width: 320, height: 220 }
  const getRect = node => camera.nodeRect(node, { width: 1080, height: 1920 })

  assert.deepEqual(camera.contentBounds([image], getRect), { left: 20, top: 30, right: 143.75, bottom: 250 })
  assert.equal(camera.hitTestNodes([image], 80, 90, getRect), image)
  assert.equal(camera.hitTestNodes([image], 200, 90, getRect), null)
  assert.deepEqual(camera.edgeCurve(getRect(image), { x: 400, y: 80, width: 200, height: 100 }).start, { x: 143.75, y: 140 })
})

test('media titles are short single-line labels with a Unicode-safe ellipsis', () => {
  assert.equal(camera.mediaNodeTitle('  城市\n 夜景  '), '城市 夜景')
  assert.equal(camera.mediaNodeTitle(`${'🌆'.repeat(17)}城市夜景`), `${'🌆'.repeat(17)}…`)
})

test('note text wraps long unbroken lines and truncates only at its bounds', () => {
  const measure = value => Array.from(value).length * 10

  assert.deepEqual(camera.wrapCanvasNote('春夏秋冬\nMMMMMMMMMMMM', 40, 3, measure), ['春夏秋冬', 'MMMM', 'MMM…'])
  assert.deepEqual(camera.wrapCanvasNote('一\n二', 40, 2, measure), ['一', '二'])
  assert.deepEqual(camera.wrapCanvasNote('A\nB', 5, 2, measure), [''])
  assert.equal(camera.fitCanvasText('没有空格的节点名称', 50, measure), '没有空格…')
  assert.equal(camera.fitCanvasText('No space', 3, measure), '')
})

test('marquee selection keeps every intersecting media rectangle and shift-selected node', () => {
  const image = { id: 'image', kind: 'image', x: 0, y: 0, width: 320, height: 220 }
  const video = { ...image, id: 'video', kind: 'video', x: 170 }
  const outside = { ...image, id: 'outside', x: 400 }
  const nodes = [image, video, outside]
  const box = { left: 80, top: 55, right: 190, bottom: 100 }
  const getRect = node => camera.nodeRect(node, { width: 1, height: 2 })
  assert.deepEqual(camera.marqueeSelection(nodes, box, [], getRect), ['image', 'video'])
  assert.deepEqual(camera.marqueeSelection(nodes, box, ['outside', 'video'], getRect), ['outside', 'video', 'image'])
  assert.deepEqual(camera.marqueeSelection(nodes, { ...box, left: 115 }, [], getRect), ['video'])
})

test('wheel and pinch zoom respond quickly in both directions without changing the anchor', () => {
  const factor = camera.wheelZoomFactor(-100, 0, false, 800)
  assert.ok(factor >= 1.4)
  assert.equal(camera.wheelZoomFactor(-1, 1, false, 800), camera.wheelZoomFactor(-16, 0, false, 800))
  assert.ok(camera.wheelZoomFactor(-10, 0, true, 800) > camera.wheelZoomFactor(-10, 0, false, 800))
  assert.ok(Math.abs(factor * camera.wheelZoomFactor(100, 0, false, 800) - 1) < 1e-10)
  const start = { x: 40, y: -100, zoom: 3 }
  const next = camera.zoomCameraAt(start, 300, 200, start.zoom * factor)
  const anchor = camera.screenToWorld(start, 300, 200)
  assert.ok(Math.abs(camera.screenToWorld(next, 300, 200).x - anchor.x) < 1e-10)
  assert.ok(Math.abs(camera.screenToWorld(next, 300, 200).y - anchor.y) < 1e-10)
})

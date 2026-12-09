import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const source = await readFile(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasQuickGenerate.vue', import.meta.url), 'utf8')

test('quick-generation media fits the whole preview stage with zoom floating over it', () => {
  assert.match(source, /const PREVIEW_ZOOM_MIN = 1/)
  assert.doesNotMatch(source, /quick-preview-header/)
  assert.match(source, /\.quick-preview \{[^}]*grid-template-rows: minmax\(0, 1fr\) auto/)
  assert.doesNotMatch(source, /\.quick-preview(?:-stage)? \{[^}]*(?:margin|padding):/)
  assert.match(source, /\.quick-zoom-controls \{[^}]*position: absolute;[^}]*background: color-mix\(in srgb, var\(--ui-surface\) \d+%, transparent\)/)
  assert.match(source, /\.quick-preview-stage > :is\(img, video\) \{[^}]*position: absolute; inset: 0;[^}]*width: 100%; height: 100%; object-fit: contain/)
  assert.match(source, /scale\(\$\{previewZoom\}\)/)
  assert.match(source, /objectViewBox: videoViewBox/)
})

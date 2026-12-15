import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { EMOJI_ICON_NAMES, UI_ICONS, normalizeUiIcon, plainUiText, uiTextParts } from '../src/renderer/lib/ui-icons.ts'
import { applicationMark, resolveProjectIcon } from '../src/renderer/utils/project-icon.ts'

test('all translated UI emoji have a semantic SVG mapping', () => {
  const segmenter = new Intl.Segmenter('en', {granularity:'grapheme'})
  for(const locale of ['zh-CN','en-US']) {
    const source=fs.readFileSync(new URL(`../src/locales/${locale}/index.ts`,import.meta.url),'utf8')
    for(const {segment} of segmenter.segment(source)) {
      if(!/\p{Extended_Pictographic}/u.test(segment))continue
      const name=EMOJI_ICON_NAMES[segment.replace(/[\uFE0E\uFE0F]/g,'')]
      assert.ok(name&&UI_ICONS[name],`${locale}: ${segment} has a corresponding SVG`)
    }
  }
})

test('legacy identities, mixed SVG labels and ZWJ avatars retain their meaning', () => {
  assert.equal(normalizeUiIcon('🎨'),'svg:palette')
  assert.equal(normalizeUiIcon('https://example.test/🎨.svg'),'https://example.test/🎨.svg')
  assert.deepEqual(uiTextParts('👩‍💻 开发者'),[{icon:'code'},{text:' 开发者'}])
  assert.deepEqual(uiTextParts('svg:bot 助手'),[{icon:'bot'},{text:' 助手'}])
  assert.deepEqual(uiTextParts('状态 ✅ 完成'),[{text:'状态 '},{icon:'success'},{text:' 完成'}])
  assert.equal(plainUiText('svg:bot 助手 ✅'),'助手')
})

test('project SVG defaults and existing custom images resolve without losing source data', () => {
  assert.deepEqual(resolveProjectIcon('frontend'),{kind:'text',value:'svg:palette'})
  assert.deepEqual(resolveProjectIcon('browser'),{kind:'text',value:'svg:globe'})
  assert.deepEqual(resolveProjectIcon('frontend','🎨'),{kind:'text',value:'🎨'})
  assert.deepEqual(resolveProjectIcon('frontend','https://example.test/icon.svg'),{kind:'image',value:'https://example.test/icon.svg'})
})

test('workbench glyphs distinguish plugins, apps and the application catalog without changing user icons', () => {
  assert.deepEqual(applicationMark('creative-canvas', 'plugin'), { image: '', glyph: 'studio' })
  assert.deepEqual(applicationMark('custom.app', 'plugin'), { image: '', glyph: 'modules' })
  assert.deepEqual(applicationMark('custom.app', 'plugin', 'svg:rocket'), { image: '', glyph: 'svg:rocket' })
  assert.deepEqual(applicationMark('creative-canvas', 'plugin', '🎨'), { image: '', glyph: '🎨' })
  assert.equal(applicationMark('worldbase.documents').glyph, 'svg:document')
  assert.equal(applicationMark('worldbase.projects').glyph, 'svg:folder')
  assert.equal(applicationMark('worldbase.data').glyph, 'svg:database')
  assert.equal(applicationMark('worldbase.host').glyph, 'svg:laptop')
  assert.equal(applicationMark(undefined, 'mcp_server').glyph, 'svg:plug')
  assert.equal(applicationMark('site', 'browser').glyph, 'svg:globe')
  assert.equal(applicationMark('site', 'web').glyph, 'svg:globe')
})

test('branded image sources stay intact with a separate vector fallback', () => {
  for (const image of ['https://example.test/path/logo.svg', 'data:image/svg+xml,example', 'file:///tmp/brand.png', 'blob:local-id']) {
    assert.deepEqual(applicationMark('my.plugin', 'plugin', ' ' + image + ' '), { image, glyph: 'modules' })
  }
  assert.equal(applicationMark('local', 'frontend', '').glyph, 'svg:palette')
  assert.equal(applicationMark('local', 'backend', '  ').glyph, 'svg:settings')
})

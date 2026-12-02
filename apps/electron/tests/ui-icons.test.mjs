import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { EMOJI_ICON_NAMES, UI_ICONS, normalizeUiIcon, plainUiText, uiTextParts } from '../src/renderer/lib/ui-icons.ts'
import { resolveProjectIcon } from '../src/renderer/utils/project-icon.ts'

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

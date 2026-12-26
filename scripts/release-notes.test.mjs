import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parseReleaseNotes, readReleaseNotes } from './release-notes.mjs'

const template = await readFile(new URL('../docs/releases/TEMPLATE.md', import.meta.url), 'utf8')
const tag = 'v1.2.3'
const values = [
  '1.2.3', '', '快速查找', '在设置中搜索。', '桌面端', '搜索**设置**。', '按 `Esc` 退出。',
  'Faster search', 'Search in settings.', 'Desktop', 'Search **Settings**.', 'Press `Esc` to exit.'
]
const document = template.replace(/\{\{.+?\}\}/g, () => values.shift())

test('the existing v1.7.14 release works without modifying its date or Markdown', async () => {
  const { copy, title, body } = await readReleaseNotes('v1.7.14')
  assert.equal(title, 'WorldBase v1.7.14')
  assert.equal(copy.publishedAt, '2026-12-15')
  assert.equal(copy.headlineZh, 'WorldBase v1.7.14 · 桌面 Bot 模式、AI 创作与多轨剪辑')
  assert.match(copy.notesEn, /Storage and desktop experience · Open Settings → Storage/)
  assert.match(body, /\*\*Creative Studio\*\*\n\n- Turn a short idea/)
  assert.match(body, /Open \*\*Settings → Storage\*\*/)
  for (const key of ['headlineZh', 'headlineEn', 'summaryZh', 'summaryEn']) {
    assert.ok(body.includes(copy[key]))
  }
})

test('the filled template maps six fields, leaves the date to Admin and preserves Markdown for GitHub', () => {
  const { copy, title, body } = parseReleaseNotes('\uFEFF' + document.replaceAll('\n', '\r\n'), tag)
  assert.equal(title, 'WorldBase v1.2.3')
  assert.deepEqual(copy, {
    headlineZh: '快速查找', headlineEn: 'Faster search',
    summaryZh: '在设置中搜索。', summaryEn: 'Search in settings.',
    notesZh: '桌面端 · 搜索设置。\n桌面端 · 按 Esc 退出。',
    notesEn: 'Desktop · Search Settings.\nDesktop · Press Esc to exit.'
  })
  assert.ok(body.startsWith('## 简体中文\n\n### 快速查找'))
  assert.ok(body.endsWith('**Desktop**\n\n- Search **Settings**.\n- Press `Esc` to exit.'))
  assert.equal(parseReleaseNotes(document.replace('**Desktop**', ''), tag).copy.notesEn,
    'Search Settings.\nPress Esc to exit.')
})

test('invalid or missing release documents fail with no fallback to another version', async () => {
  await assert.rejects(readReleaseNotes('../v1.7.14'), /Expected a release tag/)
  await assert.rejects(readReleaseNotes(tag, '/missing-project'), /v1\.2\.3\.md.*TEMPLATE\.md/)
  assert.throws(() => parseReleaseNotes(document, 'v1.2.4'), /Expected # WorldBase v1\.2\.4/)
  assert.throws(() => parseReleaseNotes(template, tag), /placeholders/)
  for (const [from, to] of [
    [tag, tag + '\n2026-02-29'],
    ['快速查找', 'WorldBase v1.2.4 · 快速查找'],
    ['### Summary', '### Summary\n### Summary'],
    ['在设置中搜索。', ''],
    ['### 标题', '### Title'],
    ['Search in settings.', '{{summary}}'],
    ['Faster search', 'TBD'],
    ['**桌面端**', '**桌面端**\n**搜索**'],
    ['- Press `Esc` to exit.', '**empty**'],
    ['- Search **Settings**.\n- Press `Esc` to exit.', ''],
    ['- Press `Esc` to exit.', '- Press `Esc` to exit.\n## English']
  ]) {
    assert.throws(() => parseReleaseNotes(document.replace(from, to), tag), from)
  }
})

test('limits on both destinations are checked before publishing', () => {
  for (const [from, to] of [
    ['快速查找', '中'.repeat(301)],
    ['Search in settings.', 'x'.repeat(4001)],
    ['- Search **Settings**.', '- item\n'.repeat(100)],
    ['- Search **Settings**.', '- ' + 'x'.repeat(4001)],
    ['- Search **Settings**.', ('- ' + 'x'.repeat(3900) + '\n').repeat(11)]
  ]) {
    assert.throws(() => parseReleaseNotes(document.replace(from, to), tag))
  }
  const large = ('- ' + 'x'.repeat(3300) + '\n').repeat(10)
  const oversized = document.replace('- 搜索**设置**。', large).replace('- Search **Settings**.', large)
  assert.throws(() => parseReleaseNotes(oversized, tag), /GitHub release body/)
})

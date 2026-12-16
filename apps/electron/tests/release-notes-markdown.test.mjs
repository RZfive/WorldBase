import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'
import { parse } from 'vue/compiler-sfc'
import { formatReleaseNotesMarkdown } from '../src/renderer/utils/release-notes.ts'

test('plain release notes keep the bullet list and still allow inline markdown', () => {
  assert.equal(
    formatReleaseNotesMarkdown(['修复应用日志采集。', '新增关于与更新页面。']),
    '- 修复应用日志采集。\n- 新增关于与更新页面。'
  )
  assert.equal(
    formatReleaseNotesMarkdown(['**新增**：A', '`MCP` 修复']),
    '- **新增**：A\n- `MCP` 修复'
  )
})

test('markdown-authored release notes stay a single document', () => {
  assert.equal(
    formatReleaseNotesMarkdown(['## 新功能', '- **A**', '### 修复', '- B']),
    '## 新功能\n- **A**\n### 修复\n- B'
  )
  assert.equal(
    formatReleaseNotesMarkdown(['1. 第一项', '2. 第二项']),
    '1. 第一项\n2. 第二项'
  )
  assert.equal(
    formatReleaseNotesMarkdown(['## 多行\n\n- A\n- B']),
    '## 多行\n\n- A\n- B'
  )
  assert.equal(
    formatReleaseNotesMarkdown(['| 项 | 说明 |\n| --- | --- |\n| A | B |']),
    '| 项 | 说明 |\n| --- | --- |\n| A | B |'
  )
})

test('empty and whitespace release notes render nothing', () => {
  assert.equal(formatReleaseNotesMarkdown([]), '')
  assert.equal(formatReleaseNotesMarkdown(['  ', '\n']), '')
})

test('About panel renders release notes through the sanitized markdown pipeline', async () => {
  const file = new URL('../src/renderer/components/settings/AboutUpdatesPanel.vue', import.meta.url)
  const source = await fs.readFile(file, 'utf8')
  const { descriptor, errors } = parse(source, { filename: file.pathname })
  assert.deepEqual(errors, [])
  const template = descriptor.template.content
  assert.match(template, /class="au-release-body markdown-body"/)
  assert.match(template, /v-html="releaseNotesHtml"/)
  assert.match(source, /renderMarkdown\(/)
  assert.doesNotMatch(template, /v-for="note in releaseNotes"/)
  assert.match(template, /@click="handleReleaseNotesClick"/)
  assert.match(source, /emit\('openWebLink'/)
})

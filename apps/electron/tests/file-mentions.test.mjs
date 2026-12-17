import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { fileMentions, writtenFileAliases } from '../src/renderer/components/chat/blocks/file-mentions.ts'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

function matches (text, written = [], code = false) {
  return fileMentions(text, writtenFileAliases(written), code)
    .map(({ start, end, path }) => [text.slice(start, end), path])
}

test('script outputs in prose support Chinese punctuation, spaces, multiple files and both path separators', () => {
  const files = ['/Users/名 字/重跑记录/执行 清单.md', 'C:\\输出\\报告 (2).pdf', '~/Reports/耗时.csv', 'out/report.zip']
  assert.deepEqual(matches('交付文件：' + files.join('，') + '。'), files.map(path => [path, path]))
  assert.deepEqual(matches('I/O 数据在 /tmp and /tmp/real.pdf.'), [['/tmp/real.pdf', '/tmp/real.pdf']])
  assert.deepEqual(matches('修改 ./src/view.ts:25 与 ../src/main.ts#L27。'), [
    ['./src/view.ts', './src/view.ts'], ['../src/main.ts', '../src/main.ts']
  ])
})

test('file and sandbox URIs decode once, literal paths stay unchanged', () => {
  assert.deepEqual(matches('file:///tmp/a%2520b.pdf sandbox:/mnt/data/%E6%96%87%20%E4%BB%B6.zip /tmp/a%20b.md'), [
    ['file:///tmp/a%2520b.pdf', '/tmp/a%20b.pdf'],
    ['sandbox:/mnt/data/%E6%96%87%20%E4%BB%B6.zip', 'sandbox:/mnt/data/文 件.zip'],
    ['/tmp/a%20b.md', '/tmp/a%20b.md']
  ])
})

test('only unique written paths can be addressed by abbreviated names', () => {
  const one = '/root/a/out/report.pdf'
  const both = [one, '/root/b/out/report.pdf']
  const text = 'report.pdf and out/report.pdf，' + one
  assert.deepEqual(matches(text, [one]), [['report.pdf', one], ['out/report.pdf', one], [one, one]])
  assert.deepEqual(matches(text, both), [[one, one]])
  assert.deepEqual(matches('report.pdf', both, true), [])
  assert.deepEqual(matches('my-report.pdf report.pdf.bak', [one]), [])
  assert.deepEqual(matches('/project/report.pdf', ['/project/REPORT.pdf']), [['/project/report.pdf', '/project/report.pdf']])
})

test('plain prose and web references stay inert, whereas a standalone inline filename works', () => {
  for (const text of ['example.org', 'www.example.org/out/a.pdf', 'https://example.org/out/a.pdf',
    '//example.org/out/a.pdf', 'file://example.org/out/a.pdf', 'a.pdf', 'version 2.5', 'I/O', 'console.log']) {
    assert.deepEqual(matches(text), [], text)
  }
  for (const name of ['报表 2.xlsx', 'dist/结果 3.md', 'src/main.ts']) {
    assert.deepEqual(matches(name, [], true), [[name, name]])
  }
})

test('automatic decoration only runs on completed assistant messages', async t => {
  const Block = await loadSetupComponent(new URL('../src/renderer/components/chat/blocks/ContentBlock.vue', import.meta.url))
  const fixture = rendererFixture(t)
  const { state, props } = fixture.mount(Block, {
    role: 'user', block: { kind: 'content', id: 'b1', content: '/tmp/report.pdf' },
    messageIndex: 0, blockIndex: 0, isStreamingBlock: false, messageText: ''
  })
  assert.equal(state.mayHaveFileLinks, false)
  props.role = 'assistant'
  assert.equal(state.mayHaveFileLinks, true)
  props.isStreamingBlock = true
  assert.equal(state.mayHaveFileLinks, false)
})

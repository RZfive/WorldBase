import assert from 'node:assert/strict'
import test from 'node:test'
import { botFileMentions, botFilePaths, botFileSegments } from '../src/renderer/components/chat/panel/bot-file-links.ts'
import { writtenFileAliases } from '../src/renderer/components/chat/blocks/file-mentions.ts'
import { openWorkspaceFileKey } from '../src/renderer/components/workspace/workspace-file.ts'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

test('Bot report links retain literal paths, decode Markdown and URI targets once, and deduplicate references', () => {
  const text = [
    '已生成 /Users/小王/Library/Application Support/bot-workspaces/abc/周报 2.md，详见 `out/周报 (2).xlsx`。',
    '源文件 [下载](<out/草稿%20%231.docx>) 和 [表格](out/周报 (2).xlsx)。',
    '截图 ![图](sandbox:/mnt/data/图%20示.png)，原文 file:///C:/Users/A%20B/out.pdf。',
    '位置 C:\\输出\\数据 2.csv、./literal%20name.md、归档.zip',
    '另见 `数据 #1.json` 和 generated/report final.html。'
  ].join('\r\n')
  assert.deepEqual(botFilePaths(text), [
    '/Users/小王/Library/Application Support/bot-workspaces/abc/周报 2.md', 'out/周报 (2).xlsx',
    'out/草稿 #1.docx', 'sandbox:/mnt/data/图 示.png', 'C:/Users/A B/out.pdf',
    'C:\\输出\\数据 2.csv', './literal%20name.md', '归档.zip', '数据 #1.json', 'generated/report final.html'
  ])
  assert.equal(botFileSegments(text).map(part => part.text).join(''), text)
})

test('web addresses, shell commands, code fences and ordinary prose stay inert', () => {
  const text = [
    '链接 [local.pdf](https://example.org/remote.pdf)，https://127.0.0.1:9191/out/a.md。',
    '![来自远端](//host/download.png) file://remote/docs/abc.txt',
    '普通文本 example.org、console.log、v1.2.3，邮件 mailto:team@example.org',
    '运行 `cat /tmp/input.pdf` 和 `python ./test.py`，然后执行以下命令。',
    '```bash', 'convert ./input.png ./target.pdf', '```',
    '~~~js', 'const source = "/tmp/example.png"', '~~~',
    'node ./example.js', '[no](javascript:alert(1))', 'file:////network/unsafe.xlsx'
  ].join('\n')
  assert.deepEqual(botFilePaths(text), [])
  assert.deepEqual(botFileSegments(text), [{ text }])
})

test('Bot message detection respects ambiguous and unique file aliases and the inline-code boundary', () => {
  const aliases = writtenFileAliases(['/mnt/left/a.pdf', '/mnt/right/a.pdf', '/mnt/left/b.pdf'])
  assert.deepEqual(botFileMentions('a.pdf b.pdf c.pdf', false, aliases).map(({ path }) => path), ['/mnt/left/b.pdf', 'c.pdf'])
  assert.deepEqual(botFileMentions('open ./src/test.py', true), [])
  assert.deepEqual(botFileMentions('test ./src/test.py', true), [])
  assert.deepEqual(botFileMentions('file:///tmp/a%2520file.txt', true).map(({ path }) => path), ['/tmp/a%20file.txt'])
  assert.deepEqual(botFileMentions('foo/重跑结果 2.md', true).map(({ path }) => path), ['foo/重跑结果 2.md'])
  const quoted = '请打开“周报 2.xlsx”、report (2).pdf，详见 https://127.0.0.1:8000/doc.pdf。'
  assert.deepEqual(botFileMentions(quoted).map(({ start, end }) => quoted.slice(start, end)), ['周报 2.xlsx', 'report (2).pdf'])
  assert.deepEqual(botFilePaths('原件 <file:///tmp/%E6%B5%8B%E8%AF%95.txt>'), ['/tmp/测试.txt'])
})

test('plain-text history and evidence dispatch preview and context actions to their own Bot host', async t => {
  const FileText = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotFileText.vue', import.meta.url))
  const calls = []
  const fixture = rendererFixture(t)
  const { state, props } = fixture.mount(FileText, { text: '输出：`result.pdf`' }, [
    app => app.provide(openWorkspaceFileKey, { follow: (...args) => calls.push(args) })
  ])
  state.follow(state.segments[1].path)
  props.text = '[调整后](out/new%20file.pdf)'
  state.follow(state.segments[0].path, true)
  assert.deepEqual(calls, [['result.pdf', { menu: false }], ['out/new file.pdf', { menu: true }]])
})

test('plain filenames are enabled only on finished assistant replies in Bot mode', async t => {
  const Block = await loadSetupComponent(new URL('../src/renderer/components/chat/blocks/ContentBlock.vue', import.meta.url))
  const fixture = rendererFixture(t)
  const input = {
    role: 'assistant', block: { kind: 'content', id: 'file', content: '已生成：周报.xlsx' },
    messageIndex: 0, blockIndex: 0, isStreamingBlock: false, messageText: ''
  }
  assert.equal(fixture.mount(Block, input).state.mayHaveFileLinks, false)
  const { state, props } = fixture.mount(Block, input, [app => app.provide('botFileLinks', true)])
  assert.equal(state.mayHaveFileLinks, true)
  props.role = 'user'
  assert.equal(state.mayHaveFileLinks, false)
  props.role = 'assistant'
  props.isStreamingBlock = true
  assert.equal(state.mayHaveFileLinks, false)
})

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import JSZip from 'jszip'
import { localFileHref } from '../src/shared/local-file-link.ts'
import { localFileAction, resolveLocalFile } from '../src/main/folder-workspace/local-file.ts'
import { normalizeDocumentFileKey } from '../src/renderer/components/workspace/workspace-store.ts'

test('local Markdown links preserve URL escapes, spaces, drive letters and literal filename characters', () => {
  for (const [href, target] of [
    ['file://localhost/tmp/报告%2520%23%3F.md#notes', '/tmp/报告%20#?.md'],
    ['/tmp/执行%20清单.csv?download=1#L3', '/tmp/执行 清单.csv'],
    ['sandbox:/mnt/data/报告%20v2.pdf', 'sandbox:/mnt/data/报告 v2.pdf'],
    ['file:///C:/Users/Foo%20Bar/报告.pdf', 'C:/Users/Foo Bar/报告.pdf'],
    ['C:%5Cresults%5C执行清单.md', 'C:/results/执行清单.md'],
    ['src/view.vue:42:13', 'src/view.vue'],
    ['./out/report 2.zip', './out/report 2.zip']
  ]) assert.equal(localFileHref(href), target)
  for (const href of ['https://example.org/x.pdf', '//remote/x.md', 'file://remote/x.md', 'javascript:run.md',
    'mailto:test@example.com', 'data:text/plain,a.md', '#anchor', 'a%00b.md', 'file:////remote/a.csv']) {
    assert.equal(localFileHref(href), null, href)
  }
  assert.notEqual(normalizeDocumentFileKey('/a/Case.md'), normalizeDocumentFileKey('/a/case.md'))
  assert.equal(normalizeDocumentFileKey('C:\\a\\Case.md'), normalizeDocumentFileKey('c:/A/case.md'))
  assert.equal(normalizeDocumentFileKey('\\\\?\\C:\\Users\\123\\Desktop\\工作簿1.xlsx'),
    normalizeDocumentFileKey('C:\\Users\\123\\Desktop\\工作簿1.xlsx'))
  assert.equal(normalizeDocumentFileKey('\\\\?\\UNC\\server\\share\\报告.docx'),
    normalizeDocumentFileKey('\\\\server\\share\\报告.docx'))
})

async function fixture (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-output-'))
  t.after(() => fs.rm(dir, { force: true, recursive: true }))
  const projects = path.join(dir, 'projects')
  const primary = path.join(dir, 'work', 'personal')
  const other = path.join(dir, 'other')
  const folder = '重跑记录 20261216'
  const name = '执行清单 #1.md'
  const relative = path.join(folder, name)
  for (const root of [projects, primary, other]) await fs.mkdir(path.join(root, folder), { recursive: true })
  const exact = path.join(primary, relative)
  await fs.writeFile(exact, '# 完成\n')
  const resolve = (file, extra = {}) => resolveLocalFile({ path: file, rootPath: primary, ...extra }, projects)
  return { dir, projects, primary, other, folder, name, relative, exact, resolve }
}

test('links resolve relative to the selected project, current Markdown or actual write root', async t => {
  const { dir, primary, folder, name, relative, exact, resolve } = await fixture(t)
  for (const link of [relative, './tmp/../' + relative, pathToFileURL(exact).href,
    path.join(dir, 'old', 'projects', 'personal', relative), 'sandbox:/mnt/data/' + relative.replaceAll('\\', '/'),
    path.join('personal', relative)]) {
    const result = await resolve(link)
    assert.equal(result.kind, 'file', link)
    assert.equal(result.filePath, exact)
  }
  assert.equal((await resolve(name, { relativeTo: path.join(primary, folder, '索引.md') })).filePath, exact)
  assert.equal((await resolve(name, { writtenPaths: [exact] })).filePath, exact)
  assert.equal((await resolve(path.join(dir, 'unknown', relative), { writtenPaths: [exact] })).filePath, exact)
  assert.equal((await resolve(name, { relativeTo: path.join(primary, '索引.md'), writtenPaths: [exact] })).kind, 'missing')
  assert.equal((await resolve(folder)).kind, 'directory')
})

test('exact wins and ambiguous, deleted, traversing or foreign links cannot redirect to another file', async t => {
  const { primary, other, name, relative, exact, resolve } = await fixture(t)
  const second = path.join(other, relative)
  await fs.writeFile(second, 'other')
  const extra = { additionalRoots: [other], writtenPaths: [second, exact] }
  assert.equal((await resolve(relative, extra)).filePath, exact)
  assert.equal((await resolve(name, extra)).kind, 'missing')
  await fs.unlink(exact)
  assert.equal((await resolve(exact, extra)).kind, 'missing')
  assert.equal((await resolve(relative, { additionalRoots: [other] })).filePath, second)
  for (const invalid of ['../outside.pdf', 'https://example.org/file.pdf', 'file://host/x.md', '//server/x.md', 'a\0b.md']) {
    await assert.rejects(resolve(invalid))
  }
  if (process.platform !== 'win32') {
    await fs.symlink(other, path.join(primary, 'escape'))
    await assert.rejects(resolve('escape/' + relative))
  }
})

test('exact Bot outputs never fall back to a same-named project file or a different recorded write', async t => {
  const { dir, primary, other, name, relative, exact, resolve } = await fixture(t)
  const second = path.join(other, relative)
  await fs.writeFile(second, 'unrelated file')
  const hints = { additionalRoots: [other], writtenPaths: [second] }
  assert.equal((await resolve(relative, { ...hints, exact: true })).filePath, exact)
  await fs.unlink(exact)
  assert.equal((await resolve(relative, hints)).filePath, second)
  assert.deepEqual(await resolve(relative, { ...hints, exact: true }), { kind: 'missing', filePath: exact })
  assert.deepEqual(await resolve(name, { ...hints, exact: true }), { kind: 'missing', filePath: path.join(primary, name) })
  const archive = path.join(dir, 'previous-run', relative)
  assert.equal((await resolve(archive, hints)).filePath, second)
  assert.deepEqual(await resolve(archive, { ...hints, exact: true }), { kind: 'missing', filePath: archive })
  await assert.rejects(resolve('../outside.pdf', { exact: true }), /outside the workspace/)
})

test('archive preview reads only a limited index and tolerates an unreadable archive', async t => {
  const { primary, resolve } = await fixture(t)
  const zip = new JSZip()
  for (let i = 0; i < 220; i++) zip.file('记录 ' + i + '.txt', 'data')
  const archive = path.join(primary, '所有记录.zip')
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }))
  assert.equal((await resolve(archive)).archive, undefined)
  const { archive: index } = await resolve(archive, { includeArchive: true })
  assert.equal(index.count, 220)
  assert.equal(index.entries.length, 200)
  assert.deepEqual(index.entries[0], { name: '记录 0.txt', size: 4 })
  await fs.writeFile(archive, 'bad zip')
  assert.equal((await resolve(archive, { includeArchive: true })).archive, null)
})

test('native actions use actual paths, reveal missing parents safely and never launch scripts or shortcuts', async t => {
  const { primary, exact } = await fixture(t)
  const events = []
  const shell = {
    openPath: async file => { events.push(['open', file]); return '' },
    showItemInFolder: file => events.push(['reveal', file])
  }
  const run = (file, action) => localFileAction(file, action, shell, { invalid: 'invalid', missing: 'missing', unsupported: 'unsupported' })
  await run(exact, 'open')
  await run(exact, 'reveal')
  const bundle = path.join(primary, 'Demo.app')
  await fs.mkdir(bundle)
  await run(path.join(bundle, 'removed.md'), 'reveal')
  await assert.rejects(run(bundle, 'open'), /unsupported/)
  await assert.rejects(run('https://example.org/a.md', 'open'), /invalid/)
  await assert.rejects(run(exact, 'other'), /invalid/)
  const script = path.join(primary, 'test.command')
  await fs.writeFile(script, 'echo')
  await assert.rejects(run(script, 'open'), /unsupported/)
  if (process.platform !== 'win32') {
    const link = path.join(primary, 'file.pdf')
    await fs.symlink(script, link)
    await assert.rejects(run(link, 'open'), /unsupported/)
  }
  assert.deepEqual(events, [['open', exact], ['reveal', exact], ['reveal', bundle]])
  shell.openPath = async () => 'no viewer'
  await assert.rejects(run(exact, 'open'), /no viewer/)
})

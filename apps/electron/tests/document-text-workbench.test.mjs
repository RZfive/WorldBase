import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { TEXT_DOCUMENT_EXTENSIONS, MAX_RICH_MARKDOWN_LENGTH } from '../src/shared/text-document.ts'
import { parseDocumentBuffer, parseDocument, detectDocumentType } from '../src/main/document-workbench/document-parser.ts'
import { DocumentStore } from '../src/main/document-workbench/document-store.ts'
import { textDocumentCopyOptions, writeTextDocumentCopy } from '../src/main/document-workbench/text-document-copy.ts'
import { buildDocumentRenderPreview, readDocumentRenderAsset } from '../src/main/document-preview/document-render-service.ts'
import {
  columnName, countLines, delimitedPreview, editableText, MAX_TEXT_MATCHES,
  readTextDraft, rememberTextDraft, searchOffsets, textForCopy
} from '../src/renderer/components/chat/blocks/text-document-model.ts'

async function sandbox (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-text-doc-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}

test('text document imports preserve the original bytes and choose the right MIME type for each preview', async t => {
  const dir = await sandbox(t)
  const types = {
    md: ['md', 'markdown'], markdown: ['md', 'markdown'], mdx: ['md', 'markdown'],
    txt: ['txt', 'plain'], csv: ['csv', 'csv'], tsv: ['tsv', 'tab-separated-values']
  }
  for (const ext of TEXT_DOCUMENT_EXTENSIONS) {
    const file = path.join(dir, 'draft.' + ext.toUpperCase())
    const source = '\uFEFF# 数据\r\n成本,数量\r\n0,0001\r\n'
    await fs.writeFile(file, source)
    const artifact = await parseDocument(file)
    assert.equal(artifact.fileType, types[ext][0])
    if (artifact.fileType === 'md') assert.equal(artifact.nodes[0].type, 'heading')
    else {
      assert.equal(artifact.plainText, source.slice(1))
      assert.equal(artifact.nodes[0].type, 'paragraph')
    }
    const preview = await buildDocumentRenderPreview(file, artifact.fileType)
    assert.equal(preview.kind, 'markdown')
    const asset = await readDocumentRenderAsset(preview)
    assert.equal(asset.mimeType, 'text/' + types[ext][1] + '; charset=utf-8')
    assert.equal(Buffer.from(asset.bytes).toString(), source)
    assert.equal(textDocumentCopyOptions(artifact).filters[0].extensions[0], ext)
  }
  assert.equal(detectDocumentType('/tmp/archive.docm'), 'unknown')
})

test('empty files open for writing, undecodable or binary content is rejected, large documents keep the whole source', async () => {
  const empty = await parseDocumentBuffer(Buffer.alloc(0), { fileName: 'empty.txt' })
  assert.equal(empty.plainText, '')
  assert.equal(empty.nodes.length, 0)
  for (const bytes of [Buffer.from([0xff, 0xfe]), Buffer.from('plain\0binary')]) {
    await assert.rejects(parseDocumentBuffer(bytes, { fileName: 'invalid.txt' }), /UTF-8/)
  }
  const large = 'a'.repeat(8191) + '😀' + 'x'.repeat(MAX_RICH_MARKDOWN_LENGTH) + '\n末尾'
  const artifact = await parseDocumentBuffer(Buffer.from(large), { fileName: 'book.md' })
  assert.equal(artifact.nodes.map(node => node.text).join(''), large)
  assert.ok(!/[\uD800-\uDBFF]$/.test(artifact.nodes[0].text))
  assert.equal(artifact.plainText, large)
})

test('save a copy refuses the source or existing files, keeps BOM, CRLF, extension and empty content', async t => {
  const dir = await sandbox(t)
  const file = path.join(dir, 'plan.markdown')
  const original = '\uFEFF# 初稿\r\n\r\n待办\r\n'
  await fs.writeFile(file, original)
  const source = await parseDocument(file)
  const content = textForCopy(original, editableText(original) + '第二行\n')
  assert.equal(content, original + '第二行\r\n')
  assert.equal(textForCopy('a\r\nb\nc', 'a\nb\nc'), 'a\r\nb\nc')
  await assert.rejects(writeTextDocumentCopy(source, file, content))
  const alias = path.join(dir, 'alias.markdown')
  await fs.link(file, alias)
  await assert.rejects(writeTextDocumentCopy(source, alias, content))
  const target = await writeTextDocumentCopy(source, path.join(dir, 'copy'), content)
  assert.equal(target, path.join(dir, 'copy.markdown'))
  await assert.rejects(writeTextDocumentCopy(source, target, 'ignored'))
  assert.equal(await fs.readFile(file, 'utf8'), original)
  assert.equal(await fs.readFile(target, 'utf8'), content)
  const empty = await writeTextDocumentCopy(source, path.join(dir, 'blank'), '')
  assert.equal(await fs.readFile(empty, 'utf8'), '')
  assert.throws(() => textDocumentCopyOptions({ ...source, fileName: 'data.xlsx', fileType: 'xlsx' }))
})

test('in-memory Markdown stays in memory when a separate copy is exported', async t => {
  const dir = await sandbox(t)
  const store = new DocumentStore()
  const doc = store.addInMemoryMarkdown('计划', '# 内容')
  assert.equal(textDocumentCopyOptions(doc).defaultPath, '计划.md')
  const copy = await writeTextDocumentCopy(doc, path.join(dir, 'edited.md'), '# 改稿')
  assert.equal(await fs.readFile(copy, 'utf8'), '# 改稿')
  assert.equal(store.getArtifact(doc.id).filePath, '')
  assert.equal(store.getArtifact(doc.id).render.inlineContent, '# 内容')
})

test('CSV and TSV previews honour escaped quotes, blank fields and multiline cells without interpreting user content', () => {
  const csv = 'name,amount,formula,\n"one, two",0,"=SUM(B1,B2)",\n"quoted ""hi""\nline",001,<b>test</b>,'
  const result = delimitedPreview(csv, ',')
  assert.equal(result.columns, 4)
  assert.deepEqual(result.rows, [
    ['name', 'amount', 'formula', ''],
    ['one, two', '0', '=SUM(B1,B2)', ''],
    ['quoted "hi"\nline', '001', '<b>test</b>', '']
  ])
  assert.deepEqual(delimitedPreview('a\t\t"b\tc"\n', '\t').rows, [['a', '', 'b\tc']])
  assert.equal(delimitedPreview('"malformed', ','), undefined)
  assert.deepEqual([1, 26, 27, 52, 53].map(columnName), ['A', 'Z', 'AA', 'AZ', 'BA'])
  const large = 'a,b\n'.repeat(501)
  assert.equal(delimitedPreview(large, ',').truncated, true)
  assert.equal(delimitedPreview('a,'.repeat(65), ',').truncated, true)
  assert.equal(textForCopy(large, editableText(large)), large)
})

test('source search is literal, Unicode-safe, bounded and drafts only restore for their source revision', () => {
  assert.deepEqual(searchOffsets('[] () .* .*.\n', '.*'), [6, 9])
  assert.deepEqual(searchOffsets('📝中文 / 📝中文', '中文'), [2, 9])
  assert.deepEqual(searchOffsets('İ id ID', 'id'), [2, 5])
  assert.equal(searchOffsets('a'.repeat(3000), 'a').length, MAX_TEXT_MATCHES)
  assert.equal(countLines('a\n\n'), 3)
  rememberTextDraft('a', 'initial', '')
  assert.equal(readTextDraft('a', 'initial'), '')
  assert.equal(readTextDraft('a', 'new'), undefined)
  rememberTextDraft('a', 'initial')
  assert.equal(readTextDraft('a', 'initial'), undefined)
})

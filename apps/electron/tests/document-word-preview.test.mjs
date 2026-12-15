import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { app } from 'electron'
import { ensureDocumentRenderPreview } from '../electron/main-process/media/document-preview.ts'
import { mainState } from '../electron/main-process/state.ts'
import { DocumentStore } from '../src/main/document-workbench/document-store.ts'
import { buildDocumentRenderPreview, readDocumentRenderAsset } from '../src/main/document-preview/document-render-service.ts'
import { buildWordHtmlPreview } from '../src/main/document-preview/word-html-preview.ts'
import { writeWordFile } from '../src/main/document-workbench/office-utils.ts'

const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
async function fixture (t, body, parts = {}) {
  const file = await tempFile(t)
  const zip = new JSZip()
  zip.file('word/document.xml', `<w:document xmlns:w="${w}" xmlns:a="a" xmlns:r="r" xmlns:wp="wp"><w:body>${body}</w:body></w:document>`)
  for (const [name, content] of Object.entries(parts)) zip.file('word/' + name, content)
  await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }))
  const render = await buildDocumentRenderPreview(file, 'docx')
  assert.equal(render.status, 'ready', render.error)
  assert.equal(render.kind, 'html')
  return fs.readFile(render.assetPath, 'utf8')
}

async function tempFile (t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-word-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return path.join(dir, 'notes & plan.docx')
}

test('an open document regenerates its cleared HTML preview without changing the original', async t => {
  const filePath = await tempFile(t)
  t.mock.method(app, 'getPath', () => path.dirname(filePath))
  const previous = mainState.documentStore
  t.after(() => { mainState.documentStore = previous })
  const store = new DocumentStore()
  mainState.documentStore = store
  await writeWordFile(filePath, [{ text: 'Cached content' }])
  const original = await fs.readFile(filePath)
  const id = store.addArtifact({ id: 'open-doc', filePath, fileType: 'docx' })
  const { render } = await ensureDocumentRenderPreview(id)
  assert.equal(render.kind, 'html')
  assert.equal((await ensureDocumentRenderPreview(id)).render, render)

  await fs.unlink(render.assetPath)
  const restored = await ensureDocumentRenderPreview(id)
  const asset = await readDocumentRenderAsset(restored.render)
  assert.match(Buffer.from(asset.bytes).toString(), /Cached content/)
  assert.deepEqual(await fs.readFile(filePath), original)
})

test('Word officegen preview keeps physical page dimensions, styled runs and blank paragraphs', async t => {
  const file = await tempFile(t)
  await writeWordFile(file, [{ text: '周报', heading: true }, { text: 'Review' }])
  const preview = await buildWordHtmlPreview(file)
  const html = await fs.readFile(preview, 'utf8')
  assert.equal(await buildWordHtmlPreview(file), preview)
  assert.match(html, /<title>notes &amp; plan.docx<\/title>/)
  assert.match(html, /data-preview-kind="word"/)
  assert.match(html, /width:min\(100%, 595.3pt\);aspect-ratio:11906\/16838/)
  assert.match(html, /data-office-paragraph="0"><span style="font-size:16pt;font-weight:700">周报<\/span>/)
  assert.match(html, /data-office-paragraph="1">Review<\/p>/)
  assert.match(html, /data-office-paragraph="2"><\/p>/)
})

test('Word inheritance, lists and merged tables preserve source indices and keep labels out of the edited text', async t => {
  const html = await fixture(t, `
    <w:p><w:pPr><w:pStyle w:val="Topic"/></w:pPr><w:r><w:t>季度</w:t></w:r><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t xml:space="preserve"> &amp; 目标</w:t></w:r></w:p>
    <w:p/>
    <w:p><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr><w:r><w:t>one</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr><w:r><w:t>two</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/><w:shd w:fill="1122ff"/></w:tcPr><w:p><w:r><w:t>Revenue</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr>
    </w:tbl>
    <w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>B</w:t></w:r></w:p>`, {
    'styles.xml': `<w:styles xmlns:w="${w}">
      <w:style w:styleId="Base"><w:rPr><w:color w:val="be1234"/></w:rPr></w:style>
      <w:style w:styleId="Topic"><w:basedOn w:val="Base"/><w:name w:val="Heading 2"/><w:pPr><w:jc w:val="center"/></w:pPr></w:style>
    </w:styles>`,
    'numbering.xml': `<w:numbering xmlns:w="${w}">
      <w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:start w:val="7"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1)"/></w:lvl></w:abstractNum>
      <w:num w:numId="4"><w:abstractNumId w:val="3"/></w:num>
    </w:numbering>`
  })
  assert.match(html, /<h2 data-office-paragraph="0" style="color:#BE1234;text-align:center">季度<span style="font-weight:700;font-style:italic"> &amp; 目标/)
  assert.match(html, /data-marker="7\)"[^>]*>one<\/p>/)
  assert.match(html, /data-marker="8\)"[^>]*>two<\/p>/)
  assert.match(html, /<td colspan="2" rowspan="2" style="background:#1122FF"><p data-office-paragraph="4">Revenue/)
  assert.match(html, /data-office-paragraph="6">B/)
  assert.equal(html.match(/class="wb-docx-page"/g).length, 2)
})

test('Word keeps drawings and fields read-only and excludes external resources and untrusted styles', async t => {
  const html = await fixture(t, `
    <w:p><w:r><w:t>Picture</w:t><w:drawing><wp:extent cx="1270000"/><a:blip r:embed="pic"/></w:drawing></w:r></w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="external"/></w:drawing></w:r></w:p>
    <w:p><w:hyperlink r:id="link"><w:r><w:t>Link</w:t></w:r></w:hyperlink></w:p>
    <w:p><w:r><w:t>Line 1</w:t><w:br/><w:t>Line 2</w:t></w:r></w:p>
    <w:p><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Textbox</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>
    <w:p><w:r><w:rPr><w:rFonts w:ascii="bad';background:url(https://example.com)"/><w:color w:val="red;display:none"/></w:rPr><w:t>&lt;script&gt;</w:t></w:r></w:p>`, {
    '_rels/document.xml.rels': `<Relationships>
      <Relationship Type="rel/image" Id="pic" Target="media/picture.png"/>
      <Relationship Type="rel/image" Id="external" Target="https://example.com/tracker.png" TargetMode="External"/>
    </Relationships>`,
    'media/picture.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  })
  assert.match(html, /Picture<img src="data:image\/png;base64,[^"]+" alt="" style="width:100pt">/)
  assert.match(html, /Line 1<br>Line 2/)
  assert.match(html, /Link/)
  assert.match(html, /Textbox/)
  assert.doesNotMatch(html, /<script|example\.com|display:none/)
  assert.match(html, /data-office-paragraph="6">&lt;script&gt;/)
  assert.equal(html.match(/data-office-paragraph=/g).length, 1)
})

test('Word files missing their document part fall back to the structured viewer', async t => {
  const file = await tempFile(t)
  await fs.writeFile(file, await new JSZip().generateAsync({ type: 'nodebuffer' }))
  const render = await buildDocumentRenderPreview(file, 'docx')
  assert.equal(render.kind, 'structured')
  assert.equal(render.status, 'unavailable')
})

test('Word splits explicit page breaks inside a styled run and protects multi-paragraph fields', async t => {
  const html = await fixture(t, `
    <w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r></w:p>
    <w:p><w:r><w:t>Generated contents</w:t></w:r></w:p>
    <w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Before</w:t><w:br w:type="page"/><w:t>After</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden text</w:t></w:r></w:p>
    <w:p><w:r><w:t>Editable</w:t></w:r></w:p>`)
  assert.match(html, /<p>Generated contents<\/p>/)
  assert.match(html, /Before<\/span><\/p><\/article><article[^>]*><p><span style="font-weight:700">After/)
  assert.doesNotMatch(html, /Hidden text/)
  assert.match(html, /data-office-paragraph="5">Editable/)
  assert.equal(html.match(/data-office-paragraph=/g).length, 1)
})

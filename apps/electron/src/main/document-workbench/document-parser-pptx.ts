/**
 * PowerPoint (pptx) → DocumentNode[] parser.
 * Extracts slide text from XML via JSZip.
 */
import type { DocumentNode } from './document-types.js'
import { loadPresentation, loadRels, zipXml } from './pptx-package.js'

export async function parsePptxToNodes (buffer: Buffer): Promise<DocumentNode[]> {
  let nodeCounter = 0
  const nextId = () => `ppt_${++nodeCounter}`
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buffer)
  const { slidePaths: slideFiles } = await loadPresentation(zip)
  const nodes: DocumentNode[] = []

  for (let i = 0; i < slideFiles.length; i++) {
    const doc = await zipXml(zip, slideFiles[i])
    if (!doc) continue
    const mediaByRid = await loadRels(zip, slideFiles[i])
    const slideMedia = new Set<string>()
    for (const blip of Array.from(doc.getElementsByTagName('a:blip'))) {
      const rid = blip.getAttribute('r:embed') || blip.getAttribute('r:link')
      const target = rid && mediaByRid.get(rid)
      if (target && /\/media\//i.test(target)) slideMedia.add(target)
    }

    const slideNode: DocumentNode = {
      id: nextId(),
      type: 'slide',
      text: `幻灯片 ${i + 1}`,
      level: 0,
      pageIndex: i + 1,
      children: []
    }

    // Count all paragraphs, including empty ones, just as the editor does.
    for (const [paragraphIndex, paragraph] of Array.from(doc.getElementsByTagName('a:p')).entries()) {
      const para = Array.from(paragraph.getElementsByTagName('a:t')).map(t => t.textContent).join('').trim()
      if (!para) continue
      slideNode.children!.push({
        id: nextId(),
        type: 'paragraph',
        text: para,
        level: 1,
        pageIndex: i + 1,
        meta: { pptxSlideParagraphIndex: paragraphIndex }
      })
    }

    if (slideNode.children!.length === 0) {
      slideNode.children!.push({
        id: nextId(),
        type: 'paragraph',
        text: '(无文本内容)',
        level: 1,
        pageIndex: i + 1
      })
    }

    // 图片占位节点追加在段落之后，保持段落节点 id 稳定。
    for (const mediaPath of [...slideMedia].sort()) {
      slideNode.children!.push({
        id: nextId(),
        type: 'image_placeholder',
        text: mediaPath.split('/').pop() || mediaPath,
        level: 1,
        pageIndex: i + 1,
        meta: { mediaPath }
      })
    }

    nodes.push(slideNode)
  }

  return nodes
}

/** PPTX traversal shared by the HTML preview and the document selection model. */
import path from 'node:path'
import { DOMParser, type Document as XmlDocument } from '@xmldom/xmldom'
import type JSZip from 'jszip'

export async function zipXml (zip: JSZip, zipPath: string): Promise<XmlDocument | null> {
  const file = zip.file(zipPath)
  if (!file) return null
  try {
    return new DOMParser().parseFromString(await file.async('string'), 'application/xml')
  } catch {
    return null
  }
}

export async function loadRels (zip: JSZip, partPath: string): Promise<Map<string, string>> {
  const base = path.posix.dirname(partPath)
  const doc = await zipXml(zip, `${base}/_rels/${path.posix.basename(partPath)}.rels`)
  const targets = new Map<string, string>()
  if (doc) {
    for (const rel of Array.from(doc.getElementsByTagNameNS('*', 'Relationship'))) {
      const id = rel.getAttribute('Id')
      const target = rel.getAttribute('Target')
      if (id && target && rel.getAttribute('TargetMode') !== 'External') {
        targets.set(id, path.posix.resolve('/', base, target).slice(1))
      }
    }
  }
  return targets
}

export async function loadPresentation (zip: JSZip): Promise<{ presentation: XmlDocument | null; slidePaths: string[] }> {
  const presentation = await zipXml(zip, 'ppt/presentation.xml')
  const rels = await loadRels(zip, 'ppt/presentation.xml')
  const list = presentation?.getElementsByTagNameNS('*', 'sldIdLst')[0]
  const slidePaths: string[] = []
  if (list) {
    for (const slide of Array.from(list.getElementsByTagNameNS('*', 'sldId'))) {
      const id = Array.from(slide.attributes).find(attr => attr.localName === 'id' && attr.namespaceURI)
      const target = id && rels.get(id.value)
      if (target) slidePaths.push(target)
    }
  }

  if (!slidePaths.length) {
    slidePaths.push(...Object.keys(zip.files)
      .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })))
  }
  return { presentation, slidePaths }
}

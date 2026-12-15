import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  DOMParser,
  XMLSerializer,
  type Document as XmlDocument,
  type Element as XmlElement,
  type Node as XmlNode
} from '@xmldom/xmldom'
import JSZip from 'jszip'
import { editPdf } from './pdf-edit.js'
import sharp from 'sharp'
import type {
  DocumentEditImagePayload,
  DocumentEditOperation,
  DocxInsertImageOperation,
  DocxReplaceTextOperation,
  PdfEditOperation
} from '../../shared/document-edit-types.js'

const WORD_NAMESPACE = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const RELATIONSHIP_NAMESPACE = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE_RELATIONSHIP_NAMESPACE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const CONTENT_TYPES_NAMESPACE = 'http://schemas.openxmlformats.org/package/2006/content-types'
const IMAGE_RELATIONSHIP_TYPE = `${OFFICE_RELATIONSHIP_NAMESPACE}/image`
const EMU_PER_INCH = 914400

function clamp (value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function getAttribute (element: XmlElement, qualifiedName: string, localName: string): string {
  return element.getAttribute(qualifiedName) || element.getAttribute(localName) || ''
}

function setWordText (paragraph: XmlElement, value: string): void {
  const textNodes = Array.from(paragraph.getElementsByTagName('w:t'))
  if (textNodes.length === 0) {
    const run = paragraph.ownerDocument!.createElementNS(WORD_NAMESPACE, 'w:r')
    const text = paragraph.ownerDocument!.createElementNS(WORD_NAMESPACE, 'w:t')
    run.appendChild(text)
    paragraph.appendChild(run)
    textNodes.push(text)
  }

  const first = textNodes[0]
  while (first.firstChild) first.removeChild(first.firstChild)
  first.appendChild(paragraph.ownerDocument!.createTextNode(value))
  first.setAttribute('xml:space', 'preserve')

  for (const textNode of textNodes.slice(1)) {
    while (textNode.firstChild) textNode.removeChild(textNode.firstChild)
  }
}

function nextRelationshipId (relationships: XmlElement[]): string {
  const used = new Set(relationships.map(item => getAttribute(item, 'Id', 'Id')))
  let index = 1
  while (used.has(`rId${index}`)) index++
  return `rId${index}`
}

function nextMediaName (zip: JSZip, extension: string): string {
  let index = 1
  while (zip.file(`word/media/edit-image-${index}.${extension}`)) index++
  return `edit-image-${index}.${extension}`
}

function ensureImageContentType (contentTypesDocument: XmlDocument, extension: string, mimeType: string): void {
  const defaults = Array.from(contentTypesDocument.getElementsByTagName('Default'))
  if (defaults.some(item => getAttribute(item, 'Extension', 'Extension').toLowerCase() === extension)) return
  const element = contentTypesDocument.createElementNS(CONTENT_TYPES_NAMESPACE, 'Default')
  element.setAttribute('Extension', extension)
  element.setAttribute('ContentType', mimeType)
  if (!contentTypesDocument.documentElement) throw new Error('Invalid DOCX content types XML')
  contentTypesDocument.documentElement.appendChild(element)
}

function createImageParagraph (
  document: XmlDocument,
  relationshipId: string,
  fileName: string,
  widthEmu: number,
  heightEmu: number,
  drawingId: number
): XmlNode {
  const parser = new DOMParser()
  const imageDocument = parser.parseFromString([
    `<w:p xmlns:w="${WORD_NAMESPACE}" xmlns:r="${OFFICE_RELATIONSHIP_NAMESPACE}">`,
    '<w:r><w:drawing>',
    `<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0">`,
    `<wp:extent cx="${widthEmu}" cy="${heightEmu}"/>`,
    `<wp:docPr id="${drawingId}" name="${escapeXml(fileName)}"/>`,
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">',
    '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">',
    '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">',
    `<pic:nvPicPr><pic:cNvPr id="${drawingId}" name="${escapeXml(fileName)}"/><pic:cNvPicPr/></pic:nvPicPr>`,
    `<pic:blipFill><a:blip r:embed="${relationshipId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`,
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`,
    '</pic:pic></a:graphicData></a:graphic>',
    '</wp:inline></w:drawing></w:r></w:p>'
  ].join(''), 'application/xml')
  if (!imageDocument.documentElement) throw new Error('Failed to build the DOCX image element')
  return document.importNode(imageDocument.documentElement, true)
}

function escapeXml (value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

async function applyDocxImageOperation (
  zip: JSZip,
  document: XmlDocument,
  relationshipsDocument: XmlDocument,
  contentTypesDocument: XmlDocument,
  paragraphs: XmlElement[],
  operation: DocxInsertImageOperation,
  drawingId: number
): Promise<void> {
  const anchor = paragraphs[operation.paragraphIndex]
  if (!anchor?.parentNode) throw new Error(`Word paragraph ${operation.paragraphIndex} does not exist`)

  const relationshipsRoot = relationshipsDocument.documentElement
  if (!relationshipsRoot) throw new Error('Invalid DOCX relationships XML')
  const relationshipElements = Array.from(relationshipsDocument.getElementsByTagName('Relationship'))
  const relationshipId = nextRelationshipId(relationshipElements)
  const extension = operation.image.mimeType === 'image/png' ? 'png' : 'jpg'
  const mediaName = nextMediaName(zip, extension)
  const bytes = operation.image.bytes instanceof Uint8Array ? operation.image.bytes : new Uint8Array(operation.image.bytes)
  zip.file(`word/media/${mediaName}`, bytes)

  const relationship = relationshipsDocument.createElementNS(RELATIONSHIP_NAMESPACE, 'Relationship')
  relationship.setAttribute('Id', relationshipId)
  relationship.setAttribute('Type', IMAGE_RELATIONSHIP_TYPE)
  relationship.setAttribute('Target', `media/${mediaName}`)
  relationshipsRoot.appendChild(relationship)
  ensureImageContentType(contentTypesDocument, extension, operation.image.mimeType)

  const metadata = await sharp(Buffer.from(bytes)).metadata()
  const sourceWidth = metadata.width || operation.image.width || 1
  const sourceHeight = metadata.height || operation.image.height || 1
  const widthInches = clamp(operation.widthInches || 4, 0.5, 6.5)
  const heightInches = widthInches * (sourceHeight / sourceWidth)
  const imageParagraph = createImageParagraph(
    document,
    relationshipId,
    mediaName,
    Math.round(widthInches * EMU_PER_INCH),
    Math.round(heightInches * EMU_PER_INCH),
    drawingId
  )
  anchor.parentNode.insertBefore(imageParagraph, anchor.nextSibling)
}

async function editDocx (source: Buffer, operations: DocumentEditOperation[]): Promise<Buffer> {
  const zip = await JSZip.loadAsync(source)
  const documentXml = await zip.file('word/document.xml')?.async('string')
  if (!documentXml) throw new Error('The DOCX file is missing word/document.xml')

  const relationshipPath = 'word/_rels/document.xml.rels'
  const relationshipsXml = await zip.file(relationshipPath)?.async('string')
    || `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${RELATIONSHIP_NAMESPACE}"/>`
  const contentTypesXml = await zip.file('[Content_Types].xml')?.async('string')
  if (!contentTypesXml) throw new Error('The DOCX file is missing [Content_Types].xml')

  const parser = new DOMParser()
  const document = parser.parseFromString(documentXml, 'application/xml')
  const relationshipsDocument = parser.parseFromString(relationshipsXml, 'application/xml')
  const contentTypesDocument = parser.parseFromString(contentTypesXml, 'application/xml')
  const paragraphs = Array.from(document.getElementsByTagName('w:p'))

  for (const operation of operations) {
    if (operation.type !== 'docx_replace_text') continue
    const paragraph = paragraphs[operation.paragraphIndex]
    if (!paragraph) throw new Error(`Word paragraph ${operation.paragraphIndex} does not exist`)
    setWordText(paragraph, operation.afterText)
  }

  const imageOperations = operations
    .filter((operation): operation is DocxInsertImageOperation => operation.type === 'docx_insert_image')
    .sort((left, right) => right.paragraphIndex - left.paragraphIndex)
  let drawingId = 10000
  for (const operation of imageOperations) {
    await applyDocxImageOperation(
      zip,
      document,
      relationshipsDocument,
      contentTypesDocument,
      paragraphs,
      operation,
      drawingId++
    )
  }

  const serializer = new XMLSerializer()
  zip.file('word/document.xml', serializer.serializeToString(document))
  zip.file(relationshipPath, serializer.serializeToString(relationshipsDocument))
  zip.file('[Content_Types].xml', serializer.serializeToString(contentTypesDocument))
  const output = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  await JSZip.loadAsync(output)
  return output
}

async function atomicWriteFile (outputPath: string, content: Uint8Array, exclusive: boolean): Promise<void> {
  const temporaryPath = `${outputPath}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporaryPath, content, { flag: 'wx' })
    if (exclusive) {
      await fs.link(temporaryPath, outputPath)
      await fs.rm(temporaryPath, { force: true }).catch(() => {})
    } else await fs.rename(temporaryPath, outputPath)
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function calculateDocumentSha256 (filePath: string): Promise<string> {
  return createHash('sha256').update(await fs.readFile(filePath)).digest('hex')
}

export async function readDocumentEditImage (filePath: string): Promise<DocumentEditImagePayload> {
  if ((await fs.stat(filePath)).size > 32 * 1024 * 1024) throw new Error('PDF_IMAGE_LIMIT')
  let bytes: Buffer = await fs.readFile(filePath)
  const metadata = await sharp(bytes).metadata()
  if ((metadata.width || 0) * (metadata.height || 0) > 40_000_000) throw new Error('PDF_IMAGE_LIMIT')
  if (metadata.orientation && metadata.orientation !== 1) {
    bytes = await sharp(bytes).rotate().toBuffer()
    if (metadata.orientation >= 5) [metadata.width, metadata.height] = [metadata.height, metadata.width]
  }
  const mimeType = metadata.format === 'png' ? 'image/png' : metadata.format === 'jpeg' ? 'image/jpeg' : null
  if (!mimeType) throw new Error('Only PNG and JPEG images are supported')
  return {
    fileName: path.basename(filePath),
    mimeType,
    bytes: new Uint8Array(bytes),
    width: metadata.width || 1,
    height: metadata.height || 1
  }
}

export async function exportDocumentCopy (
  sourcePath: string,
  outputPath: string,
  fileType: 'pdf' | 'docx',
  operations: DocumentEditOperation[],
  options: { sourceSha256?: string; exclusive?: boolean } = {}
): Promise<void> {
  if (path.resolve(sourcePath).toLowerCase() === path.resolve(outputPath).toLowerCase()) {
    throw new Error('The edited document must be saved as a copy')
  }
  if (operations.length === 0) throw new Error('There are no document changes to save')

  const [from, to] = await Promise.all([fs.stat(sourcePath), fs.stat(outputPath).catch(() => null)])
  if (to && from.dev === to.dev && from.ino === to.ino) throw new Error('The edited document must be saved as a copy')
  const source = await fs.readFile(sourcePath)
  if (options.sourceSha256 && createHash('sha256').update(source).digest('hex') !== options.sourceSha256) {
    throw new Error('DOCUMENT_SOURCE_CHANGED')
  }
  if (fileType === 'pdf') {
    if (operations.some(operation => !operation.type.startsWith('pdf_'))) {
      throw new Error('The edit session contains operations for another document format')
    }
    await atomicWriteFile(outputPath, await editPdf(source, operations as PdfEditOperation[]), !!options.exclusive)
    return
  }
  if (fileType === 'docx') {
    if (operations.some(operation => !operation.type.startsWith('docx_'))) {
      throw new Error('The edit session contains operations for another document format')
    }
    if (path.extname(sourcePath).toLowerCase() !== '.docx') {
      throw new Error('Legacy .doc files must be converted to .docx before editing')
    }
    await atomicWriteFile(outputPath, await editDocx(source, operations), !!options.exclusive)
    return
  }
  throw new Error(`Editing ${fileType} documents is not supported`)
}

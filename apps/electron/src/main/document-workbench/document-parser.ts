/**
 * Document parser service — converts Office / PDF files into structured DocumentArtifact.
 * Delegates to format-specific parsers that produce DocumentNode trees.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { DocumentArtifact, DocumentFileType, DocumentNode } from './document-types.js'
import { readWorkbook } from './workbook-client.js'
import { parseWordToNodes } from './document-parser-word.js'
import { parsePptxToNodes } from './document-parser-pptx.js'
import { parsePdfToNodes } from './document-parser-pdf.js'
import { parseMarkdownToNodes } from './document-parser-markdown.js'
import { isImageFilePath } from '../../shared/image-file-types.js'
import { MAX_RICH_MARKDOWN_LENGTH, textDocumentType } from '../../shared/text-document.js'
import { t } from '../i18n/main-i18n.js'

interface ParseDocumentBufferOptions {
  fileName: string
  filePath?: string
  fileSize?: number
}

const EXTENSION_TYPE_MAP: Record<string, DocumentFileType> = {
  '.pdf': 'pdf',
  '.xlsx': 'xlsx',
  '.xls': 'xlsx',
  '.docx': 'docx',
  '.doc': 'docx',
  '.pptx': 'pptx',
  '.ppt': 'pptx'
}

export function detectDocumentType (filePath: string): DocumentFileType {
  if (isImageFilePath(filePath)) return 'image'
  const ext = path.extname(filePath).toLowerCase()
  return EXTENSION_TYPE_MAP[ext] || textDocumentType(filePath) || 'unknown'
}

export function isSupportedDocument (filePath: string): boolean {
  return detectDocumentType(filePath) !== 'unknown'
}

function generateId (): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function flattenNodeText (nodes: DocumentNode[]): string {
  const parts: string[] = []
  for (const node of nodes) {
    if (node.text) parts.push(node.text)
    if (node.children) {
      parts.push(flattenNodeText(node.children))
    }
  }
  return parts.join('\n')
}

async function parseDocumentNodes (fileType: DocumentFileType, buffer: Buffer): Promise<DocumentNode[]> {
  switch (fileType) {
    case 'docx':
      return parseWordToNodes(buffer)
    case 'pptx':
      return parsePptxToNodes(buffer)
    case 'pdf':
      return parsePdfToNodes(buffer)
    default:
      throw new Error(`未实现的解析器: ${fileType}`)
  }
}

function readTextDocument (buffer: Buffer): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    if (!text.includes('\0')) return text
  } catch {
    // Do not silently replace undecodable bytes in a document offered for edit.
  }
  throw new Error(t('mainDialog.textDocEncoding'))
}

function textNodes (source: string): DocumentNode[] {
  // Group short lines together to keep the artifact small even for large CSVs.
  const nodes: DocumentNode[] = []
  for (let start = 0; start < source.length;) {
    let end = Math.min(source.length, start + 8192)
    if (end < source.length) {
      const line = source.slice(start, end).lastIndexOf('\n')
      if (line > 4096) end = start + line + 1
      else if (/[\uD800-\uDBFF]/.test(source[end - 1])) end--
    }
    nodes.push({ id: `text_${nodes.length}`, type: 'paragraph', text: source.slice(start, end), level: 0, pageIndex: 1 })
    start = end
  }
  return nodes
}

async function parseWorkbook (
  input: string | Buffer, options: ParseDocumentBufferOptions, excerpt: boolean
): Promise<DocumentArtifact> {
  const fileName = path.basename(options.fileName)
  const result = await readWorkbook(input, excerpt)
  return {
    id: generateId(),
    filePath: options.filePath ? path.resolve(options.filePath) : fileName,
    fileName, fileType: 'xlsx',
    fileSize: options.fileSize ?? (typeof input === 'string' ? (await fs.stat(input)).size : input.byteLength),
    ...result,
    plainText: (result.excerptOnly ? '[工作表节选，未包含全部数据]\n' : '') + flattenNodeText(result.nodes),
    importedAt: new Date().toISOString()
  }
}

export async function parseDocumentBuffer (buffer: Buffer, options: ParseDocumentBufferOptions): Promise<DocumentArtifact> {
  const fileName = path.basename(options.fileName)
  const fileType = detectDocumentType(fileName)
  if (fileType === 'unknown') throw new Error(`不支持的文件格式: ${path.extname(fileName)}`)

  if (fileType === 'xlsx') return parseWorkbook(buffer, options, true)
  let nodes: DocumentNode[]
  let plainText: string
  if (textDocumentType(fileName)) {
    const source = readTextDocument(buffer)
    const rich = fileType === 'md' && source.length <= MAX_RICH_MARKDOWN_LENGTH
    nodes = rich ? parseMarkdownToNodes(source) : textNodes(source)
    plainText = rich ? flattenNodeText(nodes) : source
  } else if (fileType === 'image') {
    nodes = [{
      id: generateId(),
      type: 'image_placeholder',
      text: fileName,
      level: 0,
      pageIndex: 1,
      meta: { fileName }
    }]
    plainText = ''
  } else {
    nodes = await parseDocumentNodes(fileType, buffer)
    plainText = flattenNodeText(nodes)
  }

  return {
    id: generateId(),
    filePath: options.filePath ? path.resolve(options.filePath) : fileName,
    fileName,
    fileSize: options.fileSize ?? buffer.byteLength,
    fileType,
    ...(/\.(docx|pptx)$/i.test(fileName)
      ? { sourceSha256: createHash('sha256').update(buffer).digest('hex') }
      : {}),
    plainText,
    nodes,
    importedAt: new Date().toISOString()
  }
}

/**
 * Parse any supported document file into a structured DocumentArtifact.
 */
export async function parseDocument (filePath: string, options: { excerpt?: boolean } = {}): Promise<DocumentArtifact> {
  const resolvedPath = path.resolve(filePath)
  const stat = await fs.stat(resolvedPath)
  if (!stat.isFile()) throw new Error(`路径不是一个文件: ${resolvedPath}`)

  const fileType = detectDocumentType(resolvedPath)
  if (fileType === 'unknown') throw new Error(`不支持的文件格式: ${path.extname(resolvedPath)}`)

  if (fileType === 'xlsx') {
    return parseWorkbook(resolvedPath, {
      fileName: path.basename(resolvedPath), filePath: resolvedPath, fileSize: stat.size
    }, !!options.excerpt)
  }
  const buffer = await fs.readFile(resolvedPath)
  return parseDocumentBuffer(buffer, {
    fileName: path.basename(resolvedPath),
    filePath: resolvedPath,
    fileSize: stat.size
  })
}

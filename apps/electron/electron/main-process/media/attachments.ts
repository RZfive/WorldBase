import fs from 'node:fs/promises'
import path from 'node:path'
import { detectDocumentType, parseDocument, parseDocumentBuffer, isSupportedDocument } from '../../../src/main/document-workbench/document-parser.js'
import { t } from '../../../src/main/i18n/main-i18n.js'
import {
  INLINE_CHAT_FILE_BYTES, INLINE_CHAT_TEXT_CHARS, type UploadedAttachmentResult
} from '../../../src/shared/chat-attachments.js'
import {
  TEXT_ATTACHMENT_EXTENSIONS,
  TEXT_ATTACHMENT_FILE_NAMES,
  TEXT_ATTACHMENT_MIME_PATTERN
} from '../constants.js'

export type { UploadedAttachmentResult } from '../../../src/shared/chat-attachments.js'

export interface UploadedAttachmentBufferPayload {
  fileName: string
  fileType?: string
  bytes: Uint8Array
}

export function isSupportedTextAttachment (fileName: string): boolean {
  const normalizedName = path.basename(fileName).toLowerCase()
  return TEXT_ATTACHMENT_FILE_NAMES.has(normalizedName) || TEXT_ATTACHMENT_EXTENSIONS.has(path.extname(normalizedName))
}

export function isLikelyTextAttachmentMimeType (fileType?: string): boolean {
  return typeof fileType === 'string' && TEXT_ATTACHMENT_MIME_PATTERN.test(fileType.trim())
}

export function looksLikeTextBuffer (buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096))
  if (sample.length === 0) return true

  let suspiciousByteCount = 0
  for (const byte of sample) {
    if (byte === 0) return false
    const isControl = byte < 32 && byte !== 9 && byte !== 10 && byte !== 13
    if (isControl) suspiciousByteCount++
  }

  return suspiciousByteCount / sample.length < 0.05
}

export function detectTextAttachmentType (fileName: string, fileType?: string): string {
  const normalizedName = path.basename(fileName).toLowerCase()
  if (TEXT_ATTACHMENT_FILE_NAMES.has(normalizedName)) {
    return normalizedName.replace(/^\./, '') || 'text'
  }

  const extension = path.extname(normalizedName).replace(/^\./, '')
  if (extension) return extension

  const normalizedMimeType = fileType?.trim().toLowerCase() || ''
  if (normalizedMimeType.includes('json')) return 'json'
  if (normalizedMimeType.includes('xml')) return 'xml'
  if (normalizedMimeType.includes('yaml')) return 'yaml'
  if (normalizedMimeType.includes('markdown')) return 'md'
  return 'text'
}

export function attachmentReference (filePath: string, size: number, fileName = path.basename(filePath)): UploadedAttachmentResult {
  const type = detectDocumentType(fileName)
  const fileType = type === 'unknown' ? path.extname(fileName).slice(1).toLowerCase() || 'file' : type
  return { filePath, fileName, size, fileType, content: '', mode: 'reference' }
}

function inlineContent (text: string, partial = false): Pick<UploadedAttachmentResult, 'content' | 'mode'> {
  const source = text.replace(/^\uFEFF/, '')
  const content = source.slice(0, INLINE_CHAT_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/, '')
  return partial || content.length < source.length ? { content, mode: 'excerpt' } : { content }
}

export async function readUploadedAttachmentFromBuffer (
  buffer: Buffer,
  options: { fileName: string; fileType?: string; filePath?: string }
): Promise<UploadedAttachmentResult> {
  const fileName = path.basename(options.fileName || '').trim()
  if (!fileName) throw new Error(t('mainDialog.attachmentMissingFileName'))
  if (buffer.byteLength > INLINE_CHAT_FILE_BYTES) throw new Error(t('mainDialog.attachmentUseLocalFile'))

  const meta = { filePath: options.filePath || '', fileName, size: buffer.byteLength }
  if (isSupportedDocument(fileName)) {
    const artifact = await parseDocumentBuffer(buffer, { fileName, fileSize: buffer.byteLength })
    return { ...meta, fileType: artifact.fileType, ...inlineContent(artifact.plainText, artifact.excerptOnly) }
  }

  if (!isSupportedTextAttachment(fileName) && !isLikelyTextAttachmentMimeType(options.fileType) && !looksLikeTextBuffer(buffer)) {
    throw new Error(t('mainDialog.unsupportedAttachmentFormat', { extension: path.extname(fileName) || 'unknown' }))
  }

  return { ...meta, fileType: detectTextAttachmentType(fileName, options.fileType), ...inlineContent(buffer.toString('utf8')) }
}

export async function readUploadedAttachmentFromPath (filePath: string): Promise<UploadedAttachmentResult> {
  const resolvedPath = path.resolve(filePath)
  const stat = await fs.stat(resolvedPath)
  if (!stat.isFile()) throw new Error(t('mainDialog.notAFile', { path: resolvedPath }))
  if (stat.size > INLINE_CHAT_FILE_BYTES) return attachmentReference(resolvedPath, stat.size)

  if (isSupportedDocument(resolvedPath)) {
    const artifact = await parseDocument(resolvedPath, { excerpt: true })
    return {
      filePath: resolvedPath,
      fileName: path.basename(resolvedPath),
      size: stat.size,
      fileType: artifact.fileType,
      ...inlineContent(artifact.plainText, artifact.excerptOnly)
    }
  }

  return readUploadedAttachmentFromBuffer(await fs.readFile(resolvedPath), {
    fileName: path.basename(resolvedPath), filePath: resolvedPath
  })
}

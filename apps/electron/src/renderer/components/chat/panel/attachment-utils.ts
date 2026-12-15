import {
  INLINE_CHAT_IMAGE_BYTES, INLINE_CHAT_FILE_BYTES, INLINE_CHAT_TEXT_CHARS, MAX_STAGED_CHAT_BYTES
} from '../../../../shared/chat-attachments.js'
import type { PendingAttachment, UploadedAttachmentResult } from './types'

export const MAX_ATTACHMENT_PREVIEW_TEXT_LENGTH = 180
export const MAX_IMAGE_ATTACHMENT_SIZE_BYTES = INLINE_CHAT_IMAGE_BYTES

export function formatFileSize (size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(1)} GB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

export function getElectronFilePath (file: File): string | null {
  // Modern Electron removed File.path. The isolated preload resolves native
  // picker, paste and drop files without reading their contents.
  const candidate = window.electronAPI?.getPathForFile
    ? window.electronAPI.getPathForFile(file)
    : (file as File & { path?: string }).path
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : null
}

export function isImageAttachment (file: File): boolean {
  return file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name)
}

export async function readFileAsDataUrl (file: File, fallbackErrorMessage?: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error || new Error(fallbackErrorMessage || `Unable to read file: ${file.name}`))
    reader.readAsDataURL(file)
  })
}

async function readFileAsUint8Array (file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer())
}

export async function readUploadedAttachment (file: File, unsupportedErrorMessage?: string, localFileHint?: string): Promise<UploadedAttachmentResult> {
  // Electron exposes the local path for picker/drop files. Read from disk in
  // the main process so large Office files are not copied through renderer IPC.
  const filePath = getElectronFilePath(file)
  if (filePath && window.electronAPI?.readUploadedAttachmentFile) {
    return window.electronAPI.readUploadedAttachmentFile(filePath)
  }

  if (file.size > INLINE_CHAT_FILE_BYTES) {
    if (file.size <= MAX_STAGED_CHAT_BYTES && window.electronAPI?.stageChatAttachment) {
      try {
        return await window.electronAPI.stageChatAttachment(file)
      } catch (error) {
        if (!localFileHint) throw error
      }
    }
    throw new Error(localFileHint || unsupportedErrorMessage || 'Choose the local file instead.')
  }

  if (window.electronAPI?.readUploadedAttachmentBuffer) {
    const bytes = await readFileAsUint8Array(file)
    return window.electronAPI.readUploadedAttachmentBuffer({
      fileName: file.name,
      fileType: file.type || undefined,
      bytes
    })
  }

  throw new Error(unsupportedErrorMessage || `This environment does not support reading attachments: ${file.name}`)
}

export function trimPreviewText (content: string, maxLength = MAX_ATTACHMENT_PREVIEW_TEXT_LENGTH): string {
  const normalized = content.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength)}…`
}

// Apply one text budget across the entire batch. Keep the actual pending files
// intact so removing an earlier attachment frees up space for the next one.
export function boundedAttachments (files: PendingAttachment[], excerptLabel = ''): PendingAttachment[] {
  let remaining = INLINE_CHAT_TEXT_CHARS
  return files.map(file => {
    if (file.mode === 'reference') return file
    const content = file.promptContent.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, '')
    remaining -= content.length
    if (content === file.promptContent) return file
    return {
      ...file, mode: 'excerpt', promptContent: content,
      previewText: [excerptLabel, trimPreviewText(content)].filter(Boolean).join(' · ')
    }
  })
}

export function buildUploadedFilesPrompt (files: PendingAttachment[]): string {
  return boundedAttachments(files).map(file => {
    const reference = file.mode === 'reference'
    const content = reference ? '' : file.promptContent
    const partial = file.mode === 'excerpt'
    if (!reference && !partial) {
      return `【用户附件：${file.name}】\n文件类型：${file.fileType.toUpperCase()}\n文件内容如下：\n${content}\n【附件结束】`
    }
    const local = /^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(file.filePath)
    const metadata = JSON.stringify({
      name: file.name, type: file.fileType, size: file.fileSizeLabel,
      ...(local ? { localPath: file.filePath } : {}),
      ...(file.temporaryId ? { temporary: true } : {})
    })
    const status = content ? '仅附部分提取内容，未包含全文。' : '仅引用文件，未读取正文。'
    const guidance = local
      ? '如需原文，请在现有权限内按需分段读取本地文件，无法读取时请说明。'
      : '没有可用的本地路径，如需完整内容请让用户选择本机文件。'
    return `【用户附件：${reference ? '本地引用' : '节选'}】\n${metadata}\n${status}${guidance}\n${content}\n【附件结束】`
  }).join('\n\n')
}

export function extractDocumentTagRefs (text: string, pattern: RegExp): { regionIds: string[]; normalizedText: string } {
  const regionIds = new Set<string>()
  const normalizedText = text.replace(pattern, (_match, regionId: string, rawLabel?: string) => {
    regionIds.add(regionId)
    const label = rawLabel?.trim() || '文档标签'
    return `文档标签「${label}」`
  })

  return {
    regionIds: Array.from(regionIds),
    normalizedText
  }
}

export function extractProjectTagRefs (text: string, pattern: RegExp): { projectId: string | null; normalizedText: string } {
  let projectId: string | null = null
  const normalizedText = text.replace(pattern, (_match, id: string) => {
    if (!projectId) projectId = id
    return ''
  }).replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n')
  return { projectId, normalizedText }
}

export function extractCodeTagRefs (text: string, pattern: RegExp): { normalizedText: string } {
  const normalizedText = text.replace(pattern, (_match, filePath: string, startLine: string, endLine?: string, rawLabel?: string) => {
    const range = endLine && endLine !== startLine ? `L${startLine}-L${endLine}` : `L${startLine}`
    const label = rawLabel?.trim() || `${filePath}#${range}`
    return `代码引用「${label}」`
  }).replace(/\n{3,}/g, '\n\n')

  return { normalizedText }
}

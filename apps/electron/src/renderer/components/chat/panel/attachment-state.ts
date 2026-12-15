import type { Ref } from 'vue'
import type { ComposerTranslation } from 'vue-i18n'
import {
  MAX_IMAGE_ATTACHMENT_SIZE_BYTES,
  formatFileSize,
  isImageAttachment,
  readFileAsDataUrl,
  readUploadedAttachment,
  trimPreviewText
} from './attachment-utils'
import { generateId } from './message-blocks'
import type { PendingAttachment, PendingImage } from './types'

interface ChatAttachmentStateOptions {
  t: ComposerTranslation
  inputText: Ref<string>
  pendingImages: Ref<PendingImage[]>
  pendingFiles: Ref<PendingAttachment[]>
  isUploadingFiles: Ref<boolean>
  uploadFeedback: Ref<string>
}

export async function discardTemporary (id: string) {
  // Already expired references need no further cleanup.
  await window.electronAPI?.discardStagedChatAttachment?.(id).catch(() => {})
}

export async function prepareChatAttachment (file: File, t: ComposerTranslation): Promise<PendingAttachment> {
  const uploaded = await readUploadedAttachment(
    file, t('chatUi.readAttachmentUnsupported', { name: file.name }), t('mainDialog.attachmentUseLocalFile')
  )
  const preview = trimPreviewText(uploaded.content)
  const modeLabel = uploaded.temporaryId ? t('chatUi.attachmentTemporary')
    : uploaded.mode === 'reference' ? t('chatUi.attachmentReference')
      : uploaded.mode === 'excerpt' ? t('chatUi.attachmentExcerpt') : ''
  return {
    id: generateId(),
    name: uploaded.fileName,
    filePath: uploaded.filePath,
    fileType: uploaded.fileType,
    fileSizeLabel: formatFileSize(uploaded.size),
    mode: uploaded.mode,
    temporaryId: uploaded.temporaryId,
    promptContent: uploaded.content,
    previewText: [modeLabel, preview].filter(Boolean).join(' · ')
  }
}

export function createChatAttachmentState (options: ChatAttachmentStateOptions) {
  const {
    t,
    inputText,
    pendingImages,
    pendingFiles,
    isUploadingFiles,
    uploadFeedback
  } = options

  async function addAttachments (files: File[]): Promise<void> {
    if (!files.length || isUploadingFiles.value) return
    const target = pendingFiles.value
    const problems: string[] = []
    isUploadingFiles.value = true
    uploadFeedback.value = ''

    try {
      for (const file of files) {
        if (pendingFiles.value !== target) break
        try {
          if (isImageAttachment(file) && file.size <= MAX_IMAGE_ATTACHMENT_SIZE_BYTES) {
            const base64 = await readFileAsDataUrl(file, t('chatUi.readFileFailed', { name: file.name }))
            if (pendingFiles.value === target) pendingImages.value.push({ base64, mimeType: file.type || 'image/png' })
            continue
          }
          const pending = await prepareChatAttachment(file, t)
          // A slow clipboard transfer must not leak into a different conversation.
          if (pendingFiles.value !== target) {
            if (pending.temporaryId) void discardTemporary(pending.temporaryId)
            break
          }
          target.push(pending)
        } catch (error) {
          problems.push(t('chatUi.uploadAddFailed', { name: file.name, message: (error as Error).message }))
        }
      }
    } finally {
      if (pendingFiles.value === target) uploadFeedback.value = problems.join(' · ')
      isUploadingFiles.value = false
    }
  }

  function removeImage (index: number): void {
    pendingImages.value.splice(index, 1)
  }

  function removeFile (id: string): void {
    const index = pendingFiles.value.findIndex(file => file.id === id)
    if (index < 0) return
    const [removed] = pendingFiles.value.splice(index, 1)
    if (removed.temporaryId) void discardTemporary(removed.temporaryId)
    if (pendingFiles.value.length === 0) uploadFeedback.value = ''
  }

  function insertDocumentTag (tag: string): void {
    const spacer = inputText.value.length > 0 && !/\s$/.test(inputText.value) ? ' ' : ''
    inputText.value = `${inputText.value}${spacer}${tag} `
  }

  return {
    addAttachments,
    insertDocumentTag,
    removeFile,
    removeImage
  }
}

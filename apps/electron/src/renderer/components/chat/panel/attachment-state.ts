import { ref, toRaw, type Ref } from 'vue'
import type { ComposerTranslation } from 'vue-i18n'
import {
  MAX_IMAGE_ATTACHMENT_SIZE_BYTES,
  boundedAttachments,
  formatFileSize,
  isImageAttachment,
  readFileAsDataUrl,
  readUploadedAttachment,
  trimPreviewText
} from './attachment-utils'
import { generateId } from './message-blocks'
import type { PendingAttachment, PendingImage } from './types'

export type AttachmentPolicy = 'bot' | 'canvas' | 'quick'

interface ChatAttachmentStateOptions {
  policy?: AttachmentPolicy
  onPrepared?: (item: PendingImage | PendingAttachment, file: File) => void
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

  const imageSizes = new WeakMap<PendingImage, number>()
  async function prepareItem (file: File): Promise<PendingImage | PendingAttachment> {
    const policy = options.policy
    // Canvas media is imported by the workbench on submit. Use a local preview
    // without buffering a video, exporting a path, or duplicating the original.
    if (policy === 'canvas' && isCanvasMedia(file)) {
      if (!file.size || file.size > 100 * 1024 * 1024) throw new Error(t('chatUi.canvasAttachmentSize'))
      if (file.type.startsWith('image/')) return { base64: URL.createObjectURL(file), mimeType: file.type }
      return {
        id: generateId(), name: file.name, fileType: file.type, filePath: '',
        fileSizeLabel: formatFileSize(file.size), promptContent: '', previewText: ''
      }
    }
    if (isImageAttachment(file)) {
      if (policy === 'canvas') throw new Error(t('chatUi.readAttachmentUnsupported', { name: file.name }))
      if (policy === 'bot') {
        if (file.size > MAX_IMAGE_ATTACHMENT_SIZE_BYTES) throw new Error(t('chatUi.botDesk.imageTooLarge'))
        if (pendingImages.value.length >= 4) throw new Error(t('chatUi.botDesk.imageLimit'))
      }
      if (policy === 'quick') {
        const totalBytes = pendingImages.value.reduce((sum, image) =>
          sum + (imageSizes.get(toRaw(image)) || 0), file.size)
        if (pendingImages.value.length >= 4 || file.size > 6 * 1024 * 1024 || totalBytes > 20 * 1024 * 1024) {
          throw new Error(t('chatUi.quickAttachmentImageLimit'))
        }
      }
      if (file.size <= MAX_IMAGE_ATTACHMENT_SIZE_BYTES) {
        const base64 = await readFileAsDataUrl(file, t('chatUi.readFileFailed', { name: file.name }))
        if (policy === 'bot' && !/^data:image\/(?:png|jpe?g|gif|webp);base64,.+/i.test(base64)) {
          throw new Error(t('chatUi.botDesk.unsupportedImage'))
        }
        if (policy === 'quick' && !/^data:image\/(?:png|jpeg|gif|webp|avif);base64,.+/.test(base64)) {
          throw new Error(t('chatUi.quickAttachmentImageLimit'))
        }
        const image = { base64, mimeType: file.type || 'image/png' }
        if (policy === 'quick') imageSizes.set(image, file.size)
        return image
      }
    }
    const item = await prepareChatAttachment(file, t)
    if ((policy === 'quick' || policy === 'canvas') && (item.mode === 'reference' || !item.promptContent.trim())) {
      release(item)
      throw new Error(t('chatUi.attachmentTextRequired'))
    }
    return item
  }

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
          const item = await prepareItem(file)
          // A slow clipboard transfer must not leak into a different conversation.
          if (pendingFiles.value !== target) {
            release(item)
            break
          }
          options.onPrepared?.(item, file)
          if ('base64' in item) pendingImages.value.push(item)
          else target.push(item)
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
    const [removed] = pendingImages.value.splice(index, 1)
    if (removed) release(removed)
    if (!pendingImages.value.length && !pendingFiles.value.length) uploadFeedback.value = ''
  }

  function removeFile (id: string): void {
    const index = pendingFiles.value.findIndex(file => file.id === id)
    if (index < 0) return
    const [removed] = pendingFiles.value.splice(index, 1)
    release(removed)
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

function isCanvasMedia (file: File) {
  return /^(?:image|audio|video)\//.test(file.type)
}

function release (item: PendingImage | PendingAttachment) {
  if ('base64' in item) {
    if (item.base64.startsWith('blob:')) URL.revokeObjectURL(item.base64)
  } else if (item.temporaryId) void discardTemporary(item.temporaryId)
}

/** The main and side chats own drafts beyond the life of a component. Other
 * composers use the very same readers and controls with a local draft. */
export function createComposerAttachments (policy: AttachmentPolicy, t: ComposerTranslation, inputText: Ref<string>) {
  const pendingImages = ref<PendingImage[]>([])
  const pendingFiles = ref<PendingAttachment[]>([])
  const isUploadingFiles = ref(false)
  const uploadFeedback = ref('')
  const sources = new WeakMap<object, { file: File; index: number }>()
  let sequence = 0
  const actions = createChatAttachmentState({
    policy, t, inputText, pendingImages, pendingFiles, isUploadingFiles, uploadFeedback,
    onPrepared: (item, file) => {
      if (policy === 'canvas') sources.set(item, { file, index: sequence++ })
    }
  })
  function getAttachments () {
    const images = pendingImages.value
    const files = pendingFiles.value
    const originals = [...images, ...files].flatMap(item => sources.get(toRaw(item)) || [])
      .sort((a, b) => a.index - b.index).map(item => item.file)
    const documents = policy === 'canvas'
      ? files.filter(item => {
          const source = sources.get(toRaw(item))
          return !source || !isCanvasMedia(source.file)
        }) : files
    return { images, files: boundedAttachments(documents), originals }
  }
  function clearAttachments (sent = true) {
    // Bot messages may contain a staged file reference. The host expires it
    // after the model has had time to read it. Cancelled drafts release now.
    if (!sent || policy !== 'bot') pendingFiles.value.forEach(release)
    pendingImages.value.forEach(release)
    pendingImages.value = []
    pendingFiles.value = []
    uploadFeedback.value = ''
  }
  return { ...actions, pendingImages, pendingFiles, uploadFeedback, isUploadingFiles, getAttachments, clearAttachments }
}

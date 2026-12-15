// These are inline processing budgets, not maximum sizes for local references.
export const INLINE_CHAT_FILE_BYTES = 16 * 1024 * 1024
export const INLINE_CHAT_IMAGE_BYTES = 20 * 1024 * 1024
export const INLINE_CHAT_TEXT_CHARS = 100_000
export const CHAT_ATTACHMENT_CHUNK_BYTES = 1024 * 1024
export const MAX_STAGED_CHAT_BYTES = 512 * 1024 * 1024

export interface UploadedAttachmentResult {
  filePath: string
  fileName: string
  size: number
  fileType: string
  content: string
  mode?: 'reference' | 'excerpt'
  temporaryId?: string
}

// Only a generated transfer id crosses IPC. The caller cannot set a destination.
export type StageChatAttachmentRequest =
  | { action: 'begin'; name: string; size: number }
  | { action: 'chunk'; id: string; bytes: Uint8Array }
  | { action: 'finish' | 'cancel'; id: string }

export type StageChatAttachmentResult = { id: string; attachment?: UploadedAttachmentResult }

// One chunk in flight at a time provides backpressure even on a slow disk.
export async function stageChatAttachment (
  file: File,
  transfer: (request: StageChatAttachmentRequest) => Promise<StageChatAttachmentResult>
): Promise<UploadedAttachmentResult> {
  const { id } = await transfer({ action: 'begin', name: file.name, size: file.size })
  try {
    for (let offset = 0; offset < file.size; offset += CHAT_ATTACHMENT_CHUNK_BYTES) {
      const blob = file.slice(offset, offset + CHAT_ATTACHMENT_CHUNK_BYTES)
      await transfer({ action: 'chunk', id, bytes: new Uint8Array(await blob.arrayBuffer()) })
    }
    const { attachment } = await transfer({ action: 'finish', id })
    if (!attachment) throw new Error('Incomplete attachment transfer')
    return { ...attachment, temporaryId: id }
  } catch (error) {
    await transfer({ action: 'cancel', id }).catch(() => {})
    throw error
  }
}

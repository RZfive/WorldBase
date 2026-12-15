import { randomUUID } from 'node:crypto'
import fs, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { t } from '../../../src/main/i18n/main-i18n.js'
import {
  CHAT_ATTACHMENT_CHUNK_BYTES, INLINE_CHAT_FILE_BYTES, MAX_STAGED_CHAT_BYTES,
  type StageChatAttachmentRequest, type StageChatAttachmentResult
} from '../../../src/shared/chat-attachments.js'
import { attachmentReference } from './attachments.js'

const MAX_TRANSFERS = 2
const MAX_CACHE_BYTES = 2 * MAX_STAGED_CHAT_BYTES
const IDLE_MS = 60 * 1000
const LIFETIME_MS = 24 * 60 * 60 * 1000
const STAGED_NAME = /^attachment-[0-9a-f-]{36}\.[a-z0-9]{1,12}$/

interface Transfer {
  owner: number
  name: string
  size: number
  written: number
  path: string
  handle?: FileHandle
  timer?: NodeJS.Timeout
  busy: boolean
  complete: boolean
}

function unavailable () {
  return new Error(t('mainDialog.attachmentUseLocalFile'))
}

// For clipboard/browser files which have no local backing path. A transfer is
// owned by one renderer. It never takes a destination path or an arbitrary offset.
export class ChatAttachmentStaging {
  private readonly transfers = new Map<string, Transfer>()
  private readonly directory: string

  constructor (userData: string) {
    this.directory = path.join(userData, 'temporary-chat-attachments')
    void this.sweep().catch(() => {})
  }

  private async sweep () {
    // Recover orphaned files after an interrupted session, touching only our own
    // generated filenames, not sibling files or directories.
    const entries = await fs.readdir(this.directory, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !STAGED_NAME.test(entry.name)) continue
      const file = path.join(this.directory, entry.name)
      const stat = await fs.stat(file).catch(() => null)
      if (stat && Date.now() - stat.mtimeMs > LIFETIME_MS) await fs.unlink(file).catch(() => {})
    }
  }

  private expire (id: string, item: Transfer) {
    clearTimeout(item.timer)
    item.timer = setTimeout(() => { void this.remove(id) }, item.complete ? LIFETIME_MS : IDLE_MS)
    item.timer.unref()
  }

  private async remove (id: string) {
    const item = this.transfers.get(id)
    if (!item) return
    this.transfers.delete(id)
    clearTimeout(item.timer)
    await item.handle?.close().catch(() => {})
    await fs.unlink(item.path).catch(() => {})
  }

  async releaseOwner (owner: number) {
    await Promise.all(Array.from(this.transfers, ([id, item]) => item.owner === owner ? this.remove(id) : undefined))
  }

  private async begin (owner: number, name: string, size: number) {
    const entries = Array.from(this.transfers.values())
    if (!Number.isSafeInteger(size) || size <= INLINE_CHAT_FILE_BYTES || size > MAX_STAGED_CHAT_BYTES ||
      entries.filter(item => !item.complete).length >= MAX_TRANSFERS ||
      entries.reduce((sum, item) => sum + item.size, size) > MAX_CACHE_BYTES ||
      typeof name !== 'string' || !name.trim() || name.length > 255 || /[\\/\x00-\x1f]/.test(name)) {
      throw unavailable()
    }
    const id = randomUUID()
    const extension = /\.([a-z0-9]{1,12})$/i.exec(name)?.[1].toLowerCase() || 'bin'
    const item: Transfer = {
      owner, name, size, written: 0, busy: true, complete: false,
      path: path.join(this.directory, `attachment-${id}.${extension}`)
    }
    this.transfers.set(id, item)
    try {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 })
      item.handle = await fs.open(item.path, 'wx', 0o600)
      if (!this.transfers.has(id)) {
        await item.handle.close()
        await fs.unlink(item.path)
        throw unavailable()
      }
      item.busy = false
      this.expire(id, item)
      return { id }
    } catch {
      this.transfers.delete(id)
      throw unavailable()
    }
  }

  async receive (owner: number, request: StageChatAttachmentRequest): Promise<StageChatAttachmentResult> {
    if (request?.action === 'begin') return this.begin(owner, request.name, request.size)
    const id = request?.id
    const item = this.transfers.get(id)
    if (!item || item.owner !== owner || item.busy || !item.handle) throw unavailable()
    if (request.action === 'cancel') {
      await this.remove(id)
      return { id }
    }
    if (item.complete) throw unavailable()
    item.busy = true
    try {
      if (request.action === 'chunk') {
        const chunk = request.bytes
        if (!(chunk instanceof Uint8Array) || !chunk.byteLength || chunk.byteLength > CHAT_ATTACHMENT_CHUNK_BYTES ||
          item.written + chunk.byteLength > item.size) throw unavailable()
        await item.handle.writeFile(chunk)
        item.written += chunk.byteLength
        return { id }
      }
      if (request.action !== 'finish' || item.written !== item.size) throw unavailable()
      await item.handle.close()
      item.complete = true
      return { id, attachment: { ...attachmentReference(item.path, item.size, item.name), temporaryId: id } }
    } catch {
      await this.remove(id)
      throw unavailable()
    } finally {
      item.busy = false
      if (this.transfers.has(id)) this.expire(id, item)
    }
  }
}

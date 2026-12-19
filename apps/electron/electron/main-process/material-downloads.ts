import { app, session, webContents, type DownloadItem, type WebContents } from 'electron'
import { mkdtempSync } from 'node:fs'
import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  COLLECTION_PARTITION, isSocialPost, MATERIAL_MAX_BYTES, MATERIAL_TRANSFER_CHANNEL, materialSourceUrl,
  type MaterialFailure, type MaterialTransfer, type SiteDownloadRequest,
} from '@worldbase/creative-canvas/contracts/material-collection'
import { CollectionError, publicMaterialUrl, type MaterialResource } from './material-network.js'

type Receiver = (item: DownloadItem) => boolean
const receivers = new WeakMap<WebContents, Receiver>()

// The partition also contains invisible search windows. Deny all unsolicited
// downloads, including a second file triggered by the same gesture.
export function handleMaterialDownload (event: Electron.Event, item: DownloadItem, guest: WebContents) {
  if (!guest || !item.hasUserGesture() || !receivers.get(guest)?.(item)) event.preventDefault()
}

function deliveredByPage (item: DownloadItem, page: string) {
  try {
    const link = new URL(item.getURL())
    // Some sites generate an export in the browser. Only accept a file
    // Chromium is already downloading from the post's own origin.
    if (link.protocol === 'blob:') return link.origin === new URL(page).origin
    return publicMaterialUrl(link.href).protocol === 'https:'
  } catch { return false }
}

export async function receiveMaterialDownload (
  sender: WebContents, request: SiteDownloadRequest, signal: AbortSignal,
): Promise<MaterialResource> {
  signal.throwIfAborted()
  const guest = webContents.fromId(request.guestId)
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents !== sender ||
    guest.session !== session.fromPartition(COLLECTION_PARTITION)) throw new CollectionError('restricted')
  const here = () => !guest.isDestroyed() && !sender.isDestroyed() && guest.hostWebContents === sender &&
    isSocialPost(guest.getURL()) && materialSourceUrl(guest.getURL()) === request.source
  if (!here()) throw new CollectionError('restricted')
  if (receivers.has(guest)) throw new CollectionError('busy')

  let directory = ''
  let download: DownloadItem | undefined
  let cancel: () => void
  const check = () => { if (!here()) cancel() }
  try {
    return await new Promise<MaterialResource>((resolve, reject) => {
      const stop = (reason: MaterialFailure) => {
        reject(new CollectionError(reason))
        download?.cancel()
      }
      cancel = () => stop('cancelled')
      signal.addEventListener('abort', cancel, { once: true })
      guest.once('destroyed', cancel)
      guest.on('did-navigate', check)
      guest.on('did-navigate-in-page', check)
      receivers.set(guest, item => {
        if (directory || signal.aborted || !here()) return false
        if (!deliveredByPage(item, guest.getURL())) { stop('restricted'); return false }
        const type = item.getMimeType().split(';')[0].trim().toLowerCase()
        if (type && !/^(?:(?:video|image|audio)\/|application\/octet-stream$)/.test(type)) {
          stop('unsupported')
          return false
        }
        if (item.getTotalBytes() > MATERIAL_MAX_BYTES) { stop('tooLarge'); return false }
        try {
          directory = mkdtempSync(join(app.getPath('temp'), 'worldbase-media-'))
          // setSavePath has to run synchronously during will-download.
          const path = join(directory, 'attachment.bin')
          item.setSavePath(path)
          download = item
          const update = () => {
            const progress: MaterialTransfer = {
              id: request.id, received: item.getReceivedBytes(), total: item.getTotalBytes(),
            }
            if (Math.max(progress.received, progress.total) > MATERIAL_MAX_BYTES) return stop('tooLarge')
            if (!sender.isDestroyed()) sender.send(MATERIAL_TRANSFER_CHANNEL, progress)
          }
          item.on('updated', update)
          item.once('done', async (_event, state) => {
            download = undefined
            if (state !== 'completed') return stop(state === 'cancelled' ? 'cancelled' : 'unavailable')
            try {
              if ((await stat(path)).size > MATERIAL_MAX_BYTES) return stop('tooLarge')
              const data = await readFile(path, { signal })
              resolve({ data, type, url: request.source })
            } catch { stop('unavailable') }
          })
          update()
          return true
        } catch { stop('unavailable'); return false }
      })
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    guest.removeListener('destroyed', cancel!)
    guest.removeListener('did-navigate', check)
    guest.removeListener('did-navigate-in-page', check)
    receivers.delete(guest)
    if (directory) await rm(directory, { force: true, recursive: true, maxRetries: 3 })
  }
}

import { pool, type CoverSheet } from '../material-discovery'

/** The text service accepts a single optional image. Numbering public
 * thumbnails ties each piece of visible evidence to the matching title.
 * Never send original media, URLs, auth state or screenshots of a site. */
export const makeCoverSheet: CoverSheet = async (batch, send, signal) => {
  const ids = new Set<number>()
  const canvas = document.createElement('canvas')
  const columns = Math.min(4, batch.length)
  const width = 256
  const height = 208
  canvas.width = width * columns
  canvas.height = height * Math.ceil(batch.length / columns)
  const ctx = canvas.getContext('2d')
  if (!ctx) return { ids }
  ctx.fillStyle = '#1e2026'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.font = 'bold 20px sans-serif'
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(6500)])
  await pool(batch.map((_, index) => index), 4, timeout, async index => {
    const url = batch[index].hit.cover
    if (!url) return
    const file = await send({ type: 'thumbnail', url }, timeout)
    if (file.type !== 'file' || !file.mime.startsWith('image/') || timeout.aborted) return
    const blob = new Blob([new Uint8Array(file.bytes)], { type: file.mime })
    const bitmap = await createImageBitmap(blob).catch(() => undefined)
    if (!bitmap) return
    try {
      const x = index % columns * width
      const y = Math.floor(index / columns) * height
      const scale = Math.min((width - 6) / bitmap.width, (height - 6) / bitmap.height)
      const w = Math.round(bitmap.width * scale)
      const h = Math.round(bitmap.height * scale)
      ctx.drawImage(bitmap, x + (width - w) / 2, y + (height - h) / 2, w, h)
      ctx.fillStyle = '#101014'
      ctx.fillRect(x + 3, y + 3, 29, 28)
      ctx.fillStyle = '#fff'
      ctx.fillText(String(index + 1), x + 11, y + 24)
      ids.add(index + 1)
    } finally { bitmap.close() }
  })
  return ids.size && !signal.aborted ? { frame: canvas.toDataURL('image/jpeg', 0.84), ids } : { ids }
}

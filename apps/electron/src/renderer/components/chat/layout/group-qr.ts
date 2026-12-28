import { parseGroupCode } from '../../../../shared/official-groups.js'

export async function groupCodeFromImage (file: File): Promise<string | undefined> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024) return
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    const width = canvas.width = Math.round(bitmap.width * scale)
    const height = canvas.height = Math.round(bitmap.height * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx || !width || !height) return
    ctx.drawImage(bitmap, 0, 0, width, height)
    const { default: jsQR } = await import('jsqr')
    const result = jsQR(ctx.getImageData(0, 0, width, height).data, width, height)
    return result ? parseGroupCode(result.data) : undefined
  } finally {
    bitmap.close()
  }
}

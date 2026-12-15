// Regenerate the icons shipped with Electron. Run pnpm icons:generate from the
// repository root to update the Flutter assets at the same time.
import fs from 'node:fs'
import { macIcon, squareIcon } from './icon-artwork.mjs'

// Minimal ICO container around PNG blobs (PNG-embedded entries, Vista+).
function buildIco (pngs) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(pngs.length, 4)
  const entries = []
  let offset = 6 + pngs.length * 16
  for (const { size, data } of pngs) {
    const entry = Buffer.alloc(16)
    entry.writeUInt8(size >= 256 ? 0 : size, 0) // width
    entry.writeUInt8(size >= 256 ? 0 : size, 1) // height
    entry.writeUInt8(0, 2) // palette
    entry.writeUInt8(0, 3) // reserved
    entry.writeUInt16LE(1, 4) // color planes
    entry.writeUInt16LE(32, 6) // bits per pixel
    entry.writeUInt32LE(data.length, 8)
    entry.writeUInt32LE(offset, 12)
    offset += data.length
    entries.push(entry)
  }
  return Buffer.concat([header, ...entries, ...pngs.map(p => p.data)])
}

const publicDir = new URL('../public/', import.meta.url)
fs.writeFileSync(new URL('icon-mac.png', publicDir), await macIcon())
fs.writeFileSync(new URL('icon.png', publicDir), await squareIcon(256).toBuffer())
fs.writeFileSync(new URL('icon-small.png', publicDir), await squareIcon(24).toBuffer())

const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const icoPngs = []
for (const size of icoSizes) {
  icoPngs.push({ size, data: await squareIcon(size).toBuffer() })
}
fs.writeFileSync(new URL('icon.ico', publicDir), buildIco(icoPngs))

console.log('[generate-icons] wrote icon-mac.png, icon.png, icon-small.png and icon.ico (' + icoSizes.join('/') + ')')

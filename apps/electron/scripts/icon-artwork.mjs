// The packaged desktop app and Flutter launchers share the approved artwork.
import fs from 'node:fs'
import sharp from 'sharp'

const standard = fs.readFileSync(new URL('../build/icon-src.svg', import.meta.url))
const compact = fs.readFileSync(new URL('../build/icon-small.svg', import.meta.url))

export function iconSvg (pixels) {
  return pixels <= 24 ? compact : standard
}

export function squareIcon (size) {
  return sharp(iconSvg(size), { density: 96 }).resize(size, size).png()
}

// macOS icon grid (Big Sur template): 824px rounded square on a 1024px
// canvas, corner radius ≈ 185, ~100px margins.
const MAC_CANVAS = 1024
const MAC_BOX = 824
const MAC_MARGIN = (MAC_CANVAS - MAC_BOX) / 2
const MAC_RADIUS = 185

function roundedRect ({ inset = 0, offsetY = 0, fill = '#000000', opacity = 1 } = {}) {
  const x = MAC_MARGIN + inset
  const y = MAC_MARGIN + offsetY + inset
  const size = MAC_BOX - inset * 2
  return `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${MAC_RADIUS - inset}" fill="${fill}" fill-opacity="${opacity}"/>`
}

export async function macIcon (svgBuffer = standard) {
  // The full-bleed artwork extends slightly past the edge of the mask.
  const ART_SIZE = 860
  const artOffset = Math.round((MAC_CANVAS - ART_SIZE) / 2)
  const artwork = await sharp(svgBuffer, { density: 96 })
    .resize(ART_SIZE, ART_SIZE)
    .png()
    .toBuffer()
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${MAC_CANVAS}" height="${MAC_CANVAS}">${roundedRect()}</svg>`
  )
  // Baked soft drop shadow, as shipped in real Big Sur+ .icns assets.
  const shadow = await sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${MAC_CANVAS}" height="${MAC_CANVAS}">${roundedRect({ offsetY: 14, opacity: 0.28 })}</svg>`
    )
  ).blur(22).png().toBuffer()
  const masked = await sharp(artwork)
    .extend({ top: artOffset, bottom: artOffset, left: artOffset, right: artOffset })
    .composite([{ input: mask, blend: 'dest-in' }])
    .png()
    .toBuffer()
  return sharp(shadow)
    .composite([{ input: masked }])
    .png()
    .toBuffer()
}

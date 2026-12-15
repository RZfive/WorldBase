// Regenerate the mobile app icons from the same WorldBase mascot artwork as
// the Electron desktop build (apps/electron/build/icon-src.svg), so the
// installed app icon matches the desktop icon everywhere.
//
// - iOS AppIcon.appiconset: full-bleed square (the OS masks the corners).
// - Android legacy mipmaps: full-bleed square ic_launcher.png per density.
// - Android 8+ adaptive icon: SVG background color + the bare artwork
//   (SVG background rect stripped) centered in the foreground safe zone.
// - macOS Runner: uses the same rounded mask as the desktop app.
//
// Usage: node scripts/generate-icons.mjs
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { iconSvg, macIcon, squareIcon } from '../../electron/scripts/icon-artwork.mjs'

const mobileDir = fileURLToPath(new URL('../', import.meta.url))

// sharp is a dependency of the electron app; resolve it from there.
const requireFromElectron = createRequire(new URL('../../electron/package.json', import.meta.url))
const sharp = requireFromElectron('sharp')

// Split the full-bleed SVG into Android's two adaptive icon layers.
const source = iconSvg(1024).toString()
const background = source.match(/<rect\s+width="1024"\s+height="1024"\s+fill="(#[\da-f]{6})"\s*\/>/i)
if (!background) throw new Error('Missing solid 1024 × 1024 background in icon-src.svg')
const artSvg = Buffer.from(source.replace(background[0], ''))
// Adaptive-icon viewport shows the central ~72/108dp; keep the artwork inside
// it (with margin) so no launcher mask or parallax crop clips the mascot.
const FG_ART_RATIO = 0.6

async function renderForeground (canvas) {
  const art = Math.round(canvas * FG_ART_RATIO)
  const artPng = await sharp(artSvg, { density: 96 }).resize(art, art).png().toBuffer()
  return sharp({
    create: {
      width: canvas,
      height: canvas,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    }
  })
    .composite([{ input: artPng, gravity: 'centre' }])
    .png()
    .toBuffer()
}

async function generateIosIcons () {
  const dir = path.join(mobileDir, 'ios', 'Runner', 'Assets.xcassets', 'AppIcon.appiconset')
  const contents = JSON.parse(fs.readFileSync(path.join(dir, 'Contents.json'), 'utf8'))
  for (const image of contents.images) {
    const size = Math.round(parseFloat(image.size) * parseInt(image.scale, 10))
    await squareIcon(size).removeAlpha().toFile(path.join(dir, image.filename))
  }
  console.log(`iOS AppIcon: ${contents.images.length} entries updated`)
}

async function generateAndroidIcons () {
  const resDir = path.join(mobileDir, 'android', 'app', 'src', 'main', 'res')
  const densities = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 }
  for (const [density, size] of Object.entries(densities)) {
    const dir = path.join(resDir, `mipmap-${density}`)
    fs.mkdirSync(dir, { recursive: true })
    await squareIcon(size).toFile(path.join(dir, 'ic_launcher.png'))
    // Adaptive foreground canvas is 108dp regardless of launcher icon size.
    const fgCanvas = size * (108 / 48)
    fs.writeFileSync(
      path.join(dir, 'ic_launcher_foreground.png'),
      await renderForeground(fgCanvas)
    )
  }

  const anydpiDir = path.join(resDir, 'mipmap-anydpi-v26')
  fs.mkdirSync(anydpiDir, { recursive: true })
  fs.writeFileSync(
    path.join(anydpiDir, 'ic_launcher.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
`
  )

  const colorsPath = path.join(resDir, 'values', 'colors.xml')
  const colorEntry = `<color name="ic_launcher_background">${background[1]}</color>`
  const existing = /<color\s+name="ic_launcher_background"\s*>[^<]*<\/color>/
  const xml = fs.existsSync(colorsPath) ? fs.readFileSync(colorsPath, 'utf8')
    : '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n</resources>\n'
  fs.writeFileSync(colorsPath, existing.test(xml)
    ? xml.replace(existing, colorEntry)
    : xml.replace('</resources>', `    ${colorEntry}\n</resources>`))
  console.log('Android mipmaps + adaptive icon updated')
}

async function generateMacosIcons () {
  const dir = path.join(mobileDir, 'macos', 'Runner', 'Assets.xcassets', 'AppIcon.appiconset')
  const contents = JSON.parse(fs.readFileSync(path.join(dir, 'Contents.json'), 'utf8'))
  const squircle = sharp(await macIcon())
  const filenames = [...new Set(contents.images.map((image) => image.filename))]
  for (const filename of filenames) {
    const size = parseInt(filename.match(/app_icon_(\d+)\.png/)[1], 10)
    const icon = size <= 24 ? sharp(await macIcon(iconSvg(size))) : squircle.clone()
    await icon.resize(size, size).png().toFile(path.join(dir, filename))
  }
  console.log(`macOS AppIcon: ${filenames.length} sizes updated`)
}

await generateIosIcons()
await generateAndroidIcons()
await generateMacosIcons()

// Run with node scripts/generate-desktop-icons.mjs from apps/electron.
// Keep native menu and taskbar artwork ready before any renderer starts.
import sharp from 'sharp'
import { fileURLToPath } from 'node:url'
import { squareIcon } from './icon-artwork.mjs'

const directory = new URL('../public/', import.meta.url)
function raster (width, height, scale, elements) {
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">${elements}</svg>`)).png()
}

// A simplified silhouette of the winking W and orbit, in menu-bar points.
const mark = `
  <path d="M.8 8.8C.7 4.1 5.3 1.1 8.2 3.1C9.5 4 8.8 5.8 7.3 5.4C4 4.7 2.7 8.4 4.8 10.2C6.2 11.4 7.4 9.4 8.9 10.1C11 11.2 12.2 8.8 12.6 6.8C13 4.6 16 5.4 15.8 7.6C15.5 10.1 14.3 11.4 13.3 14C12.6 16 10.8 16.3 9.1 14.8C8.1 13.9 7.9 14.5 7.2 15.5C5.6 17.8 3.5 16.1 2.6 14C1.8 12.3 1 10.7.8 8.8"/>
  <ellipse cx="6.15" cy="7.5" rx="1" ry="1.45"/>
  <path d="M8.5 7.1Q9.3 5.8 10.5 6.7M7.6 8.5Q8.4 9.6 9.2 8.4" fill="none" stroke="black" stroke-linecap="round" stroke-width=".9"/>
  <circle cx="14" cy="2.55" r="1.95"/>
  <ellipse cx="14" cy="2.75" rx="3.3" ry=".64" transform="rotate(-19 14 2.75)"/> `
const alertMask = '<mask id="clip"><rect width="18" height="18" fill="white"/><circle cx="15.1" cy="14.6" r="3.45"/></mask>'

// Outline the digits so that the overlay is identical on machines without
// the same system fonts. The last cell is a compact 9+.
const paths = [
  'M5.25 5.7L8.4 3.8V12.3M5.6 12.3H11.1',
  'M5.1 6C5.6 2.8 10.65 2.9 10.65 6Q10.65 7.4 8.85 8.8L5.1 12.15H10.9',
  'M5.4 4.9C6.95 2.9 10.55 3.45 10.55 5.8Q10.55 7.8 7.85 7.8C12.8 7.8 11.1 14.45 5.1 11.65',
  'M9.65 12.3V3.8H8.8L4.65 9.5H11.4',
  'M10.35 3.9H5.9L5.45 7.6C12.8 4.95 12.1 15.35 5.1 11.6',
  'M10.1 4.1C6.5 2.7 4.5 6.45 5.4 10.35C6.3 13.9 11.1 12.65 10.85 9.65C10.7 6.9 7.4 6.3 5.45 8.75',
  'M5.1 3.95H11L6.95 12.3',
  'M8 7.85C4.25 7.85 4.55 3.65 8 3.65S11.75 7.85 8 7.85C3.95 7.85 4 12.4 8 12.4S12.05 7.85 8 7.85',
  'M5.9 11.9C9.5 13.3 11.5 9.55 10.6 5.65C9.7 2.1 4.9 3.35 5.15 6.35C5.3 9.1 8.6 9.7 10.55 7.25',
  'M3.9 11.7C6.9 12.9 8.5 9.55 7.65 5.9C7 3.05 2.95 3.55 3.2 6.6C3.35 9.1 6.15 9.7 7.65 7.35M9.4 8.1H13.25M11.325 6.1V10.1'
]
const cells = paths.map((d, index) =>
  `<g transform="translate(${16 * index})"><circle cx="8" cy="8" r="7.65" fill="#d72c39" stroke="white" stroke-width=".7"/><path d="${d}" stroke="white" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="${index === 9 ? 1.5 : 1.8}"/></g>`
).join('')

for (const scale of [1, 2]) {
  const file = name => fileURLToPath(new URL(name + (scale === 2 ? '@2x' : '') + '.png', directory))
  await raster(18, 18, scale, mark).toFile(file('trayTemplate'))
  await raster(18, 18, scale, alertMask + '<g mask="url(#clip)">' + mark + '</g><circle cx="15.1" cy="14.6" r="2.35"/>').toFile(file('trayAlertTemplate'))
  await raster(160, 16, scale, cells).toFile(file('taskbar-counts'))
  const marker = await raster(24, 24, scale, '<circle cx="19" cy="19" r="4.2" fill="#d72c39" stroke="white" stroke-width="1.6"/>').toBuffer()
  await squareIcon(24 * scale).composite([{ input: marker }]).toFile(file('trayAlert'))
}

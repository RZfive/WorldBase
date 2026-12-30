// From apps/electron, render the editable scene, then pack just the runtime textures.
// blender -b build/companion.blend -o //../.tmp/planet/planet-### -F PNG -a
// node scripts/pack-companion.mjs .tmp/planet
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const dir = process.argv[2]
if (!dir) throw new Error('Pass the directory containing planet-001.png through planet-096.png')
const output = name => fileURLToPath(new URL('../src/renderer/components/companion/' + name, import.meta.url))
const frame = index => resolve(dir, 'planet-' + String(index + 1).padStart(3, '0') + '.png')
const columns = 12
const rows = 8

async function atlas (size, name) {
  const tiles = []
  for (let i = 0; i < rows * columns; i++) {
    const input = await sharp(frame(i)).resize(size, size).png().toBuffer()
    tiles.push({ input, left: (i % columns) * size, top: Math.floor(i / columns) * size })
  }
  const create = { width: columns * size, height: rows * size, channels: 4, background: '#0000' }
  await sharp({ create }).composite(tiles).webp({ quality: 90, effort: 5 }).toFile(output(name))
}

await atlas(112, 'planet-mini.webp')
await atlas(288, 'planet-home.webp')
await sharp(frame(0)).webp({ quality: 93 }).toFile(output('planet.webp'))

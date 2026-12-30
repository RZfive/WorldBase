// 96 Blender frames, 12 columns. Load the larger sheet only on a companion page.
export const companionPortrait = new URL('./planet.webp', import.meta.url).href
export const companionAtlas = (mini: boolean) => mini
  ? new URL('./planet-mini.webp', import.meta.url).href
  : new URL('./planet-home.webp', import.meta.url).href

// The art is transparent. Leave the orbit clear of the edges, including
// the extra space above and below the small Dock button.
export function drawPlanet (
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  options: { time: number; energy: number; dark: boolean; mini: boolean; animated: boolean }
) {
  const { time, energy, dark, mini, animated } = options
  const frame = animated ? Math.floor(time * 20) % 96 : 0
  const tile = image.naturalWidth / (animated ? 12 : 1)
  const size = mini ? 113 : 121
  const lift = animated ? 2 * Math.sin(time * Math.PI / 1.2) + Math.max(0, energy - 1) * 5 : 0
  ctx.clearRect(-100, -100, 200, 200)
  if (!mini && animated) {
    // Incoming digits stay behind the planet and out of the small Dock icon.
    ctx.save()
    ctx.textAlign = 'center'
    ctx.font = '500 8px ui-monospace, monospace'
    ctx.fillStyle = dark ? '#8dcfff' : '#4760b8'
    for (let i = 0; i < 10; i++) {
      const t = (i * .317 + time * .31) % 1
      const x = (i % 2 ? -1 : 1) * (73 - 40 * t)
      const y = 38 * Math.sin(i * 13.7 + t * 2 + .3 * time)
      ctx.globalAlpha = Math.sin(Math.PI * t) * .43 * energy
      if (i % 3) {
        ctx.beginPath()
        ctx.arc(x, y, .9, 0, Math.PI * 2)
        ctx.fill()
      } else ctx.fillText(String(i % 2), x, y)
    }
    ctx.restore()
  }
  ctx.drawImage(image, frame % 12 * tile, Math.floor(frame / 12) * tile, tile, tile,
    -size / 2, -size / 2 - lift, size, size)
}

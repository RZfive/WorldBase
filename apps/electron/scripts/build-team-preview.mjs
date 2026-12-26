import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Standalone, non-networked version of the desktop chat demo. Only build the
// preview entry and keep Vite's real Vue/CSS transforms. Leave dist untouched.
const root = fileURLToPath(new URL('..', import.meta.url))
const destination = join(root, '../../.tmp/swarm-p2')
const result = await build({
  root,
  configFile: join(root, 'vite.config.ts'),
  define: { __INTLIFY_JIT_COMPILATION__: 'true' },
  logLevel: 'warn',
  plugins: [{
    name: 'single-team-preview',
    enforce: 'post',
    configResolved ({ build }) {
      build.rollupOptions.input = [join(root, 'preview-chat.html')]
      build.rollupOptions.output = { inlineDynamicImports: true }
      build.write = false
      build.cssCodeSplit = false
      build.assetsInlineLimit = 20 * 1024 * 1024
      build.chunkSizeWarningLimit = 50000
    }
  }]
})
const { output } = Array.isArray(result) ? result[0] : result
const css = output.filter(asset => asset.fileName.endsWith('.css')).map(asset => asset.source).join('\n')
const scripts = output.filter(asset => asset.type === 'chunk')
if (!css || scripts.length !== 1 || scripts[0].imports.length || scripts[0].dynamicImports.length) {
  throw new Error('Expected the desktop preview to produce a standalone module and stylesheet.')
}
const policy = [
  "default-src 'none'", "style-src 'unsafe-inline'", "script-src 'unsafe-inline' blob:",
  'img-src data: blob:', 'font-src data:', 'worker-src blob:', "connect-src 'none'"
].join('; ')
const html = [
  '<!doctype html><html lang="zh-CN" data-team="parallel"><head><meta charset="UTF-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<meta http-equiv="Content-Security-Policy" content="' + policy + '">',
  '<title>WorldBase · 分级协作与虚拟办公室 P2 · 离线演示</title>',
  '<style>' + css.replace(/<\/style/gi, '<\\/style') + '</style>',
  '</head><body style="margin:0"><div id="app"></div>',
  '<script type="module">' + scripts[0].code.replace(/<\/script/gi, '<\\/script') + '</script>',
  '</body></html>'
].join('\n')
await mkdir(destination, { recursive: true })
const filename = join(destination, 'worldbase-p2.html')
await writeFile(filename, html)
console.log(filename, Buffer.byteLength(html), 'bytes')

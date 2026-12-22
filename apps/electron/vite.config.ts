import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue({
    template: {
      compilerOptions: {
        isCustomElement: (tag) => tag === 'webview'
      }
    }
  }), {
    // PDF.js requests these resources by their original file names at runtime.
    name: 'pdf-viewer-resources',
    apply: 'build',
    buildStart () {
      const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
      for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        for (const name of readdirSync(join(root, dir))) {
          this.emitFile({ type: 'asset', fileName: 'pdfjs/' + dir + '/' + name, source: readFileSync(join(root, dir, name)) })
        }
      }
    }
  }],
  base: './',
  resolve: {
    dedupe: ['vue', 'vue-i18n'],
    alias: {
      '@': fileURLToPath(new URL('./src/renderer', import.meta.url))
    }
  },
  build: {
    rollupOptions: { input: ['index.html', 'desktop-panel.html'] },
    target: 'chrome140',
    cssTarget: 'chrome140',
    modulePreload: false,
    minify: 'esbuild'
  }
})

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { build } from 'esbuild'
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
    // Build the trusted libraries once. The renderer imports strings, never
    // an executable module from a user project or a per-project dev server.
    name: 'lightapp-runtime',
    resolveId (id) {
      if (['virtual:wb-react', 'virtual:wb-three', 'virtual:wb-pixi'].includes(id)) return '\0' + id
    },
    async load (id) {
      const entry = new Map([
        ['\0virtual:wb-react', "window.React=require('react');window.ReactDOM=require('react-dom/client')"],
        ['\0virtual:wb-three', "import * as THREE from 'three';window.THREE=THREE"],
        ['\0virtual:wb-pixi', "import * as PIXI from 'pixi.js';window.PIXI=PIXI"]
      ]).get(id)
      if (!entry) return
      const built = await build({
        stdin: { contents: entry, resolveDir: fileURLToPath(new URL('.', import.meta.url)) },
        bundle: true, write: false, target: 'chrome140', format: 'iife',
        minify: true, define: { 'process.env.NODE_ENV': '"production"' }
      })
      return 'export default ' + JSON.stringify(built.outputFiles[0].text)
    }
  }, {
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

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue({
    template: {
      compilerOptions: {
        isCustomElement: (tag) => tag === 'webview'
      }
    }
  })],
  base: './',
  resolve: {
    dedupe: ['vue', 'vue-i18n'],
    alias: {
      '@': fileURLToPath(new URL('./src/renderer', import.meta.url))
    }
  },
  build: {
    target: 'chrome140',
    cssTarget: 'chrome140',
    modulePreload: false,
    minify: 'esbuild'
  }
})

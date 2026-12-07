import type { RendererPlugin } from '@worldbase/plugin-sdk'
import type { Component } from 'vue'
import { creativeCanvasManifest } from './manifest'
import ImageStudio from './ui/ImageStudio.vue'

export const creativeCanvasRenderer = {
  manifest: creativeCanvasManifest,
  renderer: ImageStudio,
} satisfies RendererPlugin<Component>

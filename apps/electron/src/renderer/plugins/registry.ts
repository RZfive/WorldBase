import { createPluginRegistry } from '@worldbase/plugin-sdk'
import type { RendererPlugin } from '@worldbase/plugin-sdk'
import { creativeCanvasRenderer } from '@worldbase/creative-canvas/renderer'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { inject, provide } from 'vue'
import type { Component } from 'vue'
import { createCreativeCanvasHost } from './creative-canvas-host'
import { chatMediaKey } from './chat-media'

interface WorkbenchView {
  component: Component
  provideHost?: () => void
}

export const workbenchPlugins = createPluginRegistry<RendererPlugin<WorkbenchView>>([
  {
    manifest: creativeCanvasRenderer.manifest,
    renderer: {
      component: creativeCanvasRenderer.renderer,
      provideHost: () => provide(canvasHostKey, {
        ...createCreativeCanvasHost(window.electronAPI),
        imageQueue: inject(chatMediaKey, null)?.imageQueue,
      }),
    },
  },
])

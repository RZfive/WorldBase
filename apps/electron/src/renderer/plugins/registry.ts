import { createPluginRegistry } from '@worldbase/plugin-sdk'
import type { RendererPlugin } from '@worldbase/plugin-sdk'
import { creativeCanvasRenderer } from '@worldbase/creative-canvas/renderer'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { inject, provide } from 'vue'
import type { Component } from 'vue'
import type { DesktopSnapshot } from '../../shared/desktop-notifications'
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
        observeQueue () {
          const api = window.electronAPI?.desktopNotifications
          let active = true
          let latest: DesktopSnapshot | undefined
          const read = () => {
            const result = latest?.rows.find(row => row.target.kind === 'studio' && row.unread)
            if (active && result && document.hasFocus() && document.visibilityState === 'visible') api?.viewed(result.target)
          }
          const off = api?.onChange(state => {
            latest = state
            read()
          })
          window.addEventListener('focus', read)
          document.addEventListener('visibilitychange', read)
          void api?.getState().then(state => {
            if (!latest) { latest = state; read() }
          }).catch(() => { /* The next desktop update retries the receipt. */ })
          return () => {
            active = false
            off?.()
            window.removeEventListener('focus', read)
            document.removeEventListener('visibilitychange', read)
          }
        },
      }),
    },
  },
])

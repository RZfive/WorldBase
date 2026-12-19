<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useMutationObserver } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import {
  buildHtmlPreviewDocument,
  currentHtmlPreviewTheme,
  readHtmlPreviewThemeVariables,
  type HtmlPreviewTheme
} from '../html-preview'

const props = defineProps<{ code: string }>()

const { t } = useI18n()
const MIN_HEIGHT = 72
const MAX_HEIGHT = 520
const DEFAULT_HEIGHT = 180

const theme = ref<HtmlPreviewTheme>(currentHtmlPreviewTheme())
if (typeof document !== 'undefined') {
  useMutationObserver(document.documentElement, () => {
    theme.value = currentHtmlPreviewTheme()
  }, { attributes: true, attributeFilter: ['data-theme'] })
}

// Read the theme only when the code changes. Later theme switches are sent
// over postMessage so the running demo keeps its interaction state.
const srcdoc = computed(() => {
  const initialTheme = currentHtmlPreviewTheme()
  return buildHtmlPreviewDocument(props.code, {
    theme: initialTheme,
    vars: readHtmlPreviewThemeVariables(initialTheme)
  })
})

const iframe = ref<HTMLIFrameElement | null>(null)
const frameHeight = ref(DEFAULT_HEIGHT)

function sendTheme (): void {
  const target = iframe.value?.contentWindow
  if (!target) return
  const current = currentHtmlPreviewTheme()
  target.postMessage({
    type: 'worldbase-html-preview-host',
    event: 'theme',
    theme: current,
    vars: readHtmlPreviewThemeVariables(current)
  }, '*')
}

function handleIframeLoad (): void {
  sendTheme()
}

function handleMessage (event: MessageEvent): void {
  if (!iframe.value || event.source !== iframe.value.contentWindow) return
  const data = event.data as { type?: unknown; event?: unknown; height?: unknown } | null
  if (!data || data.type !== 'worldbase-html-preview') return
  if (data.event === 'ready') sendTheme()
  if (data.event === 'resize' && typeof data.height === 'number' && Number.isFinite(data.height)) {
    const next = Math.ceil(data.height)
    if (next > 0) frameHeight.value = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, next))
  }
}

const frameStyle = computed(() => ({ height: `${frameHeight.value}px` }))

onMounted(() => window.addEventListener('message', handleMessage))
onBeforeUnmount(() => window.removeEventListener('message', handleMessage))
watch(theme, sendTheme)
watch(() => props.code, () => {
  frameHeight.value = DEFAULT_HEIGHT
})
</script>

<template>
  <div class="html-preview-inline">
    <!-- No card chrome: the widget sits directly in the message flow. -->
    <iframe ref="iframe" class="html-preview-frame" :srcdoc="srcdoc"
      sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy"
      :title="$t('chatUi.htmlPreview')" :style="frameStyle" @load="handleIframeLoad" />
  </div>
</template>

<style scoped>
.html-preview-inline {
  display: block;
  width: 100%;
  min-width: 0;
}
.html-preview-frame {
  display: block;
  width: 100%;
  min-width: 0;
  border: 0;
  background: transparent;
}
</style>

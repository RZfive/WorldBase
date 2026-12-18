<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useMutationObserver } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import hljs from 'highlight.js'
import { Check, Copy, Eye, FileCode2, Maximize2, RotateCw } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import { copyTextToClipboard } from '../export-utils'
import {
  buildHtmlPreviewDocument,
  currentHtmlPreviewTheme,
  readHtmlPreviewThemeVariables,
  type HtmlPreviewTheme
} from '../html-preview'
import HtmlPreviewDialog from './HtmlPreviewDialog.vue'

const props = withDefaults(defineProps<{
  code: string
  mode?: 'inline' | 'preview'
}>(), { mode: 'inline' })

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
const highlighted = computed(() => hljs.highlight(props.code, { language: 'html', ignoreIllegals: true }).value)

const iframe = ref<HTMLIFrameElement | null>(null)
const frameHeight = ref(DEFAULT_HEIGHT)
const showingCode = ref(false)
const dialogOpen = ref(false)
const reloadNonce = ref(0)
const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | undefined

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
  if (props.mode !== 'inline') return
  if (data.event === 'resize' && typeof data.height === 'number' && Number.isFinite(data.height)) {
    const next = Math.ceil(data.height)
    if (next > 0) frameHeight.value = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, next))
  }
}

async function copyCode (): Promise<void> {
  try {
    await copyTextToClipboard(props.code)
    copied.value = true
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copyTimer = undefined
      copied.value = false
    }, 1600)
  } catch {
    // Clipboard denial leaves the copy button unchanged.
  }
}

function reloadFrame (): void {
  frameHeight.value = DEFAULT_HEIGHT
  reloadNonce.value += 1
}

const frameStyle = computed(() => props.mode === 'inline' ? { height: `${frameHeight.value}px` } : {})

onMounted(() => window.addEventListener('message', handleMessage))
onBeforeUnmount(() => {
  window.removeEventListener('message', handleMessage)
  if (copyTimer) clearTimeout(copyTimer)
})
watch(theme, sendTheme)
watch(() => props.code, () => {
  frameHeight.value = DEFAULT_HEIGHT
  showingCode.value = false
})
</script>

<template>
  <div v-if="props.mode === 'inline'" class="html-preview-card" :class="{ 'showing-code': showingCode }">
    <div class="html-preview-header">
      <span class="html-preview-badge">
        <FileCode2 :size="14" :stroke-width="1.8" aria-hidden="true" />
        <span>{{ $t('chatUi.htmlPreviewBadge') }}</span>
      </span>
      <div class="html-preview-actions">
        <UiButton variant="ghost" size="icon-xs" class="html-preview-action" data-export-ignore="true" type="button"
          :aria-label="showingCode ? $t('chatUi.htmlPreviewShowPreview') : $t('chatUi.htmlPreviewShowCode')"
          :title="showingCode ? $t('chatUi.htmlPreviewShowPreview') : $t('chatUi.htmlPreviewShowCode')"
          @click="showingCode = !showingCode">
          <Eye v-if="showingCode" :size="15" :stroke-width="1.8" aria-hidden="true" />
          <FileCode2 v-else :size="15" :stroke-width="1.8" aria-hidden="true" />
        </UiButton>
        <UiButton variant="ghost" size="icon-xs" class="html-preview-action" data-export-ignore="true" type="button"
          :disabled="showingCode" :aria-label="$t('chatUi.htmlPreviewReload')" :title="$t('chatUi.htmlPreviewReload')"
          @click="reloadFrame">
          <RotateCw :size="15" :stroke-width="1.8" aria-hidden="true" />
        </UiButton>
        <UiButton variant="ghost" size="icon-xs" class="html-preview-action" data-export-ignore="true" type="button"
          :aria-label="copied ? $t('chatUi.copied') : $t('chatUi.copy')" :title="copied ? $t('chatUi.copied') : $t('chatUi.copy')"
          @click="copyCode">
          <Check v-if="copied" :size="15" :stroke-width="1.8" aria-hidden="true" />
          <Copy v-else :size="15" :stroke-width="1.8" aria-hidden="true" />
        </UiButton>
        <UiButton variant="ghost" size="icon-xs" class="html-preview-action" data-export-ignore="true" type="button"
          :aria-label="$t('chatUi.expand')" :title="$t('chatUi.expand')" @click="dialogOpen = true">
          <Maximize2 :size="15" :stroke-width="1.8" aria-hidden="true" />
        </UiButton>
      </div>
    </div>
    <div v-show="!showingCode" class="html-preview-canvas">
      <iframe :key="reloadNonce" ref="iframe" class="html-preview-frame" :srcdoc="srcdoc"
        sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy"
        :title="$t('chatUi.htmlPreview')" :style="frameStyle" @load="handleIframeLoad" />
    </div>
    <div v-show="showingCode" class="html-preview-code">
      <pre><code class="hljs language-html" v-html="highlighted"></code></pre>
    </div>
    <HtmlPreviewDialog :code="dialogOpen ? props.code : null" @close="dialogOpen = false" />
  </div>
  <div v-else class="html-preview-embedded">
    <iframe ref="iframe" class="html-preview-frame preview" :srcdoc="srcdoc"
      sandbox="allow-scripts" referrerpolicy="no-referrer"
      :title="$t('chatUi.htmlPreview')" @load="handleIframeLoad" />
  </div>
</template>

<style scoped>
.html-preview-card {
  display: block;
  width: 100%;
  min-width: 0;
  border: 1px solid color-mix(in srgb, var(--app-text-muted) 18%, transparent);
  border-radius: var(--ui-radius-panel);
  corner-shape: var(--ui-corner-shape, superellipse(1.5));
  background: color-mix(in srgb, var(--app-text-muted) 6%, transparent);
  overflow: hidden;
}
.html-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 12px 4px 18px;
}
.html-preview-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--app-text-strong);
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 650;
  line-height: 1.5;
}
.html-preview-badge svg { flex: 0 0 14px; width: 14px; height: 14px; }
.html-preview-actions { display: flex; align-items: center; gap: 2px; }
.html-preview-action { width: 28px; height: 28px; min-height: 0; padding: 0; }
.html-preview-action :deep(svg) { width: 15px; height: 15px; }
.html-preview-canvas { padding: 4px 12px 12px; min-width: 0; }
.html-preview-frame {
  display: block;
  width: 100%;
  min-width: 0;
  border: 0;
  background: transparent;
}
.html-preview-embedded {
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
  flex: 1 1 auto;
}
.html-preview-frame.preview {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
}
.html-preview-code { padding: 4px 12px 12px; min-width: 0; }
.html-preview-code pre {
  margin: 0;
  padding: 12px 14px;
  max-height: 440px;
  overflow: auto;
  border: 1px solid color-mix(in srgb, var(--app-text-muted) 18%, transparent);
  border-radius: var(--ui-radius-sm);
  background: color-mix(in srgb, var(--app-text-muted) 6%, transparent);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre;
  tab-size: 2;
}
.html-preview-code pre code {
  display: block;
  padding: 0;
  border: 0;
  background: transparent;
  font: inherit;
  color: var(--app-text);
}
@media (max-width: 600px) {
  .html-preview-header { padding: 8px 8px 4px 12px; }
  .html-preview-canvas, .html-preview-code { padding-left: 10px; padding-right: 10px; }
}
</style>

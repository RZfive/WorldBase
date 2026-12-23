<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import DocumentImagePreview from './DocumentImagePreview.vue'
import DocumentHtmlPreview from './DocumentHtmlPreview.vue'
import DocumentMarkdownPreview from './DocumentMarkdownPreview.vue'
import DocumentPdfPreview from './DocumentPdfPreview.vue'
import DocumentPreview from './DocumentPreview.vue'
import DocumentWorkbookPreview from './DocumentWorkbookPreview.vue'

interface RenderAssetPayload {
  mimeType: string
  bytes: Uint8Array
}

const props = defineProps<{
  artifact: DocumentArtifactDTO
  readOnly?: boolean
  tabId: string
  selections: DocumentSelectionDTO[]
}>()

const emit = defineEmits<{
  (e: 'dirty', value: boolean): void
  (e: 'openCopy', path: string): void
  (e: 'openOriginal'): void
  (e: 'surface', root: HTMLElement | null): void
  (e: 'highlightSelection', payload: { nodeIds?: string[]; text: string; pageIndex?: number }): void
}>()

const textPreview = ref<InstanceType<typeof DocumentMarkdownPreview>>()
defineExpose({ editSelection: (text: string) => textPreview.value?.editSelection(text) })
const renderAsset = ref<RenderAssetPayload | null>(null)
const htmlContent = ref('')
const markdownSource = ref('')
const imageObjectUrl = ref('')
const renderLoading = ref(false)
const renderError = ref('')
let renderLoadToken = 0
const { t } = useI18n()

function clearImageObjectUrl (): void {
  if (!imageObjectUrl.value) return
  URL.revokeObjectURL(imageObjectUrl.value)
  imageObjectUrl.value = ''
}

onBeforeUnmount(() => {
  renderLoadToken += 1
  clearImageObjectUrl()
})

async function loadRenderAsset () {
  const token = ++renderLoadToken
  const render = props.artifact.render
  renderAsset.value = null
  htmlContent.value = ''
  markdownSource.value = ''
  renderLoading.value = false
  clearImageObjectUrl()

  if (!render || render.kind === 'workbook' || render.kind === 'structured' || render.status !== 'ready' || !window.electronAPI?.getDocumentRenderData) {
    renderError.value = render?.status === 'unavailable' ? (render.error || '') : ''
    return
  }

  renderLoading.value = true
  renderError.value = ''

  try {
    const asset = await window.electronAPI.getDocumentRenderData(props.artifact.id) as RenderAssetPayload | null
    if (token !== renderLoadToken) return
    if (!asset) {
      renderError.value = render.error || t('chatUi.documentRenderUnavailableFallback')
      return
    }

    if (render.kind === 'pdf') {
      renderAsset.value = asset
    } else if (render.kind === 'image') {
      const imageBytes = new Uint8Array(asset.bytes)
      imageObjectUrl.value = URL.createObjectURL(new Blob([imageBytes], {
        type: asset.mimeType || render.mimeType || 'application/octet-stream'
      }))
    } else if (render.kind === 'html' || render.kind === 'markdown') {
      const decoded = new TextDecoder('utf-8', {
        ignoreBOM: render.kind === 'markdown', fatal: render.kind === 'markdown'
      }).decode(asset.bytes)
      if (render.kind === 'html') {
        htmlContent.value = decoded
      } else {
        renderAsset.value = asset
        markdownSource.value = decoded
      }
    }
  } catch (error) {
    if (token !== renderLoadToken) return
    renderAsset.value = null
    htmlContent.value = ''
    markdownSource.value = ''
    clearImageObjectUrl()
    renderError.value = (error as Error).message
  } finally {
    if (token === renderLoadToken) renderLoading.value = false
  }
}

watch(() => `${props.artifact.id}:${props.artifact.render?.generatedAt || ''}`, () => {
  void loadRenderAsset()
}, { immediate: true })
</script>

<template>
  <div class="document-render-host">
    <DocumentWorkbookPreview
      v-if="artifact.render?.kind === 'workbook' && artifact.render.status === 'ready'"
      :key="`${artifact.id}:${artifact.render.generatedAt}`"
      :artifact-id="artifact.id"
      :sheets="artifact.render.sheets ?? []"
      @open-original="emit('openOriginal')"
    />
    <div v-else-if="renderLoading" class="render-state">{{ $t('chatUi.preparingRealFilePreview') }}</div>
    <div v-else-if="imageObjectUrl && props.artifact.render?.kind === 'image'" class="render-surface">
      <DocumentImagePreview :src="imageObjectUrl" :file-name="props.artifact.fileName" :file-size="props.artifact.fileSize" />
    </div>
    <div v-else-if="renderAsset && props.artifact.render?.kind === 'pdf'" class="render-surface">
      <DocumentPdfPreview
        :key="`${props.artifact.id}:${props.artifact.render?.generatedAt || ''}:pdf`"
        :read-only="readOnly"
        :pdf-bytes="renderAsset.bytes"
        :artifact-id="props.artifact.id"
        @dirty="emit('dirty', $event)"
        @open-copy="emit('openCopy', $event)"
        :selections="props.selections"
        @highlight-selection="emit('highlightSelection', $event)"
      />
    </div>
    <div v-else-if="htmlContent && props.artifact.render?.kind === 'html'" class="render-surface">
      <DocumentHtmlPreview
        :key="`${props.artifact.id}:${props.artifact.render?.generatedAt || ''}:html`"
        :html-content="htmlContent"
        @surface="emit('surface', $event)"
        :selections="props.selections"
      />
    </div>
    <div v-else-if="renderAsset && props.artifact.render?.kind === 'markdown'" class="render-surface">
      <DocumentMarkdownPreview
        ref="textPreview"
        :tab-id="props.tabId"
        :key="`${props.artifact.id}:${props.artifact.render?.generatedAt || ''}:markdown`"
        :read-only="readOnly"
        :markdown-source="markdownSource"
        :file-path="props.artifact.ephemeral ? undefined : props.artifact.filePath"
        :artifact-id="props.artifact.id"
        :file-name="props.artifact.fileName"
        @dirty="emit('dirty', $event)"
        :selections="props.selections"
      />
    </div>
    <div v-else class="render-surface">
      <div v-if="renderError" class="render-warning">{{ renderError }}</div>
      <DocumentPreview
        :nodes="props.artifact.nodes"
        :selections="props.selections"
      />
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.document-render-host {
  display: flex;
  flex: 1;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.render-surface {
  display: flex;
  flex: 1;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-height: 100%;
}

.render-state {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 240px;
  padding: 18px;
  @apply text-muted-foreground [background:var(--app-panel-subtle)] rounded-[var(--ui-radius-control)];
}

.render-warning {
  margin-bottom: 12px;
  padding: 10px 12px;
  @apply rounded-[var(--ui-radius-control)] text-[#92400e];
  background: color-mix(in srgb, #f59e0b 14%, var(--app-panel-subtle));
  border: 1px solid color-mix(in srgb, #f59e0b 28%, transparent);
  @apply text-ui-caption;
}

.render-surface:has(> .render-warning) { overflow: auto; }
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import DocumentRenderHost from '../blocks/DocumentRenderHost.vue'
import DocumentImagePreview from '../blocks/DocumentImagePreview.vue'
import DocumentMarkdownPreview from '../blocks/DocumentMarkdownPreview.vue'
import LocalFileOverview from '../../workspace/tabs/LocalFileOverview.vue'
import { copyTextToClipboard } from '../export-utils'
import type { BotPreview } from '../panel/bot-workspace'
import { canOpenLocally, isBinaryOutput } from '../../../../shared/local-file-link'
import type { FolderWorkspaceReadResult } from '../../../../shared/folder-workspace-types'
import { textDocumentType } from '../../../../shared/text-document'
import { classifyWorkFile } from '../../../../shared/work-file-kind'
import { isImageFilePath } from '../../../../shared/image-file-types'

const props = defineProps<{ preview: BotPreview }>()
const emit = defineEmits<{ close: []; follow: [path: string] }>()
const { t } = useI18n()
const path = computed(() => props.preview.file?.filePath || props.preview.path)
const name = computed(() => path.value.split(/[\\/]/).at(-1) || path.value)
const artifact = shallowRef<DocumentArtifactDTO>()
const source = shallowRef<FolderWorkspaceReadResult>()
const loading = ref(false)
const failed = ref(false)
const actionError = ref('')
const copied = ref(false)
let timer: ReturnType<typeof setTimeout>
onBeforeUnmount(() => clearTimeout(timer))

watch(() => props.preview, async (target, _, cleanup) => {
  let active = true
  cleanup(() => { active = false })
  source.value = undefined
  artifact.value = undefined
  failed.value = loading.value = copied.value = false
  actionError.value = ''
  const file = target.file
  const api = window.electronAPI
  if (!api || file?.kind !== 'file') return
  const filePath = file.filePath
  loading.value = true
  try {
    if (classifyWorkFile(filePath) === 'document') {
      const imported = (await api.importDocument(filePath)).artifact
      if (!active) return
      const rendered = imported.render?.status !== 'ready'
        ? await api.ensureDocumentRenderPreview?.(imported.id).catch(() => null) : null
      if (active) artifact.value = rendered || imported
    } else if (!isBinaryOutput(filePath) || isImageFilePath(filePath)) {
      // Only read the requested file. The existing workspace reader caps
      // large text and image previews and returns a self-contained image URL.
      const root = filePath.slice(0, -name.value.length)
      const result = await api.readFolderWorkspaceFile(root, name.value)
      if (active && result.kind !== 'binary') source.value = result
    }
  } catch {
    if (active) failed.value = true
  } finally {
    if (active) loading.value = false
  }
}, { immediate: true })

async function act (action: 'open' | 'copy' | 'reveal') {
  const current = path.value
  actionError.value = ''
  try {
    if (action === 'copy') {
      await copyTextToClipboard(current)
      if (current !== path.value) return
      copied.value = true
      clearTimeout(timer)
      timer = setTimeout(() => { copied.value = false }, 1500)
    } else {
      if (!window.electronAPI?.localFileAction) throw new Error()
      await window.electronAPI.localFileAction(current, action)
    }
  } catch (error) {
    if (current !== path.value) return
    actionError.value = action === 'copy' ? t('chatUi.docCopyFailed')
      : (error instanceof Error && error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')) || t('chatUi.fileInvalid')
  }
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="emit('close')">
      <template #title>{{ name }}</template>
      <div class="preview-backdrop" @click.self="emit('close')">
        <UiDialogSurface>
          <section class="bot-file-preview">
            <header>
              <div class="filename"><strong>{{ name }}</strong><small :title="path" dir="auto">{{ path }}</small></div>
              <template v-if="preview.file && (source || artifact)">
                <UiButton v-if="canOpenLocally(path)" size="sm" variant="secondary" :aria-label="t('chatUi.fileOpenLocal')" :title="t('chatUi.fileOpenLocal')" @click="act('open')">
                  <UiIcon name="arrow-up-right" /><span>{{ t('chatUi.fileOpenLocal') }}</span>
                </UiButton>
                <UiButton size="icon-sm" variant="ghost" :aria-label="t('chatUi.fileReveal')" :title="t('chatUi.fileReveal')" @click="act('reveal')"><UiIcon name="folder-open" /></UiButton>
                <UiButton size="icon-sm" variant="ghost" :aria-label="t('chatUi.docCopyPath')" :title="t('chatUi.docCopyPath')" @click="act('copy')"><UiIcon :name="copied ? 'check' : 'copy'" /></UiButton>
              </template>
              <UiButton size="icon-sm" variant="ghost" :aria-label="t('common.close')" :title="t('common.close')" @click="emit('close')"><UiIcon name="x" /></UiButton>
            </header>
            <p v-if="preview.version" role="status">
              {{ t('chatUi.botHistory.' + preview.version) }}
              <UiButton v-if="preview.currentPath" size="xs" variant="link" @click="emit('follow', preview.currentPath)">{{ t('chatUi.botHistory.current') }}</UiButton>
            </p>
            <p v-if="actionError || preview.error" role="alert">{{ actionError || preview.error }}</p>
            <p v-if="source?.truncated" role="status">{{ t('chatUi.contentTruncated') }}</p>
            <div v-if="!preview.error && (loading || !preview.file)" role="status" class="busy">{{ t('common.loading') }}</div>
            <div v-else-if="artifact" class="document">
              <DocumentRenderHost :artifact="artifact" :tab-id="artifact.id" :selections="[]" read-only @open-original="act('open')" />
            </div>
            <DocumentImagePreview v-else-if="source?.imageDataUrl" :src="source.imageDataUrl" :file-name="name" :file-size="source.size" />
            <DocumentMarkdownPreview v-else-if="source && textDocumentType(name)" :key="path" :file-name="name" :file-path="path"
              :artifact-id="path" :markdown-source="source.content" :selections="[]" read-only />
            <pre v-else-if="source">{{ source.content || t('chatUi.textDocEmpty') }}</pre>
            <template v-else-if="preview.file">
              <p v-if="failed" role="alert">{{ t('chatUi.documentRenderUnavailableFallback') }}</p>
              <LocalFileOverview :tab="{ id: path, kind: 'document', state: { filePath: path } }" />
            </template>
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
.preview-backdrop { position: fixed; inset: 0; z-index: 2250; display: grid; place-items: center; background: rgb(14 19 34 / 30%); backdrop-filter: blur(4px); -webkit-app-region: no-drag; }
.bot-file-preview { display: flex; flex-direction: column; width: min(1000px, 94vw); height: min(860px, 90dvh); overflow: hidden; container: preview / inline-size; }
header { display: flex; align-items: center; padding: 12px 14px 12px 20px; gap: 6px; border-bottom: 1px solid var(--app-border); }
.filename { flex: 1; min-width: 0; user-select: text; }
strong, small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
strong { font-size: 15px; font-weight: 600; }
small, p, .busy { font-size: 12px; color: var(--app-text-muted); }
p { padding: 6px 18px; margin: 0; overflow-wrap: anywhere; background: var(--app-panel-subtle); }
p[role=alert] { color: var(--app-danger); }
.busy { margin: auto; }
.document, pre { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; margin: 0; padding: 18px; font-size: 13px; line-height: 1.65; }
@container preview (max-width: 550px) { header button span { display: none; } header { padding: 8px 10px; gap: 2px; } }
</style>

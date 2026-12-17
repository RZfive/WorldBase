<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Copy, ExternalLink, File, FileArchive, Folder, FolderOpen, LoaderCircle, RotateCw } from '@lucide/vue'
import { canOpenLocally, type LocalFileResult } from '../../../../shared/local-file-link'
import { copyTextToClipboard } from '../../chat/export-utils'
import { formatFileSize } from '../../chat/panel/attachment-utils'
import UiButton from '../../ui/button/Button.vue'
import type { WorkspaceTabInstance } from '../tab-registry'

const props = defineProps<{ tab: WorkspaceTabInstance }>()
const { t } = useI18n()
const requestedPath = computed(() => typeof props.tab.state?.filePath === 'string' ? props.tab.state.filePath.trim() : '')
const file = shallowRef<LocalFileResult>()
const path = computed(() => file.value?.filePath || requestedPath.value)
const name = computed(() => path.value.split(/[\\/]/).pop() || props.tab.title || path.value)
const archive = computed(() => file.value?.archive)
const openable = computed(() => file.value?.kind === 'file' && canOpenLocally(path.value))
const active = ref(true)
const loading = ref(false)
const readError = ref('')
const actionError = ref('')
const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout>
let version = 0

const hint = computed(() => {
  if (readError.value) return readError.value
  if (file.value?.kind === 'missing') return t('chatUi.fileNotFound')
  if (archive.value === null) return t('chatUi.fileZipUnavailable')
  if (file.value?.kind !== 'file' || archive.value) return ''
  return t(openable.value ? 'chatUi.fileLocalOnly' : 'chatUi.fileOpenRestricted')
})
const retryable = computed(() => !!readError.value || file.value?.kind === 'missing' || archive.value === null)

function message (error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? '')
  return text.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') || t('chatUi.fileInvalid')
}

async function refresh (): Promise<void> {
  const token = ++version
  readError.value = actionError.value = ''
  copied.value = false
  loading.value = true
  try {
    if (!requestedPath.value || !window.electronAPI?.resolveLocalFile) throw new Error(t('chatUi.fileInvalid'))
    const result = await window.electronAPI.resolveLocalFile({ path: requestedPath.value, includeArchive: true })
    if (token === version) file.value = result
  } catch (error) {
    if (token !== version) return
    file.value = undefined
    readError.value = message(error)
  } finally {
    if (token === version) loading.value = false
  }
}

// Recheck cached tabs when reactivated and when the same output is opened again.
watch([active, requestedPath, () => props.tab.state], ([visible, next], [, previous]) => {
  if (next !== previous) file.value = undefined
  if (visible) void refresh()
}, { immediate: true })
onActivated(() => { active.value = true })
onDeactivated(() => {
  active.value = false
  version++
})
onBeforeUnmount(() => {
  version++
  clearTimeout(copyTimer)
})

async function runAction (action: 'open' | 'reveal' | 'copy'): Promise<void> {
  const token = version
  actionError.value = ''
  try {
    if (!path.value) throw new Error(t('chatUi.fileInvalid'))
    if (action === 'copy') {
      await copyTextToClipboard(path.value)
      if (token !== version) return
      copied.value = true
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => { copied.value = false }, 1600)
      return
    }
    if (action === 'open' && !openable.value) {
      actionError.value = hint.value || t('chatUi.fileOpenRestricted')
      return
    }
    if (!window.electronAPI?.localFileAction) throw new Error(t('chatUi.fileInvalid'))
    await window.electronAPI.localFileAction(path.value, action)
  } catch (error) {
    if (token === version) actionError.value = action === 'copy' ? t('chatUi.docCopyFailed') : message(error)
  }
}

const openOriginalFile = () => runAction('open')
const revealFile = () => runAction('reveal')
const copyFilePath = () => runAction('copy')
defineExpose({ openOriginalFile, revealFile, copyFilePath })
</script>

<template>
  <div class="local-file-overview" :aria-busy="loading">
    <article class="overview" :class="{ 'with-entries': archive }">
      <header class="flex items-center gap-3">
        <span class="file-icon" aria-hidden="true">
          <LoaderCircle v-if="loading" class="animate-spin" />
          <Folder v-else-if="file?.kind === 'directory'" />
          <FileArchive v-else-if="archive !== undefined || /\.(zip|tar|gz|rar|7z)$/i.test(name)" />
          <File v-else />
        </span>
        <div class="min-w-0">
          <h2 class="text-ui-section font-semibold text-ui-ink" dir="auto">{{ name }}</h2>
          <div v-if="file?.kind === 'file' && file.size != null" class="text-ui-caption tabular-nums mt-0.5">
            {{ formatFileSize(file.size) }}
          </div>
        </div>
      </header>
      <p class="path" dir="auto">{{ path }}</p>
      <p v-if="hint" class="mt-3" role="status">{{ hint }}</p>
      <div class="flex flex-wrap gap-2 mt-4">
        <UiButton v-if="retryable" size="sm" :disabled="loading" @click="refresh">
          <RotateCw />{{ t('chatUi.docRetry') }}
        </UiButton>
        <UiButton v-if="openable" size="sm" :variant="retryable ? 'secondary' : 'default'" @click="openOriginalFile">
          <ExternalLink />{{ t('chatUi.fileOpenLocal') }}
        </UiButton>
        <UiButton v-if="path" size="sm" :variant="openable || retryable ? 'secondary' : 'default'" @click="revealFile">
          <FolderOpen />{{ t('chatUi.fileReveal') }}
        </UiButton>
        <UiButton v-if="path" size="sm" variant="ghost" @click="copyFilePath">
          <Check v-if="copied" /><Copy v-else />{{ t(copied ? 'chatUi.copied' : 'chatUi.docCopyPath') }}
        </UiButton>
      </div>
      <p v-if="actionError && actionError !== hint" class="mt-3 text-(--app-danger)" role="alert">{{ actionError }}</p>
      <section v-if="archive" class="mt-6">
        <div class="entries-heading">
          <h3 class="font-semibold text-ui-ink">{{ t('chatUi.fileZipContents', { count: archive.count }) }}</h3>
          <span v-if="archive.count > archive.entries.length">{{ t('chatUi.fileZipPartial', { count: archive.entries.length }) }}</span>
        </div>
        <ul>
          <li v-for="(entry, index) in archive.entries" :key="index">
            <Folder v-if="entry.name.endsWith('/')" class="size-4 text-ui-accent" aria-hidden="true" />
            <File v-else class="size-4" aria-hidden="true" />
            <bdi class="text-ui-ink">{{ entry.name }}</bdi>
            <span v-if="!entry.name.endsWith('/')" class="tabular-nums whitespace-nowrap">{{ formatFileSize(entry.size) }}</span>
          </li>
        </ul>
      </section>
    </article>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.local-file-overview {
  @apply flex flex-col flex-1 min-h-0 min-w-0 overflow-auto overscroll-contain text-ui-muted text-ui-caption;
  container: overview / inline-size;
}
.overview {
  width: min(100%, 560px);
  margin: auto;
  padding: 24px clamp(12px, 5cqi, 30px);
  overflow-wrap: anywhere;
  user-select: text;
}
.with-entries { width: min(100%, 920px); margin-block: 0; }
.file-icon {
  @apply size-10 grid place-items-center shrink-0 rounded-lg text-ui-accent;
  background: var(--app-accent-soft);
}
.path { margin-top: 14px; line-height: 1.6; }
.entries-heading {
  @apply flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 pb-2;
  border-bottom: 1px solid var(--app-border-strong);
}
li {
  @apply grid items-center gap-2 py-2;
  grid-template-columns: auto minmax(0, 1fr) auto;
  border-bottom: 1px solid var(--app-border);
}
@container overview (max-width: 355px) {
  .overview :deep(button) { @apply text-ui-caption px-2; }
}
</style>

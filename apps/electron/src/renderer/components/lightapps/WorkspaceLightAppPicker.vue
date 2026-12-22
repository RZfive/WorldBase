<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppSummary } from '../../../shared/lightapps'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import Dialog from '../ui/dialog/Dialog.vue'
import DialogTitle from '../ui/dialog/DialogTitle.vue'
import DialogDescription from '../ui/dialog/DialogDescription.vue'
import DialogContent from '../ui/dialog/DialogContent.vue'
import { authorLightApp } from './links'
import { supportsLightAppSurface, type LightAppFileContext } from './file-context'

const props = defineProps<{ surface: 'files' | 'workspace'; context?: LightAppFileContext }>()
const emit = defineEmits<{ close: []; select: [app: LightAppSummary] }>()
const { t } = useI18n()
const apps = ref<LightAppSummary[]>([])
const loading = ref(true)
const failed = ref(false)
let request = 0

async function refresh () {
  const current = ++request
  loading.value = true
  failed.value = false
  try {
    const result = await window.electronAPI?.lightapps.list()
    if (current === request) apps.value = (result?.apps ?? []).filter(app => supportsLightAppSurface(app, props.surface))
  } catch {
    if (current === request) failed.value = true
  } finally {
    if (current === request) loading.value = false
  }
}

function create () {
  // Draft the interface contract without sending the actual selection to chat.
  authorLightApp(t(props.surface === 'files' ? 'lightAppUi.filePrompt' : 'lightAppUi.workspacePrompt'))
  emit('close')
}

onMounted(() => {
  window.addEventListener('worldbase:lightapps-changed', refresh)
  void refresh()
})
onUnmounted(() => window.removeEventListener('worldbase:lightapps-changed', refresh))
</script>

<template>
  <Dialog :open="true" @update:open="value => { if (!value) emit('close') }">
    <DialogContent class="max-h-[85vh] overflow-y-auto">
      <DialogTitle class="pr-6">{{ t(context ? 'lightAppUi.openWith' : 'lightAppUi.title') }}</DialogTitle>
      <DialogDescription>
        <template v-if="context">
          <strong class="mb-1 block text-ui-ink [overflow-wrap:anywhere]">{{ context.fileName }}</strong>
          {{ t(context.text ? 'lightAppUi.withSelection' : 'lightAppUi.filePrivacy') }}
          <span v-if="context.truncated">{{ t('lightAppUi.truncated') }}</span>
        </template>
        <template v-else>{{ t('lightAppUi.workspaceHint') }}</template>
      </DialogDescription>
      <div v-if="loading" role="status">{{ t('common.loading') }}</div>
      <div v-else-if="failed" class="flex items-center justify-between" role="alert">
        {{ t('lightAppUi.loadError') }}
        <UiButton variant="secondary" size="xs" @click="refresh">{{ t('common.retry') }}</UiButton>
      </div>
      <div v-else-if="!apps.length" class="rounded-[var(--ui-radius-sm)] bg-ui-surface p-3 text-ui-body">
        {{ t(context ? 'lightAppUi.noFileApps' : 'lightAppUi.noWorkspaceApps') }}
      </div>
      <div v-else class="grid min-w-0 gap-1">
        <UiButton
          v-for="app in apps" :key="app.id" variant="ghost" size="row"
          class="h-auto min-w-0 justify-start gap-3 py-3 text-left" @click="emit('select', app)"
        >
          <UiIcon :name="app.format === 'headless' ? 'zap' : 'puzzle'" />
          <span class="grid min-w-0 flex-1">
            <strong class="truncate">{{ app.name }}</strong>
            <span v-if="app.description" class="truncate text-ui-caption text-ui-muted">{{ app.description }}</span>
          </span>
          <UiIcon name="arrow-up-right" />
        </UiButton>
      </div>
      <UiButton variant="secondary" @click="create"><UiIcon name="sparkles" />{{ t('lightAppUi.create') }}</UiButton>
    </DialogContent>
  </Dialog>
</template>

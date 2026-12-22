<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppSource, LightAppSummary } from '../../../shared/lightapps'
import { downloadDataUrlFile } from '../chat/export-utils'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import Dialog from '../ui/dialog/Dialog.vue'
import DialogContent from '../ui/dialog/DialogContent.vue'
import DialogTitle from '../ui/dialog/DialogTitle.vue'
import DialogDescription from '../ui/dialog/DialogDescription.vue'
import { presentAction } from './action-ref'
import { authorLightApp } from './links'
import { lightAppSourceOnly, makeLightAppBundle } from './bundle'

const props = defineProps<{ app: LightAppSummary | LightAppSource; importing?: boolean }>()
const emit = defineEmits<{ close: []; deleted: []; imported: [app: LightAppSummary] }>()
const { t, te, locale } = useI18n()
const actions = computed(() => props.app.actions?.map(action => presentAction(action, t, locale.value.startsWith('zh'))))
const confirm = ref(false)
const busy = ref(false)
const error = ref('')
const download = ref('')
const inspect = ref(false)
const permissionLabels = new Map([
  ['agent.run', 'agent'], ['files.read', 'files'], ['network.fetch', 'network'],
  ['media.generate', 'media'], ['apps.call', 'apps'], ['jobs.run', 'jobs'],
  ['context.read', 'context'], ['db', 'db']
])

async function perform (operation: 'import' | 'export' | 'delete') {
  if (busy.value || Boolean(props.importing) !== (operation === 'import')) return
  busy.value = true
  error.value = ''
  download.value = ''
  try {
    const api = window.electronAPI?.lightapps
    if (!api) throw new Error('Unavailable')
    if (operation === 'import') {
      const { app } = await api.save(lightAppSourceOnly(props.app))
      emit('imported', app)
    } else {
      if (!props.app.id) return
      if (operation === 'export') {
        const { app } = await api.get(props.app.id)
        const { json, fileName } = makeLightAppBundle(app)
        const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
        try {
          downloadDataUrlFile(url, fileName)
          download.value = fileName
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        }
        return
      }
      await api.delete(props.app.id)
      emit('deleted')
    }
    window.dispatchEvent(new Event('worldbase:lightapps-changed'))
  } catch {
    error.value = 'lightAppUi.' + operation + 'Error'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="value => { if (!value && !busy) emit('close') }">
    <DialogContent class="lightapp-details max-h-[85vh] overflow-y-auto [overflow-wrap:anywhere]">
      <DialogTitle class="pr-6">{{ importing ? t('lightAppUi.previewImport', { name: app.name }) : app.name }}</DialogTitle>
      <DialogDescription>{{ confirm ? t('lightAppUi.removeConfirm', { name: app.name }) : app.description || t('lightAppUi.details') }}</DialogDescription>
      <p v-if="error" class="text-(--app-danger)" role="alert">{{ t(error) }}</p>
      <template v-if="confirm">
        <div class="flex justify-end gap-2">
          <UiButton size="sm" variant="secondary" :disabled="busy" @click="confirm = false; error = ''">{{ t('common.cancel') }}</UiButton>
          <UiButton size="sm" variant="destructive" :disabled="busy" @click="perform('delete')">{{ t('launchpad.confirmDelete') }}</UiButton>
        </div>
      </template>
      <template v-else>
        <p v-if="importing" class="m-0 rounded-[var(--ui-radius-sm)] bg-ui-field px-3 py-2 text-ui-body">{{ t('lightAppUi.importHint') }}</p>
        <section>
          <h3 class="mb-2 flex items-center gap-2 text-ui-section font-semibold"><UiIcon name="zap" />{{ t('lightAppUi.actions') }}</h3>
          <div v-for="row in actions" :key="row.action.name" class="mb-1 rounded-[var(--ui-radius-sm)] bg-ui-surface px-3 py-2">
            <div class="flex flex-wrap items-center gap-2 text-ui-body">
              <strong class="font-medium">{{ row.title }}</strong>
              <code v-if="row.title !== row.action.name" class="text-ui-caption text-ui-muted">{{ row.action.name }}</code>
              <span class="ml-auto text-ui-caption" :class="row.action.mutates ? 'text-(--app-danger)' : 'text-ui-muted'">
                {{ t(row.action.mutates ? 'lightAppUi.writes' : 'lightAppUi.actionPicker.read') }}
              </span>
            </div>
            <div v-if="row.description" class="text-ui-caption text-ui-muted" :title="row.action.description">{{ row.description }}</div>
          </div>
          <span v-if="!app.actions?.length" class="text-ui-caption text-ui-muted">{{ t('lightAppUi.noActions') }}</span>
        </section>
        <section>
          <h3 class="mb-2 flex items-center gap-2 text-ui-section font-semibold"><UiIcon name="shield" />{{ t('lightAppUi.permissions') }}</h3>
          <div v-for="permission in app.permissions" :key="permission" class="flex flex-wrap justify-between gap-1 py-1">
            <span>{{ permissionLabels.has(permission) ? t('lightAppUi.permission.' + permissionLabels.get(permission)) : permission }}</span>
            <code class="text-ui-caption text-ui-muted">{{ permission }}</code>
          </div>
          <span v-if="!app.permissions?.length" class="text-ui-caption text-ui-muted">{{ t('lightAppUi.noPermissions') }}</span>
        </section>
        <section v-if="app.permissions?.includes('db') || app.actions?.some(action => action.mutates)" class="local-data rounded-[var(--ui-radius-control)] bg-ui-field p-3">
          <h3 class="mb-1 flex items-center gap-2 text-ui-body font-semibold"><UiIcon name="database" />{{ t('appLibrary.localData') }}</h3>
          <p class="m-0 text-ui-caption text-ui-muted">{{ t('appLibrary.storage') }}</p>
        </section>
        <section v-if="app.surfaces?.length">
          <h3 class="mb-2 text-ui-section font-semibold">{{ t('lightAppUi.surfaces') }}</h3>
          <div class="flex flex-wrap gap-2">
            <span v-for="surface in app.surfaces" :key="surface" class="rounded-full bg-ui-field px-2 py-1 text-ui-caption">
              {{ te('lightAppUi.surface.' + surface) ? t('lightAppUi.surface.' + surface) : surface }}
            </span>
          </div>
        </section>
        <div v-if="importing">
          <UiButton variant="ghost" size="sm" :aria-expanded="inspect" @click="inspect = !inspect">{{ t('launchpad.viewSource') }}</UiButton>
          <pre v-if="inspect" class="max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-ui-field p-3 text-ui-caption">{{ JSON.stringify(app, null, 2) }}</pre>
          <div class="mt-3 flex justify-end gap-2">
            <UiButton variant="secondary" size="sm" :disabled="busy" @click="emit('close')">{{ t('common.cancel') }}</UiButton>
            <UiButton class="confirm-import" size="sm" :disabled="busy" @click="perform('import')">{{ t('lightAppUi.confirmImport') }}</UiButton>
          </div>
        </div>
        <div v-else>
          <p class="mt-0 text-ui-caption text-ui-muted">{{ t('lightAppUi.exportHint') }}</p>
          <p v-if="download" role="status" class="text-ui-caption">{{ t('lightAppUi.download', { file: download }) }}</p>
          <div class="mt-3 flex flex-wrap gap-2">
            <UiButton variant="destructive" size="sm" class="mr-auto" :disabled="busy" @click="confirm = true; error = ''"><UiIcon name="trash" />{{ t('lightAppUi.remove') }}</UiButton>
            <UiButton class="export-lightapp" variant="secondary" size="sm" :disabled="busy" @click="perform('export')"><UiIcon name="arrow-up-from-line" />{{ t('lightAppUi.export') }}</UiButton>
            <UiButton size="sm" :disabled="busy" @click="authorLightApp(t('lightAppUi.editPrompt', { id: app.id }))"><UiIcon name="wand" />{{ t('lightAppUi.optimize') }}</UiButton>
          </div>
        </div>
      </template>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { onMounted, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from './ui/button/Button.vue'
import { providerToEnable, type CatalogTarget } from './provider-catalog'

const props = defineProps<{ target: CatalogTarget }>()
const emit = defineEmits<{ cancel: []; confirm: [target: CatalogTarget] }>()
const { t } = useI18n()
const dialog = ref<HTMLDialogElement>()
const titleId = useId()
const hintId = useId()

const ready = ref(false)
const backup = ref<{ id: string; name: string }>()
const error = ref('')
onMounted(async () => {
  // The top layer also covers a picker inside a Bot dialog.
  dialog.value?.showModal()
  try {
    const config = await window.electronAPI?.getProviders()
    if (!config) throw new Error(t('settings.provider.title'))
    const provider = providerToEnable(config, props.target)
    if (provider) backup.value = { id: provider.id, name: provider.name }
    ready.value = true
  } catch (err) {
    error.value = t('settings.provider.loadFailed', { message: (err as Error).message })
  }
})
</script>

<template>
  <dialog ref="dialog" data-slot="native-dialog" role="alertdialog" class="catalog-delete-dialog"
    :aria-labelledby="titleId" :aria-describedby="hintId" aria-modal="true"
    @keydown.stop @cancel.prevent="emit('cancel')" @contextmenu.prevent @click.stop>
    <h3 :id="titleId">{{ target.model !== undefined
      ? t('settings.provider.confirmDeleteModel', { model: target.model })
      : t('settings.provider.confirmDeleteProvider', { name: target.providerName }) }}</h3>
    <div :id="hintId">
      <p>{{ target.model !== undefined
        ? t('settings.provider.deleteModelHint', { name: target.providerName })
        : t('settings.provider.deleteProviderHint') }}</p>
      <p v-if="backup" role="status" class="catalog-warning">{{ t('settings.provider.enableAfterDelete', { name: backup.name }) }}</p>
      <p v-if="error" role="alert" class="catalog-warning">{{ error }}</p>
    </div>
    <footer>
      <UiButton class="catalog-delete-cancel" variant="secondary" type="button" autofocus @click="emit('cancel')">{{ t('common.cancel') }}</UiButton>
      <UiButton class="catalog-delete-confirm" variant="destructive" type="button" :disabled="!ready"
        @click="emit('confirm', { ...target, enableProviderId: backup?.id })">{{ t('common.delete') }}</UiButton>
    </footer>
  </dialog>
</template>

<style scoped>
@reference '../../tailwind.css';

.catalog-delete-dialog {
  width: min(390px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  overflow-wrap: anywhere;
  -webkit-app-region: no-drag;
  @apply m-auto p-5 text-left;
}
.catalog-delete-dialog::backdrop { background: rgb(0 0 0 / 30%); }
h3 { @apply text-ui-section font-semibold; }
p { @apply mt-2 text-ui-body text-ui-muted; }
.catalog-warning { color: var(--app-danger); }
footer { @apply mt-5 flex justify-end gap-2; }
</style>

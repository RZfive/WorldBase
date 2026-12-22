<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppSummary } from '../../../shared/lightapps'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import LightAppSurface from './LightAppSurface.vue'
import LightAppDetails from './LightAppDetails.vue'
import { authorLightApp } from './links'

const props = defineProps<{ appId: string; context?: unknown; fromLaunchpad: boolean }>()
const emit = defineEmits<{ back: [] }>()
const { t } = useI18n()
const app = ref<LightAppSummary>()
const details = ref(false)
let request = 0

async function refresh () {
  const current = ++request
  try {
    if (!window.electronAPI) return
    const { apps } = await window.electronAPI.lightapps.list()
    if (current === request) app.value = apps.find(item => item.id === props.appId)
  } catch {
    // The surface has its own loading and retry UI.
  }
}

onMounted(() => {
  window.addEventListener('worldbase:lightapps-changed', refresh)
  void refresh()
})
onUnmounted(() => window.removeEventListener('worldbase:lightapps-changed', refresh))
</script>

<template>
  <section class="lightapp-workspace">
    <header>
      <UiButton variant="ghost" size="sm" @click="emit('back')">
        <UiIcon name="arrow-left" />{{ t(fromLaunchpad ? 'lightAppUi.back' : 'common.back') }}
      </UiButton>
      <h2 :title="app?.name">{{ app?.name || t('lightAppUi.title') }}</h2>
      <template v-if="app">
        <UiButton variant="ghost" size="sm" :aria-label="t('lightAppUi.details')" :title="t('lightAppUi.details')" @click="details = true">
          <UiIcon name="shield" /><span class="label">{{ t('lightAppUi.details') }}</span>
        </UiButton>
        <UiButton variant="secondary" size="sm" @click="authorLightApp(t('lightAppUi.editPrompt', { id: appId }))">
          <UiIcon name="wand" />{{ t('lightAppUi.optimize') }}
        </UiButton>
      </template>
    </header>
    <div class="lightapp-body">
      <LightAppSurface :app-id="appId" :context="context" />
    </div>
    <LightAppDetails v-if="details && app" :app="app" @close="details = false" @deleted="emit('back')" />
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.lightapp-workspace { @apply flex h-full min-h-0 flex-col; container-type: inline-size; }
header { @apply flex shrink-0 items-center gap-2 px-4 py-3; border-bottom: 1px solid var(--ui-stroke); }
h2 { @apply m-0 min-w-0 flex-1 truncate text-ui-section font-semibold text-ui-ink; }
.lightapp-body { @apply min-h-0 flex-1 overflow-auto; }
@container (max-width: 540px) { .label { display: none; } }
</style>

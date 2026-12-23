<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AppDatabaseOverview, AppLightAppBundle } from '../../../shared/database-viewer'
import { actionTitle } from '../lightapps/action-ref'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import DatabaseCopy from './DatabaseCopy.vue'
import DatabaseFields from './DatabaseFields.vue'

const props = defineProps<{ app: AppDatabaseOverview['lightApps'][number] }>()
const { t, locale } = useI18n()
const modes = ['state', 'source', 'metadata'] as const
const mode = ref<typeof modes[number]>('state')
const bundle = shallowRef<AppLightAppBundle>()
const loading = ref(true)
const failed = ref(false)
const legacy = computed(() => bundle.value?.version === 'legacy')
const raw = ref(false)
const file = ref(0)

watch(() => props.app, async (app, _, onCleanup) => {
  let cancelled = false
  onCleanup(() => { cancelled = true })
  loading.value = true
  failed.value = false
  try {
    const api = window.electronAPI!
    let result = await api.appDatabase.lightApp(app.id)
    if (!result) {
      // The first HTML format kept index.html outside SQLite.
      const { app: definition } = await api.lightapps.get(app.id)
      if (definition.version !== 'legacy') throw new Error('Light app changed')
      const { html, ...metadata } = definition
      result = { source: JSON.stringify(definition), metadata: JSON.stringify(metadata), state: '{}', version: 'legacy', revision: 0 }
    }
    if (cancelled) return
    bundle.value = result
    file.value = 0
  } catch {
    if (!cancelled) failed.value = true
  } finally {
    if (!cancelled) loading.value = false
  }
}, { immediate: true })

function parseObject (text: string) {
  try {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* Keep malformed content readable as its original text. */ }
}

const created = computed(() => {
  const date = new Date(props.app.createdAt)
  if (Number.isNaN(date.getTime())) return props.app.createdAt
  return date.toLocaleDateString(locale.value)
})

const files = computed(() => {
  const source = bundle.value?.source ?? ''
  const definition = parseObject(source)
  const parts: Array<{ name: string, text: string }> = []
  if (typeof definition?.tsx === 'string') parts.push({ name: 'TSX', text: definition.tsx })
  if (typeof definition?.html === 'string') parts.push({ name: 'HTML', text: definition.html })
  if (Array.isArray(definition?.actions)) {
    for (const action of definition.actions) {
      if (typeof action?.name !== 'string') continue
      const name = actionTitle(action.name, t) + ' · ' + action.name + '()'
      if (typeof action.code === 'string') parts.push({ name, text: action.code })
      if (action.wasm) parts.push({ name: name + ' (WASM)', text: JSON.stringify(action.wasm, null, 2) })
    }
  }
  parts.push({ name: t('settings.database.definition'), text: source })
  return parts
})

const text = computed(() => {
  if (mode.value === 'source') return files.value[file.value]?.text ?? ''
  return bundle.value?.[mode.value] ?? ''
})
const values = computed(() => mode.value !== 'source' ? parseObject(text.value) : undefined)
const empty = computed(() => mode.value === 'state' && values.value && !Object.keys(values.value).length)
const showFields = computed(() => values.value && Object.keys(values.value).length <= 200)
</script>

<template>
  <article class="app-detail">
    <header>
      <h3>{{ app.name }}</h3>
      <p>
        <span>{{ app.format === 'headless' ? t('settings.database.headless') : app.format.toUpperCase() }}</span>
        <span>{{ t('settings.database.created', { date: created }) }}</span>
        <span>ID {{ app.id }}</span>
      </p>
    </header>
    <div class="modes">
      <UiButton v-for="item in modes" :key="item" :data-mode="item"
        :variant="mode === item ? 'secondary' : 'ghost'" size="sm" :aria-pressed="mode === item"
        @click="mode = item; raw = false">
        {{ t('settings.database.' + item) }}
      </UiButton>
    </div>
    <p v-if="loading" class="message" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="failed" class="message" role="alert">{{ t('settings.database.readFailed') }}</p>
    <template v-else-if="bundle">
      <div class="tools">
        <UiNativeSelect v-if="mode === 'source'" as-child>
          <select v-model="file" :aria-label="t('settings.database.sourcePart')">
            <option v-for="(part, index) in files" :key="index" :value="index">{{ part.name }}</option>
          </select>
        </UiNativeSelect>
        <code v-else-if="!legacy">lightapp_bundles.{{ mode }}</code>
        <div class="grow" />
        <UiButton v-if="showFields && !empty" size="xs" variant="ghost" :aria-pressed="raw"
          :title="t('settings.database.raw')" @click="raw = !raw">
          <UiIcon name="code" />JSON
        </UiButton>
        <DatabaseCopy v-if="!empty" :text="text" />
      </div>
      <p v-if="empty" class="message" role="status">
        <UiIcon name="database" />{{ t(legacy ? 'settings.database.legacy' : 'settings.database.noState') }}
      </p>
      <div v-else :key="mode + file + raw" class="data">
        <DatabaseFields v-if="showFields && values && !raw" :values="values" />
        <pre v-else>{{ text }}</pre>
      </div>
    </template>
  </article>
</template>

<style scoped>
@reference '../../../tailwind.css';

.app-detail { @apply flex min-h-0 flex-1 flex-col; }
header { @apply px-5 pt-5; overflow-wrap: anywhere; }
h3 { @apply m-0 select-text text-ui-section font-semibold; }
p { @apply m-0 text-ui-caption text-ui-muted; }
header p { @apply mt-1 flex select-text flex-wrap gap-x-4; }
.modes, .tools { @apply flex flex-wrap items-center gap-1; }
.modes { @apply mx-5 mb-3 mt-4; }
[aria-pressed=true] { @apply text-ui-accent; }
.tools { @apply mx-5 border-t border-ui-stroke pt-3; }
.tools code { @apply min-w-0 truncate text-ui-caption text-ui-muted; }
.tools :deep([data-slot=select-trigger]) { @apply h-8 w-auto min-w-28; max-width: calc(100% - 88px); }
.data { @apply min-h-0 flex-1 overflow-auto px-5 pb-4; }
pre { @apply m-0 mt-2 w-full select-text whitespace-pre-wrap rounded-[var(--ui-radius-sm)] bg-ui-canvas p-4 font-mono text-ui-caption leading-5; overflow-wrap: anywhere; }
.message { @apply flex flex-1 flex-col items-center justify-center gap-3 px-5 pb-6 text-center; }
.message svg { @apply text-2xl; }
@container settings-content (max-width: 480px) {
  header { @apply px-3 pt-2; }
  .modes, .tools { @apply mx-3; }
  .data { @apply px-3; }
  .modes button { @apply px-2 text-ui-caption; }
}
</style>

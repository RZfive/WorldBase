<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppSummary } from '../../../shared/lightapps'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import LightAppDetails from '../lightapps/LightAppDetails.vue'
import { lightAppExamples, installLightAppExample } from '../lightapps/examples'
import { authorLightApp, matchesLightApp, openLightApp } from '../lightapps/links'
import { readLightAppBundle, type SharedLightApp } from '../lightapps/bundle'

const props = defineProps<{ query: string; hasOtherResults: boolean }>()
const emit = defineEmits<{ imported: [] }>()
const { t, te } = useI18n()
const apps = ref<LightAppSummary[]>([])
const loading = ref(true)
const error = ref('')
const installing = ref('')
const selectedId = ref('')
const importInput = ref<HTMLInputElement>()
const preview = shallowRef<SharedLightApp>()
const reading = ref(false)
const importedName = ref('')
const templatesOpen = ref(false)
const idea = ref('')
const ideaInput = ref<HTMLInputElement>()
const suggestions = ['meeting', 'story', 'study', 'decision'] as const
const selected = computed(() => apps.value.find(item => item.id === selectedId.value))
const query = computed(() => props.query.trim().toLowerCase())
const matches = computed(() => apps.value.filter(app => matchesLightApp(app, query.value)))
const localizedExamples = computed(() => lightAppExamples.map(example => {
  const key = 'lightAppUi.examples.' + example.id
  return te(key + '.name') ? { ...example, name: t(key + '.name'), description: t(key + '.description') } : example
}))
const examples = computed(() => localizedExamples.value.filter(item =>
  !query.value || [item.name, item.description].some(value => value.toLowerCase().includes(query.value))))
const showTemplates = computed(() => query.value ? examples.value.length > 0 : (templatesOpen.value || !apps.value.length))
const showIdeas = computed(() => !loading.value && !query.value && showTemplates.value)
let revision = 0
let mounted = false

async function refresh () {
  const current = ++revision
  error.value = ''
  try {
    const result = await window.electronAPI?.lightapps?.list()
    if (current === revision) apps.value = result?.apps ?? []
  } catch {
    if (current === revision) error.value = 'lightAppUi.loadError'
  } finally {
    if (current === revision) loading.value = false
  }
}

async function install (id: string) {
  if (installing.value) return
  const example = examples.value.find(item => item.id === id)
  if (!example) return
  error.value = ''
  installing.value = id
  try {
    const app = await installLightAppExample(id, { name: example.name, description: example.description })
    window.dispatchEvent(new Event('worldbase:lightapps-changed'))
    if (mounted) openLightApp(app.id)
  } catch {
    error.value = 'lightAppUi.installError'
  } finally {
    installing.value = ''
  }
}

async function previewBundle () {
  const input = importInput.value
  const file = input?.files?.[0]
  if (!file || !input || reading.value) return
  input.value = ''
  error.value = ''
  importedName.value = ''
  reading.value = true
  try {
    preview.value = await readLightAppBundle(file)
  } catch {
    error.value = 'lightAppUi.invalidPackage'
  } finally {
    reading.value = false
  }
}

function imported (app: LightAppSummary) {
  preview.value = undefined
  importedName.value = app.name
  templatesOpen.value = false
  emit('imported')
}

function iconFor (app: LightAppSummary) {
  const template = localizedExamples.value.find(item => item.name === app.name) ?? lightAppExamples.find(item => item.name === app.name)
  if (template) return 'svg:' + template.icon
  if (app.format === 'headless') return 'svg:zap'
  if (app.permissions?.includes('agent.run')) return 'svg:wand'
  if (app.actions?.length) return 'svg:plug'
  return 'svg:puzzle'
}

function useSuggestion (key: typeof suggestions[number]) {
  idea.value = t('lightAppUi.ideas.' + key + '.prompt')
  ideaInput.value?.focus()
}

function createFromIdea () {
  const text = idea.value.trim()
  authorLightApp(text ? t('lightAppUi.ideaPrompt', { idea: text }) : t('lightAppUi.createPrompt'))
}

function openFirstMatch () {
  if (query.value && matches.value.length) openLightApp(matches.value[0].id)
}
defineExpose({ openFirstMatch })

onMounted(() => {
  mounted = true
  window.addEventListener('worldbase:lightapps-changed', refresh)
  void refresh()
})
onUnmounted(() => {
  mounted = false
  window.removeEventListener('worldbase:lightapps-changed', refresh)
})
</script>

<template>
  <section class="lightapp-gallery" @contextmenu.prevent.stop>
    <header>
      <h2>{{ t('lightAppUi.title') }}</h2>
      <UiButton v-if="apps.length && !query" class="show-templates" variant="ghost" size="sm" :aria-expanded="showTemplates" @click="templatesOpen = !templatesOpen">
        <UiIcon name="layers" />{{ t('lightAppUi.templates') }}
        <UiIcon name="chevron-right" :class="{ 'rotate-90': showTemplates }" />
      </UiButton>
      <UiInput as-child><input ref="importInput" hidden type="file" accept=".wbapp.json,.json" @change="previewBundle" /></UiInput>
      <UiButton class="import-lightapp" variant="ghost" size="sm" :disabled="reading || Boolean(installing)" @click="importInput?.click()">
        <UiIcon name="arrow-down-to-line" />{{ t('lightAppUi.import') }}
      </UiButton>
      <UiButton v-if="!showIdeas" size="sm" @click="authorLightApp(t('lightAppUi.createPrompt'))">
        <UiIcon name="sparkles" />{{ t('lightAppUi.create') }}
      </UiButton>
    </header>

    <div v-if="importedName" role="status" class="mb-3 flex items-center gap-2 text-ui-body">
      <span class="truncate">{{ t('lightAppUi.imported', { name: importedName }) }}</span>
      <UiButton size="icon-xs" variant="ghost" :aria-label="t('common.close')" @click="importedName = ''"><UiIcon name="x" /></UiButton>
    </div>
    <div v-if="error" role="alert" class="mb-3 flex items-center gap-2 text-ui-caption text-(--app-danger)">
      {{ t(error) }}
      <UiButton v-if="error === 'lightAppUi.loadError'" variant="secondary" size="xs" @click="refresh">{{ t('common.retry') }}</UiButton>
    </div>
    <div v-if="loading" role="status" class="text-ui-caption text-ui-muted">{{ t('common.loading') }}</div>
    <div v-else-if="showTemplates" class="templates">
      <p v-if="!query" class="mb-3 mt-0 text-ui-body text-ui-muted">{{ t('lightAppUi.templatesHint') }}</p>
      <div class="gallery-grid">
        <UiButton
          v-for="example in examples" :key="example.id" variant="card" size="row"
          class="template" :style="{ '--tone': example.accent }"
          :disabled="Boolean(installing)" @click="install(example.id)"
        >
          <span class="illustration" aria-hidden="true">
            <span v-if="example.id === 'voice'" class="wave">
              <i v-for="(height, index) in [10,18,30,16,8,24,36,20,12,18,8]" :key="index" :style="{ height: height + 'px' }" />
            </span>
            <span v-else-if="example.id === 'budget'" class="chart" />
            <span v-else-if="example.id === 'palette'" class="swatches"><i /><i /><i /></span>
            <UiIcon v-else :name="example.icon" />
          </span>
          <strong>{{ example.name }}</strong>
          <span class="description">{{ example.description }}</span>
          <span class="template-cta">
            {{ t(installing === example.id ? 'launchpad.processing' : 'lightAppUi.templateAction') }}
            <UiIcon :name="installing === example.id ? 'hourglass' : 'arrow-up-right'" />
          </span>
        </UiButton>
      </div>
    </div>
    <section v-if="showIdeas" class="idea-panel">
      <div class="idea-art" aria-hidden="true"><i /><i /><i><UiIcon name="sparkles" /></i></div>
      <h3>{{ t('lightAppUi.ideaTitle') }}</h3>
      <p>{{ t('lightAppUi.ideaHint') }}</p>
      <div class="idea-field">
        <UiInput as-child><input
          v-model="idea" ref="ideaInput" type="text" maxlength="2000"
          :aria-label="t('lightAppUi.ideaTitle')" :placeholder="t('lightAppUi.ideaPlaceholder')"
          @keydown.enter.stop="event => { if (!event.isComposing) createFromIdea() }"
        /></UiInput>
        <UiButton type="button" size="sm" @click="createFromIdea">
          <UiIcon name="sparkles" />{{ t('lightAppUi.create') }}
        </UiButton>
      </div>
      <div class="idea-suggestions">
        <UiButton
          v-for="key in suggestions" :key="key" type="button" size="sm" variant="ghost"
          :title="t('lightAppUi.ideas.' + key + '.prompt')" @click="useSuggestion(key)"
        >
          {{ t('lightAppUi.ideas.' + key + '.name') }}<UiIcon name="arrow-up-right" />
        </UiButton>
      </div>
    </section>
    <div v-if="matches.length" class="gallery-grid installed">
      <div v-for="app in matches" :key="app.id" class="installed-app" @contextmenu.prevent.stop="selectedId = app.id">
        <UiButton variant="ghost" size="row" class="open-app" @click="openLightApp(app.id)">
          <ApplicationMark :icon="iconFor(app)" :size="42" />
          <span class="min-w-0">
            <strong class="block truncate" :title="app.name">{{ app.name }}</strong>
            <span class="block truncate text-ui-caption text-ui-muted" :title="app.description">
              {{ app.format === 'headless' ? t('lightAppUi.actionsOnly') : app.description || t('lightAppUi.title') }}
            </span>
          </span>
        </UiButton>
        <UiButton
          variant="ghost" size="icon-sm" :aria-label="t('lightAppUi.detailsFor', { name: app.name })"
          :title="t('lightAppUi.details')" @click="selectedId = app.id"
        >
          <UiIcon name="more" />
        </UiButton>
      </div>
    </div>
    <p v-else-if="query && !hasOtherResults && !loading && !showTemplates && !error" role="status" class="mt-8 text-center text-ui-body text-ui-muted">
      {{ t('lightAppUi.noResults') }}
    </p>
    <LightAppDetails v-if="preview" :app="preview" importing @close="preview = undefined" @imported="imported" />
    <LightAppDetails v-else-if="selected" :app="selected" @close="selectedId = ''" @deleted="selectedId = ''; importedName = ''" />
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.lightapp-gallery { @apply mb-7 text-ui-ink; container-type: inline-size; }
header { @apply mb-3 flex flex-wrap items-center gap-2; }
h2 { @apply my-0 mr-auto text-ui-section font-semibold; }
.gallery-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.template {
  @apply relative flex min-w-0 flex-col items-start gap-1.5 overflow-hidden rounded-[var(--ui-radius-panel)] px-5 py-4;
  background: linear-gradient(145deg, color-mix(in srgb, var(--tone) 13%, var(--ui-surface)), var(--ui-surface));
  border: 1px solid color-mix(in srgb, var(--tone) 10%, transparent);
}
.template:hover { border-color: color-mix(in srgb, var(--tone) 40%, transparent); }
.illustration { @apply mb-1 flex h-10 items-center; color: var(--tone); }
.wave { @apply flex items-center gap-0.5; }
.wave i { width: 4px; background: currentColor; border-radius: 3px; }
.wave i:nth-child(n+8) { opacity: .54; }
.chart {
  @apply block size-9 rounded-full;
  background: conic-gradient(currentColor 62%, transparent 62% 65%, #eab15b 65% 84%, transparent 84% 87%, #94b9ce 87% 98%, transparent 98%);
  mask: radial-gradient(circle, transparent 40%, #000 43%);
}
.swatches { @apply relative block h-8; width: 45px; }
.swatches i { position: absolute; inset: 0 20px 0 0; border-radius: 6px; background: #ed9368; transform: rotate(-13deg); }
.swatches i:nth-child(2) { transform: translateX(12px); background: #f0bb5a; }
.swatches i:last-child { transform: translateX(24px) rotate(14deg); background: currentColor; }
.template strong { @apply text-ui-section font-semibold; }
.description { @apply flex-1 text-ui-caption text-ui-muted; }
.template-cta { @apply mt-2 inline-flex items-center gap-1 text-ui-caption font-medium; color: var(--ui-accent-ink); }
.idea-panel {
  @apply relative mt-6 overflow-hidden rounded-[var(--ui-radius-panel)] p-6;
  background: radial-gradient(ellipse at top right, color-mix(in srgb, #8272df 16%, transparent), transparent 65%), var(--ui-surface);
  border: 1px solid var(--ui-stroke);
}
.idea-panel h3 { @apply m-0 text-xl font-semibold leading-tight; }
.idea-panel p { @apply mb-5 mt-2 text-ui-body text-ui-muted; }
.idea-art {
  @apply pointer-events-none absolute top-0 right-0 grid h-24 w-52 place-items-center;
  background-image: radial-gradient(var(--ui-stroke) 1px, transparent 1px);
  background-size: 10px 10px;
  mask-image: radial-gradient(ellipse, black 40%, transparent 70%);
}
.idea-art i {
  @apply absolute grid size-11 place-items-center rounded-[var(--ui-radius-panel)] text-lg text-white;
  background: #8272df;
}
.idea-art i:first-child { transform: translate(-24px, 6px) rotate(-21deg); background: #23987d; }
.idea-art i:nth-child(2) { transform: translate(24px, 6px) rotate(21deg); background: #ea9368; }
.idea-field { @apply flex items-center gap-1 rounded-[var(--ui-radius-control)] bg-ui-field p-1.5; }
.idea-field:focus-within { box-shadow: 0 0 0 2px var(--ui-accent-ink); }
.idea-field input { @apply flex-1 bg-transparent px-2 shadow-none outline-none; }
.idea-suggestions { @apply mt-3 flex flex-wrap items-center gap-2; }
.idea-suggestions button { @apply rounded-full text-ui-caption; border: 1px solid var(--ui-stroke); }
.idea-suggestions button :deep(svg) { @apply size-3 text-ui-muted; }
.installed { @apply mt-3; grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr)); }
.installed-app { @apply flex min-w-0 items-center gap-1 rounded-[var(--ui-radius-panel)] bg-ui-surface pr-2; }
.open-app { @apply min-w-0 flex-1 shrink gap-3 p-3 text-ui-ink; }
@container (max-width: 590px) {
  .idea-panel { padding: 16px; }
  .idea-art { display: none; }
  .templates .gallery-grid { grid-template-columns: 1fr; }
  .template { display: grid; grid-template-columns: 54px 1fr auto; column-gap: 12px; }
  .illustration { grid-row: 1 / 3; align-self: center; }
  .description { grid-row: 2; grid-column: 2 / -1; }
  .template-cta { grid-row: 1; grid-column: 3; margin: 0; white-space: nowrap; }
}
@container (max-width: 410px) {
  .idea-field { flex-wrap: wrap; }
  .idea-field input { flex-basis: 100%; }
  .idea-field button { width: 100%; }
  .template { grid-template-columns: 54px 1fr; padding: 12px; }
  .template-cta { grid-row: 3; grid-column: 2; }
}
</style>

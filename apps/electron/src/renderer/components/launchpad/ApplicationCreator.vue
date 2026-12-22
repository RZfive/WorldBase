<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import { lightAppExamples, installLightAppExample } from '../lightapps/examples'
import { authorLightApp, openLightApp } from '../lightapps/links'
import { appKinds, libraryIcons, type AppKind } from './library'

const props = defineProps<{ initialKind: AppKind; query?: string }>()
const { t, te } = useI18n()
const kind = ref(props.initialKind)
const installing = ref('')
const error = ref('')
const idea = ref('')
const ideaInput = ref<HTMLInputElement>()
const suggestions = computed(() => ({
  light: ['meeting', 'story', 'study', 'decision'], service: ['assets', 'sync'], fullstack: ['sales', 'team']
})[kind.value])
function ideaKey (key: string) {
  return (kind.value === 'light' ? 'lightAppUi.ideas.' : 'appLibrary.newIdeas.') + key
}

const localizedExamples = computed(() => lightAppExamples.map(example => {
  const key = 'lightAppUi.examples.' + example.id
  return te(key + '.name') ? { ...example, name: t(key + '.name'), description: t(key + '.description') } : example
}))
const templates = computed(() => {
  const query = props.query?.toLowerCase()
  return query ? localizedExamples.value.filter(item =>
    [item.name, item.description].some(value => value.toLowerCase().includes(query))) : localizedExamples.value
})
let mounted = true
onMounted(() => { ideaInput.value?.focus({ preventScroll: true }) })
onUnmounted(() => { mounted = false })

async function install (id: string) {
  if (installing.value) return
  const example = localizedExamples.value.find(item => item.id === id)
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

function useSuggestion (key: string) {
  idea.value = t(ideaKey(key) + '.prompt')
  ideaInput.value?.focus()
}

function createFromIdea () {
  const text = idea.value.trim()
  if (kind.value === 'light') {
    authorLightApp(text ? t('lightAppUi.ideaPrompt', { idea: text }) : t('lightAppUi.createPrompt'))
  } else {
    authorLightApp([t('appLibrary.prompt.' + kind.value), text].filter(Boolean).join('\n'))
  }
}
</script>

<template>
  <section v-if="!query || templates.length" class="app-creator" @contextmenu.prevent.stop>
    <section v-if="!query" class="idea-panel">
      <div class="idea-art" aria-hidden="true"><i /><i /><i><UiIcon name="sparkles" /></i></div>
      <h2>{{ t('lightAppUi.ideaTitle') }}</h2>
      <p>{{ t('lightAppUi.ideaHint') }}</p>
      <div class="gallery-grid kinds" role="group" :aria-label="t('appLibrary.create')">
        <UiButton
          v-for="item in appKinds" :key="item" type="button" variant="ghost" size="row"
          class="choice" :title="t('appLibrary.tech.' + item)" :data-kind="item" :aria-pressed="item === kind" @click="kind = item"
        >
          <span class="choice-mark"><UiIcon :name="libraryIcons[item]" /></span>
          <span class="min-w-0 flex-1">
            <strong>{{ t('appLibrary.label.' + item) }}</strong>
            <span class="block text-ui-caption text-ui-muted">{{ t('appLibrary.intro.' + item) }}</span>
          </span>
          <UiIcon v-if="item === kind" class="check" name="check" />
        </UiButton>
      </div>
      <div class="idea-field">
        <UiInput as-child><input
          v-model="idea" ref="ideaInput" type="text" maxlength="2000"
          :aria-label="t('lightAppUi.ideaTitle')" :placeholder="kind === 'light' ? t('lightAppUi.ideaPlaceholder') : t('appLibrary.placeholder.' + kind)"
          @keydown.enter.stop="event => { if (!event.isComposing) createFromIdea() }"
        /></UiInput>
        <UiButton type="button" size="sm" @click="createFromIdea">
          <UiIcon name="sparkles" />{{ t('lightAppUi.create') }}
        </UiButton>
      </div>
      <div class="idea-suggestions">
        <UiButton
          v-for="key in suggestions" :key="key" type="button" size="sm" variant="ghost"
          :title="t(ideaKey(key) + '.prompt')" @click="useSuggestion(key)"
        >
          {{ t(ideaKey(key) + '.name') }}<UiIcon name="arrow-up-right" />
        </UiButton>
      </div>
    </section>
    <div v-if="kind === 'light'" class="templates">
      <h3>{{ t('appLibrary.template') }}</h3>
      <p v-if="error" role="alert" class="text-ui-body text-(--app-danger)">{{ t(error) }}</p>
      <div class="gallery-grid">
        <UiButton
          v-for="example in templates" :key="example.id" variant="card" size="row"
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
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.app-creator { @apply mb-7 text-ui-ink; container-type: inline-size; }
h3 { @apply mb-3 mt-6 text-ui-section font-semibold; }
.kinds { @apply mb-5; }
.choice {
  @apply relative min-w-0 gap-3 rounded-[var(--ui-radius-control)] p-3 text-ui-ink;
  border: 1px solid var(--ui-stroke);
  background: color-mix(in srgb, var(--ui-surface) 75%, transparent);
}
.choice:hover { @apply bg-ui-field; }
.choice[aria-pressed=true] {
  background: var(--app-accent-soft);
  border-color: color-mix(in srgb, var(--ui-accent-ink) 70%, transparent);
}
.choice-mark { @apply grid size-9 shrink-0 place-items-center rounded-xl text-white; background: #8563d1; }
.choice[data-kind=service] .choice-mark { background: #188977; }
.choice[data-kind=fullstack] .choice-mark { background: #497acf; }
.choice strong { @apply mb-0.5 block font-semibold; }
.check { @apply absolute right-3 top-3 text-ui-accent; }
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
  @apply relative overflow-hidden rounded-[var(--ui-radius-panel)] p-6;
  background: radial-gradient(ellipse at top right, color-mix(in srgb, #8272df 16%, transparent), transparent 65%), var(--ui-surface);
  border: 1px solid var(--ui-stroke);
}
.idea-panel h2 { @apply m-0 text-xl font-semibold leading-tight; }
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
@container (max-width: 790px) {
  .kinds { grid-template-columns: 1fr; gap: 6px; }
  .choice { padding: 8px 12px; }
}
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

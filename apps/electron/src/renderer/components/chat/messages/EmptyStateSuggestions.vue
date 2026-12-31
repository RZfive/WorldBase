<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useElementSize } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import type { DailySuggestionSnapshot, SuggestionLayer, WorkSuggestion } from '../../../../shared/daily-suggestion-types.js'
import UiButton from '../../ui/button/Button.vue'
import DialogFrame from '../../ui/dialog/DialogFrame.vue'
import DialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import SuggestionCard from './SuggestionCard.vue'

const props = defineProps<{
  snapshot: DailySuggestionSnapshot | null
  refreshing?: boolean
  shuffling?: boolean
  projectNames?: Record<string, string>
  providersMissing?: boolean
}>()
const emit = defineEmits<{
  pick: [suggestion: WorkSuggestion, payload: { prompt: string; projectName?: string }]
  dismiss: [suggestion: WorkSuggestion]
  refresh: []
  refreshCard: [suggestion: WorkSuggestion, done: (result: 'swapped' | 'unchanged' | 'failed') => void]
  openSettings: []
  setupProvider: [mode: 'recommended' | 'browse']
  seen: []
}>()
const { t, te } = useI18n()
const root = ref<HTMLElement>()
const { width } = useElementSize(root)
const pageSize = computed(() => width.value >= 684 ? 3 : width.value >= 448 ? 2 : 1)
const page = ref(0)
const dialogOpen = ref(false)
const filter = ref<SuggestionLayer | 'all'>('all')
const notice = ref('')
let noticeTimer: number | undefined
const preferences = computed(() => props.snapshot?.preferences)
const dailyEnabled = computed(() => preferences.value?.enabled === true)
const canGenerate = computed(() => {
  const knowledge = preferences.value?.knowledge
  return !props.providersMissing && (dailyEnabled.value || (knowledge?.enabled && knowledge.sources.some(
    source => source !== 'random' && (source !== 'interest' || knowledge.interests.length > 0)
  )))
})
const generating = computed(() => props.snapshot?.generating || props.refreshing)
const groups = computed(() => [
  { key: 'daily' as const, title: t('chatUi.suggestions.dailyTitle'), items: props.snapshot?.daily ?? [] },
  { key: 'knowledge' as const, title: t('chatUi.suggestions.knowledgeTitle'), items: props.snapshot?.knowledge ?? [] },
  { key: 'explore' as const, title: t('chatUi.suggestions.exploreTitle'), items: props.snapshot?.explore ?? [] }
].filter(group => group.items.length))

// Interleave local results so the first row represents every available source.
// Browsing never calls the model, even when the layout changes size.
const cards = computed(() => {
  const results: WorkSuggestion[] = []
  const rows = Math.max(0, ...groups.value.map(group => group.items.length))
  for (let i = 0; i < rows; i++) {
    for (const { items } of groups.value) if (items[i]) results.push(items[i])
  }
  return results
})
const pageCount = computed(() => Math.ceil(cards.value.length / pageSize.value))
const visibleCards = computed(() => cards.value.slice(page.value * pageSize.value, (page.value + 1) * pageSize.value))
const filteredCards = computed(() => groups.value.find(group => group.key === filter.value)?.items ?? cards.value)
const hasFresh = computed(() => visibleCards.value.some(item => item.fresh))
const weekTheme = computed(() => {
  const theme = props.snapshot?.weekTheme
  if (!theme) return ''
  const key = 'chatUi.suggestions.themes.' + theme
  return t('chatUi.suggestions.weekTheme', { theme: te(key) ? t(key) : theme })
})
const status = computed(() => {
  if (!canGenerate.value || generating.value) return ''
  if (props.snapshot?.providerMissing) return t('chatUi.suggestions.providerMissing')
  if (props.snapshot?.lastGeneration?.status === 'failed') return t('chatUi.suggestions.generationFailed')
  if (dailyEnabled.value && !props.snapshot?.daily.length) return t('chatUi.suggestions.dailyEmpty')
  return ''
})

watch(pageSize, (size, previous) => { page.value = Math.floor(page.value * previous / size) })
watch(pageCount, count => {
  page.value = Math.max(0, Math.min(page.value, count - 1))
  if (!count) dialogOpen.value = false
})
watch(groups, current => {
  if (!current.some(group => group.key === filter.value)) filter.value = 'all'
})
watch(() => props.snapshot?.lastGeneration?.at, () => { page.value = 0 })
watch(dialogOpen, () => { filter.value = 'all'; notice.value = '' })
watch(hasFresh, (fresh, _, cleanup) => {
  if (!fresh) return
  const timer = window.setTimeout(() => emit('seen'), 4000)
  cleanup(() => window.clearTimeout(timer))
}, { immediate: true })
onBeforeUnmount(() => window.clearTimeout(noticeTimer))

function projectName (item: WorkSuggestion) {
  const id = item.scene?.targetProjectId
  return id ? props.projectNames?.[id] || id : undefined
}

function pick (item: WorkSuggestion, payload: { prompt: string; projectName?: string }) {
  dialogOpen.value = false
  emit('pick', item, payload)
}

function swap (item: WorkSuggestion) {
  if (props.shuffling) return
  notice.value = ''
  emit('refreshCard', item, result => {
    if (result === 'swapped') return
    notice.value = t(result === 'unchanged'
      ? 'settings.dailySuggestions.knowledge.cardUnchanged' : 'settings.dailySuggestions.knowledge.cardRefreshFailed')
    window.clearTimeout(noticeTimer)
    noticeTimer = window.setTimeout(() => { notice.value = '' }, 2800)
  })
}
</script>

<template>
  <section v-if="snapshot || providersMissing" ref="root" class="ess-root" :aria-label="t('chatUi.suggestions.allTitle')">
    <div v-if="providersMissing" class="ess-setup">
      <div>
        <h3>{{ t('chatUi.onboarding.noProvider.title') }}</h3>
        <p>{{ t('chatUi.onboarding.noProvider.body') }}</p>
      </div>
      <div class="ess-actions">
        <UiButton variant="default" size="sm" type="button" @click="emit('setupProvider', 'recommended')">
          {{ t('chatUi.onboarding.noProvider.cta') }}
        </UiButton>
        <UiButton variant="ghost" size="sm" type="button" @click="emit('setupProvider', 'browse')">
          {{ t('chatUi.onboarding.noProvider.other') }}
        </UiButton>
      </div>
    </div>
    <header class="ess-head">
      <h3>{{ t(dailyEnabled ? 'chatUi.suggestions.dailyTitle' : 'chatUi.suggestions.discover') }}</h3>
      <div class="ess-actions">
        <UiButton v-if="canGenerate" variant="ghost" size="sm" type="button" class="ess-refresh"
          :disabled="generating" :aria-busy="generating" :title="t('chatUi.suggestions.refreshHint')"
          :aria-label="t(generating ? 'chatUi.suggestions.generating' : 'chatUi.suggestions.refresh')" @click="emit('refresh')">
          <UiIcon name="refresh" /><span>{{ t(generating ? 'settings.dailySuggestions.generating' : 'chatUi.suggestions.refresh') }}</span>
        </UiButton>
        <UiButton variant="ghost" size="icon-sm" type="button" :title="t('chatUi.suggestions.settings')"
          :aria-label="t('chatUi.suggestions.settings')" @click="emit('openSettings')"><UiIcon name="settings" /></UiButton>
      </div>
    </header>
    <p v-if="status" role="status">{{ status }}</p>
    <div v-if="cards.length" :key="page" class="ess-grid" :style="{ '--columns': Math.min(cards.length, pageSize) }">
      <!-- Keep the slot mounted on a knowledge swap so keyboard focus stays on the tool. -->
      <SuggestionCard v-for="(item, index) in visibleCards" :key="index" :item="item" :shuffling="shuffling"
        :project-name="projectName(item)"
        @pick="pick" @dismiss="emit('dismiss', $event)" @swap="swap" />
    </div>
    <p v-else-if="snapshot && !status && !generating" class="ess-empty">{{ t('chatUi.suggestions.empty') }}</p>
    <footer v-if="cards.length" class="ess-footer">
      <UiButton variant="ghost" size="sm" type="button" class="ess-view-all" aria-haspopup="dialog"
        :aria-expanded="dialogOpen" @click="dialogOpen = true">
        <UiIcon name="layers" />{{ t('chatUi.suggestions.viewAll', { count: cards.length }) }}
      </UiButton>
      <div v-if="pageCount > 1" class="ess-pages">
        <UiButton variant="ghost" size="icon-sm" class="ess-prev" type="button"
          :aria-label="t('chatUi.suggestions.previousPage')" :disabled="page === 0" @click="page--">
          <UiIcon name="chevron-right" />
        </UiButton>
        <span role="status" :aria-label="t('chatUi.suggestions.page', { page: page + 1, count: pageCount })">
          {{ page + 1 }} / {{ pageCount }}
        </span>
        <UiButton variant="ghost" size="icon-sm" class="ess-next" type="button"
          :aria-label="t('chatUi.suggestions.nextPage')" :disabled="page >= pageCount - 1" @click="page++">
          <UiIcon name="chevron-right" />
        </UiButton>
      </div>
    </footer>
    <p v-if="notice && !dialogOpen" role="status" class="ess-notice">{{ notice }}</p>

    <DialogFrame :open="dialogOpen" @close="dialogOpen = false">
      <template #title>{{ t('chatUi.suggestions.allTitle') }}</template>
      <UiPageTeleport v-if="dialogOpen">
        <div class="ess-backdrop" @click.self="dialogOpen = false">
          <DialogSurface>
            <section class="ess-all-panel">
              <header class="ess-head">
                <h2>{{ t('chatUi.suggestions.allTitle') }}</h2>
                <UiButton variant="ghost" size="icon-sm" type="button" :aria-label="t('chatUi.suggestions.closeAll')"
                  @click="dialogOpen = false"><UiIcon name="x" /></UiButton>
              </header>
              <div class="ess-filters" role="group" :aria-label="t('chatUi.suggestions.allTitle')">
                <UiButton variant="ghost" size="sm" type="button" :aria-pressed="filter === 'all'"
                  @click="filter = 'all'">{{ t('chatUi.suggestions.allCount', { count: cards.length }) }}</UiButton>
                <UiButton v-for="group in groups" :key="group.key" variant="ghost" size="sm" type="button"
                  :data-group="group.key" :aria-pressed="filter === group.key" @click="filter = group.key">
                  {{ group.title }} <span>{{ group.items.length }}</span>
                </UiButton>
              </div>
              <p v-if="filter === 'explore' && weekTheme" class="ess-theme">{{ weekTheme }}</p>
              <p v-if="notice" role="status" class="ess-notice">{{ notice }}</p>
              <div :key="filter" class="ess-all-grid">
                <SuggestionCard v-for="(item, index) in filteredCards" :key="index" :item="item" expanded
                  :project-name="projectName(item)"
                  :shuffling="shuffling" @pick="pick" @dismiss="emit('dismiss', $event)" @swap="swap" />
              </div>
            </section>
          </DialogSurface>
        </div>
      </UiPageTeleport>
    </DialogFrame>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.ess-root {
  container: suggestions / inline-size;
  width: min(840px, 100%);
  padding-inline: 4px;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0,1fr);
  gap: 10px;
  @apply text-ui-ink;
}
.ess-head, .ess-actions, .ess-footer, .ess-pages, .ess-filters, .ess-setup {
  display: flex;
  align-items: center;
  gap: 4px;
}
.ess-head, .ess-footer, .ess-setup { justify-content: space-between; }
.ess-head { padding-left: 4px; }
.ess-footer, .ess-filters, .ess-setup, .ess-actions { flex-wrap: wrap; }
.ess-pages, p { @apply text-ui-caption text-ui-muted; }
.ess-pages span { min-width: 38px; text-align: center; font-variant-numeric: tabular-nums; }
.ess-prev :deep(svg) { transform: rotate(180deg); }
.ess-view-all { padding-inline: 6px; }
h2, h3, p { margin: 0; }
h3 { @apply text-ui-section font-semibold; }
h2 { @apply text-ui-dialog font-semibold; }
.ess-setup {
  gap: 12px;
  padding: 18px;
  margin-bottom: 8px;
  @apply rounded-[var(--ui-radius-panel)] bg-ui-surface border border-solid border-ui-stroke;
}
.ess-setup p { margin-top: 4px; }
.ess-grid, .ess-all-grid {
  display: grid;
  grid-template-columns: repeat(var(--columns), minmax(0, 1fr));
  gap: 12px;
}
.ess-empty { padding: 24px; text-align: center; }
.ess-notice { text-align: center; padding-block: 4px; }
.ess-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1500;
  display: grid;
  /* Keep the filters stationary when a short category replaces a long one. */
  place-items: start center;
  grid-template-columns: minmax(0, 1fr);
  padding: max(9vh, (100vh - 840px) / 2) clamp(8px, 3vw, 32px);
  background: rgb(10 16 28 / 30%);
}
.ess-all-panel {
  width: min(920px, 100%);
  max-height: min(82vh, 840px);
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 16px clamp(12px, 2vw, 24px) 0;
}
.ess-filters { margin: 10px 0 12px; }
.ess-filters button { font-size: 12px; padding-inline: 10px; }
.ess-filters button[aria-pressed="true"] { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.ess-filters span { font-variant-numeric: tabular-nums; }
.ess-theme { margin: 0 4px 8px; }
.ess-all-grid {
  grid-template-columns: repeat(auto-fill, minmax(min(232px, 100%), 1fr));
  margin-inline: -4px;
  padding: 4px 4px 20px;
  overflow: auto;
  overscroll-behavior: contain;
}
@container suggestions (max-width: 380px) {
  .ess-refresh { padding-inline: 6px; font-size: 12px; }
  .ess-view-all { font-size: 12px; }
  .ess-pages { gap: 0; }
}
@container suggestions (max-width: 285px) {
  .ess-refresh span { display: none; }
}
@media (max-width: 470px) {
  .ess-filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ess-filters button { padding: 3px 5px; white-space: normal; line-height: 14px; }
}
@media (prefers-reduced-motion: no-preference) {
  .ess-refresh[aria-busy="true"] :deep(svg) { animation: ess-spin 1.2s linear infinite; }
  .ess-grid, .ess-all-grid, .ess-all-panel { animation: ess-in 180ms ease-out; }
}
@keyframes ess-spin { to { transform: rotate(360deg); } }
@keyframes ess-in { from { opacity: 0; transform: translateY(6px); } }
</style>

<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { DailySuggestionSnapshot, WorkSuggestion } from '../../../../shared/daily-suggestion-types.js'

/**
 * Chat empty state rendered as one "hand" of cards. Today's LLM picks (opt-in),
 * the knowledge hooks and the weekly capability tips sit side by side in a
 * fanned row; hovering a card lifts it and spreads its neighbours, like picking
 * a card from a hand. Picking a card hands the resolved prompt + scene to the
 * container, which applies composer toggles and fills the message.
 *
 * With no provider configured at all, a non-dismissable setup card leads the
 * hand and takes the user straight to the recommended provider template.
 */
const props = defineProps<{
  snapshot: DailySuggestionSnapshot | null
  loading?: boolean
  refreshing?: boolean
  shuffling?: boolean
  projectNames?: Record<string, string>
  /** True once the provider list is known to be empty. */
  providersMissing?: boolean
}>()

const emit = defineEmits<{
  (e: 'pick', suggestion: WorkSuggestion, payload: { prompt: string; projectName?: string }): void
  (e: 'dismiss', suggestion: WorkSuggestion): void
  (e: 'refresh'): void
  (e: 'refreshCard', suggestion: WorkSuggestion): void
  (e: 'shuffle'): void
  (e: 'openSettings'): void
  (e: 'setupProvider', mode: 'recommended' | 'browse'): void
  (e: 'seen'): void
}>()

const { t, te } = useI18n()

const MAX_CARDS = 9
const MAX_DAILY_CARDS = 5
const MAX_KNOWLEDGE_CARDS = 3
const CARD_WIDTH = 208
const MIN_OVERLAP = 28
const SPREAD = 34

type CardGroup = 'daily' | 'explore' | 'knowledge'

type HandCard =
  | { kind: 'item'; id: string; item: WorkSuggestion; group: CardGroup }
  | { kind: 'enable'; id: 'enable' }
  | { kind: 'setup'; id: 'setup' }

// Hover is tracked by hand slot, not card id: the ↻ tool swaps a knowledge
// card for a new id, and an id-keyed hover would drop the lift the moment the
// snapshot lands (no mouseenter refires on a stationary cursor).
const hoveredIndex = ref(-1)
const seenTimer = ref<number | null>(null)
const handRef = ref<HTMLElement | null>(null)
const handWidth = ref(0)
let handObserver: ResizeObserver | null = null

const preferences = computed(() => props.snapshot?.preferences ?? null)
const dailyEnabled = computed(() => preferences.value?.enabled === true)
const knowledgeEnabled = computed(() => preferences.value?.knowledge?.enabled === true)
/** Knowledge sources that need a model — they make the knowledge group refreshable. */
const knowledgeModelOn = computed(() => {
  const sources = preferences.value?.knowledge?.sources ?? []
  return knowledgeEnabled.value && sources.some(source => source !== 'random')
})
const allDailyItems = computed(() => props.snapshot?.daily ?? [])
const allKnowledgeItems = computed(() => props.snapshot?.knowledge ?? [])
const dailyItems = computed(() => allDailyItems.value.slice(0, MAX_DAILY_CARDS))
const knowledgeItems = computed(() => allKnowledgeItems.value.slice(0, MAX_KNOWLEDGE_CARDS))
const exploreItems = computed(() => props.snapshot?.explore ?? [])
const hasFreshDaily = computed(() => dailyItems.value.some(item => item.fresh) || knowledgeItems.value.some(item => item.fresh))
const generating = computed(() => props.snapshot?.generating === true || props.refreshing === true)
const lastGeneration = computed(() => props.snapshot?.lastGeneration ?? null)
const refreshDisabled = computed(() => generating.value)
const shuffleDisabled = computed(() => props.shuffling === true)
const todayDiscipline = computed(() => {
  const random = knowledgeItems.value.find(item => item.knowledge?.source === 'random')
  return random ? disciplineLabel(random) : ''
})
const allSuggestionGroups = computed(() => [
  { key: 'daily' as const, items: allDailyItems.value },
  { key: 'knowledge' as const, items: allKnowledgeItems.value },
  { key: 'explore' as const, items: exploreItems.value }
].filter(group => group.items.length > 0))

/** Setup card first (when no provider), then daily picks, knowledge hooks, weekly tips, then (when opted out) a ghost card that opens Settings. */
const cards = computed<HandCard[]>(() => {
  const list: HandCard[] = []
  if (props.providersMissing) list.push({ kind: 'setup', id: 'setup' })
  for (const item of dailyItems.value) list.push({ kind: 'item', id: item.id, item, group: 'daily' })
  for (const item of knowledgeItems.value) list.push({ kind: 'item', id: item.id, item, group: 'knowledge' })
  const exploreBudget = Math.max(0, MAX_CARDS - list.length - (dailyEnabled.value ? 0 : 1))
  for (const item of exploreItems.value.slice(0, exploreBudget)) {
    list.push({ kind: 'item', id: item.id, item, group: 'explore' })
  }
  if (!dailyEnabled.value && props.snapshot) list.push({ kind: 'enable', id: 'enable' })
  return list
})
const visibleSuggestionIds = computed(() => new Set(
  cards.value.filter(card => card.kind === 'item').map(card => card.id)
))
const hiddenSuggestionGroups = computed(() => allSuggestionGroups.value
  .map(group => ({ ...group, items: group.items.filter(item => !visibleSuggestionIds.value.has(item.id)) }))
  .filter(group => group.items.length > 0))
const allSuggestionCount = computed(() => hiddenSuggestionGroups.value.reduce((count, group) => count + group.items.length, 0))
const hiddenSuggestionCount = computed(() => {
  return allSuggestionCount.value
})
const allSuggestionsOpen = ref(false)

/** Horizontal step between card origins so the whole hand, plus its hover spread, fits the strip. */
const cardStep = computed(() => {
  const count = cards.value.length
  if (count <= 1 || handWidth.value <= 0) return CARD_WIDTH
  // When the chat panel runs at its protected minimum width (sidebar +
  // workspace open) the strip may be narrower than count × 48px; let the fan
  // compress (cards overlap more) instead of overflowing the message list.
  const fit = Math.floor((handWidth.value - CARD_WIDTH - SPREAD * 2) / (count - 1))
  return Math.max(0, Math.min(CARD_WIDTH - MIN_OVERLAP, fit))
})

const handStyle = computed(() => {
  const count = cards.value.length
  const width = count === 0 ? 0 : CARD_WIDTH + cardStep.value * (count - 1)
  return { width: `${width}px`, height: '176px' }
})

function cardStyle (index: number): Record<string, string> {
  const count = cards.value.length
  const mid = (count - 1) / 2
  const offset = index - mid
  const hovered = hoveredIndex.value
  let x = index * cardStep.value
  let y = Math.abs(offset) * 4
  let rotate = offset * 2.4
  let scale = 1
  let z = index + 1
  if (hovered >= 0) {
    if (index === hovered) {
      y = -22
      rotate = 0
      scale = 1.05
      z = count + 10
    } else {
      x += index < hovered ? -SPREAD : SPREAD
      z = index < hovered ? index + 1 : count - index
    }
  }
  return {
    transform: `translate(${x}px, ${y}px) rotate(${rotate}deg) scale(${scale})`,
    zIndex: String(z)
  }
}

const weekThemeLabel = computed(() => {
  const theme = props.snapshot?.weekTheme
  if (!theme) return ''
  const key = `chatUi.suggestions.themes.${theme}`
  return te(key) ? t(key) : theme
})

const dailyStatusLine = computed(() => {
  if (!dailyEnabled.value) return ''
  if (generating.value) return t('chatUi.suggestions.generating')
  if (dailyItems.value.length > 0) return ''
  // The setup card already says there is no provider; do not say it twice.
  if (props.snapshot?.providerMissing) return props.providersMissing ? '' : t('chatUi.suggestions.providerMissing')
  if (lastGeneration.value?.status === 'failed') return t('chatUi.suggestions.generationFailed')
  return t('chatUi.suggestions.dailyEmpty')
})

function resolveText (item: WorkSuggestion, field: 'title' | 'description' | 'prompt'): string {
  const raw = item[field]
  if (!raw) return ''
  if (item.source === 'static') return te(raw) ? t(raw) : raw
  return raw
}

function typeLabel (item: WorkSuggestion): string {
  const key = `chatUi.suggestions.types.${item.type}.label`
  return te(key) ? t(key) : String(item.type)
}

function featureLabel (item: WorkSuggestion): string {
  if (!item.featureTag) return ''
  const key = `chatUi.suggestions.features.${item.featureTag}`
  return te(key) ? t(key) : item.featureTag
}

function knowledgeSourceLabel (item: WorkSuggestion): string {
  const source = item.knowledge?.source
  if (!source) return t('chatUi.suggestions.knowledgeTitle')
  const key = `chatUi.suggestions.knowledgeSources.${source}.label`
  return te(key) ? t(key) : source
}

/** Seed disciplines (built-in or generated) are keys; model-written disciplines are literal text. */
function disciplineLabel (item: WorkSuggestion): string {
  const discipline = item.knowledge?.discipline
  if (!discipline) return ''
  const key = `chatUi.suggestions.disciplines.${discipline}`
  return te(key) ? t(key) : discipline
}

function chipLabel (card: Extract<HandCard, { kind: 'item' }>): string {
  if (card.group === 'daily') return typeLabel(card.item)
  if (card.group === 'knowledge') return knowledgeSourceLabel(card.item)
  return featureLabel(card.item) || t('chatUi.suggestions.exploreTitle')
}

function projectName (projectId?: string): string | undefined {
  if (!projectId) return undefined
  return props.projectNames?.[projectId] || projectId
}

/** Human-readable list of what picking a card will switch on. */
function sceneSummary (item: WorkSuggestion): string {
  const scene = item.scene
  if (!scene) return ''
  const parts: string[] = []
  if (scene.targetProjectId) parts.push(t('chatUi.suggestions.sceneProject', { name: projectName(scene.targetProjectId) || '' }))
  if (scene.planMode) parts.push(t('chatUi.suggestions.scenePlanMode'))
  if (scene.computerUse) parts.push(t('chatUi.suggestions.sceneComputerUse'))
  if (scene.authMode === 'auto') parts.push(t('chatUi.suggestions.sceneAutoMode'))
  if (scene.authMode === 'strict') parts.push(t('chatUi.suggestions.sceneStrictMode'))
  if (parts.length === 0) return ''
  return t('chatUi.suggestions.sceneWillEnable', { items: parts.join(' · ') })
}

function pick (item: WorkSuggestion): void {
  allSuggestionsOpen.value = false
  emit('pick', item, {
    prompt: resolveText(item, 'prompt'),
    projectName: projectName(item.scene?.targetProjectId)
  })
}

function dismiss (event: Event, index: number, item: WorkSuggestion): void {
  event.stopPropagation()
  if (hoveredIndex.value === index) hoveredIndex.value = -1
  emit('dismiss', item)
}

function shuffle (event: Event): void {
  event.stopPropagation()
  if (shuffleDisabled.value) return
  emit('shuffle')
}

function refreshCard (event: Event, item: WorkSuggestion): void {
  event.stopPropagation()
  if (shuffleDisabled.value) return
  emit('refreshCard', item)
}

function setupProvider (event: Event, mode: 'recommended' | 'browse'): void {
  event.stopPropagation()
  emit('setupProvider', mode)
}

function dismissAll (event: Event, item: WorkSuggestion): void {
  event.stopPropagation()
  emit('dismiss', item)
}

function refreshAllCard (event: Event, item: WorkSuggestion): void {
  event.stopPropagation()
  if (shuffleDisabled.value) return
  if (item.knowledge?.source === 'random') emit('shuffle')
  else emit('refreshCard', item)
}

function leaveCard (index: number): void {
  if (hoveredIndex.value === index) hoveredIndex.value = -1
}

function scheduleSeen (): void {
  if (seenTimer.value != null) window.clearTimeout(seenTimer.value)
  if (!hasFreshDaily.value) return
  // The "new" badge stays for the visit that revealed it, then clears.
  seenTimer.value = window.setTimeout(() => {
    seenTimer.value = null
    emit('seen')
  }, 4000)
}

watch(hasFreshDaily, (fresh) => {
  if (fresh) scheduleSeen()
}, { immediate: true })

function measureHand (): void {
  const el = handRef.value
  if (!el) return
  handWidth.value = el.clientWidth
}

onMounted(() => {
  scheduleSeen()
  measureHand()
  if (typeof ResizeObserver !== 'undefined' && handRef.value) {
    handObserver = new ResizeObserver(() => measureHand())
    handObserver.observe(handRef.value)
  }
})

onBeforeUnmount(() => {
  if (seenTimer.value != null) window.clearTimeout(seenTimer.value)
  handObserver?.disconnect()
  handObserver = null
})
</script>

<template>
  <div class="ess-root">
    <div class="ess-strip-head">
      <div class="ess-strip-title">
        <template v-if="dailyEnabled">
          <span class="ess-strip-name">{{ $t('chatUi.suggestions.dailyTitle') }}</span>
          <span v-if="hasFreshDaily" class="ess-badge-new">{{ $t('chatUi.suggestions.badgeNew') }}</span>
          <span class="ess-strip-sep" aria-hidden="true">·</span>
        </template>
        <span class="ess-strip-name" :class="{ soft: dailyEnabled }">{{ $t('chatUi.suggestions.exploreTitle') }}</span>
        <span v-if="weekThemeLabel" class="ess-strip-theme">{{ $t('chatUi.suggestions.weekTheme', { theme: weekThemeLabel }) }}</span>
        <template v-if="knowledgeEnabled && knowledgeItems.length > 0">
          <span class="ess-strip-sep" aria-hidden="true">·</span>
          <span class="ess-strip-name soft">{{ $t('chatUi.suggestions.knowledgeTitle') }}</span>
          <span v-if="todayDiscipline" class="ess-strip-theme">{{ $t('chatUi.suggestions.knowledgeToday', { discipline: todayDiscipline }) }}</span>
        </template>
      </div>
      <div v-if="dailyEnabled || knowledgeModelOn" class="ess-strip-actions">
        <span v-if="generating" class="ess-generating">
          <span class="ess-spinner" aria-hidden="true" />
          {{ $t('chatUi.suggestions.generating') }}
        </span>
        <UiButton variant="ghost" size="sm"
          v-else
          type="button"
          class="ess-link-btn"
          :disabled="refreshDisabled"
          :title="$t('chatUi.suggestions.refreshHint')"
          @click="emit('refresh')"
        >
          {{ $t('chatUi.suggestions.refresh') }}
        </UiButton>
        <UiButton variant="ghost" size="sm" type="button" class="ess-link-btn" @click="emit('openSettings')">{{ $t('chatUi.suggestions.settings') }}</UiButton>
      </div>
    </div>

    <p v-if="dailyStatusLine && !generating" class="ess-status-line">{{ dailyStatusLine }}</p>

    <div ref="handRef" class="ess-hand-viewport" @mouseleave="hoveredIndex = -1">
      <div class="ess-hand" :style="handStyle">
        <!-- Key by hand slot, not item id: the ↻ refresh swaps a card for a
             new id, and an id-keyed node would unmount/remount — dropping the
             hover chain (and any focus) so the card visibly collapsed back
             into the fan. Slot keys patch the same node in place. -->
        <template v-for="(card, index) in cards" :key="`${index}-${card.kind}`">
          <UiButton variant="card" size="row"
            v-if="card.kind === 'item'"
            type="button"
            class="ess-card"
            :class="{ lifted: hoveredIndex === index, fresh: card.item.fresh, daily: card.group === 'daily', knowledge: card.group === 'knowledge' }"
            :style="cardStyle(index)"
            :title="sceneSummary(card.item)"
            @mouseenter="hoveredIndex = index"
            @focus="hoveredIndex = index"
            @blur="leaveCard(index)"
            @click="pick(card.item)"
          >
            <span class="ess-card-top">
              <span class="ess-chip" :class="card.group">{{ chipLabel(card) }}</span>
              <span v-if="card.group === 'daily' && card.item.source === 'static'" class="ess-chip muted">{{ $t('chatUi.suggestions.staticFallback') }}</span>
            </span>
            <span class="ess-card-title">{{ resolveText(card.item, 'title') }}</span>
            <span class="ess-card-desc">{{ resolveText(card.item, 'description') }}</span>
            <span class="ess-card-foot">
              <span v-if="card.group === 'knowledge' && disciplineLabel(card.item)" class="ess-foot-tag knowledge">{{ disciplineLabel(card.item) }}</span>
              <span v-else-if="card.item.scene?.targetProjectId" class="ess-foot-tag">{{ projectName(card.item.scene.targetProjectId) }}</span>
              <span v-else-if="card.group === 'daily' && featureLabel(card.item)" class="ess-foot-tag">{{ featureLabel(card.item) }}</span>
              <span v-if="sceneSummary(card.item)" class="ess-scene">{{ sceneSummary(card.item) }}</span>
            </span>
            <span class="ess-card-tools">
              <span
                v-if="card.group === 'knowledge'"
                class="ess-tool"
                :class="{ disabled: shuffleDisabled }"
                role="button"
                :aria-disabled="shuffleDisabled"
                :aria-label="$t('chatUi.suggestions.shuffle')"
                :title="$t('chatUi.suggestions.shuffleHint')"
                @click="card.item.knowledge?.source === 'random' ? shuffle($event) : refreshCard($event, card.item)"
              >↻</span>
              <span
                class="ess-tool"
                role="button"
                :aria-label="$t('chatUi.suggestions.dismiss')"
                :title="$t('chatUi.suggestions.dismiss')"
                @click="dismiss($event, index, card.item)"
              >×</span>
            </span>
          </UiButton>

          <UiButton variant="card" size="row"
            v-else-if="card.kind === 'setup'"
            type="button"
            class="ess-card ess-card-setup"
            :class="{ lifted: hoveredIndex === index }"
            :style="cardStyle(index)"
            @mouseenter="hoveredIndex = index"
            @focus="hoveredIndex = index"
            @blur="leaveCard(index)"
            @click="setupProvider($event, 'recommended')"
          >
            <span class="ess-chip setup">{{ $t('chatUi.onboarding.noProvider.chip') }}</span>
            <span class="ess-card-title">{{ $t('chatUi.onboarding.noProvider.title') }}</span>
            <span class="ess-card-desc">{{ $t('chatUi.onboarding.noProvider.body') }}</span>
            <span class="ess-card-foot ess-setup-foot">
              <span class="ess-setup-cta">{{ $t('chatUi.onboarding.noProvider.cta') }}</span>
              <span class="ess-setup-other" role="button" @click="setupProvider($event, 'browse')">{{ $t('chatUi.onboarding.noProvider.other') }}</span>
            </span>
          </UiButton>

          <UiButton variant="card" size="row"
            v-else
            type="button"
            class="ess-card ess-card-enable"
            :class="{ lifted: hoveredIndex === index }"
            :style="cardStyle(index)"
            @mouseenter="hoveredIndex = index"
            @focus="hoveredIndex = index"
            @blur="leaveCard(index)"
            @click="emit('openSettings')"
          >
            <span class="ess-enable-glyph" aria-hidden="true">＋</span>
            <span class="ess-card-title">{{ $t('chatUi.suggestions.enableCtaTitle') }}</span>
            <span class="ess-card-desc">{{ $t('chatUi.suggestions.enableCtaDesc') }}</span>
          </UiButton>
        </template>
      </div>
    </div>

    <UiButton variant="secondary" size="sm"
      v-if="hiddenSuggestionCount > 0"
      type="button"
      class="ess-view-all"
      @click="allSuggestionsOpen = true"
    >
      {{ $t('chatUi.suggestions.viewAll', { count: hiddenSuggestionCount }) }}
    </UiButton>

    <div v-if="allSuggestionsOpen" class="ess-all-backdrop" @click.self="allSuggestionsOpen = false">
        <section class="ess-all-panel" role="dialog" aria-modal="true" :aria-label="$t('chatUi.suggestions.allTitle')">
          <div class="ess-all-head">
            <div>
              <h2>{{ $t('chatUi.suggestions.allTitle') }}</h2>
              <p>{{ $t('chatUi.suggestions.allCount', { count: allSuggestionCount }) }}</p>
            </div>
            <UiButton variant="ghost" size="icon-sm" type="button" class="ess-all-close" :aria-label="$t('chatUi.suggestions.closeAll')" @click="allSuggestionsOpen = false">×</UiButton>
          </div>
          <div class="ess-all-groups">
            <section v-for="group in hiddenSuggestionGroups" :key="group.key" class="ess-all-group">
              <h3>
                {{ group.key === 'daily' ? $t('chatUi.suggestions.dailyTitle') : group.key === 'knowledge' ? $t('chatUi.suggestions.knowledgeTitle') : $t('chatUi.suggestions.exploreTitle') }}
                <span>{{ group.items.length }}</span>
              </h3>
              <div class="ess-all-grid">
                <UiButton variant="card" size="row"
                  v-for="item in group.items"
                  :key="item.id"
                  type="button"
                  class="ess-all-card"
                  :class="{ daily: group.key === 'daily', knowledge: group.key === 'knowledge', fresh: item.fresh }"
                  @click="pick(item)"
                >
                  <span class="ess-card-tools ess-all-tools">
                    <span
                      v-if="group.key === 'knowledge'"
                      class="ess-tool"
                      :class="{ disabled: shuffleDisabled }"
                      role="button"
                      :aria-disabled="shuffleDisabled"
                      :aria-label="$t('chatUi.suggestions.shuffle')"
                      :title="$t('chatUi.suggestions.shuffleHint')"
                      @click="refreshAllCard($event, item)"
                    >↻</span>
                    <span
                      class="ess-tool"
                      role="button"
                      :aria-label="$t('chatUi.suggestions.dismiss')"
                      :title="$t('chatUi.suggestions.dismiss')"
                      @click="dismissAll($event, item)"
                    >×</span>
                  </span>
                  <span class="ess-card-top">
                    <span class="ess-chip" :class="group.key">{{ group.key === 'daily' ? typeLabel(item) : group.key === 'knowledge' ? knowledgeSourceLabel(item) : (featureLabel(item) || $t('chatUi.suggestions.exploreTitle')) }}</span>
                    <span v-if="group.key === 'daily' && item.source === 'static'" class="ess-chip muted">{{ $t('chatUi.suggestions.staticFallback') }}</span>
                  </span>
                  <span class="ess-card-title">{{ resolveText(item, 'title') }}</span>
                  <span class="ess-card-desc">{{ resolveText(item, 'description') }}</span>
                  <span class="ess-card-foot">
                    <span v-if="group.key === 'knowledge' && disciplineLabel(item)" class="ess-foot-tag knowledge">{{ disciplineLabel(item) }}</span>
                    <span v-else-if="group.key === 'daily' && featureLabel(item)" class="ess-foot-tag">{{ featureLabel(item) }}</span>
                    <span v-if="sceneSummary(item)" class="ess-scene always-visible">{{ sceneSummary(item) }}</span>
                  </span>
                </UiButton>
              </div>
            </section>
          </div>
        </section>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.ess-root {
  width: min(820px, 100%);
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 8px;
  @apply text-foreground;
}

/* ── Strip header ─────────────────────────────────────────────────────── */
.ess-strip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 6px;
}

.ess-strip-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex-wrap: wrap;
}

.ess-strip-name {
  @apply text-ui-caption font-semibold text-(--app-text-soft);
  letter-spacing: normal;
}

.ess-strip-name.soft {
  @apply font-medium text-muted-foreground;
}

.ess-strip-sep {
  @apply text-(--app-text-faint);
}

.ess-strip-theme {
  @apply text-ui-caption text-(--app-text-faint);
}

.ess-badge-new {
  padding: 1px 7px;
  @apply rounded-[999px] [background:var(--app-accent)] text-[#fff] text-ui-caption font-bold; corner-shape: round;
  letter-spacing: normal;
}

.ess-strip-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.ess-link-btn {
  @apply cursor-pointer;
}

.ess-link-btn:hover:not(:disabled) {
  @apply text-foreground;
}

.ess-link-btn:disabled {
  @apply cursor-default;
  opacity: 0.5;
}

.ess-generating {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  @apply text-ui-caption text-muted-foreground;
}

.ess-spinner {
  width: 11px;
  height: 11px;
  @apply rounded-[999px]; corner-shape: round;
  border: 2px solid color-mix(in srgb, var(--app-accent) 30%, transparent);
  border-top-color: var(--app-accent);
  animation: ess-spin 0.9s linear infinite;
}

@keyframes ess-spin {
  to { transform: rotate(360deg); }
}

.ess-status-line {
  margin: -4px 0 0;
  padding: 0 6px;
  @apply text-ui-caption text-muted-foreground;
}

/* ── Hand ─────────────────────────────────────────────────────────────── */
.ess-hand-viewport {
  display: flex;
  justify-content: center;
  padding: 28px 8px 8px;
  overflow: visible;
}

.ess-hand {
  position: relative;
  max-width: 100%;
}

.ess-view-all {
  align-self: center;
  @apply cursor-pointer;
}

.ess-view-all:hover {
  @apply text-foreground;
}

.ess-all-backdrop {
  position: relative;
  display: block;
  padding: 8px 0 0;
}

.ess-all-panel {
  width: min(760px, 100%);
  max-height: 430px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--app-border-strong);
  @apply rounded-md [background:var(--app-panel)] text-foreground;
  box-shadow: none;
}

.ess-all-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px 10px;
  border-bottom: 1px solid var(--app-border);
}

.ess-all-head h2,
.ess-all-head p {
  margin: 0;
}

.ess-all-head h2 {
  @apply text-ui-body;
  font-weight: 650;
}

.ess-all-head p {
  margin-top: 4px;
  @apply text-muted-foreground text-ui-caption;
}

.ess-all-close {
  width: 28px;
  @apply cursor-pointer;
}

.ess-all-close:hover {
  @apply text-foreground;
}

.ess-all-groups {
  overflow: auto;
  padding: 6px 16px 14px;
}

.ess-all-group + .ess-all-group {
  margin-top: 12px;
}

.ess-all-group h3 {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 0 6px;
  @apply text-(--app-text-soft) text-ui-caption;
  font-weight: 650;
}

.ess-all-group h3 span {
  @apply text-(--app-text-faint) text-ui-caption font-medium;
}

.ess-all-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 8px;
}

.ess-all-card {
  position: relative;
  min-height: 122px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 10px 11px 9px;
  @apply rounded-[var(--ui-radius-card)] cursor-pointer;
}

.ess-all-card.fresh::before {
  content: '';
  position: absolute;
  top: 12px;
  right: 14px;
  width: 6px;
  height: 6px;
}

.ess-all-tools {
  top: 7px;
  right: 7px;
  opacity: 0;
}

.ess-all-card:hover .ess-all-tools,
.ess-all-card:focus-visible .ess-all-tools {
  opacity: 1;
}

.ess-scene.always-visible {
  max-height: 16px;
  opacity: 1;
}

.ess-card {
  position: absolute;
  top: 0;
  left: 0;
  width: 208px;
  height: 148px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  padding: 12px 14px 11px;
  /* The shared card variant stays opaque so rotated neighbours cannot
     bleed through. A faint edge separates overlapping flat surfaces. */
  @apply rounded-[var(--ui-radius-card)];
  @apply cursor-pointer;
  transform-origin: 50% 100%;
  transition:
    transform 0.26s cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 0.26s ease,
    border-color 0.2s ease;
  will-change: transform;
}


.ess-card.fresh::before {
  content: '';
  position: absolute;
  top: 12px;
  right: 34px;
  width: 6px;
  height: 6px;
}

.ess-card-top {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  padding-right: 22px;
}

.ess-chip {
  padding: 2px 8px;
  @apply rounded-[999px] [background:var(--app-panel-subtle)] text-(--app-text-soft) text-ui-caption font-semibold whitespace-nowrap; corner-shape: round;
  overflow: hidden;
  @apply text-ellipsis;
  max-width: 100%;
}

.ess-chip.daily {
  @apply [background:var(--app-accent-soft)] text-ui-accent;
}

.ess-chip.muted {
  @apply font-medium text-(--app-text-faint);
}

.ess-card-title {
  @apply text-ui-caption font-semibold text-(--app-text-strong);
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.ess-card-desc {
  @apply text-ui-caption text-muted-foreground;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.ess-card-foot {
  margin-top: auto;
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-height: 0;
}

.ess-foot-tag {
  @apply text-ui-caption font-semibold text-ui-accent whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.ess-scene {
  @apply text-ui-caption text-(--app-text-faint) whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
  max-height: 0;
  opacity: 0;
  transition: max-height 0.2s ease, opacity 0.2s ease;
}

.ess-card.lifted .ess-scene {
  max-height: 16px;
  opacity: 1;
}

.ess-dismiss {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[var(--ui-radius-sm)] text-(--app-text-faint) text-ui-body;
  line-height: 1;
  opacity: 0;
  transition: opacity 0.12s ease, background 0.12s ease;
}

.ess-card.lifted .ess-dismiss {
  opacity: 1;
}

.ess-dismiss:hover {
  @apply [background:var(--app-panel-subtle)] text-foreground;
}

/* Per-card tools (shuffle, dismiss) in the top-right corner, shown on lift. */
.ess-card-tools {
  position: absolute;
  top: 7px;
  right: 7px;
  display: inline-flex;
  gap: 2px;
  opacity: 0;
  transition: opacity 0.12s ease;
}

.ess-card.lifted .ess-card-tools {
  opacity: 1;
}

.ess-tool {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[var(--ui-radius-sm)] text-(--app-text-faint) text-ui-body;
  line-height: 1;
  transition: background 0.12s ease, color 0.12s ease;
}

.ess-tool:hover {
  @apply [background:var(--app-panel-subtle)] text-foreground;
}

.ess-tool.disabled {
  opacity: 0.4;
  @apply cursor-default;
}

.ess-tool.disabled:hover {
  background: transparent;
  @apply text-(--app-text-faint);
}

/* Knowledge cards: a warm tint so the group reads apart from tasks and tips. */

.ess-card.knowledge .ess-card-title {
  @apply text-ui-caption;
}

.ess-chip.knowledge {
  background: color-mix(in srgb, #f59e0b 18%, transparent);
  color: color-mix(in srgb, #b45309 85%, var(--app-text));
}

:root[data-theme='dark'] .ess-chip.knowledge {
  @apply text-[#fbbf24];
}

.ess-foot-tag.knowledge {
  color: color-mix(in srgb, #b45309 80%, var(--app-text));
}

:root[data-theme='dark'] .ess-foot-tag.knowledge {
  @apply text-[#fbbf24];
}

/* Setup card: no provider yet. Leads the hand and cannot be dismissed. */

.ess-chip.setup {
  @apply [background:var(--app-accent)] text-[#fff];
}

.ess-setup-foot {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ess-setup-cta {
  @apply text-ui-caption font-bold text-ui-accent;
}

.ess-setup-other {
  @apply text-ui-caption text-muted-foreground;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.ess-setup-other:hover {
  @apply text-foreground;
}

/* Ghost card that opens Settings when daily picks are off. */
.ess-card-enable {
  justify-content: center;
  align-items: center;
  gap: 6px;
}

@media (max-width: 720px) {
  .ess-hand-viewport {
    padding-top: 22px;
  }
}

.ess-card-enable .ess-card-title {
  @apply text-ui-accent text-center;
}

.ess-card-enable .ess-card-desc {
  @apply text-center;
  -webkit-line-clamp: 3;
}

.ess-enable-glyph {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[999px] [background:var(--app-accent)] text-[#fff] text-[length:0.9rem]; corner-shape: round;
  line-height: 1;
}
</style>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { suggestionTypeIcons } from '../../suggestion-icons'
import type { SuggestionFeatureTag, WorkSuggestion } from '../../../../shared/daily-suggestion-types.js'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'

const props = defineProps<{
  item: WorkSuggestion
  projectName?: string
  expanded?: boolean
  shuffling?: boolean
}>()
const emit = defineEmits<{
  pick: [item: WorkSuggestion, payload: { prompt: string; projectName?: string }]
  dismiss: [item: WorkSuggestion]
  swap: [item: WorkSuggestion]
}>()
const { t, te } = useI18n()

const featureIcons: Record<SuggestionFeatureTag, string> = {
  'computer-use': 'laptop', skills: 'puzzle', mcp: 'plug', 'scheduled-tasks': 'calendar',
  'long-term-goals': 'bot', 'agent-groups': 'users', 'document-workspace': 'document',
  'folder-workspace': 'folder', project: 'box', 'data-analysis': 'database',
  'web-search': 'globe', 'image-studio': 'image'
}
function resolveText (field: 'title' | 'description' | 'prompt'): string {
  const raw = props.item[field] || ''
  return raw && props.item.source === 'static' && te(raw) ? t(raw) : raw
}

const identity = computed(() => {
  const { layer, knowledge, featureTag, type } = props.item
  if (layer === 'knowledge') {
    const discipline = knowledge?.discipline
    const key = 'chatUi.suggestions.disciplines.' + discipline
    const subject = discipline && (te(key) ? t(key) : discipline)
    const source = knowledge && t('chatUi.suggestions.knowledgeSources.' + knowledge.source + '.label')
    return { icon: 'book', label: [source, subject].filter(Boolean).join(' · ') || t('chatUi.suggestions.knowledgeTitle') }
  }
  if (layer === 'daily' && type !== 'weekly-theme' && type !== 'knowledge') {
    return { icon: suggestionTypeIcons[type], label: t('chatUi.suggestions.types.' + type + '.label'),
      detail: props.item.source === 'static' ? t('chatUi.suggestions.staticFallback') : '' }
  }
  return featureTag
    ? { icon: featureIcons[featureTag], label: t('chatUi.suggestions.features.' + featureTag) }
    : { icon: 'layers', label: t('chatUi.suggestions.exploreTitle') }
})

// Keep changes to the active project and permissions visible before selection.
const sceneDetails = computed(() => {
  const scene = props.item.scene
  if (!scene) return ''
  const parts: string[] = []
  if (scene.authMode === 'auto') parts.push(t('chatUi.suggestions.sceneAutoMode'))
  if (scene.authMode === 'strict') parts.push(t('chatUi.suggestions.sceneStrictMode'))
  if (scene.computerUse) parts.push(t('chatUi.suggestions.sceneComputerUse'))
  if (scene.targetProjectId) parts.push(t('chatUi.suggestions.sceneProject', { name: props.projectName || scene.targetProjectId }))
  if (scene.skillIds?.length) parts.push(t('chatUi.suggestions.sceneSkills', { skills: scene.skillIds.join(', ') }))
  return parts.join(' · ')
})
const action = computed(() => t(props.item.sendMode === 'send' ? 'chatUi.suggestions.send' : 'chatUi.suggestions.fill'))
const tooltip = computed(() => [
  resolveText('title'), resolveText('description'), action.value,
  sceneDetails.value && t('chatUi.suggestions.sceneWillEnable', { items: sceneDetails.value })
].filter(Boolean).join('\n'))
</script>

<template>
  <article class="ess-tile" :class="[item.layer, { expanded }]">
    <UiButton variant="card" size="row" type="button" class="ess-face" :class="expanded ? 'ess-all-card' : 'ess-card'"
      :title="tooltip" @click="emit('pick', item, { prompt: resolveText('prompt'), projectName })">
      <span class="ess-category">
        <span class="ess-symbol"><UiIcon :name="identity.icon" /></span>
        <span class="ess-label">{{ identity.label }}</span>
        <span v-if="item.fresh" class="ess-new" :aria-label="t('chatUi.suggestions.badgeNew')" />
      </span>
      <span class="ess-card-title">{{ resolveText('title') }}</span>
      <span v-if="item.description" class="ess-card-desc">{{ resolveText('description') }}</span>
      <span class="ess-foot">
        <span v-if="sceneDetails" class="ess-scene">{{ sceneDetails }}</span>
        <span v-else-if="item.layer === 'daily' && identity.detail">{{ identity.detail }}</span>
        <span class="ess-action" :class="{ direct: item.sendMode === 'send' }">
          <span>{{ action }}</span><UiIcon :name="item.sendMode === 'send' ? 'arrow-up' : 'arrow-up-right'" />
        </span>
      </span>
    </UiButton>
    <div class="ess-tools">
      <UiButton v-if="item.layer === 'knowledge'" variant="ghost" size="icon-xs" type="button" class="ess-swap"
        :title="t('chatUi.suggestions.shuffleHint')" :aria-label="t('chatUi.suggestions.shuffle')"
        :disabled="shuffling" @click="emit('swap', item)"><UiIcon name="refresh" /></UiButton>
      <UiButton variant="ghost" size="icon-xs" type="button" class="ess-dismiss"
        :title="t('chatUi.suggestions.dismiss')" :aria-label="t('chatUi.suggestions.dismiss')"
        @click="emit('dismiss', item)"><UiIcon name="x" /></UiButton>
    </div>
  </article>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.ess-tile { --tone: var(--ui-accent-ink); position: relative; min-width: 0; display: flex; }
.knowledge { --tone: var(--ui-online-badge-text); }
.explore { --tone: color-mix(in srgb, #9271ec 64%, var(--ui-ink)); }
.ess-face {
  width: 100%;
  min-width: 0;
  min-height: 182px;
  padding: 16px;
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  gap: 6px;
  border-radius: var(--ui-radius-card);
  overflow-wrap: anywhere;
}
.ess-tile:hover .ess-face, .ess-tile:focus-within .ess-face {
  border-color: color-mix(in srgb, var(--tone) 32%, transparent);
}
.ess-category, .ess-foot, .ess-action, .ess-tools { display: flex; align-items: center; }
.ess-category {
  padding-right: 28px;
  margin-bottom: 5px;
  color: var(--tone);
  gap: 8px;
  @apply text-ui-caption font-medium;
}
.knowledge .ess-category { padding-right: 56px; }
.ess-symbol {
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  font-size: 16px;
  border-radius: var(--ui-radius-sm);
  background: color-mix(in srgb, var(--tone) 10%, transparent);
}
.ess-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ess-new { @apply size-1.5 shrink-0 rounded-full; background: var(--tone); }
.ess-card-title { @apply text-ui-section font-semibold; text-wrap: pretty; }
.ess-card-desc, .ess-foot { @apply text-ui-caption text-ui-muted; }
.ess-card-desc { text-wrap: balance; }
.ess-card-title, .ess-card-desc { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.ess-foot { margin-top: auto; padding-top: 6px; gap: 6px; }
.ess-action { margin-left: auto; color: var(--tone); flex: none; gap: 5px; font-size: 15px; }
.ess-action span { @apply text-ui-caption font-medium; }
.ess-scene + .ess-action:not(.direct) span { @apply sr-only; }
.ess-tools { position: absolute; top: 16px; right: 10px; gap: 2px; }
.ess-tools button { font-size: 15px; }
.ess-tools button:hover { color: var(--tone); }
.ess-tools .ess-dismiss:hover { color: var(--app-danger); }
.expanded .ess-face { min-height: 166px; }
.expanded .ess-card-title, .expanded .ess-card-desc { display: block; }
.ess-scene { min-width: 0; }
@media (hover: hover) and (pointer: fine) {
  .ess-dismiss, .expanded .ess-action:not(.direct) span { opacity: 0; }
  .expanded .ess-face:is(:hover, :focus-visible) .ess-action span { opacity: 1; }
  .ess-tile:hover .ess-dismiss, .ess-tile:focus-within .ess-dismiss { opacity: 1; }
}
@media (prefers-reduced-motion: no-preference) {
  .ess-action, .ess-action span, .ess-dismiss { transition: opacity 150ms ease, transform 180ms ease, background-color 150ms ease; }
  .ess-face:hover .ess-action, .ess-face:focus-visible .ess-action { transform: translate(2px, -2px); }
}
</style>

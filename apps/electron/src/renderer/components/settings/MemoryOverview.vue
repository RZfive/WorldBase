<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import type { MemoryInsight } from '../../../shared/agent-workspace-types.js'
import { memoryState, observationState, memoryDisplay } from '../../utils/memory-card-content.js'

const props = defineProps<{
  entries: MemoryEntry[]
  insights: MemoryInsight[]
  partial: boolean
  now: number
  scopeLabel: (entry: MemoryEntry) => string
  dateLabel: (stamp?: string) => string
  settings?: MemoryPreferences
  busy: boolean
}>()
const emit = defineEmits<{ open: [filter: string]; edit: [entry: MemoryEntry]; pin: [entry: MemoryEntry]; remove: [entry: MemoryEntry]; models: [] }>()
const { t, locale } = useI18n()
const limit = ref(12)
const icons = { communication: 'message', interests: 'person', defaults: 'settings', personal: 'person', checkpoint: 'clock', workflow: 'clipboard', project: 'folder', knowledge: 'book' }
const records = computed(() => new Map(props.entries.map(entry => [entry.id, entry])))
const sections = computed(() => {
  const groups = new Map<string, { key: string; scope: string; kind: string; items: { view: MemoryInsight; sources: MemoryEntry[] }[] }>()
  for (const view of props.insights) {
    const sources = view.entryIds.map(id => records.value.get(id)).filter((e): e is MemoryEntry =>
      !!e && e.scopeId === view.scopeId && e.scopeType === view.scopeType && memoryState(e, props.now) === 'active')
    // Never show an aggregate when even one input has expired or moved.
    if (!sources.length || sources.length !== view.entryIds.length) continue
    const key = [view.scopeType, view.scopeId, view.category].join('/')
    if (!groups.has(key)) groups.set(key, { key, kind: view.category, scope: props.scopeLabel(sources[0]), items: [] })
    groups.get(key)?.items.push({ view, sources })
  }
  return [...groups.values()].sort((a, b) => Object.keys(icons).indexOf(a.kind) - Object.keys(icons).indexOf(b.kind))
})
const counts = computed(() => {
  const sources = props.entries.filter(entry => memoryState(entry, props.now) === 'active')
  return {
    grouped: sources.filter(e => (e.evidenceCount || 1) > 1).length,
    revisions: sources.filter(e => (e.revision || 1) > 1).length,
    pending: sources.filter(entry => observationState(entry) === 'learning').length
  }
})
function phases (item: MemoryInsight, source: MemoryEntry) {
  if (item.category !== 'workflow' || item.basis !== 'observed') return []
  return memoryDisplay(source, locale.value).summary.split(' → ').filter(Boolean)
}
</script>

<template>
  <div class="overview">
    <div v-if="settings && (!settings.useMemory || !settings.updateMemory)" class="policy-note">
      <UiIcon name="shield" />
      <span>{{ t('settings.memory.control.' + (settings.useMemory ? 'writePaused' : settings.updateMemory ? 'learnOnly' : 'readPaused')) }}</span>
      <UiButton size="xs" variant="ghost" @click="emit('models')">{{ t('settings.memory.control.manage') }}</UiButton>
    </div>
    <div class="overview-header">
      <div>
        <h3>{{ t('settings.memory.overview.heading') }}</h3>
        <p>{{ t('settings.memory.overview.hint') }}</p>
      </div>
      <UiButton variant="ghost" size="xs" @click="emit('open', 'all')">{{ t('settings.memory.overview.all') }}<UiIcon name="chevron-right" /></UiButton>
    </div>
    <div v-if="counts.pending || counts.revisions || counts.grouped" class="overview-index">
      <UiButton v-for="key in (['grouped', 'revisions', 'pending'] as const).filter(k => counts[k])" :key="key"
        size="xs" variant="ghost" @click="emit('open', key)">
        {{ t('settings.memory.overview.' + key) }}<span class="amount">{{ counts[key] }}</span>
      </UiButton>
    </div>
    <p v-if="partial" class="portion">{{ t('settings.memory.overview.partial') }}</p>
    <slot name="reflections" />
    <div v-if="!sections.length && !settings?.reflections?.length" class="start-here">
      <span class="glyph"><UiIcon name="brain" /></span>
      <h3>{{ t('settings.memory.overview.start') }}</h3>
      <p>{{ t('settings.memory.overview.startHint') }}</p>
      <q>{{ t('settings.memory.overview.example') }}</q>
    </div>
    <section v-for="group in sections.slice(0, limit)" :key="group.key" :class="['memory-group', group.kind]">
      <header>
        <span class="glyph"><UiIcon :name="icons[group.kind as keyof typeof icons]" /></span>
        <h3>{{ t('settings.memory.overview.kinds.' + group.kind) }}</h3>
        <span class="scope" :title="group.scope">{{ group.scope }}</span>
      </header>
      <details v-for="{ view, sources } in group.items.slice(0, limit)" :key="view.entryIds.join(',')" class="insight">
        <summary>
          <span v-if="phases(view, sources[0]).length" class="procedure">
            <strong>{{ memoryDisplay(sources[0], locale).title }}</strong>
            <span class="phase-flow">
              <span v-for="(phase, index) in phases(view, sources[0])" :key="index" class="phase">
                <UiIcon v-if="index" name="chevron-right" />{{ phase }}
              </span>
            </span>
          </span>
          <span v-else class="statement">{{ view.summary }}</span>
          <span class="attribution">
            <span v-if="view.category === 'checkpoint'">{{ dateLabel(sources[0].updatedAt) }}</span>
            <span v-else>{{ t('settings.memory.overview.basis.' + view.basis, { n: view.evidenceCount }, view.evidenceCount) }}</span>
            <UiIcon name="chevron-right" />
          </span>
        </summary>
        <div class="sources">
          <div v-for="source in sources" :key="source.id" class="source">
            <div class="source-copy">
              <small v-if="source.sourceText && source.tags.includes('workflow-edit')">{{ t('settings.memory.overview.latestChange') }}</small>
              <small v-else-if="source.sourceText && (source.evidenceCount || 1) > 1">{{ t('settings.memory.overview.latest') }}</small>
              <p v-if="view.basis === 'observed'">{{ t('settings.memory.overview.verificationHint') }}</p>
              <p v-else-if="source.sourcePredicate" :title="t('settings.memory.sourceFragments')">{{ source.sourcePredicate }} … {{ source.sourceText }}</p>
              <p v-else>{{ source.sourceText || source.summary }}</p>
              <small>
                {{ dateLabel(source.updatedAt) }}
                <template v-if="(source.revision || 1) > 1"> · {{ t('settings.memory.overview.version', { n: source.revision }) }}</template>
                <template v-if="source.expiresAt"> · {{ t('settings.memory.overview.until', { date: dateLabel(source.expiresAt) }) }}</template>
              </small>
            </div>
            <div class="source-actions">
              <UiButton type="button" variant="ghost" size="icon-sm" :disabled="busy" :aria-pressed="source.pinned"
                :title="t(source.pinned ? 'settings.memory.unpin' : 'settings.memory.pin')"
                :aria-label="t(source.pinned ? 'settings.memory.unpin' : 'settings.memory.pin') + ' · ' + memoryDisplay(source, locale).title" @click="emit('pin', source)">
                <UiIcon name="pin" />
              </UiButton>
              <UiButton type="button" variant="ghost" size="icon-sm" :disabled="busy"
                :title="t('settings.memory.edit')" :aria-label="t('settings.memory.edit') + ' · ' + memoryDisplay(source, locale).title" @click="emit('edit', source)">
                <UiIcon name="pencil" />
              </UiButton>
              <UiButton type="button" variant="ghost" size="icon-sm" :disabled="busy"
                :title="t('common.delete')" :aria-label="t('common.delete') + ' · ' + memoryDisplay(source, locale).title" @click="emit('remove', source)">
                <UiIcon name="trash" />
              </UiButton>
            </div>
          </div>
        </div>
      </details>
    </section>
    <UiButton v-if="sections.length > limit || sections.some(s => s.items.length > limit)" variant="ghost" @click="limit += 12">{{ t('settings.memory.overview.more') }}</UiButton>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';
.overview { display: grid; grid-template-columns: minmax(0,1fr); gap: 12px; overflow-wrap: anywhere; padding-block: 6px 14px; }
.overview-header, .policy-note, header, summary, .source, .attribution, .source-actions, .overview-index, .phase, .phase-flow { display: flex; align-items: center; gap: 8px; min-width: 0; }
.policy-note { @apply text-ui-caption; background: var(--ui-field); border-radius: var(--ui-radius-control); padding: 8px 12px; }
.policy-note > span, .overview-header > div { flex: 1; }
h3, p { margin: 0; }
h3 { @apply text-ui-section font-semibold; }
.overview-header h3 { margin-bottom: 4px; }
.overview-header p, .scope, .attribution, .portion, .start-here p, small { @apply text-ui-caption text-ui-muted; }
.overview-index { flex-wrap: wrap; gap: 4px; margin-inline-start: -6px; }
.amount { color: var(--ui-accent-ink); font-variant-numeric: tabular-nums; font-weight: 650; }
.start-here { display: grid; justify-items: center; text-align: center; padding: clamp(26px, 8vh, 88px) 16px; gap: 9px; }
.start-here q { padding: 11px 16px; background: var(--ui-surface); border-radius: var(--ui-radius-panel); margin-top: 8px; }
.memory-group { min-width: 0; padding: 14px 18px 6px; background: var(--ui-surface); border-radius: var(--ui-radius-panel); }
header { padding-bottom: 4px; }
.glyph { display: grid; place-items: center; width: 27px; height: 27px; font-size: 16px; background: color-mix(in srgb, currentColor 10%, transparent); color: var(--ui-accent-ink); border-radius: var(--ui-radius-sm); flex-shrink: 0; }
.workflow .glyph { color: var(--ui-online-badge-text); }
.scope { margin-left: auto; max-width: 52%; text-align: end; overflow-wrap: anywhere; line-height: 1.4; }
.insight + .insight { border-top: 1px solid var(--ui-stroke); }
summary { padding: 11px 0; list-style: none; cursor: pointer; line-height: 1.65; }
summary::-webkit-details-marker { display: none; }
summary:focus-visible { outline: 2px solid var(--ui-focus); border-radius: var(--ui-radius-xs); }
.attribution { flex-shrink: 0; max-width: 42%; gap: 3px; }
summary:hover .attribution, details[open] .attribution { color: var(--ui-accent-ink); }
details[open] .attribution .ui-icon { transform: rotate(90deg); }
.statement, .procedure, .source-copy { min-width: 0; flex: 1; }
.phase-flow { flex-wrap: wrap; gap: 3px 7px; margin-top: 4px; }
.phase { gap: 5px; font-variant-numeric: tabular-nums; }
.phase .ui-icon { color: var(--ui-muted); }
.sources { background: var(--ui-canvas); padding: 2px 12px; margin-bottom: 8px; border-radius: var(--ui-radius-control); }
.source { padding: 10px 0; }
.source + .source { border-top: 1px solid var(--ui-stroke); }
.source-copy p { white-space: pre-wrap; margin-bottom: 4px; line-height: 1.55; }
.source-actions { gap: 2px; }
.source-actions [aria-pressed="true"] { color: var(--ui-accent-ink); background: var(--ui-field); }
@container memories (max-width: 510px) {
  .memory-group { padding-inline: 12px; }
  summary, .overview-header { flex-direction: column; align-items: stretch; gap: 4px; }
  .overview-header > button { align-self: start; }
  .attribution { max-width: 100%; justify-content: space-between; }
  .source { align-items: start; flex-wrap: wrap; }
  .source-copy { flex-basis: 140px; }
  .source-actions { margin-left: auto; }
}
</style>

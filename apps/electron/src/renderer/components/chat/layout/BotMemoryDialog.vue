<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BotMemoryStats, LongTermGoalMemoryEntry } from '../../../../shared/long-term-goal-types'
import UiButton from '../../ui/button/Button.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'

export interface LongTermGoalMemoryCompactionProgress {
  goalId: string
  status: 'running' | 'completed' | 'failed'
  stage: string
  detail?: string
  percent: number
  error?: string
}

const props = defineProps<{
  botTitle: string
  memories: LongTermGoalMemoryEntry[]
  stats?: BotMemoryStats
  compaction?: LongTermGoalMemoryCompactionProgress | null
}>()
const emit = defineEmits<{ close: []; compact: []; stop: []; delete: [memoryId: string] }>()
const { t, locale } = useI18n()
const id = useId()
const search = ref('')
const selectedOnly = ref(false)
const expanded = ref<string | null>(null)
const list = ref<HTMLElement>()
const compacting = computed(() => props.compaction?.status === 'running')
const progress = computed(() => Math.round(Math.min(100, Math.max(0, props.compaction?.percent || 0))))
const progressDetail = computed(() => {
  const current = props.compaction
  if (!current) return ''
  if (current.status === 'failed') return current.error || current.detail || t('chatUi.goalMemoryCompactionFailed')
  return current.detail || t(current.status === 'completed' ? 'chatUi.goalMemoryCompactionDoneDetail' : 'chatUi.goalMemoryCompactingDetail')
})

// The snapshot uses UTF-8 sizes for both serialized entries and the actual
// context summary. Character counts and full entry sizes cannot replace them.
function formatBytes (bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return (bytes / 1024).toLocaleString(locale.value, { maximumFractionDigits: 1 }) + ' KiB'
}

const meters = computed(() => {
  const stats = props.stats
  if (!stats) return []
  return [
    { key: 'storage', used: stats.storedBytes, limit: stats.storageLimitBytes },
    { key: 'context', used: stats.contextBytes, limit: stats.contextLimitBytes }
  ].map(item => ({
    ...item,
    label: t('chatUi.botMemory.' + item.key),
    detail: t('chatUi.botMemory.bytes', { used: item.used.toLocaleString(locale.value), limit: item.limit.toLocaleString(locale.value) }),
    percent: item.limit > 0 ? Math.min(100, Math.max(0, item.used / item.limit * 100)) : 0
  }))
})
const kindKeys = {
  goal_profile: 'chatUi.goalMemoryKindGoalProfile',
  execution_brief: 'chatUi.goalMemoryKindExecutionBrief',
  achievement: 'chatUi.goalMemoryKindAchievement',
  skill: 'chatUi.goalMemoryKindSkill',
  progress_summary: 'chatUi.goalMemoryKindProgress',
  daily_review: 'chatUi.goalMemoryKindDailyReview',
  decision: 'chatUi.goalMemoryKindDecision',
  blocker: 'chatUi.goalMemoryKindBlocker',
  plan: 'chatUi.goalMemoryKindPlan',
  artifact: 'chatUi.goalMemoryKindArtifact'
}
const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
}))
const rows = computed(() => {
  const selected = new Set(props.stats?.selectedIds)
  return props.memories.map(memory => {
    const date = new Date(memory.updatedAt)
    const kind = t(kindKeys[memory.kind])
    const title = memory.title.trim() || kind
    const text = memory.content.trim() || t('chatUi.noGoalMemoryContent')
    return {
      memory, kind, title, text,
      time: Number.isFinite(+date) ? dateFormat.value.format(date) : '',
      selected: selected.has(memory.id),
      searchable: [title, kind, memory.content].join('\n').toLocaleLowerCase()
    }
  }).sort((a, b) => Number(b.selected) - Number(a.selected) || b.memory.updatedAt.localeCompare(a.memory.updatedAt))
})
const selectedCount = computed(() => rows.value.filter(item => item.selected).length)
const visible = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()
  return rows.value.filter(row => (!selectedOnly.value || row.selected) && row.searchable.includes(query))
})
const emptyLabel = computed(() => {
  if (!rows.value.length) return t('chatUi.noGoalMemory')
  return t(selectedOnly.value && !selectedCount.value ? 'chatUi.botMemory.noSelection' : 'chatUi.botMemory.noMatches')
})

watch(() => props.stats && props.memories.length, enabled => {
  if (!enabled) selectedOnly.value = false
})
watch(visible, items => {
  if (!items.some(row => row.memory.id === expanded.value)) expanded.value = null
})
watch([search, selectedOnly], () => list.value?.scrollTo({ top: 0 }))

function resetFilters () {
  search.value = ''
  selectedOnly.value = false
}

function compact () {
  if (compacting.value || !props.memories.length) return
  emit('compact')
}

function deleteMemory (memoryId: string) {
  const row = rows.value.find(item => item.memory.id === memoryId)
  if (!row || compacting.value || !window.confirm(t('chatUi.deleteGoalMemoryConfirm', { title: row.title }))) return
  emit('delete', memoryId)
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="emit('close')">
      <template #title>{{ t('chatUi.goalMemory') }} · {{ botTitle }}</template>
      <div class="memory-backdrop" @click.self="emit('close')">
        <UiDialogSurface>
          <section class="bot-memory">
            <header>
              <div class="heading">
                <h2>{{ t('chatUi.goalMemory') }}</h2>
                <span class="name" :title="botTitle">{{ botTitle }}</span>
                <UiButton type="button" variant="ghost" size="icon-sm" class="close"
                  :aria-label="t('common.close')" :title="t('common.close')" @click="emit('close')"><UiIcon name="x" /></UiButton>
              </div>
              <div v-if="meters.length" class="budgets">
                <div v-for="meter in meters" :key="meter.key" class="budget" :title="meter.detail">
                  <div class="reading">
                    <span>{{ meter.label }}</span>
                    <span>{{ formatBytes(meter.used) }} / {{ formatBytes(meter.limit) }}</span>
                  </div>
                  <div class="track" role="meter" :aria-label="meter.label" :aria-valuetext="meter.detail"
                    :aria-valuemin="0" :aria-valuemax="meter.limit" :aria-valuenow="Math.min(meter.limit, meter.used)">
                    <span :style="{ width: meter.percent + '%' }"></span>
                  </div>
                </div>
              </div>
              <div v-if="!compacting" class="filters">
                <UiInput variant="search" v-model="search" :placeholder="t('chatUi.botMemory.search')" :aria-label="t('chatUi.botMemory.search')">
                  <template #trailing>
                    <UiButton v-if="search" type="button" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="search = ''"><UiIcon name="x" /></UiButton>
                  </template>
                </UiInput>
                <div v-if="stats" class="scope">
                  <UiButton type="button" variant="ghost" size="xs" :aria-pressed="!selectedOnly" @click="selectedOnly = false">
                    {{ t('chatUi.botMemory.all') }} <span>{{ stats.entryCount }} / {{ stats.entryLimit }}</span>
                  </UiButton>
                  <UiButton type="button" variant="ghost" size="xs" :aria-pressed="selectedOnly" @click="selectedOnly = true">
                    {{ t('chatUi.botMemory.selected') }} <span>{{ selectedCount }}</span>
                  </UiButton>
                </div>
                <span v-else>{{ t('chatUi.goalMemoryCount', { count: rows.length }) }}</span>
              </div>
            </header>

            <div ref="list" class="scroll">
              <div v-if="compaction" class="progress" :class="compaction.status" role="status">
                <div class="reading">
                  <strong>{{ compaction.stage }}</strong>
                  <span v-if="compacting">{{ progress }}%</span>
                </div>
                <div v-if="compacting" class="track" role="progressbar" :aria-label="compaction.stage" :aria-valuenow="progress">
                  <span :style="{ width: progress + '%' }"></span>
                </div>
                <p>{{ progressDetail }}</p>
              </div>
              <template v-if="!compacting">
                <div v-if="!visible.length" class="empty" role="status">
                  <p>{{ emptyLabel }}</p>
                  <UiButton v-if="rows.length && (search || selectedOnly)" type="button" size="sm" variant="link" @click="resetFilters">
                    {{ t('chatUi.botMemory.reset') }}
                  </UiButton>
                </div>
                <ul v-else>
                  <li v-for="row in visible" :key="row.memory.id">
                    <UiButton type="button" variant="ghost" size="row" class="entry"
                      :aria-expanded="expanded === row.memory.id" :aria-controls="expanded === row.memory.id ? id + '-detail' : undefined"
                      @click="expanded = expanded === row.memory.id ? null : row.memory.id">
                      <span class="summary">
                        <span class="title">
                          <strong :title="row.title">{{ row.title }}</strong>
                          <span v-if="row.selected && !selectedOnly" class="selected">{{ t('chatUi.botMemory.selected') }}</span>
                        </span>
                        <span class="meta">
                          <span>{{ row.kind }}</span>
                          <time v-if="row.time" :datetime="row.memory.updatedAt" :title="new Date(row.memory.updatedAt).toLocaleString(locale)">{{ row.time }}</time>
                          <span v-if="expanded === row.memory.id">{{ t('chatUi.botMemory.importance', { score: row.memory.importance.toFixed(2) }) }}</span>
                        </span>
                        <span v-if="expanded !== row.memory.id" class="excerpt">{{ row.text }}</span>
                      </span>
                      <UiIcon name="chevron-right" class="arrow" />
                    </UiButton>
                    <div v-if="expanded === row.memory.id" :id="id + '-detail'" class="detail">
                      <p>{{ row.text }}</p>
                      <UiButton type="button" size="xs" variant="ghost" :aria-label="t('chatUi.botMemory.delete', { title: row.title })"
                        @click="deleteMemory(row.memory.id)">
                        <UiIcon name="trash" />{{ t('common.delete') }}
                      </UiButton>
                    </div>
                  </li>
                </ul>
              </template>
            </div>
            <slot />
            <footer>
              <p>{{ t('chatUi.botMemory.automatic') }}</p>
              <UiButton v-if="compacting" type="button" size="sm" variant="outline" @click="emit('stop')">
                {{ t('chatUi.stopGenerating') }}
              </UiButton>
              <UiButton v-else type="button" size="sm" variant="outline" :title="t('chatUi.botMemory.manual')" :disabled="!memories.length" @click="compact">
                <UiIcon name="wand" />{{ t('chatUi.compactGoalMemory') }}
              </UiButton>
            </footer>
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.memory-backdrop {
  position: fixed; inset: 0; z-index: 2000; display: grid; place-items: center;
  grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr);
  padding: clamp(12px, 3vw, 32px); background: rgb(14 19 34 / 28%); backdrop-filter: blur(4px);
  -webkit-app-region: no-drag;
}
.bot-memory {
  @apply text-ui-body;
  --inset: clamp(18px, 4vw, 28px);
  container: memory / inline-size;
  width: min(668px, 100%); height: min(640px, 86dvh, 100%);
  display: flex; flex-direction: column; overflow: hidden;
}
header { padding: 19px var(--inset) 14px; border-bottom: 1px solid var(--app-border); }
.heading, .reading, .filters, .scope, .meta, .title, footer { display: flex; align-items: center; gap: 10px; }
h2 { margin: 0; font-size: 18px; line-height: 1.4; font-weight: 640; letter-spacing: -.01em; color: var(--app-text-strong); white-space: nowrap; }
.name, .excerpt, .title strong { min-width: 0; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.name, .reading, .filters, .meta, .progress p, footer p { font-size: 12px; color: var(--app-text-muted); }
.close { margin: 0 -9px 0 auto; }
.budgets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; margin: 14px 0 0; }
.budgets + .filters { margin-top: 18px; }
.reading { flex-wrap: wrap; gap: 0 8px; justify-content: space-between; font-variant-numeric: tabular-nums; }
.reading > :first-child { color: var(--app-text-soft); font-weight: 500; }
.track { overflow: hidden; margin-top: 5px; height: 4px; border-radius: 4px; background: var(--app-border); }
.track span { display: block; height: 100%; border-radius: inherit; background: var(--app-accent); }
.budget:first-child .track span { background: var(--app-text-muted); }
.filters { margin-top: 12px; }
.filters :deep([data-slot="search-field"]) { flex: 1 1 0; height: 32px; }
.scope { flex: none; gap: 2px; }
.scope button { font-size: 12px; font-weight: 450; padding: 0 8px; }
.scope button[aria-pressed=true] { background: var(--app-accent-soft); color: var(--app-accent-strong); font-weight: 550; }
.scope span { font-variant-numeric: tabular-nums; }
.scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 var(--inset); }
.empty, .progress.running { display: flex; flex-direction: column; justify-content: center; }
.empty:only-child, .progress.running { min-height: 100%; }
.empty { align-items: center; color: var(--app-text-muted); }
.progress { padding-block: 16px; overflow-wrap: anywhere; }
.progress.running { max-width: 448px; margin: auto; }
.progress p { margin-top: 7px; }
.progress.failed strong, .progress.failed p { color: var(--app-danger); }
.progress.completed strong { color: var(--app-success); }
ul { margin: 0; padding: 4px 0; list-style: none; }
li { padding-block: 4px; }
li + li { border-top: 1px solid var(--app-border); }
.entry { gap: 12px; padding: 9px; width: calc(100% + 18px); margin-inline: -9px; color: var(--app-text); }
.summary { flex: 1; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 3px 16px; }
.title { gap: 7px; min-width: 0; }
.title strong { font-size: 14px; line-height: 1.5; font-weight: 550; color: var(--app-text-strong); }
.selected { font-size: 11px; font-weight: 500; white-space: nowrap; color: var(--app-accent-strong); }
.meta { flex-wrap: wrap; gap: 1px 10px; font-variant-numeric: tabular-nums; }
.excerpt { grid-column: 1 / -1; color: var(--app-text-soft); font-size: 13px; font-weight: 400; }
.arrow { color: var(--app-text-muted); }
.entry[aria-expanded=true] .arrow { transform: rotate(90deg); }
.entry[aria-expanded=true] .summary { grid-template-columns: minmax(0, 1fr); }
.entry[aria-expanded=true] strong { white-space: normal; overflow-wrap: anywhere; }
.detail { padding-bottom: 6px; display: grid; grid-template-columns: minmax(0, 1fr); justify-items: end; gap: 6px; }
.detail p { width: 100%; user-select: text; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.7; color: var(--app-text); }
.detail button { color: var(--app-danger); margin-right: -8px; }
footer { flex: none; padding: 13px var(--inset); border-top: 1px solid var(--app-border); justify-content: space-between; gap: 18px; }
footer p { line-height: 1.6; text-wrap: balance; white-space: pre-line; }
@container memory (max-width: 540px) {
  header { padding-block: 12px; }
  .budgets { gap: 12px; margin-top: 8px; }
  .budgets + .filters { margin-top: 12px; }
  .reading { flex-direction: column; align-items: flex-start; }
  .reading span:last-child { font-size: 11px; }
  .progress .reading { flex-direction: row; }
  .filters { flex-wrap: wrap; gap: 7px; }
  .filters :deep([data-slot="search-field"]) { flex-basis: 100%; }
  .summary { grid-template-columns: minmax(0, 1fr); }
  .meta { line-height: 1.4; }
  footer { padding-block: 10px; gap: 10px; }
}
@container memory (max-width: 380px) {
  footer { flex-direction: column; align-items: flex-end; gap: 5px; }
  .selected { font-size: 10px; }
}
@media (max-height: 540px) {
  .bot-memory { overflow-y: auto; height: 100%; }
  .scroll { min-height: 140px; }
  header, footer { padding-block: 8px; }
  .budgets { margin: 5px 0; }
}
@media (prefers-reduced-motion: no-preference) {
  .memory-backdrop { animation: unveil .14s ease-out; }
  .bot-memory { animation: enter .18s ease-out; }
  .arrow { transition: transform .15s; }
  .track span { transition: width .2s; }
}
@keyframes unveil { from { opacity: 0; } }
@keyframes enter { from { transform: translateY(5px) scale(.99); } }
</style>

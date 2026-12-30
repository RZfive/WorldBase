<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  LongTermGoalConversationTurn, LongTermGoalDailyReview, LongTermGoalDefinition, LongTermGoalRun, LongTermGoalSnapshot
} from '../../../../shared/long-term-goal-types'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import UiButton from '../../ui/button/Button.vue'
import UiButtonGroup from '../../ui/button-group/ButtonGroup.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import { toolProgress, toolSearchFields } from '../tool-presentation'
import { botHistory, type BotHistoryEntry } from '../panel/bot-history'
import { useBotApplicationDisplay } from '../panel/bot-application-display'
import { botRunStopped } from '../panel/bot-report'
import { botRunOverview } from '../panel/bot-progress-display'
import BotFileText from './BotFileText.vue'
import BotToolRun from './BotToolRun.vue'
import BotOutputFiles from './BotOutputFiles.vue'

const props = defineProps<{
  goal: LongTermGoalDefinition
  snapshot: LongTermGoalSnapshot | null
  initialScope?: 'all' | 'chat' | 'decisions' | 'runs'
}>()
const emit = defineEmits<{
  close: []
  report: [runId: string, run: LongTermGoalRun, review?: LongTermGoalDailyReview]
  quote: [text: string]
}>()
const { t, locale } = useI18n()
const applications = useBotApplicationDisplay()
function turnText (turn: LongTermGoalConversationTurn) {
  return turn.role === 'user' ? applications.userText(turn.content) : turn.content
}
const detailId = useId()
const filters = ['all', 'chat', 'decisions', 'runs'] as const
const scope = ref<typeof filters[number]>('all')
const search = ref('')
const expanded = ref('')
const list = ref<HTMLElement>()
const batchSize = 24
const limit = ref(batchSize)
const pages = shallowRef<LongTermGoalSnapshot[]>([])
const cursor = ref<number>()
const loading = ref(false)
const loadFailed = ref(false)
let generation = 0

async function loadEarlier () {
  const getPage = window.electronAPI?.getBotHistoryPage
  if (!getPage || loading.value || (pages.value.length && !cursor.value)) return
  const request = ++generation
  loading.value = true
  loadFailed.value = false
  try {
    const page = await getPage(props.goal.id, cursor.value)
    if (generation !== request) return
    pages.value = [...pages.value, page.snapshot]
    cursor.value = page.next
  } catch {
    if (generation === request) loadFailed.value = true
  } finally {
    if (generation === request) loading.value = false
  }
}

function resetFilters () {
  scope.value = 'all'
  search.value = ''
}

watch(() => props.goal.id, () => {
  generation++
  pages.value = []
  cursor.value = undefined
  loading.value = loadFailed.value = false
  resetFilters()
  scope.value = props.initialScope || 'all'
  void loadEarlier()
}, { immediate: true })
onBeforeUnmount(() => { generation++ })
watch([() => props.goal.id, search, scope], () => {
  expanded.value = ''
  limit.value = batchSize
  list.value?.scrollTo({ top: 0 })
})

const date = computed(() => new Intl.DateTimeFormat(locale.value, {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
}))
function time (at: string) {
  return Number.isFinite(Date.parse(at)) ? date.value.format(new Date(at)) : ''
}
function images (turn: LongTermGoalConversationTurn) {
  return (turn.images || []).filter(url => /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(url))
}
function label (entry: BotHistoryEntry) {
  if (!entry.run) return t(entry.turns.length ? 'chatUi.botHistory.chat' : 'chatUi.botHistory.decisions')
  if (botRunStopped(entry.run)) return t('chatUi.toolStageStopped')
  if (entry.run.status === 'failed') return t('chatUi.executionFailed')
  if (entry.review || entry.run.status === 'reviewing') return t('chatUi.dailyReview')
  return t(entry.run.status === 'running' ? 'chatUi.longTermGoalRunning' : 'chatUi.botReport.title')
}

const entries = computed(() => botHistory(props.goal.id, props.snapshot, t, locale.value, pages.value))
const needle = computed(() => search.value.trim().toLocaleLowerCase())
function excerpt (entry: BotHistoryEntry) {
  const decision = entry.decisions[0]
  const run = entry.run
  const first = entry.turns[0]
  const summary = (scope.value === 'decisions' && decision ? decision.detail || decision.title : '') ||
    (first && turnText(first)) || (first?.images?.length ? t('chatUi.botHistory.attachment') : '') ||
    (run && botRunOverview(run, t).summary) || run?.resultText || decision?.detail || decision?.title || label(entry)
  const query = needle.value
  if (!query) return { before: summary.slice(0, 180), match: '', after: '' }
  const tools = run?.toolRuns || entry.turns.flatMap(turn => turn.toolRuns || [])
  const fields = [
    summary, label(entry), entry.at, time(entry.at),
    ...entry.turns.flatMap(turn => [turn.content, turn.createdAt, time(turn.createdAt), turn.thinking]),
    ...[run, ...entry.turns].flatMap(source => source?.outputFiles?.map(file => file.path) || []),
    ...entry.decisions.flatMap(item => [item.title, item.detail, item.at, time(item.at), item.status && t('chatUi.botHistory.' + item.status)]),
    run?.startedAt, run?.progressSummary, run?.error, run?.resultText, run?.gapToGoal, ...(run?.evidence || []),
    ...tools.flatMap(step => [
      ...toolSearchFields(step, t),
      ...(step.progress || []).flatMap(item => {
        const { stage, detail } = toolProgress(item, t)
        return [stage, detail]
      })
    ])
  ]
  for (const text of fields) {
    if (!text) continue
    const index = text.toLocaleLowerCase().indexOf(query)
    if (index >= 0) return {
      before: (index > 14 ? '…' : '') + text.slice(Math.max(0, index - 14), index),
      match: text.slice(index, index + query.length),
      after: text.slice(index + query.length, index + query.length + 160)
    }
  }
  return null
}
const matches = computed(() => entries.value.flatMap(entry => {
  if ((scope.value === 'chat' && !entry.turns.length) || (scope.value === 'runs' && !entry.run) ||
    (scope.value === 'decisions' && !entry.decisions.length)) return []
  const text = excerpt(entry)
  return text ? [{ entry, text }] : []
}))
const visible = computed(() => matches.value.slice(0, limit.value))
const emptyLabel = computed(() => {
  if (cursor.value || loadFailed.value) return t('chatUi.botHistory.noLoadedMatches')
  return t(entries.value.length ? 'chatUi.botHistory.noMatches' : 'chatUi.botHistory.empty')
})

function openEntry (entry: BotHistoryEntry) {
  if (entry.run && !entry.decisions.length) emit('report', entry.run.id, entry.run, entry.review)
  else expanded.value = expanded.value === entry.id ? '' : entry.id
}
function quote (turn: LongTermGoalConversationTurn) {
  const speaker = turn.role === 'user' ? t('chatUi.you') : props.goal.title
  emit('quote', [speaker + ' · ' + time(turn.createdAt), ...turn.content.split(/\r?\n/)].map(line => '> ' + line).join('\n') + '\n\n')
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="emit('close')">
      <template #title>{{ t('chatUi.botHistory.title') }} · {{ goal.title }}</template>
      <div class="history-backdrop" @click.self="emit('close')">
        <UiDialogSurface>
          <section class="history">
            <header>
              <div class="heading">
                <h2>{{ t('chatUi.botHistory.title') }}</h2>
                <span class="name" :title="goal.title">{{ goal.title }}</span>
                <UiButton type="button" size="icon-sm" variant="ghost" class="close" :aria-label="t('common.close')" @click="emit('close')">
                  <UiIcon name="x" />
                </UiButton>
              </div>
              <div class="filters">
                <UiInput v-model="search" variant="search" :placeholder="t('chatUi.botHistory.search')" :aria-label="t('chatUi.botHistory.search')">
                  <template #trailing>
                    <UiButton v-if="search" type="button" size="icon-xs" variant="ghost" :aria-label="t('common.clear')" @click="search = ''">
                      <UiIcon name="x" />
                    </UiButton>
                  </template>
                </UiInput>
                <UiButtonGroup variant="segmented" size="sm" :aria-label="t('chatUi.botHistory.title')">
                  <UiButton v-for="filter in filters" :key="filter" type="button" size="xs" variant="ghost"
                    :aria-pressed="scope === filter" @click="scope = filter">{{ t('chatUi.botHistory.' + filter) }}</UiButton>
                </UiButtonGroup>
              </div>
            </header>
            <div ref="list" class="scroll">
              <div v-if="!visible.length && !loading" class="empty" role="status">
                {{ emptyLabel }}
                <UiButton v-if="search || scope !== 'all'" type="button" variant="link" size="sm" @click="resetFilters">
                  {{ t('chatUi.botHistory.reset') }}
                </UiButton>
              </div>
              <article v-for="{ entry, text } in visible" :key="entry.id">
                <UiButton type="button" variant="ghost" size="row" class="entry"
                  :aria-expanded="entry.run && !entry.decisions.length ? undefined : expanded === entry.id"
                  :aria-controls="expanded === entry.id ? detailId : undefined" @click="openEntry(entry)">
                  <UiIcon :name="entry.run ? 'document' : entry.turns.length ? 'message' : 'settings'" />
                  <span class="summary">
                    <span class="meta">
                      <strong>{{ label(entry) }}</strong>
                      <span v-if="entry.run?.outputFiles?.length" class="badge">{{ t('chatUi.botHistory.fileCount', { count: entry.run.outputFiles.length }) }}</span>
                      <span v-if="entry.decisions.length === 1 && entry.decisions[0].status" :class="entry.decisions[0].status">
                        {{ t('chatUi.botHistory.' + entry.decisions[0].status) }}
                      </span>
                      <span v-else-if="entry.decisions.length && (entry.turns.length || entry.run)" class="badge">
                        {{ t('chatUi.botHistory.decisions') }}
                      </span>
                      <time :datetime="entry.at">{{ time(entry.at) }}</time>
                    </span>
                    <span class="preview">{{ text.before }}<mark v-if="text.match">{{ text.match }}</mark>{{ text.after }}</span>
                  </span>
                  <UiIcon class="arrow" :name="entry.run && !entry.decisions.length ? 'arrow-up-right' : 'chevron-right'" />
                </UiButton>
                <div v-if="expanded === entry.id" :id="detailId" class="detail">
                  <div v-for="turn in entry.turns" :key="turn.id">
                    <div class="meta">
                      <strong>{{ turn.role === 'user' ? t('chatUi.you') : goal.title }}</strong>
                      <time :datetime="turn.createdAt">{{ time(turn.createdAt) }}</time>
                      <UiButton v-if="turn.content" type="button" variant="link" size="xs" @click="quote(turn)">
                        {{ t('chatUi.botHistory.quote') }}
                      </UiButton>
                    </div>
                    <p v-if="turn.content"><BotFileText :text="turnText(turn)" :outputs="turn.outputFiles" /></p>
                    <BotOutputFiles v-if="turn.outputFiles?.length" :source="turn" />
                    <img v-for="(url, index) in images(turn)" :key="index" :src="url" loading="lazy" :alt="t('chatUi.botHistory.attachment')">
                    <details v-if="turn.thinking">
                      <summary>{{ t('chatUi.thinkingProcess') }}</summary>
                      <p>{{ turn.thinking }}</p>
                    </details>
                    <details v-if="turn.toolRuns?.length">
                      <summary>{{ t('chatUi.botDesk.tools', { count: turn.toolRuns.length }) }}</summary>
                      <BotToolRun v-for="step in turn.toolRuns" :key="step.id" :tool="step" :outputs="turn.outputFiles" />
                    </details>
                  </div>
                  <div v-for="item in entry.decisions" :key="item.id" class="decision">
                    <div class="meta">
                      <strong>{{ item.title }}</strong>
                      <span v-if="item.status" :class="item.status">{{ t('chatUi.botHistory.' + item.status) }}</span>
                      <time :datetime="item.at">{{ time(item.at) }}</time>
                    </div>
                    <p v-if="item.detail">{{ item.detail }}</p>
                  </div>
                  <UiButton v-if="entry.run" type="button" variant="secondary" size="sm" @click="emit('report', entry.run.id, entry.run, entry.review)">
                    {{ t('chatUi.botDesk.report') }} <UiIcon name="arrow-up-right" />
                  </UiButton>
                </div>
              </article>
              <footer>
                <UiButton v-if="matches.length > limit" type="button" size="sm" variant="ghost" @click="limit += batchSize">
                  {{ t('chatUi.botHistory.more') }}
                </UiButton>
                <span v-else-if="loading" role="status">{{ t('common.loading') }}</span>
                <template v-else-if="loadFailed">
                  <span role="alert">{{ t('chatUi.botHistory.loadFailed') }}</span>
                  <UiButton type="button" size="sm" variant="link" @click="loadEarlier">{{ t('common.retry') }}</UiButton>
                </template>
                <UiButton v-else-if="cursor" type="button" size="sm" variant="ghost" @click="loadEarlier">
                  {{ t(needle ? 'chatUi.botHistory.searchEarlier' : 'chatUi.botHistory.more') }}
                </UiButton>
              </footer>
            </div>
            <slot />
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.history-backdrop {
  position: fixed; inset: 0; z-index: 2000; display: grid; place-items: center;
  grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr);
  padding: clamp(12px, 3vw, 32px); background: rgb(14 19 34 / 28%); backdrop-filter: blur(4px);
  -webkit-app-region: no-drag;
}
.history {
  @apply text-ui-body;
  --inset: clamp(16px, 4vw, 26px);
  container: history / inline-size;
  width: min(700px, 100%); height: min(680px, 86dvh, 100%);
  display: flex; flex-direction: column; overflow: hidden;
}
header { padding: 16px var(--inset); border-bottom: 1px solid var(--app-border); }
.heading, .filters, .meta, footer { display: flex; align-items: center; gap: 10px; }
h2 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 620; color: var(--app-text-strong); white-space: nowrap; }
.name, .preview { min-width: 0; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.name, .meta, footer, details { @apply text-ui-caption text-ui-muted; }
.close { margin: 0 -8px 0 auto; }
.filters { margin-top: 12px; }
.filters :deep([data-slot="search-field"]) { flex: 1; height: 34px; }
.scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 var(--inset); }
article { padding-block: 5px; }
article + article { border-top: 1px solid var(--app-border); }
.entry { gap: 10px; padding: 10px; width: calc(100% + 20px); margin-inline: -10px; }
.summary { flex: 1; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
.meta { flex-wrap: wrap; gap: 2px 10px; font-variant-numeric: tabular-nums; }
.meta strong { font-weight: 560; color: var(--app-text-strong); }
.summary time { margin-left: auto; }
.meta button { margin: 0 -9px 0 auto; }
.badge, .pending, .draft { color: var(--app-accent-strong); }
.approved, .applied { color: var(--app-success); }
.preview { color: var(--app-text); }
mark { color: var(--app-accent-strong); background: var(--app-accent-soft); }
.entry[aria-expanded=true] .arrow { transform: rotate(90deg); }
.entry[aria-expanded=true] .preview { display: none; }
.detail { padding: 0 0 10px 26px; display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); user-select: text; overflow-wrap: anywhere; }
.detail > button { justify-self: start; }
.decision { padding: 10px 12px; border-radius: var(--ui-radius-sm); background: var(--app-panel-subtle); }
.detail p { margin: 4px 0 0; white-space: pre-wrap; line-height: 1.65; }
img { display: block; max-width: 100%; max-height: 45dvh; margin-top: 8px; object-fit: contain; border-radius: var(--ui-radius-sm); }
details { margin-top: 6px; }
summary { cursor: pointer; }
summary:focus-visible { outline: 1px solid var(--ui-focus); }
footer { justify-content: center; padding: 12px 0 16px; flex-wrap: wrap; }
footer:empty { padding: 0; }
.empty { display: grid; justify-items: center; gap: 8px; padding-top: 12%; color: var(--app-text-muted); }
@container history (max-width: 590px) {
  header { padding-block: 10px; }
  .filters { margin-top: 6px; flex-direction: column; gap: 8px; align-items: stretch; }
  .filters :deep([data-slot="search-field"]) { flex: none; }
  .filters :deep([data-slot="button-group"]) { align-self: start; flex-wrap: wrap; max-width: 100%; }
  .detail { padding-inline-start: 0; }
  .summary time { margin-left: 0; }
}
@media (max-height: 380px) {
  .history { height: 100%; overflow-y: auto; }
  .scroll { min-height: 130px; }
}
</style>

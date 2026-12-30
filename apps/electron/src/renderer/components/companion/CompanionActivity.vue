<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Bell, BellOff, Bot, ChevronDown, ChevronRight, Image, ListChecks, MessageCircle,
  MessagesSquare, Network, RotateCw, Settings2, Sparkles, Timer
} from '@lucide/vue'
import UiButton from '../ui/button/Button.vue'
import Popover from '../ui/popover/Popover.vue'
import PopoverContent from '../ui/popover/PopoverContent.vue'
import PopoverTrigger from '../ui/popover/PopoverTrigger.vue'
import Tabs from '../ui/tabs/Tabs.vue'
import TabsList from '../ui/tabs/TabsList.vue'
import TabsTrigger from '../ui/tabs/TabsTrigger.vue'
import TabsContent from '../ui/tabs/TabsContent.vue'
import type { DesktopTarget } from '../../../shared/desktop-notifications.js'
import type { BriefContext } from '../../../shared/companion-brief.js'
import type { CompanionThreadRequest } from './companion-state'
import type { useCompanionWork } from './use-companion-work'
import { briefContextRequest, briefInput, readBrief, type BriefModel, type WorkBrief } from './work-brief'
import { reviewKey, workPriority, type WorkItem, type WorkPhase } from './activity'

const props = defineProps<{
  work: ReturnType<typeof useCompanionWork>
  companionId: string
  opening: boolean
  pending: number
  briefModel?: BriefModel
}>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{
  target: [target: DesktopTarget]
  thread: [value: CompanionThreadRequest]
  decisions: [count: number]
}>()
const { items, current, seen, toggleReview, loading, incomplete, refresh } = props.work
const selectedKey = ref('')
const { locale } = useI18n()
const tr = (cn: string, en: string) => locale.value.startsWith('zh') ? cn : en
const label = computed(() => tr('工作记录', 'Activity'))
const tab = ref('summary')
const historyList = ref<HTMLElement>()
const timeline = computed(() => [...items.value].sort((a, b) => b.time - a.time))
const context = shallowRef<BriefContext>()
const input = computed(() => briefInput(current.value, locale.value, props.briefModel, context.value))
const requested = ref(false)
const collecting = ref(false)
const partial = computed(() => incomplete.value || (tab.value === 'summary' && context.value?.incomplete))
const result = shallowRef<{ key: string; brief?: WorkBrief | null }>()
const latest = computed(() => result.value && result.value.key === input.value.key ? result.value : undefined)
const generating = computed(() => collecting.value || (!!latest.value && latest.value.brief === undefined))
const brief = computed(() => latest.value?.brief)
const actions = computed(() => brief.value?.actions ?? input.value.rows
  .filter(row => workPriority(row.phase) < 2).slice(0, 3).map(row => ({ row, text: '' })))
const decisions = computed(() => brief.value?.actions.filter(({ row }) => workPriority(row.phase) >= 2).length ?? 0)
const actionCount = computed(() => props.pending + decisions.value)
watch(decisions, count => emit('decisions', count))

let navigating = false
watch(open, active => {
  if (!active) return
  tab.value = 'summary'
  selectedKey.value = ''
  navigating = false
  void refresh()
})
// Re-check the local indexes before generating. Polls and streaming events
// can invalidate a brief, but only user interaction starts a model request.
let collection = 0
onBeforeUnmount(() => { collection++ })
watch([open, tab], ([active, view]) => {
  collection++
  collecting.value = false
  requested.value = active && view === 'summary'
}, { immediate: true })
watch([requested, loading], async ([wanted, busy]) => {
  if (!wanted || busy || !open.value || tab.value !== 'summary') return
  requested.value = false
  if (props.companionId) {
    const id = ++collection
    collecting.value = true
    const query = briefContextRequest(props.companionId, current.value)
    let snapshot: BriefContext
    try {
      snapshot = await window.electronAPI!.getCompanionBriefContext(query)
    } catch {
      snapshot = { conversations: [], handoffs: [], reports: [], bots: [], incomplete: true }
    }
    if (collection !== id || !open.value || tab.value !== 'summary') return
    collecting.value = false
    context.value = snapshot
  }
  if (!input.value.rows.length || generating.value || brief.value) return
  const { key, request, rows } = input.value
  const ticket = { key }
  result.value = ticket
  try {
    const reply = await window.electronAPI?.quickAsk(request)
    if (result.value !== ticket) return
    result.value = { key, brief: reply?.ok && reply.answer ? readBrief(reply.answer, rows) : null }
  } catch {
    if (result.value === ticket) result.value = { key, brief: null }
  }
}, { immediate: true })

function refreshActivity () {
  if (tab.value === 'summary') {
    result.value = undefined
    requested.value = true
  }
  void refresh()
}

async function openAction (row: WorkItem) {
  if (!row.task) return navigate(row.target)
  tab.value = 'history'
  selectedKey.value = row.key
  await nextTick()
  historyList.value?.querySelector('.handoff')?.scrollIntoView({ block: 'nearest' })
}
function navigate (target: DesktopTarget) {
  navigating = true
  open.value = false
  emit('target', target)
}
const statuses = computed<Record<WorkPhase, string>>(() => ({
  attention: tr('等你确认', 'Needs you'), running: tr('进行中', 'Running'),
  queued: tr('排队中', 'Queued'), partial: tr('部分完成', 'Partial'),
  failed: tr('未成功', 'Failed'), interrupted: tr('已中断', 'Interrupted'),
  unsent: tr('未送达', 'Unsent'), stopped: tr('已停止', 'Stopped'),
  completed: tr('已完成', 'Completed'), unread: tr('有新结果', 'New result'),
  retried: tr('已重新委托', 'Retried')
}))
const sources = computed(() => ({
  handoff: { icon: Network, name: tr('会话委托', 'Handoff') },
  studio: { icon: Image, name: tr('绘制', 'Studio') },
  conversation: { icon: MessageCircle, name: tr('对话', 'Chat') },
  group: { icon: MessagesSquare, name: tr('群聊', 'Group') },
  bot: { icon: Bot, name: 'Bot' },
  settings: { icon: Settings2, name: tr('设置', 'Settings') },
  report: { icon: Timer, name: tr('自动化', 'Automation') }
}))
function source (row: WorkItem) {
  return sources.value[row.task ? 'handoff' : row.target.kind]
}
function stamp (time: number) {
  const d = new Date(time)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit', hour12: false })
    : d.toLocaleDateString(locale.value, { month: 'short', day: 'numeric' })
}
function reviewLabel (row: WorkItem) {
  return seen(row) ? tr('恢复提醒', 'Restore reminder') : tr('不再提醒', 'Dismiss reminder')
}
function inspect (row: WorkItem) {
  if (!row.task) return navigate(row.target)
  selectedKey.value = selectedKey.value === row.key ? '' : row.key
}
function retry (row: WorkItem) {
  if (!row.task || props.opening || (row.phase !== 'interrupted' && row.phase !== 'unsent')) return
  const { sourceId, taskId, conversationId } = row.task
  const text = tr(
    `请先检查委托 ${taskId} 的回执和已有结果。目标会话 ID 为 ${conversationId}。仅对还没完成的部分重新委托，使用 retryOf=${taskId}。不要重复执行已完成的操作。需要重新委托的内容：`,
    `Check receipts and results for ${taskId} first. Only re-delegate unfinished work to ${conversationId} with retryOf=${taskId}. Do not repeat completed actions. Work to retry: `)
  navigating = true
  open.value = false
  emit('thread', { text, sourceId })
}
</script>

<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <UiButton variant="ghost" size="sm" type="button" class="companion-activity-toggle"
        :title="tr('用当前模型汇总近期会话摘录和任务执行结果', 'Summarize recent chat excerpts and task outcomes with the current model')"
        :aria-label="actionCount ? label + tr('，待处理 ', ', needs attention: ') + actionCount : label">
        <ListChecks aria-hidden="true" /><span class="activity-label">{{ label }}</span>
        <span v-if="actionCount" class="activity-count">{{ actionCount > 99 ? '99+' : actionCount }}</span>
        <ChevronDown class="activity-caret size-3" aria-hidden="true" />
      </UiButton>
    </PopoverTrigger>
    <PopoverContent side="bottom" align="end" :side-offset="7" :collision-padding="10" :aria-label="label"
      class="companion-activity z-[6000] flex w-[min(368px,calc(100vw-24px))] flex-col overflow-hidden p-0"
      @close-auto-focus="navigating && $event.preventDefault()">
      <Tabs v-model="tab" class="min-h-0 gap-0" @update:model-value="selectedKey = ''">
        <header>
          <TabsList class="work-tabs" :aria-label="label">
            <TabsTrigger value="summary" class="work-tab">{{ tr('摘要', 'Summary') }}</TabsTrigger>
            <TabsTrigger value="history" class="work-tab">
              {{ tr('全部记录', 'All activity') }}
              <span v-if="items.length" class="tab-count">{{ items.length }}</span>
            </TabsTrigger>
          </TabsList>
          <UiButton variant="ghost" type="button" size="icon-sm" :disabled="loading || (tab === 'summary' && generating)" @click="refreshActivity"
            :aria-label="tr('刷新进展', 'Refresh work')" :title="tr('刷新进展', 'Refresh work')">
            <RotateCw :class="{ 'motion-safe:animate-spin': loading || (tab === 'summary' && generating) }" class="size-3.5" aria-hidden="true" />
          </UiButton>
        </header>
        <p v-if="partial" class="px-4 pt-3" role="status">{{ tr('部分记录未能加载，请刷新重试。', 'Some records could not be loaded. Refresh to retry.') }}</p>
        <TabsContent value="summary" class="work-summary" :aria-busy="generating || requested">
          <p v-if="!input.rows.length" class="text-center py-5" role="status">
            {{ loading || requested || collecting ? tr('正在整理近期工作…', 'Gathering recent work…') : items.length ? tr('暂无新进展', 'Nothing new') : tr('暂无工作记录', 'No activity yet') }}
          </p>
          <template v-else>
            <h3><Sparkles class="size-4 text-ui-accent" aria-hidden="true" />{{ tr('近期进展', 'Recent progress') }}</h3>
            <p v-if="brief" class="brief-recent" aria-live="polite">{{ brief.recent }}</p>
            <p v-else-if="generating || requested" role="status">{{ tr('AI 正在整理近期工作…', 'AI is summarizing recent work…') }}</p>
            <p v-else role="status">
              {{ latest ? tr('暂时无法生成 AI 摘要。', 'AI summary unavailable.') : tr('工作记录有更新。', 'Activity has changed.') }}
              <UiButton variant="link" size="inline" type="button" @click="refreshActivity">{{ latest ? tr('重试', 'Retry') : tr('更新摘要', 'Update summary') }}</UiButton>
            </p>
            <section v-if="brief?.conclusions" class="brief-conclusions">
              <h3>{{ tr('主要结论', 'Key findings') }}</h3>
              <p>{{ brief.conclusions }}</p>
            </section>
            <section v-if="brief || actions.length">
              <h3>{{ tr('需要你处理', 'Needs your attention') }}<span v-if="actionCount" class="tab-count">{{ actionCount }}</span></h3>
              <p v-if="!actionCount">{{ partial ? tr('已加载的记录中没有待处理事项。', 'No pending items in the available records.') : tr('暂时没有需要你处理的事。', 'Nothing needs your attention right now.') }}</p>
              <UiButton v-for="{ row, text } in actions" :key="row.key" type="button" variant="ghost" size="row"
                class="brief-action" :title="row.title" @click="openAction(row)">
                <span>{{ text || (row.title + ' · ' + statuses[row.phase]) }}</span>
                <ChevronRight class="size-3.5 text-ui-muted" aria-hidden="true" />
              </UiButton>
              <UiButton v-if="actionCount > actions.length" type="button" variant="link" size="inline" class="mt-2" @click="tab = 'history'">
                {{ tr('另有 ' + (actionCount - actions.length) + ' 件，查看全部记录', 'View all activity (' + (actionCount - actions.length) + ' more)') }}
              </UiButton>
            </section>
          </template>
        </TabsContent>
        <TabsContent value="history" class="work-list" :aria-busy="loading">
          <p v-if="!items.length && !incomplete" class="text-center py-7" role="status">
            {{ loading ? tr('正在加载…', 'Loading…') : tr('暂无工作记录', 'No activity yet') }}
          </p>
          <ul ref="historyList">
            <li v-for="row in timeline" :key="row.key">
              <div class="work-line" :class="{ reviewed: seen(row) }">
                <UiButton variant="ghost" size="row" type="button" class="work-row" :title="row.title"
                  :aria-expanded="row.task ? selectedKey === row.key : undefined" @click="inspect(row)">
                  <span class="source-icon"><component :is="source(row).icon" aria-hidden="true" /></span>
                  <span class="work-title">{{ row.title }}</span>
                  <time v-if="row.time">{{ stamp(row.time) }}</time>
                  <span class="work-meta">
                    <span>{{ source(row).name }}</span>
                    <span class="phase" :data-rank="workPriority(row.phase)">{{ statuses[row.phase] }}</span>
                    <ChevronRight v-if="row.task" class="chevron size-3" aria-hidden="true" />
                  </span>
                </UiButton>
                <UiButton v-if="reviewKey(row)" type="button" variant="ghost" size="icon-xs" class="review"
                  :aria-label="reviewLabel(row) + ' · ' + row.title" :title="reviewLabel(row)" @click="toggleReview(row)">
                  <BellOff v-if="seen(row)" aria-hidden="true" /><Bell v-else aria-hidden="true" />
                </UiButton>
              </div>
              <div v-if="row.task && selectedKey === row.key" class="handoff">
                <div>{{ row.source }} → {{ row.title }}</div>
                <p v-if="row.phase === 'unsent'">{{ tr('这项委托未送达，原始内容没有自动重发。', 'The request was not delivered or resent.') }}</p>
                <p v-else-if="row.phase === 'interrupted'">{{ tr('结果尚未确认。请先核对目标对话，再补充要继续的内容。', 'Check the target chat for existing results before continuing.') }}</p>
                <div class="handoff-actions">
                  <UiButton size="xs" variant="secondary" @click="navigate({ kind: 'conversation', id: row.task.sourceId })">{{ tr('发起对话', 'Source chat') }}</UiButton>
                  <UiButton size="xs" variant="secondary" @click="navigate({ kind: 'conversation', id: row.task.conversationId })">{{ tr('目标对话', 'Target chat') }}</UiButton>
                  <UiButton v-if="row.phase === 'interrupted' || row.phase === 'unsent'" size="xs" :disabled="opening" @click="retry(row)">{{ tr('起草重新委托', 'Draft a retry') }}</UiButton>
                </div>
              </div>
            </li>
          </ul>
        </TabsContent>
      </Tabs>
    </PopoverContent>
  </Popover>
</template>

<style scoped>
@reference '../../../tailwind.css';
.companion-activity-toggle { @apply px-2 gap-1.5; }
.companion-activity-toggle[data-state="open"] { @apply bg-ui-field text-ui-ink; }
.companion-activity-toggle[data-state="open"] .activity-caret { transform: rotate(180deg); }
.activity-count { @apply text-ui-caption font-semibold tabular-nums; color: var(--app-warning); }
@container chat-header (max-width: 500px) {
  .activity-label { display: none; }
}
.companion-activity { max-height: min(480px, var(--reka-popover-content-available-height, 75vh)); }
header { @apply flex items-center justify-between shrink-0 px-3 border-b border-ui-stroke; }
.work-tabs { @apply h-11 bg-transparent p-0 gap-3; }
.work-tabs .work-tab {
  @apply relative px-1.5 text-ui-body;
  background: transparent;
}
.work-tab[data-state="active"]::after {
  content: '';
  @apply absolute -bottom-px inset-x-1 h-0.5 bg-ui-ink rounded-full;
}
.tab-count { @apply text-ui-muted text-ui-caption tabular-nums; }
.work-list { @apply min-h-0 overflow-y-auto overscroll-contain p-1.5; }
.work-summary { @apply min-h-0 overflow-y-auto overscroll-contain px-[18px] py-4; overflow-wrap: anywhere; }
.work-summary h3 { @apply flex items-center gap-1.5 m-0 mb-1.5 text-ui-body font-semibold text-ui-ink; }
.work-summary p { @apply text-ui-body leading-relaxed; }
.work-summary .brief-recent, .work-summary .brief-conclusions p { @apply text-ui-ink; line-height: 1.75; }
.work-summary .brief-conclusions { @apply mt-3 pt-0 border-0; }
.work-summary section { @apply border-t border-ui-stroke mt-4 pt-3; }
.work-summary section h3 { @apply mb-1; }
.work-summary .brief-action {
  @apply flex justify-between -mx-2 px-2 py-1.5 text-ui-ink leading-relaxed;
  width: calc(100% + 1rem);
}
ul { @apply list-none m-0 p-0; }
p { @apply m-0 text-ui-muted text-ui-caption; }
.work-line { @apply relative flex items-center; }
.work-row {
  @apply grid flex-1 min-w-0 px-2.5 py-2 gap-x-2.5 gap-y-0.5;
  grid-template-columns: 30px minmax(0, 1fr) auto;
}
.source-icon { @apply grid place-items-center size-[30px] rounded-[var(--ui-radius-sm)] bg-ui-field text-ui-muted; grid-row: 1 / 3; }
.work-title { @apply truncate text-ui-ink font-medium; }
time { @apply text-ui-caption text-ui-muted tabular-nums; }
.work-row[aria-expanded="true"] { @apply bg-ui-field; }
.work-row[aria-expanded="true"] .chevron { transform: rotate(90deg); }
.work-meta {
  @apply flex items-center gap-2 text-ui-caption text-ui-muted whitespace-nowrap;
  grid-column: 2 / -1;
}
.phase { @apply inline-flex items-center gap-1.5; }
.phase::before { content: ''; @apply size-1.5 rounded-full; background: var(--app-success); }
.phase[data-rank="0"]::before { background: var(--app-warning); }
.phase[data-rank="1"]::before { background: var(--app-danger); }
.phase:is([data-rank="2"], [data-rank="3"])::before { background: var(--ui-accent-ink); }
.review { @apply absolute right-1 bottom-0.5; }
.reviewed .phase::before { background: var(--ui-check-border); }
.reviewed .work-title { @apply text-ui-muted; }
.handoff { @apply text-ui-caption px-2.5 pt-2 pb-3; overflow-wrap: anywhere; }
.handoff p { @apply mt-1; }
.handoff-actions { @apply flex flex-wrap gap-1.5 mt-2; }
</style>

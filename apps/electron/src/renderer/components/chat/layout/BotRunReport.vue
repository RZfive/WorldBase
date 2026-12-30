<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { computed, inject, nextTick, onBeforeUnmount, ref, useId, watchPostEffect } from 'vue'
import { useConversationWindowFocus } from '../panel/conversation-results'
import { usePageInteraction } from '../../ui/page-interaction'
import { unreadBotReport } from '../panel/desktop-activity'
import { messageFilePath, openWorkspaceFileKey } from '../../workspace/workspace-file'
import { useI18n } from 'vue-i18n'
import type { LongTermGoalDailyReview, LongTermGoalRun } from '../../../../shared/long-term-goal-types'
import UiButton from '../../ui/button/Button.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import MarkdownBody from '../blocks/MarkdownBody.vue'
import BotFileText from './BotFileText.vue'
import BotToolRun from './BotToolRun.vue'
import BotOutputFiles from './BotOutputFiles.vue'
import BotMetricProgress from './BotMetricProgress.vue'
import BotCheckResults from './BotCheckResults.vue'
import { botStepPreview, botRunGap, botRunOverview } from '../panel/bot-progress-display'
import MermaidDiagram from '../media/MermaidDiagram.vue'
import MermaidPreviewDialog from '../media/MermaidPreviewDialog.vue'
import { splitMarkdownWithMermaid } from '../mermaid'
import { formatElapsedDuration } from '../message-utils'
import { copyTextToClipboard, downloadDataUrlFile, downloadMarkdownFile, renderElementToPngDataUrl } from '../export-utils'
import { toolProgress } from '../tool-presentation'
import { botRunStopped, layoutReportText, reportContent } from '../panel/bot-report'

const props = defineProps<{ run: LongTermGoalRun; botTitle: string; review?: LongTermGoalDailyReview; canPause?: boolean }>()
const emit = defineEmits<{ close: []; pause: []; openLink: [url: string]; openFilePath: [path: string] }>()
const { t, locale } = useI18n()
const capture = ref<HTMLElement>()
const trace = ref<HTMLElement>()
const scroller = ref<HTMLElement>()
let priorScroll = 0
const diagram = ref<{ code: string } | null>(null)
const traceId = useId()
const live = computed(() => ['running', 'reviewing'].includes(props.run.status))
const pageInteractive = usePageInteraction()
const focused = useConversationWindowFocus()
const visibleReceipt = computed(() => {
  const { goalId, scheduledReportId } = props.run
  return focused.value && pageInteractive.value && !live.value && scheduledReportId === unreadBotReport(goalId)
    ? scheduledReportId : null
})
watchPostEffect(() => {
  const reportId = visibleReceipt.value
  if (reportId) window.electronAPI?.desktopNotifications?.viewed({ kind: 'bot', id: props.run.goalId, reportId })
})
const stopped = computed(() => botRunStopped(props.run))
const failed = computed(() => props.run.status === 'failed' && !stopped.value)
const unchecked = computed(() => props.run.status === 'completed' && props.run.acceptanceChecks?.passed === false)
const title = computed(() => t(props.review || props.run.status === 'reviewing' ? 'chatUi.botReport.review' : 'chatUi.botReport.title'))
const state = computed(() => t(stopped.value ? 'chatUi.toolStageStopped' : live.value ? 'chatUi.toolStageRunning' : failed.value ? 'chatUi.botReport.failure' : unchecked.value ? 'chatUi.botRun.checkIssue' : 'chatUi.longTermGoalCompleted'))
const startTime = computed(() => {
  const date = new Date(props.run.startedAt)
  if (!Number.isFinite(+date)) return ''
  return date.toLocaleString(locale.value, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  })
})
const duration = computed(() => {
  const ms = Date.parse(props.run.finishedAt || '') - Date.parse(props.run.startedAt)
  return ms > 0 ? formatElapsedDuration(Math.max(1, Math.round(ms / 1000)), t) : ''
})
const content = computed(() => reportContent(props.run))
const prose = computed(() => {
  // Keep the original report for export. Replace the generic fallback only
  // when there is no written report and the trace offers a better explanation.
  const fallback = failed.value && !props.run.resultText?.trim() &&
    [t('chatUi.incompletePartial'), t('chatUi.incompleteBlocked')].includes(content.value)
  return layoutReportText(fallback ? botRunOverview(props.run, t).summary : content.value)
})
const segments = computed(() => splitMarkdownWithMermaid(prose.value.body))
const tools = computed(() => props.run.toolRuns || [])
const latest = computed(() => {
  const tool = tools.value.findLast(step => step.status === 'running') || tools.value.at(-1)
  if (!tool) return ''
  const { action, target } = botStepPreview(tool, t)
  return [action, target].filter(Boolean).join(' · ')
})
const progress = computed(() => (props.run.progress || []).filter(item =>
  item.kind !== 'thinking' && (!tools.value.length || !['tool_start', 'tool_end'].includes(item.kind || '')))
  .map(item => ({ ...item, ...toolProgress(item, t) })))
const hasTrace = computed(() => tools.value.length || progress.value.length || props.run.thinkingText?.trim())
const expanded = ref(live.value)

// Use this run's historical snapshot only. A Bot's current plan or evidence
// may refer to a completely different run by the time this report is opened.
const notes = computed(() => {
  const { run, review } = props
  const seen = new Set<string>()
  const groups = [
    { key: 'evidence', icon: 'clipboard', values: run.evidence },
    { key: 'gap', icon: 'flag', values: [review?.gapAnalysis || botRunGap(run)] },
    { key: 'blockers', icon: 'alert', values: review?.blockers },
    { key: 'next', icon: 'calendar', values: review?.nextPlan }
  ]
  return groups.map(group => ({
    ...group,
    values: (group.values || []).map(value => value?.trim()).filter(value => {
      if (!value || content.value.includes(value) || seen.has(value)) return false
      seen.add(value)
      return true
    })
  })).filter(group => group.values.length)
})

async function toggleTrace () {
  if (!expanded.value) priorScroll = scroller.value?.scrollTop || 0
  expanded.value = !expanded.value
  await nextTick()
  if (expanded.value) trace.value?.scrollIntoView({ block: 'nearest' })
  else scroller.value?.scrollTo({ top: priorScroll })
}

const fileHost = inject(openWorkspaceFileKey, null)
function followLink (event: MouseEvent) {
  const target = event.target
  if (!(target instanceof Element)) return
  const anchor = target.closest('a[href], [data-file-path]')
  if (!anchor) return
  const path = messageFilePath(anchor)
  if (event.type === 'contextmenu' && !path) return
  event.preventDefault()
  const href = anchor.getAttribute('href')?.trim() || ''
  if (path && fileHost) {
    void fileHost.follow(path, { menu: event.type === 'contextmenu' })
    return
  } else if (path) emit('openFilePath', path)
  else if (/^https?:\/\//i.test(href)) {
    const url = URL.parse(href)
    if (!url) return
    emit('openLink', url.href)
  } else if (href.startsWith('#')) {
    if (href.length > 1) capture.value?.querySelector('#' + CSS.escape(href.slice(1)))?.scrollIntoView({ block: 'nearest' })
    return
  } else return
  emit('close')
}

const actions = [
  { id: 'copy', icon: 'copy', label: 'chatUi.copy', hint: 'chatUi.copy' },
  { id: 'md', icon: 'document', label: 'chatUi.botReport.md', hint: 'chatUi.exportMarkdown' },
  { id: 'image', icon: 'image', label: 'chatUi.botReport.image', hint: 'chatUi.exportLongImage' }
] as const
type Action = typeof actions[number]['id']
const feedback = ref<{ id: Action; state: 'busy' | 'done' | 'failed' }>()
const feedbackText = computed(() => {
  if (!feedback.value) return ''
  if (feedback.value.state === 'failed') return t('chatUi.exportFailed')
  const copy = feedback.value.id === 'copy'
  if (feedback.value.state === 'busy') return t(copy ? 'chatUi.copying' : 'chatUi.exporting')
  return t(copy ? 'chatUi.copied' : 'chatUi.exportSaved')
})
let reset: ReturnType<typeof setTimeout> | undefined
let closed = false
onBeforeUnmount(() => { closed = true; clearTimeout(reset) })

async function exportResult (id: Action) {
  if (live.value || !capture.value || !content.value || feedback.value?.state === 'busy') return
  clearTimeout(reset)
  feedback.value = { id, state: 'busy' }
  const file = 'bot-report-' + (props.run.startedAt || props.run.createdAt || '').replace(/[^0-9]/g, '').slice(0, 14)
  try {
    const api = window.electronAPI
    let canceled = false
    if (id === 'copy') await copyTextToClipboard(content.value)
    else if (id === 'md') {
      if (api?.saveMarkdownToFile) canceled = !!(await api.saveMarkdownToFile(content.value, file + '.md'))?.canceled
      else downloadMarkdownFile(content.value, file + '.md')
    } else {
      const data = await renderElementToPngDataUrl(capture.value)
      if (closed) return
      if (api?.saveImageToFile) canceled = !!(await api.saveImageToFile(data, file + '.png'))?.canceled
      else downloadDataUrlFile(data, file + '.png')
    }
    feedback.value = canceled ? undefined : { id, state: 'done' }
  } catch {
    feedback.value = { id, state: 'failed' }
  }
  if (!closed && feedback.value) reset = setTimeout(() => { feedback.value = undefined }, 1800)
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="emit('close')">
      <template #title>{{ title }} · {{ botTitle }}</template>
      <div class="report-backdrop" @click.self="emit('close')">
        <UiDialogSurface>
          <section class="bot-report" :class="{ live, failed, stopped, unchecked }">
            <header>
              <div class="heading">
                <h2>{{ title }}</h2>
                <span class="status" role="status">
                  <UiIcon :name="stopped ? 'pause' : live ? 'refresh' : failed || unchecked ? 'alert' : 'check'" />{{ state }}
                </span>
                <UiButton v-if="live && canPause" type="button" variant="outline" size="xs" data-bot-pause @click="emit('pause')">
                  <UiIcon name="pause" />{{ t('chatUi.pauseGoal') }}
                </UiButton>
                <UiButton type="button" variant="ghost" size="icon-sm" class="report-close"
                  :aria-label="t('common.close')" :title="t('common.close')" @click="emit('close')"><UiIcon name="x" /></UiButton>
              </div>
              <div class="meta">
                <span v-if="botTitle" class="name" :title="botTitle">{{ botTitle }}</span>
                <time v-if="startTime" :datetime="run.startedAt" :title="t('chatUi.botReport.started') + ' · ' + new Date(run.startedAt).toLocaleString(locale)">
                  <UiIcon name="calendar" />{{ startTime }}
                </time>
                <span v-if="duration" :title="t('chatUi.botReport.duration')"><UiIcon name="timer" />{{ duration }}</span>
              </div>
            </header>
            <div ref="scroller" class="scroll">
              <BotMetricProgress v-if="run.metricTarget && !live" :target="run.metricTarget" :reading="run.metricReading" />
              <BotCheckResults v-if="run.acceptanceChecks?.total" :checks="run.acceptanceChecks" />
              <BotOutputFiles :source="run" :run="run" />
              <article ref="capture" @click="followLink" @contextmenu="followLink">
                <p v-if="prose.lead" class="lead"><BotFileText :text="prose.lead" /></p>
                <template v-for="(segment, index) in segments" :key="index">
                  <MermaidDiagram v-if="segment.type === 'mermaid'" :code="segment.text" previewable @open-preview="diagram = { code: segment.text }" />
                  <MarkdownBody v-else :text="segment.text" bot-file-links />
                </template>
                <p v-if="!content" class="empty">{{ live ? t('chatUi.longTermGoalRunningNow') : t('chatUi.botReport.empty') }}</p>
                <p v-if="prose.next" class="upcoming"><UiIcon name="clock" /><BotFileText :text="prose.next" /></p>
                <div v-for="note in notes" :key="note.key" class="note">
                  <details v-if="note.key === 'evidence'">
                    <summary>
                      <UiIcon :name="note.icon" />{{ t(run.verificationTool ? 'chatUi.botRun.records' : 'chatUi.botRun.unverified') }}
                      <span class="count">{{ note.values.length }}</span><UiIcon name="chevron-right" class="arrow" />
                    </summary>
                    <p v-for="line in note.values" :key="line"><BotFileText :text="line!" :outputs="run.outputFiles" /></p>
                  </details>
                  <template v-else>
                    <h3><UiIcon :name="note.icon" />{{ t('chatUi.botReport.' + note.key) }}</h3>
                    <p v-for="line in note.values" :key="line"><BotFileText :text="line!" :outputs="run.outputFiles" /></p>
                  </template>
                </div>
              </article>
              <section v-if="hasTrace" v-show="expanded" :id="traceId" ref="trace" class="trace">
                <div v-if="expanded" class="steps">
                  <BotToolRun v-for="tool in tools" :key="tool.id" :tool="tool" :live="live" :outputs="run.outputFiles" />
                  <details v-if="progress.length">
                    <summary><UiIcon name="clipboard" />{{ t('chatUi.botReport.details') }}<UiIcon name="chevron-right" class="arrow" /></summary>
                    <div class="step-info">
                      <p v-for="(step, i) in progress" :key="i"><BotFileText :text="[step.stage, step.detail].filter(Boolean).join(' · ')" /></p>
                    </div>
                  </details>
                  <details v-if="run.thinkingText?.trim()">
                    <summary><UiIcon name="brain" />{{ t('chatUi.thinkingProcess') }}<UiIcon name="chevron-right" class="arrow" /></summary>
                    <div class="step-info">{{ run.thinkingText }}</div>
                  </details>
                </div>
              </section>
            </div>
            <slot />
            <footer v-if="hasTrace || (content && !live)">
              <UiButton v-if="hasTrace" class="trace-toggle" size="row" variant="ghost" type="button"
                :title="t('chatUi.botReport.control')"
                :aria-controls="traceId" :aria-expanded="expanded" @click="toggleTrace">
                <UiIcon name="list-tree" />{{ t('chatUi.botReport.trace') }}
                <span v-if="tools.length" class="count">{{ tools.length }}</span>
                <span v-if="live && latest" class="latest">{{ latest }}</span>
                <UiIcon name="chevron-right" class="arrow" />
              </UiButton>
              <div v-if="content && !live" class="exports">
                <span role="status" class="feedback" :class="{ failure: feedback?.state === 'failed' }">{{ feedbackText }}</span>
                <UiButton v-for="action in actions" :key="action.id" type="button" variant="ghost" size="xs"
                  :data-export="action.id" :title="t(action.hint)" :aria-label="t(action.hint)"
                  :disabled="feedback?.state === 'busy'" @click="exportResult(action.id)">
                  <UiIcon :name="feedback?.id === action.id && feedback.state === 'done' ? 'check' : action.icon" /><span>{{ t(action.label) }}</span>
                </UiButton>
              </div>
            </footer>
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
  <MermaidPreviewDialog v-if="diagram" :diagram="diagram" @close="diagram = null" />
</template>

<style scoped>
@reference '../../../../tailwind.css';

.report-backdrop {
  position: fixed; inset: 0; z-index: 2000; display: grid; place-items: center;
  padding: clamp(12px, 3vw, 32px); background: rgb(14 19 34 / 28%); backdrop-filter: blur(4px);
  grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr);
  -webkit-app-region: no-drag;
}
.bot-report {
  @apply text-ui-body;
  --inset: clamp(18px, 4vw, 28px);
  --state-ink: var(--app-success);
  --state-fill: var(--app-success-soft);
  container: report / inline-size;
  width: min(668px, 100%); max-height: min(86dvh, 100%);
  display: flex; flex-direction: column; overflow: hidden;
}
.bot-report.live { --state-ink: var(--app-accent-strong); --state-fill: var(--app-accent-soft); }
.bot-report.stopped { --state-ink: var(--app-text-muted); --state-fill: var(--app-panel-muted); }
.bot-report.unchecked { --state-ink: var(--app-warning-strong); --state-fill: color-mix(in srgb, var(--app-warning) 10%, transparent); }
.bot-report.failed { --state-ink: var(--app-danger); --state-fill: color-mix(in srgb, var(--app-danger) 10%, transparent); }
header { padding: 19px var(--inset) 17px; border-bottom: 1px solid var(--app-border); }
.heading, .meta, .meta > *, .status, footer, summary, .note h3, .upcoming {
  display: flex; align-items: center; gap: 8px;
}
.heading h2 { margin: 0; font-size: 18px; line-height: 1.4; font-weight: 640; letter-spacing: -.01em; color: var(--app-text-strong); }
.status {
  gap: 4px; font-weight: 500; font-size: 12px; line-height: 21px;
  color: var(--state-ink); background: var(--state-fill); padding: 0 8px 0 6px; border-radius: 12px;
}
.status svg { stroke-width: 2.4; }
.report-close { margin: 0 -9px 0 auto; }
.meta { flex-wrap: wrap; margin-top: 5px; gap: 3px 16px; font-size: 12px; color: var(--app-text-muted); }
.meta > * { gap: 6px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.meta .name { display: block; max-width: 50%; overflow: hidden; text-overflow: ellipsis; color: var(--app-text-soft); }
.meta svg { font-size: 14px; }
.scroll { overflow-y: auto; min-height: 0; overscroll-behavior: contain; padding: 0 var(--inset); }
article { text-autospace: normal; padding-block: 22px; text-wrap: pretty; overflow-wrap: anywhere; color: var(--app-text); user-select: text; }
article > * { margin: 0; }
article > * + * { margin-top: 14px; }
article .markdown-body, .empty { font-family: var(--font-ui); font-weight: 400; font-size: 14px; line-height: 1.78; }
article :deep(.markdown-body > :first-child) { margin-top: 0; }
article :deep(.markdown-body > :last-child) { margin-bottom: 0; }
article :deep(.markdown-body :is(h1,h2,h3)), .lead { font-size: 16px; line-height: 1.55; font-weight: 600; color: var(--app-text-strong); }
article .lead + .markdown-body { margin-top: 8px; }
.upcoming { border-radius: 10px; background: color-mix(in srgb, var(--app-accent-soft) 64%, transparent); padding: 11px 14px; gap: 10px; font-size: 13px; line-height: 1.65; align-items: flex-start; }
.upcoming svg { margin-top: 3px; font-size: 15px; color: var(--app-accent-strong); }
.note { font-size: 13px; line-height: 1.65; }
.note h3 { gap: 7px; margin: 0 0 5px; font-size: 13px; font-weight: 550; color: var(--app-text-strong); }
.note h3 svg { font-size: 14px; color: var(--app-text-muted); }
.note p { margin-left: 21px; color: var(--app-text-soft); white-space: pre-wrap; }
.note p + p { margin-top: 5px; }
.trace { border-top: 1px solid var(--app-border); padding-block: 7px; }
.trace-toggle { gap: 8px; flex-shrink: 1; min-width: 0; padding: 7px 8px; white-space: nowrap; font-size: 13px; color: var(--app-text-soft); font-weight: 500; }
.count { flex: none; border-radius: 6px; min-width: 20px; padding: 0 5px; font-size: 11px; text-align: center; color: var(--app-text-muted); background: var(--app-panel-muted); }
.latest { min-width: 0; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; font-size: 12px; font-weight: 400; color: var(--app-text-muted); }
.arrow { margin-left: auto; color: var(--app-text-muted); }
.trace-toggle[aria-expanded=true] .arrow { transform: rotate(-90deg); }
details[open] .arrow { transform: rotate(90deg); }
.steps { margin-block: 3px; }
summary { list-style: none; cursor: pointer; padding: 7px 0 7px 2px; font-size: 13px; color: var(--app-text-soft); gap: 10px; }
summary:hover { color: var(--app-text-strong); }
.failure { color: var(--app-danger); }
.step-info { background: var(--app-panel-subtle); white-space: pre-wrap; margin: 1px 0 7px 24px; padding: 10px; max-height: 32vh; overflow: auto; overflow-wrap: anywhere; font-size: 12px; line-height: 1.65; color: var(--app-text-soft); border-radius: 8px; user-select: text; }
.step-info p { margin: 3px 0; }
footer { flex: none; padding: 9px calc(var(--inset) - 8px); gap: 4px; border-top: 1px solid var(--app-border); }
.exports { display: flex; align-items: center; margin-left: auto; gap: 3px; position: relative; }
.feedback { font-size: 12px; color: var(--app-text-muted); }
.feedback:not(:empty) { position: absolute; bottom: calc(100% + 8px); right: 0; padding: 5px 10px; border-radius: 8px; background: var(--ui-floating); box-shadow: var(--ui-shadow-floating); white-space: nowrap; pointer-events: none; }
.feedback.failure { color: var(--app-danger); }
.exports button { font-weight: 450; padding-inline: 8px; gap: 6px; }
footer button :deep(svg.ui-icon) { width: 14px; height: 14px; }
@container report (max-width: 475px) {
  header { padding-block: 13px; }
  .meta { column-gap: 12px; }
  .meta .name { flex: 0 0 100%; max-width: none; }
  article { padding-block: 16px; }
  .exports button span { display: none; }
  .exports button { height: 32px; width: 32px; }
}
@container report (max-width: 290px) {
  .trace-toggle .count, .trace-toggle > :first-child { display: none; }
}
@media (max-height: 460px) {
  header { padding-block: 7px; }
  .meta { margin-top: 0; }
  footer { padding-block: 5px; }
}
@media (prefers-reduced-motion: no-preference) {
  .report-backdrop { animation: unveil .14s ease-out; }
  .bot-report { animation: enter .18s ease-out; }
  .arrow { transition: transform .15s; }
  .live .status svg { animation: spin 2s linear infinite; }
}
@keyframes unveil { from { opacity: 0; } }
@keyframes enter { from { transform: translateY(5px) scale(.99); } }
@keyframes spin { to { transform: rotate(360deg); } }
</style>

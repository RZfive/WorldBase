<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useIntervalFn, useNow } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import type { LongTermGoalDailyReview, LongTermGoalDefinition, LongTermGoalRun } from '../../../../shared/long-term-goal-types'
import type { BotHandoffRecord } from '../../../../shared/bot-handoff-types'
import { botAgentName, useBotActionLabel } from '../panel/bot-display'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import ProviderModelDropdown from './ProviderModelDropdown.vue'
import BotProjects from './BotProjects.vue'
import BotFileText from './BotFileText.vue'
import BotPlanText from './BotPlanText.vue'
import { botRunStopped } from '../panel/bot-report'
import { botPlainText, botCheckLabel, botCheckState } from '../panel/bot-progress-display'
import type { BotProject } from '../panel/bot-workspace'

interface ProviderItem {
  id: string
  name: string
  models: string[]
  activeModel?: string
}

const props = defineProps<{
  goal: LongTermGoalDefinition
  projects?: BotProject[]
  runs: LongTermGoalRun[]
  review?: LongTermGoalDailyReview | null
  providers?: ProviderItem[]
  activeProviderId?: string
  selectedModel?: string
}>()
const emit = defineEmits<{
  settings: []
  openLink: [url: string]
  memory: []
  report: [id: string]
  adjust: []
  selectModel: [providerId: string, modelId: string]
}>()
const { t, te, locale } = useI18n()
const showAllSteps = ref(false)
const showAllEvidence = ref(false)
const showSchedule = ref(false)

interface BotHandoffApi {
  listBotHandoffs?: (goalId?: string) => Promise<BotHandoffRecord[]>
  onBotHandoffsChanged?: (callback: (records: BotHandoffRecord[]) => void) => (() => void) | void
}

const handoffs = ref<BotHandoffRecord[]>([])
let cleanupHandoffs: (() => void) | null = null
let alive = true

function botHandoffApi (): BotHandoffApi | undefined {
  return (window as unknown as { electronAPI?: BotHandoffApi }).electronAPI
}

function setHandoffs (records: BotHandoffRecord[]): void {
  if (!Array.isArray(records)) return
  handoffs.value = records.filter(record => record && typeof record.id === 'string')
}

async function loadHandoffs (): Promise<void> {
  const api = botHandoffApi()
  if (typeof api?.listBotHandoffs !== 'function') {
    handoffs.value = []
    return
  }
  try {
    const records = await api.listBotHandoffs(props.goal.id)
    if (alive) setHandoffs(records)
  } catch {
    // Handoffs are supplementary; keep the rail usable if loading fails.
  }
}

onMounted(() => {
  alive = true
  const api = botHandoffApi()
  if (typeof api?.onBotHandoffsChanged === 'function') {
    try {
      const cleanup = api.onBotHandoffsChanged(records => {
        if (alive) setHandoffs(records)
      })
      if (typeof cleanup === 'function') cleanupHandoffs = cleanup
    } catch { /* ignore */ }
  }
  void loadHandoffs()
})

onBeforeUnmount(() => {
  alive = false
  const cleanup = cleanupHandoffs
  cleanupHandoffs = null
  if (typeof cleanup === 'function') {
    try { cleanup() } catch { /* ignore */ }
  }
})

const visibleHandoffs = computed(() => handoffs.value
  .filter(record => record.fromGoalId === props.goal.id || record.toGoalId === props.goal.id)
  .slice()
  .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  .slice(0, 5))

function handoffDirection (record: BotHandoffRecord): string {
  if (record.fromGoalId === props.goal.id) {
    return t(record.kind === 'response' ? 'chatUi.botRail.handoffResponse' : 'chatUi.botRail.handoffSent')
  }
  return t('chatUi.botRail.handoffReceived')
}

function handoffDirectionIcon (record: BotHandoffRecord): string {
  if (record.fromGoalId === props.goal.id) return record.kind === 'response' ? 'arrow-left' : 'arrow-up-right'
  return 'arrow-right'
}

function handoffStatusLabel (status: BotHandoffRecord['status']): string {
  const key = `chatUi.botRail.handoffStatus_${status}`
  return te(key) ? t(key) : status
}

function truncate (value: string | undefined | null, max: number): string {
  const text = (value || '').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function handoffTask (record: BotHandoffRecord): string {
  return truncate(record.task, 90)
}

function handoffResult (record: BotHandoffRecord): string {
  return truncate(record.resultSummary || record.error || '', 120)
}

watch(() => props.goal.id, () => {
  showAllSteps.value = false
  showAllEvidence.value = false
  showSchedule.value = false
  handoffs.value = []
  void loadHandoffs()
})

const closed = computed(() => ['completed', 'archived'].includes(props.goal.status))
const scheduled = computed(() => props.goal.status === 'active' && props.goal.automationMode !== 'on_demand' &&
  !props.goal.openInterventions.some(item => item.status === 'open'))
const steps = computed(() => props.goal.nextTasks.filter(item => item.status === 'todo' || item.status === 'running'))
const now = useNow({ scheduler: callback => useIntervalFn(callback, 30_000) })
const upcoming = computed(() => {
  if (!scheduled.value) return []
  const from = now.value.getTime()
  const until = from + 24 * 60 * 60_000
  return (props.goal.upcomingSchedule || []).filter(slot => {
    const at = Date.parse(slot.at)
    return at >= from && at <= until
  }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
})
const formatDate = computed(() => new Intl.DateTimeFormat(locale.value, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
}))
function formatTime (value?: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? formatDate.value.format(new Date(value)) : ''
}
const scheduleRows = computed(() => {
  const { goal, review } = props
  const rows = []
  const nextTime = (value: string | null | undefined, status: 'running' | 'reviewing') => {
    if (!scheduled.value || !value) return ''
    // The service keeps the previous scheduled time until the current run finishes.
    if (goal.lastRunStatus === status && Date.parse(value) <= now.value.getTime()) return ''
    return formatTime(value)
  }
  const runAt = nextTime(goal.nextRunAt, 'running')
  const reviewAt = nextTime(goal.nextReviewAt, 'reviewing')
  if (runAt) rows.push({ icon: 'clock', label: t('chatUi.botRail.nextRun'), time: runAt })
  if (reviewAt) {
    rows.push({ icon: 'refresh', label: t('chatUi.botRail.nextReview'), time: reviewAt })
  } else if (!closed.value) {
    const lastReview = formatTime(goal.lastReviewAt || (review?.goalId === goal.id ? review.updatedAt : null))
    if (lastReview) rows.push({ icon: 'refresh', label: t('chatUi.botRail.lastReview'), time: lastReview })
  }
  return rows
})

// A run can contain proposed evidence even when its verification failed. Only
// the goal's accepted evidence remains authoritative after the criteria change.
const current = computed(() => props.runs.find(run => run.goalId === props.goal.id))
const criteria = computed(() => props.goal.successCriteria?.trim() ||
  (!props.goal.metricTarget && props.goal.objective?.trim()) || '')
const evidence = computed(() => props.goal.lastEvidence?.length ? props.goal.lastEvidence :
  props.goal.lastMetricReading?.evidence ? [props.goal.lastMetricReading.evidence] : [])
const actionLabel = useBotActionLabel()
const verifiedRun = computed(() => {
  if (!evidence.value.length) return undefined
  return props.runs.find(item =>
    item.goalId === props.goal.id && item.status === 'completed' && item.verificationTool &&
    item.evidence?.length === evidence.value.length && evidence.value.every((line, index) => line === item.evidence?.[index]))
})
const source = computed(() => {
  const run = verifiedRun.value
  if (!run?.verificationTool) return ''
  return [actionLabel(run.verificationTool), formatTime(run.finishedAt)].filter(Boolean).join(' · ')
})

const checking = computed(() => current.value?.status === 'running' || props.goal.lastRunStatus === 'running')
const currentEvidence = computed(() => !checking.value && !!verifiedRun.value && verifiedRun.value === current.value)
const finding = computed(() => currentEvidence.value && evidence.value.map(botPlainText).find(line => line && line.length <= 100))
const checks = computed(() => !checking.value && current.value?.status === 'completed' ? current.value.acceptanceChecks : null)
const checkSummary = computed(() => {
  if (checking.value) return t('chatUi.botRun.awaiting')
  if (botRunStopped(current.value)) return t('chatUi.toolStageStopped')
  if (current.value?.status === 'failed') return t('chatUi.botRun.unconfirmed')
  if (checks.value) return t('chatUi.botRun.checkCount', { passed: checks.value.passedCount, total: checks.value.total })
  if (currentEvidence.value) return t('chatUi.botRun.observed')
  return current.value ? t('chatUi.botRun.notVerified') : t('chatUi.botRail.noEvidence')
})
const firstFailure = computed(() => {
  const item = checks.value?.results.find(check => !check.passed)
  if (!item) return ''
  return botCheckLabel(item, t) + ' · ' + t('chatUi.botRun.' + botCheckState(item))
})
watch([() => current.value?.id, () => verifiedRun.value?.id], () => { showAllEvidence.value = false })

const provider = computed(() =>
  props.providers?.find(item => item.id === props.goal.providerId) ||
  props.providers?.find(item => item.id === props.activeProviderId) ||
  props.providers?.[0])
const model = computed(() => {
  const current = provider.value
  if (!current) return ''
  return [props.goal.modelId, props.selectedModel, current.activeModel]
    .find(id => id && current.models.includes(id)) || current.models[0] || ''
})
function selectModel (selection: { providerId: string, model: string }) {
  const { providerId, model } = selection
  if (closed.value || !providerId || !model) return
  if (providerId === props.goal.providerId && model === props.goal.modelId) return
  if (props.providers?.some(item => item.id === providerId && item.models.includes(model))) emit('selectModel', providerId, model)
}

const tools = computed(() => {
  const { goal } = props
  const groups = []
  const interaction = [
    goal.status === 'active' && t('chatUi.bot.shell'),
    goal.browserUseEnabled !== false && t('chatUi.bot.browser'),
    goal.computerUseEnabled && t('chatUi.computerUseLabel')
  ].filter(Boolean)
  const local = (goal.selectedLocalAgentIds || []).map(botAgentName)
  const resources = [
    goal.applicationActions?.length && t('chatUi.botRail.appActionCount', { count: goal.applicationActions.length }),
    goal.selectedMcpServerIds?.length && t('chatUi.botRail.mcpCount', { count: goal.selectedMcpServerIds.length }),
    goal.selectedSkillIds?.length && t('chatUi.bot.skillsCount', { count: goal.selectedSkillIds.length })
  ].filter(Boolean)
  if (interaction.length) groups.push({ icon: goal.browserUseEnabled !== false ? 'globe' : 'laptop', value: interaction.join(' · ') })
  if (local.length) groups.push({ icon: 'code', value: local.join(' · ') })
  if (resources.length) groups.push({ icon: 'layers', value: resources.join(' · ') })
  const extensions = [
    goal.localAgentWriteEnabled && t('chatUi.botRail.localWrite'),
    goal.extraWorkspaceFolders?.length && t('chatUi.botRail.extraFoldersCount', { count: goal.extraWorkspaceFolders.length })
  ].filter(Boolean)
  if (extensions.length) groups.push({ icon: 'folder-open', value: extensions.join(' · ') })
  if (goal.keepAppOpen) groups.push({ icon: 'timer', value: t('chatUi.bot.background') })
  return groups
})
</script>

<template>
  <div class="mission-rail">
    <BotProjects v-if="projects?.length" :projects="projects" @open-link="emit('openLink', $event)" />
    <section class="result-check">
      <div class="section-heading">
        <h3>{{ t('chatUi.botRun.check') }}</h3>
        <span class="muted">{{ t(goal.completionPolicy === 'until_verified' ? 'chatUi.bot.until_verified' : 'chatUi.bot.continuous') }}</span>
      </div>
      <p v-if="goal.metricTarget">{{ goal.metricTarget.name }} {{ t('chatUi.botAutomation.' + goal.metricTarget.direction) }} {{ goal.metricTarget.target.toLocaleString(locale) }}{{ goal.metricTarget.unit }}</p>
      <BotPlanText v-if="criteria" :text="criteria" />
      <details v-if="goal.acceptanceChecks?.length && !checks" class="planned-checks">
        <summary>{{ t('chatUi.botRail.acceptanceCount', { count: goal.acceptanceChecks.length }) }}</summary>
        <ul>
          <li v-for="check in goal.acceptanceChecks" :key="check.id">{{ botCheckLabel(check, t) }}</li>
        </ul>
      </details>
      <div class="check-summary" :class="{ warning: firstFailure }">
        <UiIcon :name="firstFailure ? 'alert' : checking ? 'clock' : 'clipboard'" />
        <span>{{ checkSummary }}</span>
      </div>
      <p v-if="firstFailure">{{ firstFailure }}</p>
      <p v-else-if="finding"><BotFileText :text="finding" :outputs="verifiedRun?.outputFiles" /></p>
      <UiButton v-if="checks && current" type="button" variant="link" size="inline" class="check-link"
        @click="emit('report', current.id)">{{ t('chatUi.botRun.checkDetails') }}<UiIcon name="arrow-up-right" /></UiButton>
      <div v-if="evidence.length" class="evidence">
        <UiButton type="button" variant="ghost" size="row" class="rail-action" :aria-expanded="showAllEvidence"
          @click="showAllEvidence = !showAllEvidence">
          <span>{{ t(currentEvidence ? 'chatUi.botRun.records' : 'chatUi.botRun.pastRecords') }}</span>
          <time v-if="verifiedRun?.finishedAt" class="muted">{{ formatTime(verifiedRun.finishedAt) }}</time>
          <UiIcon name="chevron-right" />
        </UiButton>
        <template v-if="showAllEvidence">
          <p v-for="(line, index) in evidence" :key="index"><BotFileText :text="line" :outputs="verifiedRun?.outputFiles" /></p>
          <UiButton v-if="verifiedRun && source" variant="ghost" size="inline" type="button" class="source muted"
            :title="t('chatUi.botDesk.report')" @click="emit('report', verifiedRun.id)">
            <span>{{ source }}</span><UiIcon name="arrow-up-right" />
          </UiButton>
        </template>
      </div>
    </section>

    <section v-if="!closed">
      <div class="section-heading">
        <h3>{{ t('chatUi.botRail.plan') }}</h3>
        <UiButton variant="ghost" size="xs" type="button" @click="emit('adjust')">
          <UiIcon name="pencil" />{{ t('chatUi.botRail.adjust') }}
        </UiButton>
      </div>
      <ol v-if="steps.length" class="steps">
        <li v-for="step in showAllSteps ? steps : steps.slice(0, 3)" :key="step.id" :title="step.reason">
          <BotPlanText :text="step.title" />
        </li>
      </ol>
      <BotPlanText v-else-if="!upcoming.length" class="muted" :text="goal.todayFocus || t('chatUi.longTermGoalNextPending')" />
      <UiButton v-if="steps.length > 3" type="button" variant="link" size="inline" class="more"
        :aria-expanded="showAllSteps" @click="showAllSteps = !showAllSteps">
        {{ showAllSteps ? t('chatUi.botRail.less') : t('chatUi.botRail.more', { count: steps.length - 3 }) }}
      </UiButton>
      <dl v-if="scheduleRows.length" class="schedule">
        <template v-for="row in scheduleRows" :key="row.label">
          <dt><UiIcon :name="row.icon" />{{ row.label }}</dt>
          <dd>{{ row.time }}</dd>
        </template>
      </dl>
      <template v-if="upcoming.length">
        <UiButton type="button" size="row" variant="ghost" class="rail-action"
          :aria-expanded="showSchedule" @click="showSchedule = !showSchedule">
          <UiIcon name="calendar" />{{ t('chatUi.upcoming24h') }}
          <span class="muted">{{ upcoming.length }}</span>
          <UiIcon name="chevron-right" />
        </UiButton>
        <ol v-if="showSchedule" class="slots">
          <li v-for="slot in upcoming" :key="slot.id" :title="slot.reason">
            <time class="muted" :datetime="slot.at">{{ formatTime(slot.at) }}</time>
            <BotPlanText :text="slot.title" />
          </li>
        </ol>
      </template>
    </section>

    <section v-if="visibleHandoffs.length" class="handoffs">
      <div class="section-heading">
        <h3>{{ t('chatUi.botRail.handoffs') }}</h3>
      </div>
      <ul>
        <li v-for="record in visibleHandoffs" :key="record.id" class="handoff" :data-kind="record.kind" :data-status="record.status">
          <div class="handoff-head">
            <UiIcon :name="handoffDirectionIcon(record)" />
            <span class="handoff-direction">{{ handoffDirection(record) }}</span>
            <span class="handoff-status">{{ handoffStatusLabel(record.status) }}</span>
          </div>
          <p class="handoff-task">{{ handoffTask(record) }}</p>
          <p v-if="handoffResult(record)" class="handoff-result muted">{{ handoffResult(record) }}</p>
        </li>
      </ul>
    </section>

    <section>
      <div class="section-heading">
        <h3>{{ t('chatUi.botRail.setup') }}</h3>
        <UiButton variant="ghost" size="xs" type="button" :aria-label="t('chatUi.bot.settings')" @click="emit('settings')">
          <UiIcon name="settings" />{{ t('chatUi.botRail.configure') }}
        </UiButton>
      </div>
      <div class="model">
        <UiIcon name="bot" />
        <ProviderModelDropdown
          v-if="providers?.length"
          :providers="providers"
          :active-provider-id="provider?.id"
          :selected-model="model"
          :disabled="closed"
          :title="t('chatUi.botRail.model')"
          @select="selectModel"
        />
        <span v-else class="muted">{{ goal.modelId || t('chatUi.noAvailableModels') }}</span>
      </div>
      <ul v-if="tools.length" class="tools">
        <li v-for="tool in tools" :key="tool.icon"><UiIcon :name="tool.icon" />{{ tool.value }}</li>
      </ul>
      <UiButton v-else type="button" size="inline" variant="link" class="more" @click="emit('settings')">
        {{ t('chatUi.botRail.chooseTools') }}
      </UiButton>
      <UiButton type="button" size="row" variant="ghost" class="rail-action" @click="emit('memory')">
        <UiIcon name="brain" />{{ t('chatUi.goalMemory') }}<UiIcon name="chevron-right" />
      </UiButton>
    </section>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.mission-rail {
  @apply text-ui-body text-ui-ink;
  padding: 16px 18px;
  min-width: 0;
  overflow-wrap: anywhere;
}
section + section { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--ui-stroke); }
.section-heading, dt, .check-summary, .tools li, .model { display: flex; align-items: center; gap: 8px; }
.section-heading { justify-content: space-between; margin-bottom: 10px; }
.section-heading [data-slot='button'] { margin: -4px -8px -4px 0; padding-inline: 8px; }
h3, p, ol, ul, dl, dd { margin: 0; padding: 0; }
ol, ul { list-style: none; }
h3 { @apply text-ui-section font-semibold; }
p { white-space: pre-line; }
.muted, .schedule, dt { @apply text-ui-caption; }
.muted, dt, .tools .ui-icon, .model > .ui-icon { color: var(--ui-muted); }
.section-heading .muted { text-align: right; }
.steps li { position: relative; padding-left: 20px; }
.steps li + li { margin-top: 9px; }
.steps li::before, .steps li:not(:last-child)::after { content: ''; position: absolute; }
.steps li::before {
  inset: 6px auto auto 3px;
  box-sizing: border-box;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1.5px solid var(--ui-check-border);
}
.steps li:first-child::before { background: var(--ui-accent-ink); border-color: var(--ui-accent-ink); }
.steps li:not(:last-child)::after { inset: 17px auto -12px 6.5px; width: 1px; background: var(--app-border); }
.schedule { display: grid; grid-template-columns: 1fr auto; gap: 7px; margin-top: 14px; }
dd { font-variant-numeric: tabular-nums; text-align: right; }
.slots li { padding: 6px 0 0 22px; }
.slots time { display: block; font-variant-numeric: tabular-nums; }
.more { @apply text-ui-caption; margin: 5px 0 0 20px; }
.planned-checks { margin-top: 6px; font-size: 12px; }
.planned-checks summary { cursor: pointer; color: var(--app-accent-strong); }
.planned-checks ul { list-style: disc; margin: 6px 0 0 18px; }
.check-summary, .check-link { @apply text-ui-caption; margin-top: 8px; gap: 5px; }
.check-summary { color: var(--app-text-muted); }
.check-summary.warning { color: var(--app-warning-strong); }
.check-summary + p { margin-top: 4px; }
.evidence .rail-action { margin-top: 4px; font-size: 12px; color: var(--app-accent-strong); flex-wrap: wrap; }
.evidence p { margin-top: 6px; font-size: 12px; color: var(--app-text-soft); user-select: text; }
.evidence .source { gap: 5px; max-width: 100%; margin-top: 6px; white-space: normal; text-align: left; }
.evidence .source:hover { color: var(--app-accent-strong); background: transparent; }
.model :deep(.provider-model-trigger[data-slot='button']) {
  min-width: 0;
  flex: 1;
  max-width: none;
  height: 30px;
  padding-inline: 9px;
  justify-content: space-between;
  border-radius: var(--ui-radius-xs);
}
.tools li { margin-top: 9px; align-items: baseline; }
.tools li .ui-icon { align-self: flex-start; margin-top: 3px; }
.rail-action { margin: 8px -8px 0; padding: 5px 8px; width: calc(100% + 16px); color: var(--ui-ink); }
.rail-action .ui-icon:last-child { margin-left: auto; }
.rail-action[aria-expanded='true'] .ui-icon:last-child { transform: rotate(90deg); }
.rail-action .ui-icon { color: var(--ui-muted); }
.mission-rail .ui-icon { font-size: 14px; }
.handoffs ul { display: grid; gap: 10px; }
.handoff {
  min-width: 0; padding: 9px 10px; border-radius: var(--ui-radius-sm);
  border: 1px solid var(--app-border); background: var(--app-panel-muted);
}
.handoff-head { display: flex; align-items: center; gap: 6px; @apply text-ui-caption; }
.handoff-direction { font-weight: 500; color: var(--ui-ink); }
.handoff-status { margin-left: auto; color: var(--ui-muted); }
.handoff[data-status='failed'] .handoff-status { color: var(--app-danger); }
.handoff[data-status='completed'] .handoff-status { color: var(--app-success); }
.handoff-task { margin-top: 4px; overflow-wrap: anywhere; }
.handoff-result { margin-top: 3px; overflow-wrap: anywhere; }
</style>

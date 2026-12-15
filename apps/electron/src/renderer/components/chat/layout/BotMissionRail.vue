<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useIntervalFn, useNow } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import type { LongTermGoalDailyReview, LongTermGoalDefinition, LongTermGoalRun } from '../../../../shared/long-term-goal-types'
import { botAgentName, useBotActionLabel } from '../panel/bot-display'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import ProviderModelDropdown from './ProviderModelDropdown.vue'

interface ProviderItem {
  id: string
  name: string
  models: string[]
  activeModel?: string
}

const props = defineProps<{
  goal: LongTermGoalDefinition
  runs: LongTermGoalRun[]
  review?: LongTermGoalDailyReview | null
  providers?: ProviderItem[]
  activeProviderId?: string
  selectedModel?: string
}>()
const emit = defineEmits<{
  settings: []
  memory: []
  report: [id: string]
  adjust: []
  selectModel: [providerId: string, modelId: string]
}>()
const { t, locale } = useI18n()
const showAllSteps = ref(false)
const showAllEvidence = ref(false)
const showSchedule = ref(false)
watch(() => props.goal.id, () => {
  showAllSteps.value = false
  showAllEvidence.value = false
  showSchedule.value = false
})

const closed = computed(() => ['completed', 'archived'].includes(props.goal.status))
const scheduled = computed(() => props.goal.status === 'active' &&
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
const evidence = computed(() => props.goal.lastEvidence || [])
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
    goal.browserUseEnabled !== false && t('chatUi.bot.browser'),
    goal.computerUseEnabled && t('chatUi.computerUseLabel')
  ].filter(Boolean)
  const local = (goal.selectedLocalAgentIds || []).map(botAgentName)
  const resources = [
    goal.selectedMcpServerIds?.length && t('chatUi.botRail.mcpCount', { count: goal.selectedMcpServerIds.length }),
    goal.selectedSkillIds?.length && t('chatUi.bot.skillsCount', { count: goal.selectedSkillIds.length }),
    goal.targetProjectIds?.length && t('chatUi.bot.projectsCount', { count: goal.targetProjectIds.length })
  ].filter(Boolean)
  if (interaction.length) groups.push({ icon: goal.browserUseEnabled !== false ? 'globe' : 'laptop', value: interaction.join(' · ') })
  if (local.length) groups.push({ icon: 'code', value: local.join(' · ') })
  if (resources.length) groups.push({ icon: 'layers', value: resources.join(' · ') })
  if (goal.keepAppOpen) groups.push({ icon: 'timer', value: t('chatUi.bot.background') })
  return groups
})
</script>

<template>
  <div class="mission-rail">
    <section v-if="!closed">
      <div class="section-heading">
        <h3>{{ t('chatUi.botRail.plan') }}</h3>
        <UiButton variant="ghost" size="xs" type="button" @click="emit('adjust')">
          <UiIcon name="pencil" />{{ t('chatUi.botRail.adjust') }}
        </UiButton>
      </div>
      <ol v-if="steps.length" class="steps">
        <li v-for="step in showAllSteps ? steps : steps.slice(0, 3)" :key="step.id" :title="step.reason">
          {{ step.title }}
        </li>
      </ol>
      <p v-else-if="!upcoming.length" class="muted">{{ t('chatUi.longTermGoalNextPending') }}</p>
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
            {{ slot.title }}
          </li>
        </ol>
      </template>
    </section>

    <section>
      <div class="section-heading">
        <h3>{{ t('chatUi.bot.criteria') }}</h3>
        <span class="muted">{{ t(goal.completionPolicy === 'until_verified' ? 'chatUi.bot.until_verified' : 'chatUi.bot.continuous') }}</span>
      </div>
      <p>{{ goal.successCriteria?.trim() || t('chatUi.botRail.byObjective') }}</p>
      <div v-if="evidence.length" class="evidence">
        <h4><UiIcon name="success" />{{ t('chatUi.bot.evidence') }}</h4>
        <p v-for="(line, index) in showAllEvidence ? evidence : evidence.slice(0, 1)" :key="index">{{ line }}</p>
        <UiButton v-if="evidence.length > 1" type="button" variant="link" size="inline" class="more"
          :aria-expanded="showAllEvidence" @click="showAllEvidence = !showAllEvidence">
          {{ showAllEvidence ? t('chatUi.botRail.less') : t('chatUi.botRail.more', { count: evidence.length - 1 }) }}
        </UiButton>
        <UiButton v-if="verifiedRun && source" variant="ghost" size="inline" type="button" class="source muted"
          :title="t('chatUi.botDesk.report')" @click="emit('report', verifiedRun.id)">
          <span>{{ source }}</span><UiIcon name="arrow-up-right" />
        </UiButton>
      </div>
      <p v-else class="muted empty-evidence">{{ t('chatUi.botRail.noEvidence') }}</p>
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
.section-heading, dt, h4, .tools li, .model { display: flex; align-items: center; gap: 8px; }
.section-heading { justify-content: space-between; margin-bottom: 10px; }
.section-heading [data-slot='button'] { margin: -4px -8px -4px 0; padding-inline: 8px; }
h3, h4, p, ol, ul, dl, dd { margin: 0; padding: 0; }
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
.evidence { margin-top: 14px; }
h4 { @apply text-ui-caption font-medium; color: var(--ui-online-badge-text); }
.evidence p, .empty-evidence { margin-top: 6px; }
.evidence .more { margin-left: 0; }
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
</style>

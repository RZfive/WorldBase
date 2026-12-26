<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import BotGoalPicker, { type BotGoalChoice } from './BotGoalPicker.vue'
import BotSchedulePicker, { type BotScheduleChoice } from './BotSchedulePicker.vue'
import { describeBotRequest, describeBotSchedule } from '../panel/bot-request'
import { useBotApplicationDisplay } from '../panel/bot-application-display'
import { sameBotMetricTarget } from '../../../../shared/bot-metric'
import type { BotCapabilityRequest } from '../../../../shared/bot-capability-request-types'
import type { BotLaunchOptions, LongTermGoalChangeSet, LongTermGoalMessageResult } from '../../../../shared/long-term-goal-types'

const props = defineProps<{
  busy?: boolean
  running?: boolean
  settings?: Partial<LongTermGoalDefinition>
  change: LongTermGoalChangeSet
  proposal?: NonNullable<LongTermGoalMessageResult['proposal']>
  requests?: BotCapabilityRequest[]
}>()
const emit = defineEmits<{
  confirm: [approvedRequestIds: string[], launch?: BotLaunchOptions]
  cancel: []
  adjust: []
}>()
const { t, locale } = useI18n()
const applications = useBotApplicationDisplay()
const selected = ref<string[]>([])
const edited = ref<BotScheduleChoice>()
const editedPolicy = ref<BotGoalChoice['completionPolicy']>()
const editedMetric = ref<BotGoalChoice['metricTarget']>()
const goalValid = ref(true)
const scheduleValid = ref(true)
const runNow = ref(false)
const requests = computed(() => (props.requests || []).filter(request =>
  request.status === 'pending' && request.source === 'conversation' &&
  request.goalId === props.change.goalId && request.sourceTurnId === props.change.sourceTurnId))
watch(() => props.change.id, () => {
  selected.value = []
  edited.value = undefined
  editedPolicy.value = undefined
  editedMetric.value = undefined
  goalValid.value = true
  scheduleValid.value = true
  runNow.value = false
})
const approved = computed(() => requests.value.filter(item => selected.value.includes(item.id)).map(item => item.id))
const allSelected = computed(() => requests.value.length > 0 && approved.value.length === requests.value.length)
function toggleAll () {
  selected.value = allSelected.value ? [] : requests.value.map(item => item.id)
}
const after = computed(() => props.change.after)
const suggestion = computed(() => props.proposal?.creationSuggestion)
const policyRequest = computed(() => requests.value.find(request => request.kind === 'completion_policy'))
const checkedPolicy = computed(() => {
  const request = policyRequest.value
  return request && approved.value.includes(request.id) ? request.payload : undefined
})
const completionPolicy = computed<BotGoalChoice['completionPolicy']>(() => {
  const requested = checkedPolicy.value?.completionPolicy
  if (requested === 'continuous' || requested === 'until_verified') return requested
  // Don't implicitly approve a policy that has its own unchecked request.
  const suggested = policyRequest.value?.payload.completionPolicy ? undefined : suggestion.value?.completionPolicy
  return editedPolicy.value ?? suggested ?? props.settings?.completionPolicy ?? 'continuous'
})
const metricTarget = computed(() => editedMetric.value === undefined
  ? suggestion.value?.metricTarget ?? props.settings?.metricTarget ?? null
  : editedMetric.value)
function setGoal (value: BotGoalChoice) {
  if (!props.proposal || props.busy) return
  if (value.completionPolicy !== completionPolicy.value) {
    if (checkedPolicy.value?.completionPolicy) selected.value = selected.value.filter(id => id !== policyRequest.value?.id)
    editedPolicy.value = value.completionPolicy
  }
  editedMetric.value = value.metricTarget
}
const schedule = computed(() => describeBotSchedule(after.value.schedule, t, locale.value))
const automationMode = computed(() => edited.value?.automationMode ?? props.settings?.automationMode ?? 'scheduled')
const fixedSchedule = computed(() => edited.value?.fixedSchedule ?? suggestion.value?.fixedSchedule ?? props.settings?.fixedSchedule ?? false)
const timingChanged = computed(() => automationMode.value !== (props.settings?.automationMode ?? 'scheduled') ||
  (edited.value && JSON.stringify(edited.value.schedule) !== JSON.stringify(after.value.schedule)))
function setSchedule (value: BotScheduleChoice) {
  if (!props.proposal || props.busy) return
  if (value.automationMode === 'scheduled' && value.fixedSchedule &&
    (!fixedSchedule.value || automationMode.value !== 'scheduled')) runNow.value = false
  edited.value = value
}
function confirm () {
  if (props.busy || !scheduleValid.value || !goalValid.value) return
  const launch: BotLaunchOptions = {}
  if (props.proposal) {
    if (!checkedPolicy.value?.completionPolicy && completionPolicy.value !== (props.settings?.completionPolicy ?? 'continuous')) {
      launch.completionPolicy = completionPolicy.value
    }
    if (!sameBotMetricTarget(metricTarget.value, props.settings?.metricTarget)) launch.metricTarget = metricTarget.value
    if (after.value.schedule && automationMode.value === 'scheduled' && fixedSchedule.value !== !!props.settings?.fixedSchedule) {
      launch.fixedSchedule = fixedSchedule.value
    }
    if (edited.value && timingChanged.value) {
      launch.automationMode = automationMode.value
      // Hidden, incomplete date fields cannot invalidate an on-demand Bot.
      if (launch.automationMode === 'scheduled') launch.schedule = edited.value.schedule
    }
    if (runNow.value) launch.runNow = true
  }
  if (Object.keys(launch).length) emit('confirm', approved.value, launch)
  else emit('confirm', approved.value)
}
const confirmLabel = computed(() => {
  if (props.proposal && runNow.value) return t('chatUi.botDesk.createAndRun')
  if (approved.value.length) return t(props.proposal ? 'chatUi.botDesk.createWithSettings' : 'chatUi.botDesk.changeWithSettings', { count: approved.value.length })
  return t(props.proposal ? 'chatUi.confirmCreateGoal' : 'chatUi.applyChange')
})
const title = computed(() => props.proposal?.title || props.change.summary)
const objective = computed(() => props.proposal?.objective || after.value.objective)
const criteria = computed(() => {
  if (!props.proposal) return after.value.successCriteria
  const requested = checkedPolicy.value?.successCriteria
  return typeof requested === 'string' ? requested : props.settings?.successCriteria
})
const details = computed(() => [
  after.value.todayFocus,
  ...(after.value.nextTasks?.map(task => task.title) || []),
  ...(props.proposal && (timingChanged.value || automationMode.value === 'on_demand' || fixedSchedule.value) ? [] :
    after.value.upcomingSchedule?.map(slot => new Date(slot.at).toLocaleString(locale.value) + ' · ' + slot.title) || [])
].filter(Boolean))
</script>

<template>
  <section class="review-card" :class="{ creating: !!proposal }" :aria-label="t('chatUi.botDesk.review')">
    <div class="body">
      <div class="plan-title"><UiIcon name="clipboard" /><strong>{{ title }}</strong></div>
      <p v-if="objective && objective !== title">{{ objective }}</p>
      <p v-if="criteria">{{ t('chatUi.bot.criteria') }} · {{ criteria }}</p>
      <div class="meta">
        <span v-for="action in after.applicationActions" :key="action.appId + '/' + action.capabilityId"
          :title="action.appId + '/' + action.capabilityId">
          <UiIcon name="puzzle" />{{ applications.label(action) }}
        </span>
        <span v-if="!proposal && schedule"><UiIcon name="calendar" />{{ schedule }}</span>
        <span v-if="proposal"><UiIcon name="folder" />{{ t('chatUi.botDesk.ownWorkspace') }}</span>
        <span v-if="proposal && settings?.keepAppOpen">{{ t('chatUi.bot.runningInTray') }}</span>
      </div>
      <div v-if="proposal" :key="change.id" class="timing" :inert="busy">
        <BotGoalPicker :completion-policy="completionPolicy" :metric-target="metricTarget"
          @change="setGoal" @valid="goalValid = $event" />
        <BotSchedulePicker v-if="after.schedule" :schedule="edited?.schedule || after.schedule"
          :automation-mode="automationMode" :fixed-schedule="fixedSchedule"
          @change="setSchedule" @valid="scheduleValid = $event" />
      </div>
      <details v-if="details.length">
        <summary>{{ t('chatUi.botDesk.planDetails') }}</summary>
        <ol><li v-for="(step, i) in details" :key="i">{{ step }}</li></ol>
      </details>
      <small v-if="running">{{ t('chatUi.bot.interruptRun') }}</small>
      <template v-if="requests.length">
        <div class="hint">
          <span>{{ t('chatUi.botDesk.reviewSettings') }}</span>
          <UiButton v-if="requests.length > 1" variant="link" size="xs" type="button" :disabled="busy" @click="toggleAll">
            {{ t(allSelected ? 'chatUi.botDesk.unselectAll' : 'common.selectAll') }}
          </UiButton>
        </div>
        <label v-for="request in requests" :key="request.id" :class="{ chosen: selected.includes(request.id) }">
          <UiCheckbox as-child><input v-model="selected" type="checkbox" :value="request.id" :disabled="busy"></UiCheckbox>
          <span>{{ describeBotRequest(request, t) }}
            <small v-if="request.reason || request.summary">{{ request.reason || request.summary }}</small>
            <small v-if="proposal && request.kind === 'completion_policy' && request.payload.completionPolicy">
              {{ t('chatUi.botDesk.policyApproval') }}
            </small>
          </span>
        </label>
      </template>
    </div>
    <label v-if="proposal" class="launch" :class="{ chosen: runNow }">
      <UiCheckbox as-child><input v-model="runNow" type="checkbox" data-bot-run-on-create :disabled="busy"></UiCheckbox>
      <span>{{ t('chatUi.botDesk.runOnCreate') }}</span>
    </label>
    <div class="actions">
      <UiButton variant="ghost" size="sm" type="button" :disabled="busy" @click="emit('cancel')">
        {{ t(proposal ? 'chatUi.cancelCreation' : 'common.cancel') }}
      </UiButton>
      <UiButton variant="secondary" size="sm" type="button" :disabled="busy" @click="emit('adjust')">{{ t('chatUi.adjustInstead') }}</UiButton>
      <UiButton size="sm" type="button" data-bot-confirm :disabled="busy || !scheduleValid || !goalValid" @click="confirm">
        {{ confirmLabel }}
      </UiButton>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.review-card {
  @apply text-ui-body;
  border-radius: 15px; background: var(--app-panel-muted); border: 1px solid var(--app-border);
  min-width: 0; display: flex; flex-direction: column;
}
.body { padding: 14px 16px 8px; overflow-wrap: anywhere; }
.review-card.creating { max-height: max(210px, calc(var(--bot-content-height, 75vh) - 28px)); }
.creating .body { min-height: 0; overflow-y: auto; border-radius: 14px 14px 0 0; border-bottom: 1px solid var(--app-border); }
.plan-title, .meta, .meta span, .actions, label { display: flex; align-items: center; gap: 8px; }
.plan-title { color: var(--app-text-strong); font-size: 14px; }
.plan-title :deep(svg), summary { color: var(--app-accent-strong); }
p { margin: 6px 0; white-space: pre-wrap; }
.meta { gap: 6px 16px; flex-wrap: wrap; }
.meta span { gap: 5px; }
.timing { margin-top: 10px; }
label.launch { flex: none; margin: 4px 8px 0; align-items: center; }
label.launch.chosen { color: var(--app-accent-strong); }
.meta, .hint, small, details { @apply text-ui-caption; color: var(--app-text-muted); }
details { margin-top: 6px; }
summary { cursor: pointer; }
ol { padding-left: 18px; list-style-type: decimal; }
.hint { margin: 8px 0 4px; display: flex; gap: 6px; align-items: center; justify-content: space-between; }
label { padding: 8px; gap: 10px; align-items: flex-start; cursor: pointer; border-radius: 8px; }
label:hover { background: var(--app-chat-canvas); }
label.chosen { background: var(--app-accent-soft); }
small { display: block; margin-top: 2px; }
.actions {
  flex: none; padding: 8px 12px; flex-wrap: wrap; border-top: 1px solid var(--app-border); justify-content: flex-end;
}
.creating .actions { border-top: none; padding-top: 4px; }
.actions > :first-child { margin-right: auto; color: var(--app-text-muted); }
@container work (max-width: 440px) {
  .actions { gap: 4px; padding: 6px; }
  .actions button { padding-inline: 6px; font-size: 12px; }
}
</style>

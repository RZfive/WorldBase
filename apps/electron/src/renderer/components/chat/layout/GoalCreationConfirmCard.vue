<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import { describeBotRequest, describeBotSchedule } from '../panel/bot-request'
import type { BotCapabilityRequest } from '../../../../shared/bot-capability-request-types'
import type { LongTermGoalChangeSet, LongTermGoalMessageResult } from '../../../../shared/long-term-goal-types'

const props = defineProps<{
  busy?: boolean
  running?: boolean
  settings?: Partial<LongTermGoalDefinition>
  change: LongTermGoalChangeSet
  proposal?: NonNullable<LongTermGoalMessageResult['proposal']>
  requests?: BotCapabilityRequest[]
}>()
const emit = defineEmits<{
  confirm: [approvedRequestIds: string[]]
  cancel: []
  adjust: []
}>()
const { t, locale } = useI18n()
const selected = ref<string[]>([])
const requests = computed(() => (props.requests || []).filter(request =>
  request.status === 'pending' && request.source === 'conversation' &&
  request.goalId === props.change.goalId && request.sourceTurnId === props.change.sourceTurnId))
watch(() => props.change.id, () => { selected.value = [] })
const approved = computed(() => requests.value.filter(item => selected.value.includes(item.id)).map(item => item.id))
const allSelected = computed(() => requests.value.length > 0 && approved.value.length === requests.value.length)
function toggleAll () {
  selected.value = allSelected.value ? [] : requests.value.map(item => item.id)
}
const after = computed(() => props.change.after)
const schedule = computed(() => describeBotSchedule(after.value.schedule, t, locale.value))
const title = computed(() => props.proposal?.title || props.change.summary)
const objective = computed(() => props.proposal?.objective || after.value.objective)
const criteria = computed(() => props.proposal ? props.settings?.successCriteria : after.value.successCriteria)
const details = computed(() => [
  after.value.todayFocus,
  ...(after.value.nextTasks?.map(task => task.title) || []),
  ...(after.value.upcomingSchedule?.map(slot => new Date(slot.at).toLocaleString(locale.value) + ' · ' + slot.title) || [])
].filter(Boolean))
</script>

<template>
  <section class="review-card" :aria-label="t('chatUi.botDesk.review')">
    <div class="body">
      <div class="plan-title"><UiIcon name="clipboard" /><strong>{{ title }}</strong></div>
      <p v-if="objective && objective !== title">{{ objective }}</p>
      <p v-if="criteria">{{ t('chatUi.bot.criteria') }} · {{ criteria }}</p>
      <div class="meta">
        <span v-if="schedule"><UiIcon name="calendar" />{{ schedule }}</span>
        <span v-if="proposal"><UiIcon name="folder" />{{ t('chatUi.botDesk.ownWorkspace') }}</span>
        <span v-if="proposal && settings?.keepAppOpen">{{ t('chatUi.bot.runningInTray') }}</span>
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
          </span>
        </label>
      </template>
    </div>
    <div class="actions">
      <UiButton variant="ghost" size="sm" type="button" :disabled="busy" @click="emit('cancel')">
        {{ t(proposal ? 'chatUi.cancelCreation' : 'common.cancel') }}
      </UiButton>
      <UiButton variant="secondary" size="sm" type="button" :disabled="busy" @click="emit('adjust')">{{ t('chatUi.adjustInstead') }}</UiButton>
      <UiButton size="sm" type="button" data-bot-confirm :disabled="busy" @click="emit('confirm', approved)">
        {{ approved.length
          ? t(proposal ? 'chatUi.botDesk.createWithSettings' : 'chatUi.botDesk.changeWithSettings', { count: approved.length })
          : t(proposal ? 'chatUi.confirmCreateGoal' : 'chatUi.applyChange') }}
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
.plan-title, .meta, .meta span, .actions, label { display: flex; align-items: center; gap: 8px; }
.plan-title { color: var(--app-text-strong); font-size: 14px; }
.plan-title :deep(svg), summary { color: var(--app-accent-strong); }
p { margin: 6px 0; white-space: pre-wrap; }
.meta { gap: 6px 16px; flex-wrap: wrap; }
.meta span { gap: 5px; }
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
  padding: 8px 12px; flex-wrap: wrap; border-top: 1px solid var(--app-border); justify-content: flex-end;
}
.actions > :first-child { margin-right: auto; color: var(--app-text-muted); }
@container work (max-width: 440px) {
  .actions { gap: 4px; padding: 6px; }
  .actions button { padding-inline: 6px; font-size: 12px; }
}
</style>

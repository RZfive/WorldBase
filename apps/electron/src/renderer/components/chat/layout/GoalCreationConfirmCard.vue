<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LongTermGoalMessageResult } from '../../../../shared/long-term-goal-types'

const props = defineProps<{
  busy?: boolean
  settings?: Partial<LongTermGoalDefinition>
  proposal: NonNullable<LongTermGoalMessageResult['proposal']>
}>()

const emit = defineEmits<{
  (e: 'confirm'): void
  (e: 'cancel'): void
  (e: 'adjust'): void
}>()

const { t } = useI18n()

function scheduleLabel (schedule?: unknown): string {
  if (!schedule || typeof schedule !== 'object') return ''
  const s = schedule as { kind?: string; timeOfDay?: string; weekdays?: number[]; everyMinutes?: number; runAt?: string; dates?: string[] }
  if (s.kind === 'daily') return t('chatUi.longTermGoalScheduleDaily', { time: s.timeOfDay || '' })
  if (s.kind === 'weekly') return t('chatUi.longTermGoalScheduleWeekly', { weekdays: (s.weekdays || []).join(', '), time: s.timeOfDay || '' })
  if (s.kind === 'interval') return t('chatUi.longTermGoalScheduleInterval', { minutes: s.everyMinutes ?? '' })
  if (s.kind === 'once') return t('chatUi.longTermGoalScheduleOnce', { time: s.runAt || '' })
  if (s.kind === 'dates') return t('chatUi.longTermGoalScheduleDates', { count: (s.dates || []).length })
  return ''
}

const scheduleText = computed(() => scheduleLabel(props.proposal.after?.schedule))
const title = computed(() => props.proposal.title || '')
const objective = computed(() => props.proposal.objective || '')
</script>

<template>
  <section class="ask-shell goal-create-confirm-shell">
    <div class="ask-float goal-create-confirm-float">
      <div class="ask-detail">
        <div class="ask-detail-head">
          <span class="ask-strip-status">{{ $t('chatUi.createGoalConfirmBadge') }}</span>
          <span>{{ $t('chatUi.createGoalConfirmTitle') }}</span>
        </div>

        <div class="ask-scroll">
          <div class="ask-question">
            <div class="goal-confirm-summary">
              <p v-if="title" class="goal-confirm-title">{{ title }}</p>
              <p v-if="objective" class="goal-confirm-objective">{{ objective }}</p>
              <p v-if="settings?.successCriteria || proposal.after.successCriteria" class="goal-confirm-objective">{{ t('chatUi.bot.criteria') }} · {{ settings?.successCriteria || proposal.after.successCriteria }}</p>
              <p v-if="scheduleText" class="goal-confirm-schedule">{{ scheduleText }}</p>
              <p v-if="settings?.keepAppOpen" class="goal-confirm-schedule">{{ t('chatUi.bot.runningInTray') }}</p>
            </div>
          </div>
        </div>

        <div class="ask-actions">
          <UiButton variant="secondary" size="sm" class="ask-cancel-btn" type="button" :disabled="busy" @click="emit('cancel')">{{ $t('chatUi.cancelCreation') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="ask-ghost-btn" type="button" :disabled="busy" @click="emit('adjust')">{{ $t('chatUi.adjustInstead') }}</UiButton>
          <UiButton variant="default" size="sm" class="ask-submit-btn" type="button" :disabled="busy" @click="emit('confirm')">{{ $t('chatUi.confirmCreateGoal') }}</UiButton>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.goal-create-confirm-float {
  position: static;
  transform: none;
  width: 100%;
  max-width: none;
  padding: 0 18px 12px;
  box-sizing: border-box;
  pointer-events: auto;
}

.goal-create-confirm-float .ask-detail {
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, #f59e0b 32%, var(--app-border-strong));
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-panel) 96%, transparent);
  box-shadow: none;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

.ask-detail-head { display: flex; gap: 10px; @apply text-ui-caption text-muted-foreground; }
.ask-scroll { max-height: 23vh; overflow: auto; overflow-wrap: anywhere; }
.goal-create-confirm-float .ask-actions {
  flex-wrap: wrap;
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

.goal-confirm-summary {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 0 12px;
}

.goal-confirm-title {
  margin: 0;
  @apply font-bold text-(--app-text-strong);
}

.goal-confirm-objective {
  margin: 0;
  @apply text-foreground;
  white-space: pre-wrap;
}

.goal-confirm-schedule {
  margin: 0;
  @apply text-muted-foreground text-ui-caption;
}

.ask-ghost-btn {
  @apply cursor-pointer;
}
</style>

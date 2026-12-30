<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { sameBotMetricTarget } from '../../../../shared/bot-metric'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import BotSchedulePicker, { type BotScheduleChoice } from './BotSchedulePicker.vue'
import BotGoalPicker, { type BotGoalChoice } from './BotGoalPicker.vue'
import BotTriggersSection from './BotTriggersSection.vue'

const props = defineProps<{
  goal: LongTermGoalDefinition
  busy: boolean
  save: (goal: LongTermGoalDefinition, patch: Partial<LongTermGoalDefinition>) => Promise<void>
}>()
const { t, locale } = useI18n()
const label = (key: string) => t('chatUi.botAutomation.' + key)
const edited = shallowRef<BotScheduleChoice>()
const goalEdit = shallowRef<BotGoalChoice>()
const objective = ref<string>()
const criteria = ref<string>()
const objectiveEmpty = computed(() => objective.value !== undefined && !objective.value.trim())
const goalValid = ref(true)
const notification = ref<LongTermGoalDefinition['notificationPolicy']>()
const valid = ref(true)
const saving = ref(false)
const saved = ref(false)
const error = ref('')
const choice = computed<BotScheduleChoice>(() => edited.value || {
  schedule: props.goal.schedule, automationMode: props.goal.automationMode || 'scheduled', fixedSchedule: !!props.goal.fixedSchedule
})
const patch = computed(() => {
  const update: Partial<LongTermGoalDefinition> = {}
  if (objective.value !== undefined && objective.value.trim() !== props.goal.objective) update.objective = objective.value.trim()
  if (criteria.value !== undefined && criteria.value.trim() !== (props.goal.successCriteria || '')) update.successCriteria = criteria.value.trim()
  if (goalEdit.value) {
    const { completionPolicy, metricTarget } = goalEdit.value
    if (completionPolicy !== (props.goal.completionPolicy || 'continuous')) update.completionPolicy = completionPolicy
    if (!sameBotMetricTarget(metricTarget, props.goal.metricTarget)) update.metricTarget = metricTarget
  }
  if (choice.value.fixedSchedule !== !!props.goal.fixedSchedule) update.fixedSchedule = choice.value.fixedSchedule
  if (choice.value.automationMode !== (props.goal.automationMode || 'scheduled')) update.automationMode = choice.value.automationMode
  if (choice.value.automationMode === 'scheduled' && edited.value &&
    (update.automationMode || JSON.stringify(edited.value.schedule) !== JSON.stringify(props.goal.schedule))) {
    update.schedule = edited.value.schedule
  }
  if (notification.value && notification.value !== (props.goal.notificationPolicy || 'minimal')) update.notificationPolicy = notification.value
  return update
})
const dirty = computed(() => !!Object.keys(patch.value).length)
const status = computed(() => {
  if (props.busy) return label('editing')
  if (props.goal.status !== 'active') return label('inactive')
  if (props.goal.automationMode === 'on_demand') return label('on_demand')
  const next = props.goal.nextRunAt
  return next ? t('chatUi.botAutomation.nextAt', { time: new Date(next).toLocaleString(locale.value, { dateStyle: 'medium', timeStyle: 'short' }) })
    : label('unscheduled')
})
function reset () {
  edited.value = undefined
  goalEdit.value = undefined
  objective.value = undefined
  criteria.value = undefined
  notification.value = undefined
  saved.value = false
  error.value = ''
}
watch([edited, notification, goalEdit, objective, criteria], () => { saved.value = false; error.value = '' }, { flush: 'sync' })
async function save () {
  if (objectiveEmpty.value || !valid.value || !goalValid.value || saving.value || props.busy || !dirty.value) return
  saving.value = true
  error.value = ''
  try {
    await props.save(props.goal, patch.value)
    reset()
    saved.value = true
  } catch (cause) {
    error.value = t('common.saveFailed', { message: cause instanceof Error ? cause.message : String(cause) })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="automation">
    <section>
      <div class="heading">
        <h2><UiIcon name="calendar" />{{ label('startTitle') }}</h2>
        <span role="status">{{ status }}</span>
      </div>
      <fieldset :disabled="busy || saving" :inert="busy || saving">
        <details class="objective">
          <summary>
            <UiIcon name="target" />
            <span>{{ objective || goal.objective }}</span>
            <UiIcon name="pencil" />
          </summary>
          <label>{{ t('chatUi.bot.objective') }}
            <UiTextarea :model-value="objective ?? goal.objective" @update:model-value="objective = String($event)" />
          </label>
          <small v-if="objectiveEmpty" role="alert">{{ label('objectiveRequired') }}</small>
          <label>{{ t('chatUi.bot.criteria') }}
            <UiTextarea :model-value="criteria ?? goal.successCriteria ?? ''" :placeholder="t('chatUi.bot.criteriaHint')"
              @update:model-value="criteria = String($event)" />
          </label>
        </details>
        <BotGoalPicker :completion-policy="goalEdit?.completionPolicy || goal.completionPolicy"
          :metric-target="goalEdit ? goalEdit.metricTarget : goal.metricTarget" @change="goalEdit = $event" @valid="goalValid = $event" />
        <BotSchedulePicker v-if="choice.schedule" :schedule="choice.schedule" :automation-mode="choice.automationMode" :fixed-schedule="choice.fixedSchedule"
          @change="edited = $event" @valid="valid = $event" />
        <label class="notify">
          {{ label('notify') }}
          <UiNativeSelect as-child>
            <select :value="notification || goal.notificationPolicy || 'minimal'" @change="notification = ($event.target as HTMLSelectElement).value === 'normal' ? 'normal' : 'minimal'">
              <option value="minimal">{{ label('important') }}</option>
              <option value="normal">{{ label('every') }}</option>
            </select>
          </UiNativeSelect>
        </label>
      </fieldset>
      <div class="actions">
        <p v-if="error" role="alert">{{ error }}</p>
        <span v-else-if="saved" role="status"><UiIcon name="check" />{{ label('saved') }}</span>
        <UiButton v-if="dirty || !valid || !goalValid" variant="ghost" size="sm" type="button" :disabled="saving" @click="reset">{{ t('common.cancel') }}</UiButton>
        <UiButton type="button" size="sm" data-bot-save-schedule :disabled="!dirty || saving || busy || !valid || !goalValid || objectiveEmpty" @click="save">
          {{ saving ? t('common.saving') : label('save') }}
        </UiButton>
      </div>
    </section>
    <section>
      <h2><UiIcon name="list-tree" />{{ label('events') }}</h2>
      <BotTriggersSection :goal-id="goal.id" />
    </section>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.automation { padding: 4px 0 32px; font-size: 13px; }
section { padding: 20px 0; }
section + section { border-top: 1px solid var(--app-border); }
fieldset { @apply min-w-0 p-0 border-none; }
.objective { margin-top: 12px; }
summary { @apply flex items-center cursor-pointer; gap: 8px; padding: 8px 10px; border-radius: var(--ui-radius-control); background: var(--app-panel-subtle); }
summary span { flex: 1; min-width: 0; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 13px; color: var(--app-text); }
summary svg { color: var(--app-accent-strong); }
.objective label { display: grid; gap: 4px; margin-top: 10px; }
.heading, h2, .notify, .actions, span { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.heading { justify-content: space-between; }
h2 { font-size: 15px; color: var(--app-text-strong); font-weight: 600; }
h2 svg, .actions span { color: var(--app-accent-strong); }
span { font-size: 12px; color: var(--app-text-muted); }
section > h2 { margin-bottom: 8px; }
.notify { font-weight: 550; gap: 12px; }
.notify :deep([data-native-select-trigger]) { width: auto; max-width: 100%; height: 32px; font-size: 13px; font-weight: 400; }
.actions { justify-content: flex-end; margin-top: 14px; }
.actions span, [role="alert"] { margin-right: auto; }
[role="alert"] { color: var(--app-danger); overflow-wrap: anywhere; }
</style>

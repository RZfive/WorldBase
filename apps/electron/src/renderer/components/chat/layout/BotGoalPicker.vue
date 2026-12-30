<script setup lang="ts">
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BotMetricTarget } from '../../../../shared/long-term-goal-types'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'

export interface BotGoalChoice {
  completionPolicy: 'continuous' | 'until_verified'
  metricTarget: BotMetricTarget | null
}
const props = defineProps<Partial<BotGoalChoice>>()
const emit = defineEmits<{ change: [choice: BotGoalChoice]; valid: [valid: boolean] }>()
const { t } = useI18n()
const label = (key: string) => t('chatUi.botAutomation.' + key)
const policy = computed(() => props.completionPolicy || 'continuous')
const valid = computed(() => !props.metricTarget || (!!props.metricTarget.name.trim() && Number.isFinite(props.metricTarget.target)))
watch(valid, value => emit('valid', value), { immediate: true })

function changePolicy (completionPolicy: BotGoalChoice['completionPolicy']) {
  emit('change', { completionPolicy, metricTarget: props.metricTarget || null })
}
function setTarget (patch: Partial<BotMetricTarget> | null) {
  const metricTarget: BotMetricTarget | null = patch ? {
    name: '', direction: 'at_least', target: Number.NaN, ...props.metricTarget, ...patch
  } : null
  emit('change', { completionPolicy: policy.value, metricTarget })
}
</script>

<template>
  <div class="goal-picker">
    <div class="choices">
      <strong>{{ label('policy') }}</strong>
      <UiButton v-for="key in (['continuous','until_verified'] as const)" :key="key" size="sm" variant="ghost"
        type="button" :data-bot-policy="key" :aria-pressed="policy === key" @click="changePolicy(key)">
        {{ t('chatUi.bot.' + key) }}
      </UiButton>
      <UiButton v-if="!metricTarget" variant="link" size="xs" type="button" data-bot-add-metric @click="setTarget({})">
        <UiIcon name="plus" />{{ label('track') }}
      </UiButton>
    </div>
    <small>{{ t('chatUi.bot.' + policy + 'Hint') }}</small>
    <template v-if="metricTarget">
      <div class="inputs">
        <UiInput as-child><input class="name" data-bot-metric-name type="text" maxlength="60" :aria-label="label('metricName')"
          :placeholder="label('metricName')" :value="metricTarget.name" @input="setTarget({ name: ($event.target as HTMLInputElement).value })"></UiInput>
        <UiNativeSelect as-child>
          <select :aria-label="label('direction')" :value="metricTarget.direction"
            @change="setTarget({ direction: ($event.target as HTMLSelectElement).value === 'at_most' ? 'at_most' : 'at_least' })">
            <option value="at_least">{{ label('at_least') }}</option>
            <option value="at_most">{{ label('at_most') }}</option>
          </select>
        </UiNativeSelect>
        <UiInput as-child><input type="number" step="any" data-bot-metric-value :aria-label="label('value')" :placeholder="label('value')"
          :value="Number.isFinite(metricTarget.target) ? metricTarget.target : ''"
          @input="setTarget({ target: ($event.target as HTMLInputElement).valueAsNumber })"></UiInput>
        <UiInput as-child><input type="text" maxlength="16" class="unit" :aria-label="label('unit')" :placeholder="label('unit')"
          :value="metricTarget.unit || ''" @input="setTarget({ unit: ($event.target as HTMLInputElement).value })"></UiInput>
        <UiButton variant="ghost" type="button" size="icon-sm" :aria-label="label('removeMetric')" :title="label('removeMetric')" @click="setTarget(null)">
          <UiIcon name="x" />
        </UiButton>
      </div>
      <small v-if="!valid" role="alert">{{ label('invalidMetric') }}</small>
      <small v-else>{{ label('metricHint') }}</small>
    </template>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.goal-picker { @apply grid; gap: 6px; margin: 12px 0; font-size: 13px; container: goal-picker / inline-size; }
.choices, .inputs { @apply flex flex-wrap items-center; gap: 6px; }
.choices strong { margin-right: 6px; font-weight: 550; }
.choices button[aria-pressed] { padding: 4px 9px; font-size: 13px; border: 1px solid var(--app-border); }
.choices button[aria-pressed="true"] { color: var(--app-accent-strong); background: var(--app-accent-soft); border-color: transparent; }
.inputs input, .inputs :deep([data-native-select-trigger]) { height: 32px; font-size: 13px; width: auto; max-width: 100%; background-color: var(--app-chat-canvas); border: 1px solid var(--app-border); }
.inputs input:focus-visible { border-color: var(--app-accent-strong); }
.inputs .name { flex: 1 1 130px; min-width: 120px; }
.inputs [type="number"] { width: 100px; }
.inputs .unit { width: 78px; }
@container goal-picker (max-width: 465px) {
  .inputs .name { flex-basis: 100%; }
  .inputs [type="number"] { min-width: 72px; flex: 1; }
  .inputs .unit { width: 66px; }
}
small { font-size: 12px; line-height: 1.6; color: var(--app-text-muted); }
small[role="alert"] { color: var(--app-danger); }
</style>

<script setup lang="ts">
import { MinusIcon as LucideMinusIcon, PlusIcon as LucidePlusIcon } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const MinusIcon = superellipseIcon(LucideMinusIcon)
const PlusIcon = superellipseIcon(LucidePlusIcon)
import ButtonGroup from '../button-group/ButtonGroup.vue'
import Button from '../button/Button.vue'
import UiInput from '../input/Input.vue'
const props = withDefaults(defineProps<{
  modelValue: number
  min?: number
  max?: number
  disabled?: boolean
  editable?: boolean
  label: string
  decreaseLabel: string
  increaseLabel: string
}>(), { min:1, max:99 })
const emit = defineEmits<{ 'update:modelValue':[value:number] }>()
function commit(event: Event) {
  const field = event.target as HTMLInputElement
  const value = field.valueAsNumber
  const next = Number.isInteger(value) ? Math.max(props.min, Math.min(props.max, value)) : props.modelValue
  field.value = String(next)
  if (!props.disabled && next !== props.modelValue) emit('update:modelValue', next)
}
function step(delta: number) {
  if(props.disabled) return
  emit('update:modelValue',Math.max(props.min,Math.min(props.max,props.modelValue+delta)))
}
</script>
<template>
  <ButtonGroup class="ui-number-stepper" size="sm" data-stepper :data-disabled="disabled || undefined" :aria-label="label">
    <Button variant="ghost" size="icon-sm" :disabled="disabled || modelValue <= min" :aria-label="decreaseLabel" :title="decreaseLabel" type="button" @click="step(-1)"><MinusIcon class="size-3.5" /></Button>
    <UiInput v-if="editable" as-child>
      <input type="number" inputmode="numeric" class="stepper-field" :min="min" :max="max" step="1"
        :aria-label="label" :disabled="disabled" :value="modelValue" @focus="($event.target as HTMLInputElement).select()"
        @change="commit" @keydown.enter.prevent.stop="($event.target as HTMLInputElement).blur()">
    </UiInput>
    <output v-else data-slot="button-group-value" class="ui-stepper-value" aria-live="polite" aria-atomic="true">{{ modelValue }}</output>
    <Button variant="ghost" size="icon-sm" :disabled="disabled || modelValue >= max" :aria-label="increaseLabel" :title="increaseLabel" type="button" @click="step(1)"><PlusIcon class="size-3.5" /></Button>
  </ButtonGroup>
</template>
<style>
/* One quiet control, with equal button targets and a stable number column. */
.ui-number-stepper.ui-button-group[data-stepper] {
  display:inline-flex;
  align-items:center;
  gap:2px;
  width:92px;
  height:32px;
  padding:3px;
  border:0;
  border-radius: var(--ui-radius-control);
  background:var(--ui-field);
  box-shadow:none;
}
.ui-number-stepper.ui-button-group[data-stepper] > button[data-slot='button'] {
  flex:0 0 26px;
  width:26px;
  min-width:26px;
  height:26px;
  padding:0;
  border-radius: var(--ui-radius-sm);
  background:transparent;
  color:var(--ui-muted);
}
.ui-number-stepper.ui-button-group[data-stepper] > button[data-slot='button'] svg {width:14px;height:14px;stroke-width:1.8;}
.ui-number-stepper.ui-button-group[data-stepper] > button[data-slot='button']:hover:not(:disabled) {background:var(--ui-field-hover);color:var(--ui-ink);}
.ui-number-stepper.ui-button-group[data-stepper] > .ui-stepper-value[data-slot='button-group-value'] {
  display:grid;
  place-items:center;
  flex:0 0 30px;
  width:30px;
  min-width:30px;
  height:26px;
  padding:0;
  background:transparent;
  color:var(--ui-ink);
  font-family:var(--font-ui);
  font-size:13px;
  font-style:normal;
  font-weight:600;
  line-height:20px;
  font-variant-numeric:tabular-nums;
}
.ui-number-stepper.ui-button-group[data-stepper]:has(.stepper-field) {width:104px;}
.ui-number-stepper.ui-button-group[data-stepper] input.stepper-field {
  appearance:textfield; flex:1; width:42px; min-width:0; height:26px; border-radius:var(--ui-radius-sm);
  padding:1px 2px; background:var(--ui-surface); text-align:center; font-variant-numeric:tabular-nums; font-weight:600;
}
.ui-number-stepper .stepper-field::-webkit-inner-spin-button,
.ui-number-stepper .stepper-field::-webkit-outer-spin-button {appearance:none;margin:0;}
.ui-number-stepper[data-disabled='true'] > .ui-stepper-value {opacity:.4;}
</style>

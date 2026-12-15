<script lang="ts">
// Use the API level names in every locale, including gateway-specific levels.
export function effortLabel (level: string): string {
  return level === 'xhigh' ? 'XHigh' : level.charAt(0).toUpperCase() + level.slice(1)
}
</script>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Flame, Infinity as InfinityIcon, RotateCcw, Zap } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { REASONING_EFFORT_ORDER } from '../../../../shared/reasoning-effort'
import type { ReasoningChoice, ReasoningStrength } from '../panel/types'

const props = defineProps<{
  strength: ReasoningStrength
  levels?: string[]
  persistentAvailable: boolean
  persistent: boolean
  group: boolean
  temperature: number
  defaultTemperature: number
  canReset: boolean
}>()
const emit = defineEmits<{
  (e: 'update:strength', value: ReasoningChoice): void
  (e: 'update:temperature', value: number | null): void
}>()
const { t } = useI18n()
const id = useId()

// Both sliders preview locally during a drag. Only commit the final value to chat history.
const previewIndex = ref<number | null>(null)
const previewTemperature = ref<number | null>(null)
const hoveredIndex = ref<number | null>(null)
const fixedLevels = computed(() => {
  const fixed = props.levels?.filter(level => level !== 'persistent')
  return fixed?.length ? fixed : REASONING_EFFORT_ORDER
})
const lastIndex = computed(() => fixedLevels.value.length - 1)
const index = computed(() => previewIndex.value ?? Math.max(0, fixedLevels.value.indexOf(props.strength)))
const fixedLabel = computed(() => effortLabel(fixedLevels.value[index.value]))
const hintLabel = computed(() => effortLabel(fixedLevels.value[previewIndex.value ?? hoveredIndex.value ?? index.value]))
const effortHint = computed(() => props.group
  ? t('chatUi.groupReasoningTitle', { value: fixedLabel.value })
  : t('chatUi.reasoningStrength') + ' · ' + fixedLabel.value)
const persistentHint = computed(() => props.persistent
  ? t('chatUi.restoreFixedReasoning', { level: fixedLabel.value })
  : t('chatUi.persistentTemperatureHint'))

function previewTick (event: PointerEvent) {
  const input = event.currentTarget as HTMLInputElement
  const track = input.getBoundingClientRect()
  const thumb = parseFloat(getComputedStyle(input).getPropertyValue('--thumb'))
  const fraction = (event.clientX - track.left - thumb / 2) / Math.max(1, track.width - thumb)
  hoveredIndex.value = Math.round(Math.max(0, Math.min(1, fraction)) * lastIndex.value)
}

function selectFixed (event: Event) {
  const value = fixedLevels.value[(event.currentTarget as HTMLInputElement).valueAsNumber]
  previewIndex.value = null
  if (value && !props.group && (props.persistent || value !== props.strength)) {
    emit('update:strength', value as ReasoningStrength)
  }
}

const temperatureValue = computed(() => previewTemperature.value ?? props.temperature)
const formatTemperature = (value: number) => value.toFixed(2).replace(/0$/, '')
const temperatureLabel = computed(() => formatTemperature(temperatureValue.value))
const temperatureMood = computed(() => {
  const value = temperatureValue.value
  if (value < 0.5) return t('chatUi.temperatureFocused')
  if (value < 0.9) return t('chatUi.temperatureBalanced')
  if (value < 1.3) return t('chatUi.temperatureCreative')
  if (value < 1.7) return t('chatUi.temperatureExpressive')
  return t('chatUi.temperatureAdventurous')
})
const resetTitle = computed(() => t('chatUi.resetTemperature', { value: props.defaultTemperature }))
function setTemperature (event: Event) {
  const input = event.currentTarget as HTMLInputElement
  previewTemperature.value = null
  const value = Number.isFinite(input.valueAsNumber)
    ? Math.min(2, Math.max(0, Math.round(input.valueAsNumber * 100) / 100))
    : props.temperature
  if (input.type === 'number') input.value = formatTemperature(value)
  if (value !== props.temperature) emit('update:temperature', value)
}
function cancelNumberEdit (event: KeyboardEvent) {
  const input = event.currentTarget as HTMLInputElement
  input.value = temperatureLabel.value
  input.blur()
}
watch(() => props.levels, () => { previewIndex.value = hoveredIndex.value = null })
watch(() => props.persistent, () => { previewTemperature.value = null })
</script>

<template>
  <div class="provider-model-tuning">
    <div class="provider-model-strength" :class="{ 'is-group': group, 'is-persistent': persistent && previewIndex == null }">
      <label :for="id + '-strength'" :title="effortHint" class="effort-value">
        <Zap class="size-3.5" aria-hidden="true" /><span>{{ fixedLabel }}</span>
      </label>
      <div class="slider" :style="{ '--fraction': lastIndex ? index / lastIndex : 0.5 }">
        <div class="slider-track" aria-hidden="true">
          <div class="effort-ticks"><i v-for="(_, n) in fixedLevels" :key="n" :class="{ filled: n < index }" /></div>
        </div>
        <UiInput as-child><input
          :id="id + '-strength'"
          type="range"
          min="0" :max="lastIndex" step="1" :value="index"
          :aria-label="t('chatUi.reasoningStrength')" :aria-valuetext="fixedLabel"
          :disabled="group || lastIndex === 0" :title="group ? effortHint : undefined"
          @input="previewIndex = ($event.target as HTMLInputElement).valueAsNumber"
          @change="selectFixed"
          @click="persistent && selectFixed($event)"
          @pointermove="previewTick"
          @pointerleave="hoveredIndex = null"
          @pointercancel="previewIndex = null"
          @keydown="hoveredIndex = null"
        /></UiInput>
        <span v-if="!group" class="tuning-tip" aria-hidden="true">{{ t('chatUi.reasoningStrength') }} · {{ hintLabel }}</span>
      </div>
      <UiButton
        v-if="persistentAvailable"
        class="persistent-toggle" type="button" variant="ghost" size="icon-xs"
        :title="persistentHint" :aria-label="t('settings.provider.persistentReasoning')"
        :aria-description="persistentHint" :aria-pressed="persistent"
        @click="emit('update:strength', persistent ? strength : 'persistent')"
      ><InfinityIcon class="size-4" /></UiButton>
    </div>

    <div v-if="persistent" class="persistent-hint" :title="t('chatUi.persistentTemperatureHint')">
      <Flame class="size-4" aria-hidden="true" />{{ t('chatUi.temperatureInactive') }}
    </div>
    <div v-else class="provider-model-temperature" :class="{ hot: temperatureValue >= 1.3 }" :style="{ '--fraction': temperatureValue / 2 }">
      <label class="temperature-value" :title="t('chatUi.temperatureHint')">
        <span class="heat" aria-hidden="true"><Flame class="size-4" /></span>
        <UiInput as-child><input
          type="number" min="0" max="2" step="0.01" inputmode="decimal"
          :aria-label="t('chatUi.modelTemperature')" :aria-description="t('chatUi.temperatureHint')" :value="temperatureLabel"
          @focus="($event.target as HTMLInputElement).select()"
          @change="setTemperature"
          @keydown.enter.stop.prevent="($event.target as HTMLInputElement).blur()"
          @keydown.esc.stop.prevent="cancelNumberEdit"
        /></UiInput>
      </label>
      <div class="slider">
        <div class="slider-track" aria-hidden="true"></div>
        <UiInput as-child><input
          type="range"
          min="0" max="2" step="0.1" :value="temperatureValue"
          :aria-label="t('chatUi.modelTemperature')" :aria-valuetext="temperatureLabel + ' · ' + temperatureMood"
          @input="previewTemperature = ($event.target as HTMLInputElement).valueAsNumber"
          @change="setTemperature"
          @pointercancel="previewTemperature = null"
        /></UiInput>
        <span class="tuning-tip" aria-hidden="true">{{ t('chatUi.modelTemperature') }} · {{ temperatureMood }}</span>
      </div>
      <UiButton
        type="button" variant="ghost" size="icon-xs" class="temperature-reset"
        :title="resetTitle" :aria-label="resetTitle" :disabled="!canReset"
        @click="emit('update:temperature', null)"
      ><RotateCcw class="size-3.5" /></UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.provider-model-tuning {
  display: grid;
  flex: none;
  grid-template-columns: minmax(0, 1.18fr) minmax(0, 1fr);
  align-items: center;
  column-gap: 12px;
  padding: 7px 7px 7px 12px;
  border-bottom: 1px solid var(--ui-stroke);
  @apply text-ui-caption;
}

.provider-model-strength, .provider-model-temperature, .persistent-hint {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 30px;
}
.provider-model-temperature, .persistent-hint {
  padding-left: 11px;
}
.provider-model-temperature::before, .persistent-hint::before {
  content: '';
  position: absolute;
  left: 0;
  height: 20px;
  width: 1px;
  background: color-mix(in srgb, var(--ui-muted) 24%, transparent);
}
.effort-value, .temperature-value {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  font-weight: 600;
  height: 100%;
}
.effort-value { color: var(--ui-accent-ink); width: 69px; }
.effort-value span { flex: 1; text-align: center; @apply truncate; }
.temperature-value {
  gap: 1px;
  cursor: text;
}
.temperature-value input {
  width: 30px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  background: transparent;
  text-align: center;
  font: inherit;
  font-variant-numeric: tabular-nums;
}
.temperature-value input:is(:hover, :focus) { background: var(--inset); }
.temperature-value input::-webkit-inner-spin-button { appearance: none; }
.persistent-toggle, .temperature-reset {
  border-radius: 50%;
  corner-shape: round;
  width: 26px;
  height: 26px;
}
.persistent-toggle {
  background: var(--inset);
  box-shadow: inset 0 0 0 1px var(--ui-stroke);
}
.persistent-toggle:is(:hover, :focus-visible), .temperature-reset:hover {
  background: var(--ui-field-hover);
  color: var(--ui-ink);
}
.persistent-toggle[aria-pressed='true'] {
  background: var(--ui-ink);
  color: var(--ui-floating);
}
.is-group, .is-persistent .effort-value, .is-persistent .slider:not(:hover,:focus-within) { opacity: .55; }
.persistent-hint { color: var(--ui-muted); white-space: nowrap; justify-content: center; }

/* The selectable area is taller than the rail. Align its dots to the native thumb's travel. */
.slider {
  --thumb: 16px;
  --position: calc(var(--thumb) / 2 + (100% - var(--thumb)) * var(--fraction));
  --accent: color-mix(in srgb, var(--ui-primary) 50%, #529fff);
  display: grid;
  flex: 1 1 0;
  min-width: 0;
  align-items: center;
}
.slider-track, .slider input { grid-area: 1 / 1; width: 100%; min-width: 0; }
.slider-track {
  position: relative;
  height: 14px;
  overflow: hidden;
  border-radius: 999px;
  corner-shape: round;
  background: linear-gradient(to right, var(--accent) var(--position), color-mix(in srgb, var(--ui-muted) 20%, transparent) var(--position));
}
.effort-ticks {
  display: flex;
  align-items: center;
  justify-content: space-between;
  position: absolute;
  inset: 0 calc(var(--thumb) / 2 - 1.75px);
}
.effort-ticks i { width: 3.5px; height: 3.5px; border-radius: 50%; background: var(--ui-check-border); }
.effort-ticks i:only-child { margin: auto; }
.effort-ticks .filled { background: rgb(255 255 255 / .55); }
.slider input {
  position: relative;
  appearance: none;
  cursor: pointer;
  height: 30px;
  margin: 0;
  padding: 0;
  background: transparent;
  border: 0;
}
.slider input:disabled { cursor: default; }
.slider input::-webkit-slider-thumb {
  appearance: none;
  width: var(--thumb);
  height: var(--thumb);
  background: white;
  border-radius: 50%;
  corner-shape: round;
  box-shadow: 0 1px 4px rgb(20 31 60 / .28), 0 0 0 1px rgb(20 31 60 / .10);
  transition: transform 130ms ease, box-shadow 130ms ease;
}
.slider input:enabled:is(:hover, :focus-visible, :active)::-webkit-slider-thumb {
  transform: scale(1.12);
  box-shadow: 0 1px 4px rgb(20 31 60 / .20), 0 0 0 3px color-mix(in srgb, var(--accent) 30%, transparent);
}
.slider input:focus-visible { outline: 1px solid var(--ui-focus); outline-offset: 1px; border-radius: 8px; }

.provider-model-temperature {
  --cool: #409cef;
  --warm: #ffab48;
  --hot: #ff5946;
  --mild: #a48ded;
  /* Interpolate the flame at the same stops as the rail, from cool to hot. */
  --blue: color-mix(in srgb, var(--cool), var(--mild) clamp(0%, (var(--fraction) - .14) / .28 * 100%, 100%));
  --tone: color-mix(in srgb, var(--blue), var(--warm) clamp(0%, (var(--fraction) - .42) / .24 * 100%, 100%));
  --heat: color-mix(in srgb, var(--tone), var(--hot) clamp(0%, (var(--fraction) - .66) / .34 * 100%, 100%));
}
.provider-model-temperature .slider { --accent: var(--heat); }
.provider-model-temperature .slider-track {
  height: 8px;
  background: linear-gradient(to right, var(--cool) 14%, var(--mild) 42%, var(--warm) 66%, var(--hot));
}
.provider-model-temperature .slider-track::after {
  content: '';
  position: absolute;
  inset: 0 0 0 var(--position);
  background: color-mix(in srgb, var(--ui-floating) 59%, transparent);
}
.heat {
  position: relative;
  display: inline-flex;
  align-items: center;
  color: var(--heat);
  transform: scale(calc(.94 + var(--fraction) * .23));
  transition: color 140ms ease, transform 180ms ease;
}
.heat svg {
  fill: color-mix(in srgb, currentColor calc(10% + var(--fraction) * 85%), transparent);
  transform-origin: 50% 90%;
  transition: fill 140ms ease;
}
@media (prefers-reduced-motion: no-preference) {
  .provider-model-temperature:has(input:is(:hover, :focus-visible, :active)) .heat svg {
    animation: flicker calc(1.15s - .62s * var(--fraction)) ease-in-out infinite;
    filter: drop-shadow(0 0 3px color-mix(in srgb, currentColor 42%, transparent));
  }
  .hot:has(input:is(:hover, :focus-visible, :active)) .heat::after {
    content: '';
    position: absolute;
    top: 4px;
    right: 1px;
    width: 2px;
    height: 2px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: -9px 2px 0 var(--warm);
    animation: sparks .85s ease-out infinite;
  }
}
@keyframes sparks {
  from { opacity: 0; transform: translateY(1px); }
  30% { opacity: .9; }
  to { opacity: 0; transform: translate(2px, -7px) scale(.55); }
}
@keyframes flicker {
  0%, 100% { transform: rotate(-4deg) scaleY(.94); }
  40% { transform: rotate(5deg) scale(.96, 1.13); }
  70% { transform: rotate(-1deg) scale(1.06, 1); }
}
.tuning-tip {
  position: absolute;
  z-index: 1;
  top: calc(100% + 4px);
  right: 0;
  padding: 4px 9px;
  white-space: nowrap;
  color: var(--ui-ink);
  background: var(--ui-canvas);
  box-shadow: inset 0 0 0 1px var(--ui-stroke), var(--ui-shadow-floating);
  border-radius: 8px;
  opacity: 0;
  transform: translateY(-3px);
  transition: opacity 120ms ease, transform 120ms ease;
  pointer-events: none;
}
.slider:has(input:is(:hover, :active, :focus-visible)) .tuning-tip {
  opacity: 1;
  transform: translateY(0);
}
@container model-panel (width < 360px) {
  .provider-model-tuning { column-gap: 8px; padding-inline: 9px 5px; }
  .provider-model-temperature, .persistent-hint { padding-left: 6px; }
  .provider-model-strength, .provider-model-temperature { gap: 4px; }
  .effort-value { width: 51px; }
  .effort-value svg { display: none; }
}
@container model-panel (width < 310px) {
  .persistent-hint svg { display: none; }
  .temperature-value { gap: 0; }
  .persistent-toggle, .temperature-reset { width: 22px; height: 22px; }
}
@media (prefers-reduced-motion: reduce) {
  .provider-model-tuning *, .slider input::-webkit-slider-thumb { transition: none; }
}
</style>

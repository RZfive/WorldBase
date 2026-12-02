<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

interface ModelPricingEntry {
  model: string
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
}

interface CostSettings {
  modelPricing: ModelPricingEntry[]
  budgetLimit: number | null
}

const FEEDBACK_DURATION_MS = 1800
const { t } = useI18n()
const loading = ref(true)
const saving = ref(false)
const feedback = ref('')

const pricingEntries = ref<ModelPricingEntry[]>([])
const budgetLimit = ref<string>('')
const newModel = ref('')
const newInput = ref('')
const newOutput = ref('')
const newCacheRead = ref('')

async function loadSettings () {
  loading.value = true
  try {
    const api = window.electronAPI as Record<string, (...args: unknown[]) => Promise<unknown>> | undefined
    if (api?.getCostSettings) {
      const settings = await api.getCostSettings() as CostSettings
      pricingEntries.value = settings.modelPricing || []
      budgetLimit.value = settings.budgetLimit != null ? String(settings.budgetLimit) : ''
    }
  } catch { /* ignore */ } finally {
    loading.value = false
  }
}

async function saveSettings () {
  if (saving.value) return
  saving.value = true
  feedback.value = ''
  try {
    const api = window.electronAPI as Record<string, (...args: unknown[]) => Promise<unknown>> | undefined
    if (api?.saveCostSettings) {
      const settings: CostSettings = {
        modelPricing: pricingEntries.value,
        budgetLimit: budgetLimit.value.trim() ? parseFloat(budgetLimit.value) : null
      }
      await api.saveCostSettings(settings)
      feedback.value = t('settings.cost.saved')
    }
  } catch (err) {
    feedback.value = t('common.saveFailed', { message: (err as Error).message })
  } finally {
    saving.value = false
    window.setTimeout(() => { feedback.value = '' }, FEEDBACK_DURATION_MS)
  }
}

function addPricingEntry () {
  const model = newModel.value.trim()
  if (!model) return
  const input = parseFloat(newInput.value) || 0
  const output = parseFloat(newOutput.value) || 0
  const cacheRead = parseFloat(newCacheRead.value) || 0

  // Update existing or add new
  const existingIndex = pricingEntries.value.findIndex(e => e.model === model)
  if (existingIndex >= 0) {
    pricingEntries.value[existingIndex] = { model, inputPerMillion: input, outputPerMillion: output, cacheReadPerMillion: cacheRead }
  } else {
    pricingEntries.value.push({ model, inputPerMillion: input, outputPerMillion: output, cacheReadPerMillion: cacheRead })
  }

  newModel.value = ''
  newInput.value = ''
  newOutput.value = ''
  newCacheRead.value = ''
  void saveSettings()
}

function removePricingEntry (index: number) {
  pricingEntries.value.splice(index, 1)
  void saveSettings()
}

function updateEntry (index: number, field: keyof ModelPricingEntry, value: string) {
  const entry = pricingEntries.value[index]
  if (!entry) return
  if (field === 'model') {
    entry.model = value
  } else {
    ;(entry as Record<string, unknown>)[field] = parseFloat(value) || 0
  }
}

function onBudgetChange () {
  void saveSettings()
}

onMounted(async () => {
  await loadSettings()
})
</script>

<template>
  <div class="cost-root">
    <div class="cost-header">
      <h3 class="cost-title">{{ $t('settings.cost.title') }}</h3>
      <p class="cost-desc">{{ $t('settings.cost.description') }}</p>
      <span v-if="feedback" class="cost-feedback">{{ feedback }}</span>
    </div>

    <div class="cost-separator" />

    <div class="cost-section">
      <h4 class="cost-section-title">{{ $t('settings.cost.budgetTitle') }}</h4>
      <p class="cost-section-hint">{{ $t('settings.cost.budgetHint') }}</p>
      <div class="budget-row">
        <span class="budget-label">$</span>
        <UiInput as-child><input
          v-model="budgetLimit"
          type="number"
          step="0.01"
          min="0"
          :placeholder="$t('settings.cost.budgetPlaceholder')"
          class="cost-input budget-input"
          :disabled="loading"
          @change="onBudgetChange"
        ></UiInput>
      </div>
    </div>

    <div class="cost-separator" />

    <div class="cost-section">
      <h4 class="cost-section-title">{{ $t('settings.cost.pricingTitle') }}</h4>
      <p class="cost-section-hint">{{ $t('settings.cost.pricingHint') }}</p>

      <div v-if="!loading && pricingEntries.length > 0" class="pricing-table">
        <div class="pricing-header">
          <span class="col-model">{{ $t('settings.cost.columnModel') }}</span>
          <span class="col-price">{{ $t('settings.cost.columnInput') }}</span>
          <span class="col-price">{{ $t('settings.cost.columnOutput') }}</span>
          <span class="col-price">{{ $t('settings.cost.columnCacheRead') }}</span>
          <span class="col-action"></span>
        </div>
        <div v-for="(entry, index) in pricingEntries" :key="entry.model" class="pricing-row">
          <UiInput as-child><input
            :value="entry.model"
            class="cost-input col-model"
            @change="updateEntry(index, 'model', ($event.target as HTMLInputElement).value); saveSettings()"
          ></UiInput>
          <UiInput as-child><input
            :value="entry.inputPerMillion"
            type="number"
            step="0.01"
            min="0"
            class="cost-input col-price"
            @change="updateEntry(index, 'inputPerMillion', ($event.target as HTMLInputElement).value); saveSettings()"
          ></UiInput>
          <UiInput as-child><input
            :value="entry.outputPerMillion"
            type="number"
            step="0.01"
            min="0"
            class="cost-input col-price"
            @change="updateEntry(index, 'outputPerMillion', ($event.target as HTMLInputElement).value); saveSettings()"
          ></UiInput>
          <UiInput as-child><input
            :value="entry.cacheReadPerMillion"
            type="number"
            step="0.01"
            min="0"
            class="cost-input col-price"
            @change="updateEntry(index, 'cacheReadPerMillion', ($event.target as HTMLInputElement).value); saveSettings()"
          ></UiInput>
          <UiButton variant="ghost" size="icon-sm" class="remove-btn" @click="removePricingEntry(index)" :title="$t('settings.cost.deleteTitle')">✕</UiButton>
        </div>
      </div>

      <div v-if="!loading && pricingEntries.length === 0" class="pricing-empty">
        {{ $t('settings.cost.emptyPricing') }}
      </div>

      <div class="pricing-add">
        <UiInput as-child><input v-model="newModel" :placeholder="$t('settings.cost.modelPlaceholder')" class="cost-input col-model"></UiInput>
        <UiInput as-child><input v-model="newInput" type="number" step="0.01" min="0" :placeholder="$t('settings.cost.inputPlaceholder')" class="cost-input col-price"></UiInput>
        <UiInput as-child><input v-model="newOutput" type="number" step="0.01" min="0" :placeholder="$t('settings.cost.outputPlaceholder')" class="cost-input col-price"></UiInput>
        <UiInput as-child><input v-model="newCacheRead" type="number" step="0.01" min="0" :placeholder="$t('settings.cost.cachePlaceholder')" class="cost-input col-price"></UiInput>
        <UiButton variant="secondary" size="sm" class="add-btn" @click="addPricingEntry" :disabled="!newModel.trim()">{{ $t('settings.cost.add') }}</UiButton>
      </div>
    </div>

    <div class="cost-separator" />

    <div class="cost-note">
      <span class="cost-note-title">{{ $t('settings.cost.noteTitle') }}</span>
      <p>{{ $t('settings.cost.noteText') }}</p>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.cost-root {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 20px 28px;
  overflow-y: auto;
  @apply text-foreground;
}

.cost-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cost-title {
  margin: 0;
  @apply text-ui-dialog text-(--app-text-strong);
}

.cost-desc {
  margin: 0;
  @apply text-ui-caption text-muted-foreground;
}

.cost-feedback {
  @apply text-ui-caption text-ui-accent;
  margin-top: 2px;
}

.cost-separator {
  height: 1px;
  @apply [background:var(--app-border)];
  margin: 16px 0;
}

.cost-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cost-section-title {
  margin: 0;
  @apply text-ui-body font-semibold text-foreground;
}

.cost-section-hint {
  margin: 0;
  @apply text-ui-caption text-(--app-text-faint);
  line-height: 1.5;
}

.budget-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.budget-label {
  @apply text-ui-caption text-muted-foreground font-medium;
}

.budget-input {
  max-width: 120px;
}

.pricing-table {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
}

.pricing-header {
  display: flex;
  gap: 8px;
  padding: 4px 8px;
  @apply text-ui-caption text-(--app-text-faint) font-medium;
}

.pricing-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.pricing-add {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 8px;
}

.pricing-empty {
  @apply text-ui-caption text-(--app-text-faint);
  padding: 12px 0;
}

.col-model {
  flex: 2;
  min-width: 0;
}

.col-price {
  flex: 1;
  min-width: 0;
  max-width: 90px;
}

.col-action {
  width: 32px;
  flex-shrink: 0;
}

.remove-btn {
  width: 28px;
  @apply cursor-pointer;
  display: flex;
  transition: all 0.12s;
}

.remove-btn:hover {
  @apply text-[#ef4444];
}

.add-btn {
  @apply cursor-pointer whitespace-nowrap;
  transition: opacity 0.12s;
}

.add-btn:hover {
  opacity: 0.85;
}

.add-btn:disabled {
  opacity: 0.4;
  @apply cursor-not-allowed;
}

.cost-note {
  @apply text-ui-caption text-muted-foreground;
  line-height: 1.5;
}

.cost-note-title {
  @apply font-semibold text-(--app-text-soft);
  margin-bottom: 4px;
  display: block;
}

.cost-note p {
  margin: 0;
}
</style>

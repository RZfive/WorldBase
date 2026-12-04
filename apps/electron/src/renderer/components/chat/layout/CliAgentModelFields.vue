<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiInput from '../../ui/input/Input.vue'
import Select from '../../ui/select/Select.vue'
import SelectContent from '../../ui/select/SelectContent.vue'
import SelectItem from '../../ui/select/SelectItem.vue'
import SelectTrigger from '../../ui/select/SelectTrigger.vue'
import SelectValue from '../../ui/select/SelectValue.vue'
import { LOCAL_CLI_REASONING_EFFORTS, type LocalAgentKind, type LocalCliModelCatalog } from '../../../../shared/local-agent-types'

const props = defineProps<{
  agentId: string
  kind: LocalAgentKind
  groupId?: string
  workspaceRoot?: string
  disabled?: boolean
  keepDefault?: boolean
}>()

const modelId = defineModel<string>('modelId', { required: true })
const reasoningEffort = defineModel<string>('reasoningEffort', { required: true })
const loadingModel = ref(false)
const modelCatalog = ref<LocalCliModelCatalog | null>(null)
const customModel = ref(false)
const modelChoice = computed(() => customModel.value ? 'custom' : modelId.value ? `model:${modelId.value}` : 'default')
const models = computed(() => {
  const choices = modelCatalog.value?.models ?? []
  if (!customModel.value && modelId.value && !choices.some(model => model.id === modelId.value)) {
    return [{ id: modelId.value, label: modelId.value }, ...choices]
  }
  return choices
})
let editedModel = false
let detectedModel = ''

watch(() => [props.agentId, props.groupId, props.workspaceRoot] as const, async ([agentId, groupId], _previous, onCleanup) => {
  let current = true
  onCleanup(() => { current = false; loadingModel.value = false })
  loadingModel.value = true
  modelCatalog.value = null
  try {
    const result = await window.electronAPI?.getLocalCliModels?.(agentId, groupId)
    if (!current) return
    modelCatalog.value = result ?? null
    if (!props.keepDefault && !editedModel && (!modelId.value || modelId.value === detectedModel)) {
      detectedModel = result?.defaultModelId || ''
      modelId.value = detectedModel
    }
  } catch {
    if (current && !editedModel && modelId.value === detectedModel) modelId.value = ''
  } finally {
    if (current) loadingModel.value = false
  }
}, { immediate: true })

function selectModel (choice: unknown): void {
  if (typeof choice !== 'string') return
  editedModel = true
  customModel.value = choice === 'custom'
  if (!customModel.value) modelId.value = choice === 'default' ? '' : choice.slice('model:'.length)
}
</script>

<template>
  <div class="cli-model-fields">
    <div class="cli-model-field">
      <span>{{ $t('localGroupSettings.cliModel') }}</span>
      <Select :model-value="modelChoice" :disabled="disabled" @update:model-value="selectModel">
        <SelectTrigger class="cli-model-trigger w-full min-w-0" :aria-label="$t('localGroupSettings.cliModel')" :aria-busy="loadingModel">
          <SelectValue>{{ loadingModel && modelChoice === 'default' ? $t('common.loading') : customModel ? $t('localGroupSettings.cliCustomModel') : models.find(model => model.id === modelId)?.label || modelCatalog?.models.find(model => model.id === modelCatalog?.defaultModelId)?.label || $t('localGroupSettings.cliDefault') }}</SelectValue>
        </SelectTrigger>
        <SelectContent class="z-[12001] cli-model-menu">
          <SelectItem value="default">{{ $t('localGroupSettings.cliDefault') }}</SelectItem>
          <SelectItem v-for="model in models" :key="model.id" :value="`model:${model.id}`" :text-value="model.label">
            <span class="cli-model-option" :title="model.id">
              <span>{{ model.label }}</span>
              <small v-if="model.id === modelCatalog?.defaultModelId">{{ $t('localGroupSettings.cliDefaultBadge') }}</small>
            </span>
          </SelectItem>
          <SelectItem value="custom">{{ $t('localGroupSettings.cliCustomModel') }}</SelectItem>
        </SelectContent>
      </Select>
    </div>
    <label class="cli-model-field">
      <span>{{ $t('chatUi.reasoningStrength') }}</span>
      <UiInput v-if="kind === 'opencode'" v-model="reasoningEffort" :disabled="disabled" maxlength="64" spellcheck="false" autocomplete="off"
        :placeholder="$t('localGroupSettings.openCodeEffortPlaceholder')" />
      <Select v-else :model-value="reasoningEffort || 'default'" :disabled="disabled"
        @update:model-value="reasoningEffort = $event === 'default' ? '' : String($event ?? '')">
        <SelectTrigger class="w-full" :aria-label="$t('chatUi.reasoningStrength')"><SelectValue /></SelectTrigger>
        <SelectContent class="z-[12001]">
          <SelectItem value="default">{{ $t('localGroupSettings.cliDefault') }}</SelectItem>
          <SelectItem v-for="level in LOCAL_CLI_REASONING_EFFORTS[kind]" :key="level" :value="level">{{ level }}</SelectItem>
        </SelectContent>
      </Select>
    </label>
  </div>
  <label v-if="customModel" class="cli-model-field">
    <span>{{ $t('localGroupSettings.cliCustomModel') }}</span>
    <UiInput v-model="modelId" class="cli-model-custom-input" :disabled="disabled" maxlength="200" spellcheck="false" autocomplete="off"
      :placeholder="$t(kind === 'opencode' ? 'localGroupSettings.openCodeModelPlaceholder' : 'localGroupSettings.cliModel')" />
  </label>
  <p v-if="kind === 'opencode'" class="cli-model-hint">{{ $t('localGroupSettings.openCodeModelHint') }}</p>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.cli-model-fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
}
.cli-model-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 5px;
  @apply text-ui-caption font-medium;
}
.cli-model-menu {
  max-width: min(420px, calc(100vw - 32px));
}
.cli-model-option {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.cli-model-option span {
  overflow: hidden;
  @apply truncate;
}
.cli-model-option small {
  flex-shrink: 0;
  @apply text-ui-caption text-muted-foreground;
}
.cli-model-hint {
  @apply text-ui-caption text-muted-foreground;
}
</style>

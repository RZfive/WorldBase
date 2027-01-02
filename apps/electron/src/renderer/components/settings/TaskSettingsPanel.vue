<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiSwitch from '../ui/switch/Switch.vue'
import UiButton from '../ui/button/Button.vue'
import { DEFAULT_AI_EXECUTION_PREFERENCES } from '../../../shared/ai-execution-preferences.js'
import { MAX_SUBAGENT_PARALLELISM, SUBAGENT_MODES, normalizeSubagentOptions, type SubagentOptions } from '../../../shared/subagents.js'
import NumberStepper from '../ui/number-stepper/NumberStepper.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import { ChevronDown } from '@lucide/vue'
import DesktopNotificationSettings from './DesktopNotificationSettings.vue'
import {
  loadAIExecutionPreferences,
  persistAIExecutionPreferences,
} from '../../utils/ai-execution-preferences'

const { t } = useI18n()
const feedback = ref('')
const FEEDBACK_DISPLAY_DURATION_MS = 2200
const executionPreferences = ref<AIExecutionPreferences>(DEFAULT_AI_EXECUTION_PREFERENCES);
const subagents = computed(() => executionPreferences.value.subagents);
const showParallelLimit = ref(false);
const savingExecution = ref(false);

let stopWatching: (() => void) | undefined
async function loadPreferences() {
  executionPreferences.value = await loadAIExecutionPreferences()
}
onMounted(() => {
  stopWatching = window.electronAPI?.onAppPreferencesChanged?.(loadPreferences)
  void loadPreferences()
})
onUnmounted(() => stopWatching?.())

function setFeedback(message: string) {
  feedback.value = message;
  window.setTimeout(() => {
    if (feedback.value === message) {
      feedback.value = "";
    }
  }, FEEDBACK_DISPLAY_DURATION_MS);
}

async function saveExecutionPreferences(patch: Partial<AIExecutionPreferences>) {
  if (savingExecution.value) return;

  const previous = executionPreferences.value;
  executionPreferences.value = { ...previous, ...patch };

  savingExecution.value = true;
  feedback.value = "";

  try {
    await persistAIExecutionPreferences(executionPreferences.value);
    setFeedback(t("common.saved"));
  } catch (err) {
    executionPreferences.value = previous;
    setFeedback(t("common.saveFailed", { message: (err as Error).message }));
  } finally {
    savingExecution.value = false;
  }
}

function saveSubagents(patch: Partial<SubagentOptions>) {
  const next = normalizeSubagentOptions({ ...subagents.value, ...patch });
  if (next.mode === subagents.value.mode && next.maxParallel === subagents.value.maxParallel &&
    next.sharedMaxParallel === subagents.value.sharedMaxParallel) return;
  return saveExecutionPreferences({ subagents: next });
}

function saveTaskNotificationPreference(notifyOnTaskComplete: boolean) {
  return saveExecutionPreferences({ notifyOnTaskComplete });
}

function toggleTaskNotificationPreference() {
  void saveTaskNotificationPreference(
    !executionPreferences.value.notifyOnTaskComplete,
  );
}

</script>

<template>
  <div class="task-settings">
    <h2 class="gs-header ui-window-drag">{{ $t('settings.general.execution.title') }}</h2>
    <p v-if="feedback" class="gs-feedback" role="status">{{ feedback }}</p>
    <p class="gs-detail-desc">{{ $t("settings.general.execution.description") }}</p>
    <section class="gs-control-card gs-subagents">
      <div class="gs-control-copy">
        <span class="gs-control-title">{{ $t('settings.general.execution.subagents') }}</span>
        <p class="gs-control-hint">{{ $t('settings.general.execution.hints.' + subagents.mode) }}</p>
        <UiButton v-if="subagents.mode !== 'off'" variant="ghost" size="xs" type="button"
          class="gs-limit-disclosure" :aria-expanded="showParallelLimit" @click="showParallelLimit = !showParallelLimit">
          {{ $t('settings.general.execution.limitCount', { count: subagents.maxParallel }) }}
          <span v-if="subagents.sharedMaxParallel">· {{ $t('team.sharedBrief', { n: subagents.sharedMaxParallel }) }}</span>
          <ChevronDown aria-hidden="true" />
        </UiButton>
      </div>
      <UiNativeSelect as-child>
        <select class="gs-subagent-mode" :aria-label="$t('settings.general.execution.subagents')"
          :disabled="savingExecution" :value="subagents.mode"
          @change="saveSubagents({ mode: ($event.target as HTMLSelectElement).value as SubagentOptions['mode'] })">
          <option v-for="mode in SUBAGENT_MODES" :key="mode" :value="mode">
            {{ $t('settings.general.execution.modes.' + mode) }}
          </option>
        </select>
      </UiNativeSelect>
      <div v-if="showParallelLimit && subagents.mode !== 'off'" class="gs-subagent-limit">
        <div class="gs-control-copy">
          <span class="gs-control-title">{{ $t('settings.general.execution.limit') }}</span>
          <p class="gs-control-hint">{{ $t('settings.general.execution.limitHint') }}</p>
        </div>
        <NumberStepper editable :model-value="subagents.maxParallel" :max="MAX_SUBAGENT_PARALLELISM"
          :disabled="savingExecution" :label="$t('settings.general.execution.limit')"
          :decrease-label="$t('settings.general.execution.decrease')" :increase-label="$t('settings.general.execution.increase')"
          @update:model-value="saveSubagents({ maxParallel: $event })" />
      </div>
      <div v-if="showParallelLimit && subagents.mode !== 'off'" class="gs-subagent-limit gs-shared-limit">
        <div class="gs-control-copy">
          <span class="gs-control-title">{{ $t('team.sharedLimit') }}</span>
          <p class="gs-control-hint">{{ $t('team.sharedHint') }}</p>
        </div>
        <div class="flex shrink-0 items-center gap-3">
          <NumberStepper v-if="subagents.sharedMaxParallel" editable :model-value="subagents.sharedMaxParallel"
            :max="MAX_SUBAGENT_PARALLELISM" :disabled="savingExecution" :label="$t('team.sharedLimit')"
            :decrease-label="$t('settings.general.execution.decrease')" :increase-label="$t('settings.general.execution.increase')"
            @update:model-value="saveSubagents({ sharedMaxParallel: $event })" />
          <UiSwitch :model-value="!!subagents.sharedMaxParallel" :disabled="savingExecution"
            :aria-label="$t('team.sharedLimit')" @update:model-value="saveSubagents({ sharedMaxParallel: $event ? subagents.maxParallel : undefined })" />
        </div>
      </div>
    </section>
    <section class="gs-control-card">
      <div class="gs-control-copy">
        <span class="gs-control-title">{{
          $t("settings.general.execution.notifyTitle")
        }}</span>
        <p class="gs-control-hint">
          {{ $t("settings.general.execution.notifyHint") }}
        </p>
      </div>
      <UiSwitch
        :disabled="savingExecution"
        :model-value="executionPreferences.notifyOnTaskComplete"
        :aria-label="
          executionPreferences.notifyOnTaskComplete
            ? $t('settings.general.execution.notifyOff')
            : $t('settings.general.execution.notifyOn')
        "
        @update:model-value="toggleTaskNotificationPreference"
      />
    </section>

    <DesktopNotificationSettings />
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.task-settings {
  container: general / inline-size;
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  overflow: auto;
  gap: 14px;
  padding: 20px clamp(14px, 3vw, 24px);
}
.task-settings > * { flex-shrink: 0; }
.gs-header { @apply text-ui-title font-semibold; }
.gs-feedback {
  @apply text-ui-caption bg-ui-surface text-ui-ink;
  position: fixed;
  inset: auto 24px 24px auto;
  z-index: 1;
  max-width: calc(100% - 48px);
  padding: 10px 14px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  overflow-wrap: anywhere;
}
.gs-detail-desc, .gs-control-hint { @apply text-ui-caption text-ui-muted; overflow-wrap: anywhere; }
.gs-control-title { @apply text-ui-body font-semibold; }
.gs-control-card {
  display: flex;
  padding: 16px;
  background: var(--ui-surface);
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-panel);
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.gs-control-card.gs-subagents {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  row-gap: 12px;
}
.gs-limit-disclosure {
  color: var(--ui-accent-ink);
  justify-self: start;
  align-self: flex-start;
  padding: 2px 6px;
  height: auto;
  margin-left: -6px;
}
.gs-limit-disclosure:has(span) { flex-wrap:wrap; justify-content:flex-start; white-space:normal; }
.gs-limit-disclosure[aria-expanded=true] svg { transform: rotate(180deg); }
.gs-subagent-limit {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--ui-stroke);
}
@container general (max-width: 460px) {
  .gs-control-card.gs-subagents { grid-template-columns: minmax(0, 1fr); }
  .gs-subagent-limit { flex-wrap: wrap; }
}

.gs-control-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
</style>

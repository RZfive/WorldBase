<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import UiIconText from '../../ui/icon/UiIconText.vue'
import type { ToolRun } from '../types'
import { toolRunStatus } from '../tool-labels'
import { commandFailure, toolFacts, toolProgress } from '../tool-presentation'
import ToolTraceMeta from './ToolTraceMeta.vue'
import CommandDetails from './CommandDetails.vue'

const props = defineProps<{ run: ToolRun; repeat?: number }>()
defineSlots<{ progress?: (props: { text: string; index: number }) => unknown }>()
const { t } = useI18n()
const facts = computed(() => toolFacts(props.run, t))
const history = computed(() => (props.run.progress ?? []).map((step, index) => ({
  ...toolProgress(step, t, props.run.name), index
})))
const failure = computed(() => {
  if (toolRunStatus(props.run) !== 'failed') return
  // A failed verification may have only ordinary progress or an approval.
  // In that case the outcome lives in the result, not the last progress row.
  const last = history.value.at(-1)
  if (last && /error|failed|失败|错误|出错/i.test(last.stage)) return last
})
const commandError = computed(() => !failure.value && toolRunStatus(props.run) === 'failed'
  ? commandFailure(props.run, t)
  : '')
const steps = computed(() => failure.value ? history.value.slice(0, -1) : history.value)
</script>

<template>
  <div class="tool-run-details">
    <div v-if="failure" class="tool-failure">
      <strong><UiIconText :text="failure.stage" /></strong>
      <div v-if="failure.detail" class="tool-output">
        <slot name="progress" :text="failure.detail" :index="failure.index">{{ failure.detail }}</slot>
      </div>
    </div>
    <div v-else-if="commandError" class="tool-failure">{{ commandError }}</div>
    <div v-if="repeat">{{ t('chatUi.toolTrace.attempts', { count: repeat }) }}</div>
    <CommandDetails v-if="run.command" :command="run.command" />
    <dl v-else-if="facts.target || facts.input.length || facts.output.length" class="tool-facts">
      <template v-if="facts.target">
        <dt>{{ t('chatUi.toolTrace.target') }}</dt>
        <dd class="tool-target">{{ facts.target }}</dd>
      </template>
      <template v-if="facts.input.length">
        <dt>{{ t('chatUi.toolTrace.input') }}</dt>
        <dd>{{ facts.input.join(' · ') }}</dd>
      </template>
      <template v-if="facts.output.length">
        <dt>{{ t('chatUi.toolTrace.output') }}</dt>
        <dd class="tool-result">
          {{ facts.output.join(' · ') }}
          <span v-if="run.stats?.kind === 'lines' && run.stats.nextStartLine">
            · {{ t('chatUi.toolTrace.nextLine', { count: run.stats.nextStartLine }) }}
          </span>
        </dd>
      </template>
    </dl>
    <div v-else-if="!history.length && run.status !== 'running'">{{ t('chatUi.toolTrace.noDetails') }}</div>
    <ol v-if="steps.length" class="tool-history" :aria-label="t('chatUi.toolTrace.history')">
      <li v-for="step in steps" :key="step.index" class="tool-step">
        <UiIconText :text="step.stage" />
        <div v-if="step.detail" class="tool-output">
          <slot name="progress" :text="step.detail" :index="step.index">{{ step.detail }}</slot>
        </div>
      </li>
    </ol>
    <ToolTraceMeta :run="run" />
  </div>
</template>

<style scoped>
.tool-run-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  max-height: min(48vh, 360px);
  overflow: auto;
  scrollbar-width: thin;
  gap: 9px;
  user-select: text;
  font-size: var(--text-ui-caption);
  color: var(--app-text-muted);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.tool-facts {
  display: grid;
  grid-template-columns: fit-content(30%) minmax(0, 1fr);
  gap: 4px 14px;
  margin: 0;
}
.tool-facts dd { margin: 0; color: var(--app-text-strong); }
.tool-history { list-style: none; padding: 0; margin: 0; }
.tool-step { position: relative; padding-left: 14px; color: var(--app-text-soft); }
.tool-step + .tool-step { margin-top: 6px; }
.tool-step::before {
  content: '';
  position: absolute;
  top: .55em;
  left: 1px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--app-border-strong);
}
.tool-output { color: var(--app-text-muted); white-space: pre-wrap; }
.tool-failure { color: var(--app-danger); }
.tool-failure .tool-output { color: var(--app-text-strong); }
</style>

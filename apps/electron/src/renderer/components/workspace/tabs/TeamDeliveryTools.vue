<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpRight, Bot, Columns2, FileText } from '@lucide/vue'
import type { SubagentTask } from '../../../../shared/subagents.js'
import { assignmentKey, executorName, teamStatusLabel } from '../../../../shared/team.js'
import UiButton from '../../ui/button/Button.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import TeamChoice from './TeamChoice.vue'
import { botBlueprint, comparisonPair, delivered } from '../team-deliveries'

const props = defineProps<{
  label: string
  attempts: SubagentTask[]
  filtered: SubagentTask[]
  name: (id?: string) => string
  openDraft?: (text: string) => Promise<boolean | 'demo'>
}>()
const emit = defineEmits<{ inspect: [id: string] }>()
const { t } = useI18n()
const mode = ref<'compare' | 'bot' | ''>('')
const draft = ref('')
const opening = ref(false)
const feedback = ref('')
const choices = computed(() => props.filtered.filter(delivered))
const selected = ref<string[]>([])
const pair = computed(() => {
  const byId = new Map(choices.value.map(task => [task.taskId, task]))
  return selected.value.flatMap(id => byId.get(id) ?? [])
})
const versions = computed(() => pair.value.length === 2 && assignmentKey(pair.value[0]) === assignmentKey(pair.value[1]))
function label (task: SubagentTask) {
  return [props.name(task.taskId), task.assignment && t('team.version', { n: task.assignment.attempt }), task.description].filter(Boolean).join(' · ')
}
const options = computed(() => choices.value.map(task => ({ label: label(task), value: task.taskId })))
function choose (i: number, value: unknown) {
  if (typeof value === 'string' && !selected.value.includes(value)) selected.value[i] = value
}
function toggle (which: 'compare' | 'bot') {
  if (opening.value) return
  mode.value = mode.value === which ? '' : which
  if (mode.value === 'compare' && pair.value.length !== 2) selected.value = comparisonPair(choices.value)
  if (mode.value === 'bot' && !draft.value) draft.value = botBlueprint(props.label, props.attempts, t)
  feedback.value = ''
}
watch(pair, tasks => { if (tasks.length !== 2 && mode.value === 'compare') mode.value = '' })
async function open () {
  if (opening.value || !props.openDraft || !draft.value.trim()) return
  opening.value = true
  feedback.value = ''
  try {
    const result = await props.openDraft(draft.value.trim()).catch(() => false)
    if (result !== true) feedback.value = t(result === 'demo' ? 'team.botDemo' : 'team.botDraftFailed')
  } finally { opening.value = false }
}
</script>

<template>
  <section v-if="choices.length >= 2 || openDraft" class="delivery-tools">
    <div class="flex flex-wrap gap-1">
      <UiButton v-if="choices.length >= 2" type="button" size="xs" variant="outline" class="compare-open"
        :aria-expanded="mode === 'compare'" :aria-pressed="mode === 'compare'" @click="toggle('compare')">
        <Columns2 />{{ t('team.compareTitle') }}
      </UiButton>
      <UiButton v-if="openDraft" type="button" size="xs" variant="outline" class="bot-open"
        :aria-expanded="mode === 'bot'" :aria-pressed="mode === 'bot'" @click="toggle('bot')">
        <Bot />{{ t('team.convertBot') }}
      </UiButton>
    </div>
    <template v-if="mode === 'compare' && pair.length === 2">
      <p class="helper"><b>{{ t(versions ? 'team.versionPair' : 'team.compareTitle') }}</b> · {{ t('team.compareHint') }}</p>
      <div class="compare-grid">
        <article v-for="(item, i) in pair" :key="i">
          <div class="min-w-0">
            <TeamChoice :model-value="item.taskId" :options="options" :disabled-value="selected[1 - i]"
              :label="t(i === 0 ? 'team.comparisonFirst' : 'team.comparisonSecond')" @update:model-value="choose(i, $event)" />
            <p class="helper">{{ executorName(item.assignment?.executor ?? 'worldbase') }} · {{ teamStatusLabel(item, t) }}</p>
          </div>
          <p><b>{{ t('team.criteria') }}</b>{{ item.assignment?.acceptance || item.description }}</p>
          <p><b>{{ t('team.outcome') }}</b>{{ item.error || item.result || t('team.noResult') }}</p>
          <p><b>{{ t('team.reviewBy') }} · {{ name(item.parentTaskId) }}</b>{{ item.assignment?.review?.evidence || t('team.noEvidence') }}</p>
          <div class="self-end">
            <p v-for="entry in item.activity.filter(s => s.artifact)" :key="entry.seq" class="helper">
              <FileText class="mr-1 inline size-3" />{{ entry.artifact }}
            </p>
            <UiButton type="button" size="xs" variant="ghost" class="compare-detail" @click="emit('inspect', item.taskId)">
              {{ t('team.showTask') }}<ArrowUpRight />
            </UiButton>
          </div>
        </article>
      </div>
    </template>
    <form v-if="mode === 'bot' && openDraft" class="bot-blueprint" @submit.prevent="open">
      <p class="helper"><b>{{ t('team.prepareBot') }}</b> · {{ t('team.botExplanation') }}</p>
      <UiTextarea as-child><textarea v-model="draft" rows="8" :aria-label="t('team.prepareBot')" :disabled="opening" /></UiTextarea>
      <div class="flex flex-wrap justify-end gap-1">
        <UiButton type="button" variant="ghost" size="xs" :disabled="opening" @click="toggle('bot')">{{ t('team.cancel') }}</UiButton>
        <UiButton type="submit" size="xs" :disabled="opening || !draft.trim()">{{ t('team.botOpen') }}<ArrowUpRight /></UiButton>
      </div>
      <span v-if="feedback" role="status">{{ feedback }}</span>
    </form>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.delivery-tools, .bot-blueprint { @apply grid min-w-0 gap-2; grid-template-columns: minmax(0, 1fr); }
.delivery-tools { font-size: 12px; line-height: 19px; }
.helper { color: var(--ui-muted); }
.helper b { color: var(--ui-ink); }
.compare-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px; }
.compare-grid article { display: grid; grid-row: span 5; grid-template-rows: subgrid; grid-template-columns: minmax(0,1fr); border: 1px solid var(--team-border); border-radius: 12px; padding: 11px; box-shadow: var(--team-shadow); }
.compare-grid p { overflow-wrap: anywhere; white-space: pre-wrap; max-height: 200px; overflow-y: auto; user-select: text; }
.compare-grid b { display: block; padding-bottom: 2px; font-weight: 600; }
.compare-grid .helper { margin-top: 4px; }
.compare-detail { color: var(--ui-accent-ink); }
.bot-blueprint textarea { width: 100%; font-size: 12px; line-height: 19px; }
@container task-workspace (max-width: 456px) {
  .compare-grid { grid-template-columns: minmax(0,1fr); }
}
</style>


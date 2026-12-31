<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Columns2, Network, ShieldCheck } from '@lucide/vue'
import { DEFAULT_SUBAGENT_OPTIONS, normalizeSubagentOptions, SUBAGENT_MODES, type SubagentOptions, type TeamTurn } from '../../../../shared/subagents.js'
import { aiChoosesWorkers, executorName, type TeamAPI } from '../../../../shared/team.js'
import type { LocalAgentKind, LocalCliModelCatalog } from '../../../../shared/local-agent-types.js'
import type { AIExecutionAuthMode } from '../../../../shared/conversation-metadata.js'
import Button from '../../ui/button/Button.vue'
import Input from '../../ui/input/Input.vue'
import NumberStepper from '../../ui/number-stepper/NumberStepper.vue'
import { Checkbox } from '../../ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select'

const props = defineProps<{ turn?: TeamTurn; open: boolean; authMode?: AIExecutionAuthMode }>()
const emit = defineEmits<{ 'update:turn': [value?: TeamTurn]; 'update:open': [open: boolean]; compare: []; close: [] }>()
const { t } = useI18n()
const defaults = ref<SubagentOptions>({ ...DEFAULT_SUBAGENT_OPTIONS })
const installed = ref<Awaited<ReturnType<TeamAPI['installed']>>>([])
const catalogs = ref<Partial<Record<LocalAgentKind, LocalCliModelCatalog | null>>>({})
const loading = ref(false)
const locked = computed(() => defaults.value.mode === 'off')
const turn = computed<TeamTurn>(() => !locked.value && props.turn ? props.turn : {
  mode: defaults.value.mode,
  maxParallel: defaults.value.maxParallel, proposals: false,
  executors: [], aiSelection: true
})
const modeLabel = (mode: string) => t('settings.general.execution.modes.' + mode)
const aiSelection = computed(() => aiChoosesWorkers(turn.value))
const names = computed(() => turn.value.executors.map(w => executorName(w.kind)))
const policy = computed(() => t((props.authMode === 'auto' || props.authMode === 'full') ? 'team.policyAuto' : props.authMode === 'review' ? 'team.policyReview' : 'team.policy'))
const missing = computed(() => turn.value.executors.filter(w => !installed.value.some(p => p.kind === w.kind)))
const note = computed(() => {
  if (locked.value) return t('team.disabled')
  if (!loading.value && missing.value.length) return t('team.executorMissing', { executor: missing.value.map(w => executorName(w.kind)).join(', ') })
  if (turn.value.mode === 'off' || names.value.length) return ''
  if (props.open && !installed.value.length) return t('team.noneInstalled')
  return t(aiSelection.value ? 'team.aiSelection' : 'team.internalOnly')
})
const label = computed(() => [t('team.title'), modeLabel(turn.value.mode), note.value || names.value.join(', '), names.value.length && policy.value].filter(Boolean).join(' · '))
const worker = (kind: LocalAgentKind) => turn.value.executors.find(item => item.kind === kind)
watch(() => props.open, async (visible, _, invalidate) => {
  if (!visible) return
  let current = true
  invalidate(() => { current = false; loading.value = false })
  loading.value = true
  try {
    if (!window.electronAPI?.teams) throw new Error('Not available')
    const [settings, profiles] = await Promise.all([
      window.electronAPI.getAIExecutionPreferences(),
      window.electronAPI.teams.installed()
    ])
    if (!current) return
    defaults.value = normalizeSubagentOptions(settings.subagents)
    installed.value = profiles
    if (!locked.value && props.turn) update({ maxParallel: Math.min(turn.value.maxParallel, defaults.value.maxParallel) })
  } catch {
    if (current) defaults.value = { mode: 'off', maxParallel: 1 }
  } finally { if (current) loading.value = false }
}, { immediate: true })
onBeforeUnmount(() => { if (props.open) emit('update:open', false) })

function update (patch: Partial<TeamTurn>) {
  const next = { ...turn.value, ...patch }
  if (next.mode !== 'team') {
    next.executors = []
    next.aiSelection = true
  } else if (patch.executors) {
    next.aiSelection = patch.aiSelection === true
  }
  if (!next.executors.length) next.proposals = false
  emit('update:turn', next)
}
function toggle (kind: LocalAgentKind, value: boolean) {
  const executors = turn.value.executors.filter(item => item.kind !== kind)
  if (value) executors.push({ kind })
  update({ executors })
}
function model (kind: LocalAgentKind, id: unknown) {
  const selected = typeof id === 'string' && id !== '$default' && id.trim() ? id.trim() : undefined
  update({ executors: turn.value.executors.map(w => w.kind === kind ? { kind, model: selected } : w) })
}
async function listModels (kind: LocalAgentKind, agentId: string) {
  catalogs.value[kind] = await window.electronAPI?.getLocalCliModels(agentId).catch(() => null)
}
defineExpose({ turn, label, missing, loading, toggle })
</script>

<template>
  <Popover :open="open" @update:open="emit('update:open', $event)">
    <PopoverTrigger as-child>
      <Button type="button" variant="ghost" size="sm" class="team-launcher shrink-0 px-2 text-ui-muted"
        :title="label" :aria-label="label" :aria-pressed="!!props.turn || turn.mode === 'team'">
        <Network class="size-4" />
        <span v-if="props.turn || turn.mode === 'team'" class="team-label">{{ modeLabel(turn.mode) }}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent side="top" align="center" :side-offset="10"
      class="z-[6000] grid max-h-(--reka-popover-content-available-height) w-[360px] gap-3 overflow-y-auto p-4 text-ui-ink"
      @close-auto-focus.prevent @escape-key-down="emit('close')">
      <header class="flex items-center justify-between gap-3">
        <strong class="text-sm font-semibold">{{ t('team.title') }}</strong>
        <Button type="button" size="xs" variant="ghost" :disabled="!props.turn" @click="emit('update:turn')">{{ t('team.reset') }}</Button>
      </header>
      <p v-if="loading" class="text-xs text-ui-muted">{{ t('team.loading') }}</p>
      <p v-else-if="locked" class="text-xs text-ui-muted">{{ t('team.disabled') }}</p>
      <template v-else>
        <div class="grid grid-cols-2 gap-1">
          <Button v-for="mode in SUBAGENT_MODES" :key="mode" type="button" size="sm" variant="ghost"
            class="justify-between px-2" :class="{ 'bg-ui-field': turn.mode === mode }"
            :aria-pressed="turn.mode === mode" @click="update({ mode })">
            {{ modeLabel(mode) }}<Check v-if="turn.mode === mode" class="size-3.5" />
          </Button>
        </div>
        <p class="text-xs leading-[18px] text-ui-muted">{{ t('settings.general.execution.hints.' + turn.mode) }}</p>
        <p v-if="turn.mode !== 'team' && aiSelection" class="text-xs leading-[18px] text-ui-muted">
          {{ installed.length ? installed.map(item => executorName(item.kind)).join(' · ') : note }}
        </p>
        <div v-if="turn.mode !== 'off'" class="flex items-center justify-between">
          <span>{{ t('team.parallel') }}</span>
          <NumberStepper editable :model-value="turn.maxParallel" :max="defaults.maxParallel" :label="t('team.parallel')"
            :decrease-label="t('settings.general.execution.decrease')" :increase-label="t('settings.general.execution.increase')"
            @update:model-value="update({ maxParallel: $event })" />
        </div>
        <p v-if="turn.mode !== 'off'" class="-mt-1 text-xs leading-[18px] text-ui-muted">{{ t('team.globalCeiling', { n: defaults.maxParallel }) }}
          <span v-if="defaults.sharedMaxParallel">{{ t('team.sharedCount', { n: defaults.sharedMaxParallel }) }}</span>
        </p>
        <template v-if="turn.mode === 'team'">
          <Button type="button" size="sm" variant="outline" class="team-compare-brief justify-start"
            :title="t('team.comparisonBrief')" @click="emit('compare'); emit('update:open', false)">
            <Columns2 />{{ t('team.addComparison') }}
          </Button>
          <h4 class="font-semibold">{{ t('team.optionalLocal') }}</h4>
          <label v-if="installed.length" class="flex min-h-8 items-center gap-2.5">
            <Checkbox :model-value="aiSelection" @update:model-value="update({ aiSelection: $event === true, executors: [] })" />
            {{ t('team.aiSelection') }}
          </label>
          <p v-if="note && (!aiSelection || !installed.length)" class="text-xs leading-[18px] text-ui-muted">{{ note }}</p>
          <label v-for="item in missing" :key="item.kind" class="flex min-h-8 items-center gap-2.5">
            <Checkbox :model-value="true" @update:model-value="toggle(item.kind, false)" />
            {{ executorName(item.kind) }}
          </label>
          <div v-for="profile in installed" :key="profile.kind" class="grid gap-2">
            <label class="flex min-h-8 items-center gap-2.5">
              <Checkbox :model-value="!!worker(profile.kind)" @update:model-value="toggle(profile.kind, $event === true)" />
              {{ executorName(profile.kind) }}
            </label>
            <div v-if="worker(profile.kind)" class="flex items-center gap-1.5 pl-7">
              <Select v-if="catalogs[profile.kind]?.models.length" :model-value="worker(profile.kind)?.model || '$default'"
                @update:model-value="model(profile.kind, $event)">
                <SelectTrigger class="min-w-0 flex-1" :aria-label="t('team.model')"><SelectValue /></SelectTrigger>
                <SelectContent class="z-[6100]">
                  <SelectItem value="$default">{{ t('team.defaultModel') }}</SelectItem>
                  <SelectItem v-for="item in catalogs[profile.kind]?.models" :key="item.id" :value="item.id">{{ item.label }}</SelectItem>
                </SelectContent>
              </Select>
              <template v-else>
                <Input class="min-w-0 flex-1" :model-value="worker(profile.kind)?.model || ''" :aria-label="t('team.model')"
                  :placeholder="t('team.defaultModel')" @update:model-value="model(profile.kind, $event)" />
                <Button type="button" size="xs" variant="ghost" @click="listModels(profile.kind, profile.agentId)">{{ t('team.listModels') }}</Button>
              </template>
            </div>
          </div>
          <label v-if="turn.executors.length" class="flex min-h-8 items-center gap-2.5">
            <Checkbox :model-value="turn.proposals" @update:model-value="update({ proposals: $event === true })" />
            {{ t('team.enableDrafts') }}
          </label>
        </template>
        <p v-if="turn.executors.length || (aiSelection && installed.length)" class="flex gap-2 text-xs leading-[18px] text-ui-muted">
          <ShieldCheck class="mt-px size-4 shrink-0" />{{ policy }}
        </p>
      </template>
    </PopoverContent>
  </Popover>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-launcher[aria-pressed=true] { @apply bg-ui-field text-ui-ink; }
@container composer-tools (max-width: 660px) { .team-label { @apply hidden; } }
@container composer-tools (max-width: 360px) { .team-launcher { padding-inline: 4px; gap: 3px; } }
</style>

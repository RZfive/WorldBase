<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { TraceScope } from '../../../shared/agent-workspace-types.js'
import MemoryTraceGroups from './MemoryTraceGroups.vue'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'

type Batch = TraceReport['history'][number]
const props = defineProps<{
  visible: boolean
  busy: boolean
  entries: MemoryEntry[]
  scopeLabel: (entry: Required<TraceScope>) => string
  dateLabel: (value: string, full: boolean) => string
}>()
const emit = defineEmits<{ busy: [value: boolean]; refresh: [] }>()
const { t } = useI18n()
const kind = ref<TraceScope['scopeType'] | ''>('')
const target = ref('')
const scope = computed<TraceScope>(() => kind.value
  ? { scopeType: kind.value, ...(target.value ? { scopeId: target.value } : {}) }
  : {})
const pending = ref(false)
const preview = shallowRef<TraceReport>()
const batches = shallowRef<Batch[]>([])
const result = shallowRef<{ action: 'apply' | 'undo'; count: number; scope: TraceScope }>()
const error = ref('')
const section = ref<HTMLElement>()
const inspection = shallowRef<{ batchId: string; report: TraceReport }>()
const inspecting = ref('')
const scannedTargets = shallowRef<Required<TraceScope>[]>([])
const targets = computed(() => {
  const ids = new Set<string>()
  for (const item of scannedTargets.value) {
    if (item.scopeType === kind.value) ids.add(item.scopeId)
  }
  for (const item of props.entries) {
    if (item.scopeType === kind.value && item.memoryType === 'step') ids.add(item.scopeId)
  }
  if (target.value) ids.add(target.value)
  return [...ids]
})

function label ({ scopeType, scopeId }: TraceScope) {
  if (!scopeType) return t('settings.memory.traces.all')
  if (!scopeId) return t('settings.memory.traces.' + scopeType)
  return props.scopeLabel({ scopeType, scopeId })
}
function batchLabel (batch: Batch) {
  return [label(batch), props.dateLabel(batch.createdAt, true), batch.batchId.slice(-8)].join(' · ')
}
function failure (err: unknown) {
  const known = ['trace_preview_changed', 'trace_undo_conflict', 'trace_batch_unavailable', 'trace_history_full']
  return known.find(code => String(err).includes(code)) || 'failed'
}

// All counts and groups come from the Rust scan, including records beyond
// the current page in Saved. The renderer never sends editable group data.
async function scan () {
  preview.value = undefined
  inspection.value = undefined
  const report = await window.electronAPI!.organizeMemoryTraces({ action: 'preview', ...scope.value })
  preview.value = report
  batches.value = report.history
  if (!target.value) {
    scannedTargets.value = report.groups.map(({ scopeType, scopeId }) => ({ scopeType, scopeId }))
  }
}
async function refresh () {
  if (pending.value) return
  pending.value = true
  error.value = ''
  result.value = undefined
  try {
    await scan()
  } catch (err) {
    error.value = failure(err)
  } finally {
    pending.value = false
  }
}
async function inspect (batch: Batch) {
  if (pending.value || error.value) return
  if (inspection.value?.batchId === batch.batchId) {
    inspection.value = undefined
    return
  }
  const { batchId } = batch
  inspection.value = undefined
  inspecting.value = batchId
  pending.value = true
  try {
    const report = await window.electronAPI!.organizeMemoryTraces({ action: 'inspect', batchId })
    inspection.value = { batchId, report }
  } catch (err) {
    preview.value = undefined
    error.value = failure(err)
  } finally {
    inspecting.value = ''
    pending.value = false
  }
}
async function commit (batch?: Batch) {
  if (props.busy || pending.value || error.value) return
  const plan = preview.value
  if (!batch && (!plan?.archived || !plan.token)) return
  const selected = batch || scope.value
  if (!window.confirm(t(batch ? 'settings.memory.traces.confirmUndo' : 'settings.memory.traces.confirmApply', {
    scope: batch ? batchLabel(batch) : label(selected), count: batch?.archived ?? plan?.archived
  }))) return
  const request: TraceRequest = batch
    ? { action: 'undo', batchId: batch.batchId }
    : { action: 'apply', ...scope.value, token: plan!.token }
  pending.value = true
  error.value = ''
  preview.value = result.value = inspection.value = undefined
  emit('busy', true)
  try {
    const report = await window.electronAPI!.organizeMemoryTraces(request)
    batches.value = report.history
    result.value = { action: request.action, count: report.archived, scope: selected }
    emit('refresh')
    await scan()
  } catch (err) {
    // Invalidate the token even on a transport error. Retrying a write
    // requires an explicit refresh against the current store.
    error.value = failure(err)
    emit('refresh')
  } finally {
    pending.value = false
    emit('busy', false)
    await nextTick()
    if (props.visible) section.value?.scrollIntoView({ block: 'start' })
  }
}
watch(kind, () => { target.value = '' })
watch([() => props.visible, scope], () => { if (props.visible) void refresh() }, { immediate: true })
</script>

<template>
  <section ref="section" class="trace-organizer" :aria-busy="pending">
    <div class="trace-controls">
      <div class="trace-head">
        <h3>{{ t('settings.memory.traces.title') }}</h3>
        <UiButton type="button" size="xs" variant="ghost" data-trace="preview" :disabled="pending" @click="refresh(); emit('refresh')">
          <UiIcon name="refresh" />{{ t('settings.memory.traces.preview') }}
        </UiButton>
      </div>
      <p>{{ t('settings.memory.traces.hint') }}</p>
      <div class="trace-filters">
        <label>{{ t('settings.memory.scope') }}
          <UiNativeSelect as-child>
            <select v-model="kind" data-trace="scope" :disabled="pending">
              <option value="">{{ t('settings.memory.traces.all') }}</option>
              <option value="project">{{ t('settings.memory.traces.project') }}</option>
              <option value="agent">{{ t('settings.memory.traces.agent') }}</option>
            </select>
          </UiNativeSelect>
        </label>
        <label v-if="kind">{{ t('settings.memory.scopeTarget') }}
          <UiNativeSelect as-child>
            <select v-model="target" data-trace="target" :disabled="pending">
              <option value="">{{ t('settings.memory.all') }}</option>
              <option v-for="id in targets" :key="id" :value="id">{{ label({ scopeType: kind, scopeId: id }) }}</option>
            </select>
          </UiNativeSelect>
        </label>
      </div>
    </div>
    <div v-if="result" class="done" role="status">
      <UiIcon name="success" />{{ t('settings.memory.traces.' + result.action, { scope: label(result.scope), count: result.count }) }}
    </div>
    <p v-if="error" class="issue" role="alert">{{ t('settings.memory.traces.' + error) }}</p>
    <p v-if="pending && !inspecting" role="status">{{ t('common.loading') }}</p>
    <div v-else-if="preview" class="trace-preview">
      <div class="trace-head">
        <h3>{{ t('settings.memory.traces.overview') }}</h3>
        <small>{{ t('settings.memory.traces.scanned', { total: preview.scanned, protected: preview.protected }) }}</small>
      </div>
      <template v-if="preview.archived">
        <dl>
          <div><dt>{{ t('settings.memory.traces.before') }}</dt><dd>{{ preview.archived }}</dd></div>
          <div><dt>{{ t('settings.memory.traces.duplicates') }}</dt><dd>{{ preview.duplicates }}</dd></div>
          <div><dt>{{ t('settings.memory.traces.after') }}</dt><dd>{{ preview.groups.length }}</dd></div>
        </dl>
        <p>{{ t('settings.memory.traces.rule') }}</p>
        <MemoryTraceGroups :groups="preview.groups" :label="label" />
        <footer>
          <small>{{ t('settings.memory.traces.previewOnly') }}</small>
          <UiButton type="button" data-trace="apply" size="sm" :disabled="busy || pending || !preview.token" @click="commit()">
            {{ t('settings.memory.traces.archive', { count: preview.archived }) }}
          </UiButton>
        </footer>
      </template>
      <p v-else class="no-changes" role="status">{{ t('settings.memory.traces.noChanges') }}</p>
    </div>
    <div v-if="batches.length" class="trace-history">
      <h3>{{ t('settings.memory.traces.history') }}</h3>
      <p>{{ t('settings.memory.traces.retention') }}</p>
      <div v-for="batch in batches" :key="batch.batchId" class="trace-batch">
        <div class="trace-head">
          <div>
            <strong>{{ t('settings.memory.traces.batch', { scope: label(batch), count: batch.archived }) }}</strong>
            <p><time :datetime="batch.createdAt">{{ dateLabel(batch.createdAt, true) }}</time> · {{ batch.batchId.slice(-8) }}</p>
          </div>
          <div class="trace-head">
            <UiButton type="button" variant="ghost" size="xs" data-trace="inspect" :disabled="pending || !!error"
              :aria-expanded="inspection?.batchId === batch.batchId" @click="inspect(batch)">
              {{ t(inspection?.batchId === batch.batchId ? 'settings.memory.traces.hide' : 'settings.memory.traces.inspect') }}
            </UiButton>
            <UiButton type="button" variant="outline" size="xs" data-trace="undo" :disabled="pending || busy || !!error"
              :aria-label="t('settings.memory.traces.restore') + ' · ' + batchLabel(batch)" @click="commit(batch)">
              {{ t('settings.memory.traces.restore') }}
            </UiButton>
          </div>
        </div>
        <p v-if="inspecting === batch.batchId" role="status">{{ t('common.loading') }}</p>
        <div v-else-if="inspection?.batchId === batch.batchId" class="trace-inspection">
          <strong>{{ t('settings.memory.traces.inspected', { groups: inspection.report.groups.length, duplicates: inspection.report.duplicates }) }}</strong>
          <MemoryTraceGroups :groups="inspection.report.groups" :label="label" />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.trace-organizer { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; line-height: 1.55; }
.trace-organizer > div { min-width: 0; background: var(--ui-surface); border-radius: var(--ui-radius-panel); padding: 14px 16px; }
.trace-head, footer { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px 12px; }
h3, p, dl, dd { margin: 0; }
h3 { @apply text-ui-section font-semibold; }
small, p, label, dt { @apply text-ui-muted text-ui-caption; }
p { margin-top: 4px; }
strong { font-weight: 500; }
.trace-filters { margin-top: 12px; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr)); gap: 10px; }
label { display: grid; gap: 4px; min-width: 0; }
dl { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; background: var(--ui-field); border-radius: var(--ui-radius-control); padding: 10px 12px; margin-block: 10px; }
dl > div { display: flex; flex-direction: column; justify-content: space-between; }
dd { font-size: 19px; font-weight: 600; font-variant-numeric: tabular-nums; }
.trace-batch { padding-top: 12px; margin-top: 12px; border-top: 1px solid var(--ui-stroke); }
.trace-inspection { margin-top: 10px; padding: 12px; background: var(--ui-canvas); border-radius: var(--ui-radius-control); }
footer { padding-top: 14px; }
.no-changes { padding-block: 14px 4px; }
.issue { color: var(--app-danger-strong); }
.done { display: flex; align-items: center; gap: 8px; color: var(--ui-online-badge-text); }
@container memories (max-width: 450px) {
  .trace-organizer > div { padding: 12px; }
  dl { gap: 4px; padding: 8px; }
}
</style>

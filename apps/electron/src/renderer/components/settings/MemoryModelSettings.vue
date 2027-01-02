<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import UiSwitch from '../ui/switch/Switch.vue'
import { semanticMemoryPhase } from '../../utils/memory-index-state.js'

const props = defineProps<{ visible: boolean; eligible: boolean; busy: boolean; providerPaused?: boolean }>()
const emit = defineEmits<{ refresh: []; busy: [running: boolean]; navigate: [id: 'agent-workspace' | 'providers'] }>()
const { t } = useI18n()
type Provider = Pick<AIProviderConfig, 'id' | 'name' | 'models' | 'activeModel'> & { embeddingModels?: ProviderEmbeddingModel[] }
const providers = shallowRef<Provider[]>([])
const loading = ref(true)
const loadError = ref('')
const embedding = ref<MemoryEmbeddingSettings>({ enabled: false })
const compact = ref<MemoryCompactionSettings>({})
const savedEmbedding = ref<MemoryEmbeddingSettings | null>(null)
const savedCompact = ref<MemoryCompactionSettings | null>(null)
const saving = ref(false)
const message = ref('')
const failed = ref(false)
const embeddingProviders = computed(() => providers.value.filter(provider => provider.embeddingModels?.length))
const chatProviders = computed(() => providers.value.filter(provider => provider.models.length))
const embeddingModels = computed(() => embeddingProviders.value.find(provider => provider.id === embedding.value.providerId)?.embeddingModels || [])
const model = computed(() => embeddingModels.value.find(row => row.id === embedding.value.modelId))
const chatProvider = computed(() => chatProviders.value.find(provider => provider.id === compact.value.providerId))
const chatValid = computed(() => !compact.value.providerId ||
  !!chatProvider.value && (!compact.value.modelId || chatProvider.value.models.includes(compact.value.modelId)))
const embeddingValid = computed(() => !embedding.value.enabled || !!model.value)
const embeddingDirty = computed(() => !!savedEmbedding.value && (
  embedding.value.enabled !== savedEmbedding.value.enabled ||
  !!embedding.value.cliQueries !== !!savedEmbedding.value.cliQueries ||
  embedding.value.providerId !== savedEmbedding.value.providerId || embedding.value.modelId !== savedEmbedding.value.modelId))
const compactDirty = computed(() => !!savedCompact.value && (
  compact.value.providerId !== savedCompact.value.providerId || compact.value.modelId !== savedCompact.value.modelId))
const dirty = computed(() => compactDirty.value || embeddingDirty.value)
const index = shallowRef<MemoryIndexStatus | null>(null)
const indexError = ref('')
const retrying = ref(false)
const testing = ref(false)
const probe = shallowRef<{ ok: boolean; dimensions?: number; latencyMs?: number; error?: string }>()
const job = shallowRef<MemoryCompactionStatus>()
const starting = ref(false)
const running = computed(() => starting.value || job.value?.status === 'running')
watch(running, value => emit('busy', value), { flush: 'sync' })
const result = shallowRef<MemoryCompactionResult>()
const jobError = ref('')
const phase = computed(() => {
  if (loading.value || !savedEmbedding.value) return 'unknown'
  if (!embeddingValid.value && !embeddingDirty.value) return 'unconfigured'
  return semanticMemoryPhase(embedding.value, savedEmbedding.value, index.value)
})
const hasIssue = computed(() => !!loadError.value || !!indexError.value || ['failed', 'unconfigured'].includes(phase.value))
const subscriptionIssue = computed(() => [probe.value?.error, !embeddingDirty.value && index.value?.lastError, indexError.value]
  .some(value => typeof value === 'string' && /InvalidSubscription/i.test(value)))
const summary = computed(() => {
  if (running.value) return t('settings.memory.compacting')
  if (dirty.value) return t('settings.memory.phases.unsaved')
  if (loadError.value) return t('settings.memory.phases.unknown')
  return loading.value ? '' : t('settings.memory.phases.' + phase.value)
})
function canLeave () { return !saving.value && (!dirty.value || window.confirm(t('settings.memory.discard'))) }
defineExpose({ canLeave, summary, hasIssue })

let cleanup: (() => void) | undefined
let timer: ReturnType<typeof setInterval> | undefined
let indexRequest = 0
let checkingIndex = false
let unmounted = false
async function loadIndex (retry = false) {
  const api = window.electronAPI
  if (!api?.getMemoryIndexStatus || retrying.value) return
  const request = ++indexRequest
  checkingIndex = true
  retrying.value = retry
  try {
    const status = retry ? await api.retryMemoryIndex() : await api.getMemoryIndexStatus()
    if (request !== indexRequest) return
    index.value = status
    indexError.value = ''
  } catch (error) {
    if (request !== indexRequest) return
    index.value = null
    indexError.value = (error as Error).message
  } finally {
    if (request === indexRequest) {
      retrying.value = false
      checkingIndex = false
    }
  }
}
async function load () {
  const api = window.electronAPI
  if (!api) return
  loading.value = true
  loadError.value = ''
  const previousJob = job.value
  try {
    const [config, vectors, organizer, status] = await Promise.all([
      api.getProviders(), api.getMemoryEmbeddingSettings(), api.getMemoryCompactionSettings(), api.getMemoryCompactionStatus()
    ])
    if (unmounted) return
    providers.value = config.providers.map(({ id, name, models, activeModel, embeddingModels }: Provider) => ({
      id, name, models: models || [], activeModel,
      embeddingModels: (embeddingModels || []).filter(row => row.enabled !== false)
    }))
    savedEmbedding.value = vectors
    embedding.value = { ...vectors }
    savedCompact.value = organizer
    compact.value = { ...organizer }
    if (job.value === previousJob) job.value = status
    if (vectors.enabled) void loadIndex()
  } catch (error) {
    loadError.value = t('settings.memory.loadFailed', { message: (error as Error).message })
  } finally {
    loading.value = false
  }
}
watch([embedding, compact], () => { message.value = ''; failed.value = false }, { deep: true, flush: 'sync' })
watch(embedding, () => { probe.value = undefined }, { deep: true })
watch([() => embedding.value.enabled, () => embedding.value.providerId, () => embedding.value.modelId], () => {
  if (!loading.value && !saving.value) delete embedding.value.cliQueries
}, { flush: 'sync' })
watch(() => props.visible, visible => {
  if (visible && savedEmbedding.value?.enabled) void loadIndex()
})
async function testConnection () {
  const { providerId, modelId } = embedding.value
  if (testing.value || !providerId || !modelId || !window.electronAPI?.testEmbeddingModel) return
  testing.value = true
  try {
    probe.value = await window.electronAPI.testEmbeddingModel({ providerId, modelId })
  } catch (error) {
    probe.value = { ok: false, error: (error as Error).message }
  } finally {
    testing.value = false
  }
}
async function save () {
  if (saving.value || !dirty.value || !window.electronAPI || (embeddingDirty.value && !embeddingValid.value) ||
    (compactDirty.value && !chatValid.value)) return
  saving.value = true
  try {
    if (embeddingDirty.value) {
      const saved = await window.electronAPI.saveMemoryEmbeddingSettings({
        enabled: embedding.value.enabled,
        ...(embedding.value.enabled && embedding.value.cliQueries ? { cliQueries: true } : {}),
        providerId: embedding.value.providerId || undefined,
        modelId: embedding.value.modelId || undefined
      })
      savedEmbedding.value = saved
      embedding.value = { ...saved }
      await loadIndex()
    }
    if (compactDirty.value) {
      const saved = await window.electronAPI.saveMemoryCompactionSettings({
        providerId: compact.value.providerId || undefined, modelId: compact.value.modelId || undefined
      })
      savedCompact.value = saved
      compact.value = { ...saved }
    }
    failed.value = false
    message.value = t('common.saved')
  } catch (error) {
    failed.value = true
    message.value = t('common.saveFailed', { message: (error as Error).message })
  } finally {
    saving.value = false
  }
}
const canRun = computed(() => props.eligible && !props.busy && !running.value && !saving.value && !dirty.value && chatValid.value)
async function organize () {
  if (!canRun.value || !window.electronAPI?.compactMemory || !window.confirm(t('settings.memory.compactConfirm'))) return
  starting.value = true
  jobError.value = ''
  result.value = undefined
  try {
    result.value = await window.electronAPI.compactMemory()
    emit('refresh')
  } catch (error) {
    jobError.value = (error as Error).message
  } finally {
    starting.value = false
  }
}
onMounted(() => {
  cleanup = window.electronAPI?.onMemoryCompactionStatusChanged?.(status => {
    if (!starting.value && job.value?.status === 'running' && status.status === 'completed') emit('refresh')
    job.value = status
  })
  void load()
  timer = setInterval(() => {
    const active = props.visible || phase.value === 'indexing' || phase.value === 'waiting'
    if (active && !props.providerPaused && savedEmbedding.value?.enabled && !document.hidden && !saving.value && !checkingIndex) void loadIndex()
  }, 4000)
})
onUnmounted(() => {
  unmounted = true
  if (timer) clearInterval(timer)
  cleanup?.()
})
</script>

<template>
  <div class="model-settings">
    <section>
      <div class="row"><h3><UiIcon name="shield" />{{ t('settings.memory.access') }}</h3>
        <UiButton type="button" size="xs" variant="ghost" @click="emit('navigate', 'agent-workspace')">
          {{ t('settings.memory.permissions') }}<UiIcon name="chevron-right" />
        </UiButton>
      </div>
      <p>{{ t('settings.memory.accessHint') }}</p>
    </section>
    <p v-if="loading" role="status">{{ t('common.loading') }}</p>
    <div v-else-if="loadError" class="row">
      <p class="error" role="alert">{{ loadError }}</p>
      <UiButton type="button" size="sm" variant="outline" @click="load">{{ t('common.retry') }}</UiButton>
    </div>
    <template v-else>
      <section v-if="!providerPaused || embeddingDirty">
        <div class="row">
          <h3><UiIcon name="search" />{{ t('settings.memory.embeddingTitle') }}</h3>
          <UiSwitch v-model="embedding.enabled" :disabled="saving || testing || retrying" :aria-label="t('settings.memory.embeddingTitle')" />
        </div>
        <p>{{ t('settings.memory.embeddingDescription') }}</p>
        <template v-if="embedding.enabled">
          <p class="privacy">{{ t('settings.memory.embeddingPrivacy') }}</p>
          <div v-if="embeddingProviders.length" class="fields">
            <label>{{ t('settings.memory.provider') }}
              <UiNativeSelect as-child><select v-model="embedding.providerId" :disabled="saving || testing" @change="embedding.modelId = undefined">
                <option :value="undefined" disabled>{{ t('settings.memory.chooseProvider') }}</option>
                <option v-for="provider in embeddingProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
              </select></UiNativeSelect>
            </label>
            <label>{{ t('settings.memory.embeddingModel') }}
              <UiNativeSelect as-child><select v-model="embedding.modelId" :disabled="!embedding.providerId || saving || testing">
                <option :value="undefined" disabled>{{ t('settings.memory.chooseModel') }}</option>
                <option v-for="item in embeddingModels" :key="item.id" :value="item.id">{{ item.id }}</option>
              </select></UiNativeSelect>
            </label>
          </div>
          <div v-else class="row">
            <p>{{ t('settings.memory.embeddingMissing') }}</p>
            <UiButton type="button" size="xs" variant="outline" @click="emit('navigate', 'providers')">{{ t('settings.memory.setup') }}<UiIcon name="chevron-right" /></UiButton>
          </div>
          <div v-if="model" class="row">
            <p>{{ t('settings.memory.embeddingModelMeta', { dimensions: model.dimensions || '—', distance: model.distance || 'cosine' }) }}</p>
            <UiButton type="button" size="xs" variant="outline" :disabled="testing || saving" @click="testConnection">
              {{ t(testing ? 'settings.memory.embeddingTesting' : 'settings.memory.embeddingTestButton') }}
            </UiButton>
          </div>
          <div v-if="model || embedding.cliQueries" class="row terminal-queries">
            <div>
              <strong>{{ t('settings.memory.cliEmbedding') }}</strong>
              <p id="terminal-index-hint">{{ t('settings.memory.cliEmbeddingHint') }}</p>
            </div>
            <UiSwitch :model-value="!!embedding.cliQueries" :disabled="saving || testing || retrying"
              :aria-label="t('settings.memory.cliEmbedding')" aria-describedby="terminal-index-hint"
              @update:model-value="embedding.cliQueries = $event" />
          </div>
          <p v-if="probe" role="status" :class="{ error: !probe.ok }">
            {{ probe.ok ? t('settings.memory.embeddingTestOk', { dimensions: probe.dimensions, latency: probe.latencyMs }) :
              t('settings.memory.embeddingTestFailed', { message: probe.error || '' }) }}
          </p>
        </template>
        <div v-if="embedding.enabled && subscriptionIssue" class="row">
          <p role="alert">{{ t('settings.memory.subscriptionIssue') }}</p>
          <UiButton type="button" size="xs" variant="outline" @click="emit('navigate', 'providers')">{{ t('settings.memory.setup') }}<UiIcon name="chevron-right" /></UiButton>
        </div>
        <div v-if="savedEmbedding?.enabled && !embeddingDirty" class="index">
          <div class="row" role="status">
            <strong :class="{ error: hasIssue }">{{ t('settings.memory.phases.' + phase) }}</strong>
            <span v-if="index">{{ t('settings.memory.indexProgress', index.documents) }}</span>
          </div>
          <progress v-if="index?.documents.total" :aria-label="t('settings.memory.embeddingTitle')" :value="index.documents.indexed" :max="index.documents.total"></progress>
          <p v-if="indexError || index?.lastError" class="error">{{ indexError || index?.lastError }}</p>
          <UiButton v-if="phase === 'failed' || indexError" type="button" size="xs" variant="outline" :disabled="retrying || saving"
            @click="loadIndex(phase === 'failed')"><UiIcon name="refresh" />{{ t('common.retry') }}</UiButton>
        </div>
      </section>
      <section>
        <h3><UiIcon name="wand" />{{ t('settings.memory.aiCompact') }}</h3>
        <p>{{ t('settings.memory.compactModelDescription') }}</p>
        <div class="fields">
          <label>{{ t('settings.memory.provider') }}
            <UiNativeSelect as-child><select v-model="compact.providerId" :disabled="saving || running" @change="compact.modelId = undefined">
              <option :value="undefined">{{ t('settings.memory.compactModelFollowDefault') }}</option>
              <option v-for="provider in chatProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
            </select></UiNativeSelect>
          </label>
          <label>{{ t('settings.memory.compactModelTitle') }}
            <UiNativeSelect as-child><select v-model="compact.modelId" :disabled="saving || running || !compact.providerId">
              <option :value="undefined">{{ chatProvider?.activeModel || t('settings.memory.compactModelFollowDefault') }}</option>
              <option v-for="id in chatProvider?.models" :key="id" :value="id">{{ id }}</option>
            </select></UiNativeSelect>
          </label>
        </div>
        <div class="row">
          <p v-if="!chatValid" class="error">{{ t('settings.memory.invalidChat') }}</p>
          <p v-else-if="!eligible">{{ t('settings.memory.noEligible') }}</p>
          <p v-else>{{ t(dirty ? 'settings.memory.saveFirst' : 'settings.memory.compactHint') }}</p>
          <UiButton type="button" size="sm" variant="outline" :disabled="!canRun" @click="organize">
            <UiIcon name="wand" />{{ t(running ? 'settings.memory.compacting' : 'settings.memory.run') }}
          </UiButton>
        </div>
        <div v-if="running" role="status">
          <p>{{ job?.status === 'running' ? [job.stage, job.detail].filter(Boolean).join(' · ') : t('settings.memory.compacting') }}</p>
          <progress v-if="job?.totalChunks" :aria-label="t('settings.memory.aiCompact')" :value="job.completedChunks" :max="job.totalChunks"></progress>
        </div>
        <p v-else-if="jobError || job?.status === 'failed'" class="error" role="alert">{{ jobError || job?.error || job?.detail }}</p>
        <p v-else-if="result || job?.result" role="status">{{ t('settings.memory.compactCompleted', { ...(result || job?.result) }) }}</p>
      </section>
      <footer v-if="dirty || message">
        <p role="status" :class="{ error: failed }">{{ message || t('settings.memory.phases.unsaved') }}</p>
        <UiButton v-if="dirty" type="button" size="sm" :disabled="saving || testing || retrying || (compactDirty && !chatValid) || (embeddingDirty && !embeddingValid)"
          @click="save">{{ t(saving ? 'common.saving' : 'common.save') }}</UiButton>
      </footer>
    </template>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';
.model-settings { display: grid; gap: 12px; padding: 4px 0 22px; overflow-wrap: anywhere; }
section { min-width: 0; display: grid; grid-template-columns: minmax(0,1fr); gap: 10px; background: var(--ui-surface); padding: 18px 20px; border-radius: var(--ui-radius-panel); }
h3, .row, footer { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.row, footer { justify-content: space-between; }
h3 { @apply text-ui-section font-semibold; margin: 0; }
h3 .ui-icon { color: var(--ui-accent-ink); font-size: 16px; }
.terminal-queries { border-top: 1px solid var(--ui-stroke); padding-top: 12px; }
.terminal-queries > div { flex: 1 1 195px; min-width: 0; }
.terminal-queries strong { @apply text-ui-body font-medium; color: var(--ui-ink); }
.terminal-queries p { margin-top: 2px; }
.row p, footer p { flex: 1 1 180px; min-width: 0; }
p, .index { @apply text-ui-caption text-ui-muted; margin: 0; }
.error { color: var(--app-danger-strong); max-height: 108px; overflow: auto; }
.privacy { padding: 10px 12px; background: var(--ui-canvas); border-radius: var(--ui-radius-sm); color: var(--ui-ink); }
.fields { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit,minmax(min(100%,205px),1fr)); }
label { @apply ui-form-label; display: grid; gap: 6px; min-width: 0; }
.index { display: grid; gap: 8px; grid-template-columns: minmax(0,1fr); }
.index button { justify-self: start; }
progress { display: block; width: 100%; height: 6px; accent-color: var(--ui-primary); }
footer { position: sticky; bottom: 0; background: var(--ui-canvas); padding: 10px 2px; }
</style>

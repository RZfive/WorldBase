<script setup lang="ts">
import UiIcon from '../ui/icon/UiIcon.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import UiSwitch from '../ui/switch/Switch.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ModelPricing } from '../../../main/ai-harness/cost-tracker'
import { resolveDefaultModelPricing } from '../../../main/ai-harness/cost-tracker'
import {
  PROVIDER_TEMPLATES,
  getProviderTemplate,
  getRecommendedProviderTemplate,
  looksLikeApiKey,
  type ProviderTemplate,
  type ProviderTemplateLinks
} from '../../../shared/provider-templates'
import { REASONING_EFFORT_ORDER as REASONING_CANONICAL_LEVELS, isPersistentReasoningModel, supportsPersistentReasoning } from '../../../shared/reasoning-effort'
import { hasGenerationCapability, isGenerationModel, isLanguageModel, languageModels, resolveAudioGenerationAdapter, resolveVideoGenerationAdapter, supportsVideoReferenceInput } from '../../../shared/generation-models'
import type { AudioGenerationAdapter, GenerationCapabilities, GenerationCapability, VideoGenerationAdapter } from '../../../shared/generation-models'
import MultiSelectDropdown from './MultiSelectDropdown.vue'
import EffortLevelSelect from './EffortLevelSelect.vue'
import Tabs from '../ui/tabs/Tabs.vue'
import TabsContent from '../ui/tabs/TabsContent.vue'
import TabsList from '../ui/tabs/TabsList.vue'
import TabsTrigger from '../ui/tabs/TabsTrigger.vue'

const props = defineProps<{
  /** Template id to open straight into "use this template"; consumed once. */
  useTemplate?: string | null
}>()

const emit = defineEmits<{
  (e: 'templateConsumed'): void
}>()

interface ModelPricingEntry {
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
}

interface AIProvider {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  catalogAccessKeyId?: string
  catalogSecretAccessKey?: string
  catalogEdition?: 'personal' | 'enterprise'
  /** '' = auto-detect (probe-based, cached in detectedApiProtocol). */
  apiProtocol?: '' | 'openai-chat' | 'openai-responses' | 'anthropic'
  /** Last successful probe-based detection result while apiProtocol is ''. */
  detectedApiProtocol?: 'openai-chat' | 'openai-responses' | 'anthropic'
  models: string[]
  modelContextWindows?: Record<string, number>
  modelPricing?: Record<string, ModelPricingEntry>
  modelCapabilities?: Record<string, GenerationCapabilities & {
    imageGeneration?: boolean
    imageEditing?: boolean
    /** Reasoning effort values the gateway declares this model accepts. */
    reasoningEfforts?: string[]
    defaultReasoningEffort?: string
    /** User-chosen default reasoning strength for this model. */
    reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
    /** Levels the user allows for this model (multi-pick). Absent/empty = all
     *  levels allowed; the request-time clamp then uses the gateway-declared
     *  set. A partial pick narrows the clamp domain. */
    allowedReasoningEfforts?: string[]
    persistentReasoning?: boolean
  }>
  videoAdapter?: VideoGenerationAdapter
  audioAdapter?: AudioGenerationAdapter
  activeModel: string
  /** Embedding model catalog for semantic memory; separate from chat models. */
  embeddingModels?: ProviderEmbeddingModelRow[]
  enableThinking?: boolean
  temperature?: number
  /** Built-in template this provider was created from. */
  templateId?: string
  /** Snapshot of the template's website links at creation time. */
  links?: ProviderTemplateLinks
}

interface ProviderEmbeddingModelRow {
  id: string
  dimensions?: number
  maxInputTokens?: number
  distance?: 'cosine' | 'dot' | 'l2'
  normalized?: boolean
  queryPrefix?: string
  documentPrefix?: string
  enabled?: boolean
}

interface AIProvidersConfig {
  providers: AIProvider[]
  activeProviderId: string
  enabledProviderIds: string[]
}

interface CostSettings {
  modelPricing: Array<{ model: string } & ModelPricingEntry>
  budgetLimit: number | null
}

type PricingField = keyof ModelPricingEntry

const CONTEXT_WINDOW_UNIT = 1000
const CONTEXT_WINDOW_MILLION = 1_000_000
const DEFAULT_CONTEXT_WINDOW = 100000
const FEEDBACK_DISPLAY_DURATION_MS = 2200
const { t, te, locale } = useI18n()

const providers = ref<AIProvider[]>([])
const defaultProviderId = ref('')
const enabledProviderIds = ref<string[]>([])
const budgetLimit = ref('')
const editBudgetLimit = ref('')
const saving = ref(false)
const statusMsg = ref('')
const showKey = ref<Record<string, boolean>>({})
const newEmbeddingModelInput = ref('')
const newEmbeddingDimensionsInput = ref('')
const embeddingTestState = ref<Record<string, { running: boolean; ok?: boolean; dimensions?: number; latencyMs?: number; error?: string }>>({})
const searchQuery = ref('')
const selectedProviderId = ref('')
const selectedProvider = computed(() => providers.value.find(provider => provider.id === selectedProviderId.value) ?? null)
const editing = ref(false)
const editDraft = ref<AIProvider | null>(null)
const currentProvider = computed(() => editDraft.value ?? selectedProvider.value)
const GENERATION_SERVICE_BY_SECTION = { image: 'imageGeneration', video: 'videoGeneration', audio: 'audioGeneration' } as const
type GenerationSection = keyof typeof GENERATION_SERVICE_BY_SECTION
type GenerationServiceCapability = (typeof GENERATION_SERVICE_BY_SECTION)[GenerationSection]
type EditorSection = 'language' | 'embedding' | GenerationSection
const editorSection = ref<EditorSection>('language')
const generationModelNames = reactive<Record<GenerationServiceCapability, string>>({ imageGeneration: '', videoGeneration: '', audioGeneration: '' })
const IMAGE_CAPABILITIES = ['imageGeneration', 'imageEditing'] as const
const mediaLabel = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const modelSections = computed(() => [
  { id: 'language', label: mediaLabel('对话', 'Chat'), count: chatModelRows.value.length },
  { id: 'image', label: mediaLabel('图片生成', 'Images'), count: imageModelRows.value.length },
  { id: 'embedding', label: 'Embedding', count: embeddingModelRows.value.length },
  { id: 'video', label: mediaLabel('视频', 'Video'), count: videoModelRows.value.length },
  { id: 'audio', label: mediaLabel('音频', 'Audio'), count: audioModelRows.value.length }
] as const)
const visionUnderstandingLabel = computed(() => mediaLabel('视觉理解', 'Vision understanding'))
const videoReferenceInputLabel = computed(() => mediaLabel('视频参考输入', 'Video reference input'))
const chatModelRows = computed(() => currentProvider.value ? modelSettingsRows(currentProvider.value) : [])
const imageModelRows = computed(() => currentProvider.value ? generationModelRowsFor(currentProvider.value, 'imageGeneration') : [])
const videoModelRows = computed(() => currentProvider.value ? generationModelRowsFor(currentProvider.value, 'videoGeneration') : [])
const audioModelRows = computed(() => currentProvider.value ? generationModelRowsFor(currentProvider.value, 'audioGeneration') : [])
const embeddingModelRows = computed(() => currentProvider.value?.embeddingModels ?? [])
const languageOptions = computed(() => editDraft.value ? languageModels(editDraft.value) : [])
const draftVideoAdapter = computed(() => resolveVideoGenerationAdapter(editDraft.value?.videoAdapter, editDraft.value?.baseUrl))
const draftAudioAdapter = computed(() => resolveAudioGenerationAdapter(editDraft.value?.audioAdapter, editDraft.value?.apiProtocol || editDraft.value?.detectedApiProtocol))
const draftModelSections = computed(() => [
  { id: 'language', service: 'language', rows: chatModelRows.value },
  { id: 'image', service: 'imageGeneration', rows: imageModelRows.value }
] as const)
const draftMediaSections = computed(() => [
  { id: 'video', capability: 'videoGeneration', rows: videoModelRows.value },
  { id: 'audio', capability: 'audioGeneration', rows: audioModelRows.value }
] as const)

function videoReferenceInputState (model: string, capabilities?: GenerationCapabilities): boolean | undefined {
  if (hasGenerationCapability(model, 'videoGeneration', capabilities)) return supportsVideoReferenceInput(model, capabilities)
}

function modelSettingsRows (provider: AIProvider) {
  return provider.models.flatMap((model, index) => {
    const capabilities = provider.modelCapabilities?.[model]
    return isLanguageModel(model, capabilities) || !isGenerationModel(model, capabilities)
      ? [{ model, index }]
      : []
  })
}

function generationModelRowsFor (provider: AIProvider, capability: GenerationServiceCapability) {
  return provider.models.flatMap((model, index) => {
    const capabilities = provider.modelCapabilities?.[model]
    return isModelInGenerationService(model, capability, capabilities)
      ? [{ model, index, videoReferenceInput: capability === 'videoGeneration' ? videoReferenceInputState(model, capabilities) : undefined }]
      : []
  })
}

function isModelInGenerationService (model: string, capability: GenerationServiceCapability, capabilities?: GenerationCapabilities): boolean {
  return capability === 'imageGeneration'
    ? IMAGE_CAPABILITIES.some(imageCapability => hasGenerationCapability(model, imageCapability, capabilities))
    : hasGenerationCapability(model, capability, capabilities)
}

function capabilityLabel (capability: GenerationCapability) {
  if (capability === 'videoGeneration') return mediaLabel('视频生成', 'Video generation')
  if (capability === 'audioGeneration') return mediaLabel('音频生成', 'Audio generation')
  return t(`settings.provider.${capability}`)
}

const remoteModels = ref<string[]>([])
// Per-model declarations from the last catalog fetch (reasoning effort
// levels, context window); merged into the draft when models are added so
// requests follow what the gateway declares.
const remoteModelMetadata = ref<Record<string, { supportedReasoningEfforts: string[]; defaultReasoningEffort?: string; contextWindow?: number }>>({})
const selectedRemoteModels = ref<string[]>([])
const remoteModelsLoading = ref(false)
const remoteModelsError = ref('')
let remoteModelsTimer: number | undefined
let remoteModelsRequestId = 0
const detectionBusy = ref(false)
const detectionFailed = ref(false)
const detectionStatusMessage = ref('')
let lastDetectionKey = ''

// ── Built-in templates ───────────────────────────────────────────────────
// Read-only, listed apart from the user's providers. "Use" copies one into a
// real provider whose only missing field is the API key.
const selectedTemplateId = ref('')
const selectedTemplate = computed(() => selectedTemplateId.value ? getProviderTemplate(selectedTemplateId.value) ?? null : null)
const recommendedTemplate = computed(() => getRecommendedProviderTemplate())
/** Set after "Get a key" opened the vendor site; the next window focus checks the clipboard. */
const awaitingKeyFromWeb = ref(false)
const clipboardKeyCandidate = ref('')
const ignoredClipboardKeys = new Set<string>()
const keyInputRef = ref<HTMLInputElement | null>(null)

const filteredTemplates = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  const list = [...PROVIDER_TEMPLATES].sort((a, b) => a.order - b.order)
  if (!query) return list
  return list.filter(template =>
    template.name.toLowerCase().includes(query)
    || template.baseUrl.toLowerCase().includes(query)
    || template.models.some(model => model.id.toLowerCase().includes(query))
  )
})

function templateTagline (template: ProviderTemplate): string {
  const key = `settings.provider.templates.${template.id}.tagline`
  return te(key) ? t(key) : ''
}

function templateUsageCount (templateId: string): number {
  return providers.value.filter(provider => provider.templateId === templateId).length
}

function editDraftTemplate (): ProviderTemplate | null {
  const id = editDraft.value?.templateId
  return id ? getProviderTemplate(id) ?? null : null
}

/** Address or protocol no longer match the template the provider came from. */
const driftedFromTemplate = computed(() => {
  const draft = editDraft.value
  const template = editDraftTemplate()
  if (!draft || !template) return false
  return draft.baseUrl.trim() !== template.baseUrl || (draft.apiProtocol || '') !== template.apiProtocol
})

const editKeyPlaceholder = computed(() => editDraftTemplate()?.apiKeyPlaceholder || 'sk-...')
const editLinks = computed<ProviderTemplateLinks | null>(() => editDraft.value?.links || editDraftTemplate()?.links || null)

function uniqueProviderName (base: string): string {
  const taken = new Set(providers.value.map(provider => provider.name.trim().toLowerCase()))
  if (!taken.has(base.trim().toLowerCase())) return base
  for (let index = 2; index < 100; index++) {
    const candidate = `${base} ${index}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `${base} ${Date.now().toString(36)}`
}

function selectTemplate (id: string) {
  if (editing.value) return
  selectedTemplateId.value = id
  selectedProviderId.value = ''
}

/** Copy a template into a fresh provider draft; the user only has to paste a key. */
function useTemplate (template: ProviderTemplate) {
  if (editing.value) return
  const modelContextWindows: Record<string, number> = {}
  const modelPricing: Record<string, ModelPricingEntry> = {}
  const modelCapabilities: NonNullable<AIProvider['modelCapabilities']> = {}
  for (const model of template.models) {
    modelContextWindows[model.id] = model.contextWindow
    modelPricing[model.id] = clonePricing(model.pricing || getDefaultPricing(model.id))
    modelCapabilities[model.id] = {
      ...model.capabilities,
      imageGeneration: model.capabilities?.imageGeneration === true,
      imageEditing: model.capabilities?.imageEditing === true
    }
  }
  const id = `${template.id}_${Date.now().toString(36)}`
  editDraft.value = {
    id,
    name: uniqueProviderName(template.name),
    baseUrl: template.baseUrl,
    apiKey: '',
    catalogAccessKeyId: '',
    catalogSecretAccessKey: '',
    catalogEdition: 'personal',
    apiProtocol: template.apiProtocol,
    models: template.models.map(model => model.id),
    modelContextWindows,
    modelPricing,
    modelCapabilities,
    activeModel: template.defaultModel,
    enableThinking: true,
    templateId: template.id,
    links: { ...template.links }
  }
  selectedTemplateId.value = ''
  selectedProviderId.value = id
  editorSection.value = 'language'
  editBudgetLimit.value = budgetLimit.value
  editing.value = true
  resetRemoteModels()
  window.setTimeout(() => keyInputRef.value?.focus(), 0)
}

function restoreTemplateDefaults () {
  const draft = editDraft.value
  const template = editDraftTemplate()
  if (!draft || !template) return
  draft.baseUrl = template.baseUrl
  draft.apiProtocol = template.apiProtocol
  draft.links = { ...template.links }
}

async function openProviderLink (url: string | undefined, awaitKey = false) {
  if (!url || !window.electronAPI?.openExternalUrl) return
  try {
    const result = await window.electronAPI.openExternalUrl(url)
    if (!result.ok) {
      statusMsg.value = t('settings.provider.openExternalFailed')
      return
    }
    if (awaitKey) awaitingKeyFromWeb.value = true
  } catch {
    statusMsg.value = t('settings.provider.openExternalFailed')
  }
}

function openKeyPage () {
  const links = editLinks.value
  void openProviderLink(links?.apiKeys || links?.console || links?.homepage, true)
}

/** Back from the vendor site: offer to fill the key if the clipboard holds one. Never auto-fills. */
async function checkClipboardForKey () {
  if (!awaitingKeyFromWeb.value || !editing.value || !editDraft.value) return
  let text = ''
  try {
    text = (await navigator.clipboard?.readText?.()) || ''
  } catch {
    return
  }
  const candidate = text.trim()
  if (!candidate || ignoredClipboardKeys.has(candidate)) return
  if (!looksLikeApiKey(candidate, editDraftTemplate())) return
  if (editDraft.value.apiKey.trim() === candidate) return
  clipboardKeyCandidate.value = candidate
}

function fillClipboardKey () {
  if (!editDraft.value || !clipboardKeyCandidate.value) return
  editDraft.value.apiKey = clipboardKeyCandidate.value
  clipboardKeyCandidate.value = ''
  awaitingKeyFromWeb.value = false
}

function ignoreClipboardKey () {
  if (clipboardKeyCandidate.value) ignoredClipboardKeys.add(clipboardKeyCandidate.value)
  clipboardKeyCandidate.value = ''
}

function onWindowFocus () {
  void checkClipboardForKey()
}

watch(() => props.useTemplate, (id) => {
  if (!id) return
  const template = getProviderTemplate(id)
  if (template) {
    if (editing.value) cancelEdit()
    useTemplate(template)
  }
  emit('templateConsumed')
}, { immediate: true })

const filteredProviders = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  if (!query) return providers.value

  return providers.value.filter(provider => {
    return provider.name.toLowerCase().includes(query)
      || provider.baseUrl.toLowerCase().includes(query)
      || provider.models.some(model => model.toLowerCase().includes(query))
  })
})

watch(selectedProviderId, () => {
  if (!editing.value) editorSection.value = modelSections.value.find(section => section.count > 0)?.id ?? 'language'
})

const videoAdapterLabels = computed<Record<VideoGenerationAdapter, string>>(() => ({
  ark: mediaLabel('火山方舟 / BytePlus Ark', 'Volcengine / BytePlus Ark'),
  'new-api': 'New API',
  'openai-compatible': mediaLabel('OpenAI 兼容视频', 'OpenAI-compatible video')
}))
const audioAdapterLabels = computed<Record<AudioGenerationAdapter, string>>(() => ({
  'openai-speech': mediaLabel('OpenAI 兼容语音', 'OpenAI-compatible speech'),
  'new-api': mediaLabel('New API 语音', 'New API speech'),
  'ark-agent-plan': mediaLabel('火山方舟 Agent Plan TTS', 'Volcengine Ark Agent Plan TTS')
}))

const overviewProtocol = computed(() => {
  const provider = selectedProvider.value
  if (!provider) return null
  if (editorSection.value === 'video') {
    const adapter = resolveVideoGenerationAdapter(provider.videoAdapter, provider.baseUrl)
    return { label: mediaLabel('视频接口协议', 'Video API protocol'), value: adapter ? videoAdapterLabels.value[adapter] : '—' }
  }
  if (editorSection.value === 'audio') {
    const adapter = resolveAudioGenerationAdapter(provider.audioAdapter, provider.apiProtocol || provider.detectedApiProtocol)
    return { label: mediaLabel('音频接口协议', 'Audio API protocol'), value: adapter ? audioAdapterLabels.value[adapter] : '—' }
  }
  return null
})

const overviewModels = computed(() => {
  const provider = selectedProvider.value
  if (!provider || editing.value) return []
  const section = editorSection.value
  if (section === 'embedding') {
    return embeddingModelRows.value.map(row => ({
      name: row.id,
      isDefault: false,
      tags: [],
      fields: [
        { label: t('settings.provider.embeddingDimensions'), value: row.dimensions?.toLocaleString(locale.value) ?? mediaLabel('自动', 'Auto') },
        { label: t('settings.provider.embeddingDistance'), value: row.distance ?? 'cosine' }
      ]
    }))
  }

  const rows = { language: chatModelRows.value, image: imageModelRows.value, video: videoModelRows.value, audio: audioModelRows.value }[section]
  return rows.map(({ model }) => {
    const capabilities = provider.modelCapabilities?.[model]
    const tags: string[] = []
    if (section === 'image') {
      for (const capability of IMAGE_CAPABILITIES) {
        if (hasGenerationCapability(model, capability, capabilities)) tags.push(capabilityLabel(capability))
      }
    }
    if (capabilities?.visionUnderstanding) tags.push(visionUnderstandingLabel.value)
    const persistent = section === 'language' && isModelPersistentReasoningEnabled(provider, model)
    if (persistent) {
      tags.push(t('settings.provider.persistentReasoning'))
    }
    if (section !== 'language' && isLanguageModel(model, capabilities)) tags.push(mediaLabel('同时用于对话', 'Also use for chat'))
    if (section === 'video' && resolveVideoGenerationAdapter(provider.videoAdapter, provider.baseUrl) === 'ark' && videoReferenceInputState(model, capabilities)) {
      tags.push(videoReferenceInputLabel.value)
    }

    const fields: { label: string; value: string }[] = []
    if (section === 'language' || section === 'image') {
      const pricing = getPricing(provider, model)
      const supported = declaredReasoningLevelsLabel(provider, model)
      fields.push(
        { label: mediaLabel('上下文窗口', 'Context window'), value: formatContextWindow(getCtx(provider, model)) },
        { label: t('settings.provider.inputPrice'), value: formatPricing(pricing.inputPerMillion) },
        { label: t('settings.provider.outputPrice'), value: formatPricing(pricing.outputPerMillion) },
        { label: t('settings.provider.cacheRead'), value: formatPricing(pricing.cacheReadPerMillion) }
      )
      fields.push({ label: t('settings.provider.reasoningLevelLabel'), value: formatAllowedEfforts(provider, model) })
      if (supported) fields.push({ label: t('settings.provider.reasoningLevelsSupported'), value: supported })
    }
    return { name: model, isDefault: section === 'language' && model === provider.activeModel, tags, fields }
  })
})

const remoteModelOptions = computed(() => {
  if (!editDraft.value) return []
  const configured = {
    language: chatModelRows.value.map(row => row.model),
    image: imageModelRows.value.map(row => row.model),
    embedding: embeddingModelRows.value.map(row => row.id),
    video: videoModelRows.value.map(row => row.model),
    audio: audioModelRows.value.map(row => row.model)
  }[editorSection.value]
  const ids = new Set(configured)
  const catalog = remoteModels.value.length ? remoteModels.value : [...new Set([
    ...(editDraft.value?.models ?? []), ...embeddingModelRows.value.map(row => row.id)
  ])]
  return catalog.filter(model => !ids.has(model)).map(model => ({ value: model, label: model }))
})

watch(remoteModelOptions, options => {
  const available = new Set(options.map(option => option.value))
  selectedRemoteModels.value = selectedRemoteModels.value.filter(model => available.has(model))
})

/** Trigger text for the remote-model picker; says so when every fetched model is already configured. */
const remoteModelsPlaceholder = computed(() => {
  if (remoteModelsLoading.value) return t('settings.provider.remoteModelsLoading')
  if (remoteModels.value.length > 0 && remoteModelOptions.value.length === 0) return t('settings.provider.remoteModelsAllAdded')
  if (!remoteModels.value.length && remoteModelOptions.value.length) return t('settings.provider.configuredModelsPlaceholder')
  return t('settings.provider.remoteModelsPlaceholder')
})

const isArkAgentPlanProvider = computed(() => isArkAgentPlanUrl(editDraft.value?.baseUrl || ''))

function isArkAgentPlanUrl (baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim())
    return url.hostname.startsWith('ark.')
      && url.hostname.endsWith('.volces.com')
      && /\/api\/plan\/v\d+\/?$/i.test(url.pathname)
  } catch {
    return false
  }
}

const canFetchRemoteModels = computed(() => {
  const draft = editDraft.value
  if (!draft?.baseUrl.trim()) return false
  return Boolean(draft.apiKey.trim()) || Boolean(
    isArkAgentPlanProvider.value && draft.catalogAccessKeyId?.trim() && draft.catalogSecretAccessKey?.trim()
  )
})

// Per-model reasoning strength: a custom multi-select dropdown (cc-switch
// style) where every level is picked by default and unchecking levels narrows
// the request-time clamp domain. Level values stay as the raw gateway strings
// (low/medium/high/max) — the English original matches what APIs accept.
function declaredReasoningLevels (provider: AIProvider, model: string): string[] {
  return provider.modelCapabilities?.[model]?.reasoningEfforts || []
}

function declaredReasoningLevelsLabel (provider: AIProvider, model: string): string {
  return declaredReasoningLevels(provider, model).join('/')
}

/** Selectable universe per model: gateway-declared levels, or the full
 *  canonical enum for gateways without metadata. */
function modelEffortUniverse (provider: AIProvider, model: string): string[] {
  const declared = provider.modelCapabilities?.[model]?.reasoningEfforts
  return declared?.length ? [...declared] : [...REASONING_CANONICAL_LEVELS]
}

/** Read-only summary: "全部档位" when unrestricted, otherwise the picked list. */
function formatAllowedEfforts (provider: AIProvider, model: string): string {
  const universe = modelEffortUniverse(provider, model)
  if (universe.length === 0) return t('settings.provider.effortNoLevels')
  const allowed = provider.modelCapabilities?.[model]?.allowedReasoningEfforts
  if (!allowed?.length) return t('settings.provider.effortAllLevels')
  const picked = allowed.filter(level => universe.includes(level))
  return picked.length > 0 ? picked.join('/') : t('settings.provider.effortAllLevels')
}

// Multi-select in the models table (cc-switch style): checked rows feed the
// batch bar — set reasoning strength or remove every selected model at once.
const selectedModelNames = ref<string[]>([])

const allModelsSelected = computed(() => {
  const models = languageOptions.value
  return models.length > 0 && selectedModelNames.value.length === models.length
})

const someModelsSelected = computed(() => selectedModelNames.value.length > 0 && !allModelsSelected.value)

function toggleAllModels (): void {
  const models = languageOptions.value
  if (!models || models.length === 0) return
  selectedModelNames.value = allModelsSelected.value ? [] : [...models]
}

function clearModelSelection (): void {
  selectedModelNames.value = []
  batchEffortSelection.value = undefined
}

// Batch effort multi-pick: the dropdown universe is the union of the selected
// models' level sets; applying writes the pick intersected with each model's
// own universe (a level one gateway never declares stays unavailable there).
const batchEffortSelection = ref<string[] | undefined>(undefined)

const batchEffortUniverse = computed(() => {
  const draft = editDraft.value
  if (!draft) return []
  const union = new Set<string>()
  for (const model of selectedModelNames.value) {
    for (const level of modelEffortUniverse(draft, model)) union.add(level)
  }
  return REASONING_CANONICAL_LEVELS.filter(level => union.has(level))
})

function applyBatchAllowedEfforts (): void {
  const draft = editDraft.value
  if (!draft || selectedModelNames.value.length === 0) return
  const picked = batchEffortSelection.value?.length ? batchEffortSelection.value : undefined
  let applied = 0
  for (const model of selectedModelNames.value) {
    if (!draft.models.includes(model)) continue
    if (!draft.modelCapabilities) draft.modelCapabilities = {}
    const caps = draft.modelCapabilities[model] ||
      (draft.modelCapabilities[model] = { imageGeneration: false, imageEditing: false })
    const universe = modelEffortUniverse(draft, model)
    const next = picked ? picked.filter(level => universe.includes(level)) : undefined
    // A pick covering the whole universe is stored as "no restriction".
    caps.allowedReasoningEfforts = next && next.length < universe.length ? next : undefined
    applied += 1
  }
  batchEffortSelection.value = undefined
  if (applied > 0) statusMsg.value = t('settings.provider.batchEffortApplied', { count: applied })
}

function removeSelectedModels (): void {
  const draft = editDraft.value
  if (!draft || selectedModelNames.value.length === 0) return
  const removed = selectedModelNames.value.filter(model => draft.models.includes(model))
  for (const model of removed) removeModelFromService(draft.models.indexOf(model), 'language')
  clearModelSelection()
  statusMsg.value = t('settings.provider.batchModelsRemoved', { count: removed.length })
}

// Inline model rename: the name keys every per-model record, so a rename
// migrates context windows, pricing, capabilities and the active-model
// reference together with the list entry.
const renamingModelIndex = ref(-1)
const renamingModelName = ref('')
const renameInputRef = ref<HTMLInputElement | null>(null)

function startRenameModel (index: number): void {
  const draft = editDraft.value
  if (!draft || !draft.models[index]) return
  renamingModelIndex.value = index
  renamingModelName.value = draft.models[index]
  void nextTick(() => {
    renameInputRef.value?.focus()
    renameInputRef.value?.select()
  })
}

function cancelRenameModel (): void {
  renamingModelIndex.value = -1
  renamingModelName.value = ''
}

function confirmRenameModel (index: number): void {
  if (renamingModelIndex.value !== index) return
  const draft = editDraft.value
  const oldName = draft?.models[index]
  const newName = renamingModelName.value.trim()
  if (draft && oldName && newName && newName !== oldName && !draft.models.includes(newName)) {
    draft.models[index] = newName
    if (draft.modelContextWindows && oldName in draft.modelContextWindows) {
      draft.modelContextWindows[newName] = draft.modelContextWindows[oldName]
      delete draft.modelContextWindows[oldName]
    }
    if (draft.modelPricing && oldName in draft.modelPricing) {
      draft.modelPricing[newName] = draft.modelPricing[oldName]
      delete draft.modelPricing[oldName]
    }
    if (draft.modelCapabilities && oldName in draft.modelCapabilities) {
      draft.modelCapabilities[newName] = draft.modelCapabilities[oldName]
      delete draft.modelCapabilities[oldName]
    }
    if (draft.activeModel === oldName) draft.activeModel = newName
    const selectionIndex = selectedModelNames.value.indexOf(oldName)
    if (selectionIndex >= 0) selectedModelNames.value.splice(selectionIndex, 1, newName)
  }
  renamingModelIndex.value = -1
  renamingModelName.value = ''
}

watch(editorSection, () => {
  if (renamingModelIndex.value >= 0) confirmRenameModel(renamingModelIndex.value)
  selectedRemoteModels.value = []
})

/** v-model target for the per-model effort multi-select; undefined = all. */
function updateModelAllowedEfforts (model: string, value: string[] | undefined): void {
  const draft = editDraft.value
  if (!draft || !draft.models.includes(model)) return
  if (!draft.modelCapabilities) draft.modelCapabilities = {}
  const caps = draft.modelCapabilities[model] ||
    (draft.modelCapabilities[model] = { imageGeneration: false, imageEditing: false })
  caps.allowedReasoningEfforts = value?.length ? [...value] : undefined
}

function canUsePersistentReasoning (provider: AIProvider, model: string): boolean {
  return isLanguageModel(model, provider.modelCapabilities?.[model]) &&
    supportsPersistentReasoning(model, provider.apiProtocol || provider.detectedApiProtocol)
}

function isModelPersistentReasoningEnabled (provider: AIProvider, model: string): boolean {
  return provider.enableThinking === true && provider.modelCapabilities?.[model]?.persistentReasoning === true &&
    canUsePersistentReasoning(provider, model)
}

function updateModelPersistentReasoning (model: string, enabled: boolean): void {
  const draft = editDraft.value
  if (!draft?.models.includes(model) || !canUsePersistentReasoning(draft, model)) return
  const capabilities = draft.modelCapabilities ??= {}
  capabilities[model] = { ...getModelCapabilities(draft, model), persistentReasoning: enabled }
}

/** Select proxy with '' meaning "auto-detect via protocol probing". */
const editApiProtocol = computed<'' | 'openai-chat' | 'openai-responses' | 'anthropic'>({
  get: () => editDraft.value?.apiProtocol ?? '',
  set: (value) => {
    if (editDraft.value) {
      editDraft.value.apiProtocol = value
    }
  }
})

function protocolDisplayName (protocol: 'openai-chat' | 'openai-responses' | 'anthropic'): string {
  if (protocol === 'anthropic') return t('settings.provider.apiProtocolAnthropic')
  if (protocol === 'openai-responses') return t('settings.provider.apiProtocolOpenAIResponses')
  return t('settings.provider.apiProtocolOpenAIChat')
}

function providerProtocolLabel (provider: AIProvider): string {
  if (provider.apiProtocol === 'anthropic') return t('settings.provider.apiProtocolAnthropic')
  if (provider.apiProtocol === 'openai-responses') return t('settings.provider.apiProtocolOpenAIResponses')
  if (provider.apiProtocol === 'openai-chat') return t('settings.provider.apiProtocolOpenAIChat')
  if (provider.detectedApiProtocol) {
    return `${t('settings.provider.apiProtocolAuto')} · ${protocolDisplayName(provider.detectedApiProtocol)}`
  }
  return t('settings.provider.apiProtocolAuto')
}

// The main process backfills gateway metadata (declared reasoning levels,
// context windows) asynchronously; picking up the broadcast keeps an open
// panel from re-saving stale capabilities over the refreshed ones. An
// in-progress edit draft is left alone — reopening hydrates fresh data.
let providersChangedCleanup: (() => void) | null = null

onMounted(async () => {
  window.addEventListener('focus', onWindowFocus)
  providersChangedCleanup = window.electronAPI?.onProvidersChanged?.(() => {
    if (!editing.value) void loadSettings()
  }) || null
  await loadSettings()
})

onBeforeUnmount(() => {
  window.removeEventListener('focus', onWindowFocus)
  providersChangedCleanup?.()
  if (remoteModelsTimer !== undefined) window.clearTimeout(remoteModelsTimer)
  remoteModelsRequestId += 1
})

watch(
  () => [editDraft.value?.baseUrl.trim() ?? '', editDraft.value?.apiKey.trim() ?? '', editDraft.value?.apiProtocol ?? '', editDraft.value?.catalogAccessKeyId?.trim() ?? '', editDraft.value?.catalogSecretAccessKey?.trim() ?? ''],
  ([baseUrl, apiKey, , catalogAccessKeyId, catalogSecretAccessKey]) => {
    if (remoteModelsTimer !== undefined) window.clearTimeout(remoteModelsTimer)
    remoteModelsRequestId += 1
    remoteModels.value = []
    remoteModelMetadata.value = {}
    selectedRemoteModels.value = []
    remoteModelsError.value = ''
    remoteModelsLoading.value = false
    const canUseArkCatalogAuth = isArkAgentPlanUrl(baseUrl) && Boolean(catalogAccessKeyId && catalogSecretAccessKey)
    if (!editing.value || !baseUrl || (!apiKey && !canUseArkCatalogAuth)) return
    remoteModelsTimer = window.setTimeout(() => void fetchRemoteModels(), 700)
  }
)

// A cached detection result is only valid for the exact endpoint + key it
// probed; clear it as soon as either changes. The opening transition (empty
// sentinel → loaded values) must not clear a pinned result.
watch(
  () => [editDraft.value?.baseUrl.trim() ?? '', editDraft.value?.apiKey.trim() ?? ''],
  ([baseUrl, apiKey], [prevBaseUrl, prevApiKey]) => {
    if (!prevBaseUrl && !prevApiKey) return
    if (baseUrl === prevBaseUrl && apiKey === prevApiKey) return
    if (editDraft.value) editDraft.value.detectedApiProtocol = undefined
    detectionBusy.value = false
    detectionFailed.value = false
    detectionStatusMessage.value = ''
    lastDetectionKey = ''
  }
)

async function fetchRemoteModels () {
  const draft = editDraft.value
  if (!draft?.baseUrl.trim() || !canFetchRemoteModels.value || !window.electronAPI?.fetchProviderModels) return

  if (remoteModelsTimer !== undefined) {
    window.clearTimeout(remoteModelsTimer)
    remoteModelsTimer = undefined
  }
  const requestId = ++remoteModelsRequestId
  remoteModelsLoading.value = true
  remoteModelsError.value = ''
  try {
    const result = await window.electronAPI.fetchProviderModels({
      providerId: draft.id,
      baseUrl: draft.baseUrl.trim(),
      apiKey: draft.apiKey.trim(),
      apiProtocol: draft.apiProtocol || draft.detectedApiProtocol || '',
      catalogAccessKeyId: draft.catalogAccessKeyId?.trim(),
      catalogSecretAccessKey: draft.catalogSecretAccessKey?.trim(),
      catalogEdition: draft.catalogEdition || 'personal'
    })
    if (requestId !== remoteModelsRequestId) return
    remoteModels.value = result.models
    remoteModelMetadata.value = result.modelMetadata || {}
    selectedRemoteModels.value = []
    // With models available the auto protocol can be probed and pinned.
    void runDetection('auto')
  } catch (err) {
    if (requestId !== remoteModelsRequestId) return
    remoteModels.value = []
    remoteModelMetadata.value = {}
    selectedRemoteModels.value = []
    const message = (err as Error).message
    remoteModelsError.value = isArkAgentPlanProvider.value && /Required authenticated query context is missing|requires Volcengine Access Key ID/i.test(message)
      ? t('settings.provider.catalogAuthRequired')
      : message
  } finally {
    if (requestId === remoteModelsRequestId) remoteModelsLoading.value = false
  }
}

/**
 * Probe-based protocol detection: the Rust harness sends the minimal message
 * "hi" through Responses → Chat Completions → Anthropic and pins the first
 * protocol that answers correctly.
 */
async function runDetection (trigger: 'auto' | 'manual') {
  const draft = editDraft.value
  if (!draft || detectionBusy.value) return
  // Detection only applies to the auto mode; an explicit protocol wins.
  if (draft.apiProtocol) return
  if (!window.electronAPI?.detectProviderProtocol) {
    if (trigger === 'manual') {
      detectionFailed.value = true
      detectionStatusMessage.value = t('settings.provider.detectUnavailable')
    }
    return
  }
  const baseUrl = draft.baseUrl.trim()
  const apiKey = draft.apiKey.trim()
  const candidates = languageModels(draft)
  const model = candidates.find(item => item === draft.activeModel) || candidates[0] || remoteModels.value.find(item => isLanguageModel(item)) || ''
  if (trigger === 'manual' && (!baseUrl || !apiKey || !model)) {
    detectionFailed.value = true
    detectionStatusMessage.value = t('settings.provider.detectNeedsInput')
    return
  }
  if (!baseUrl || !apiKey || !model) return
  const key = `${baseUrl}|${apiKey}|${model}`
  if (trigger === 'auto' && key === lastDetectionKey) return
  lastDetectionKey = key

  detectionBusy.value = true
  detectionFailed.value = false
  detectionStatusMessage.value = ''
  try {
    const result = await window.electronAPI.detectProviderProtocol({ baseUrl, apiKey, model })
    if (result.protocol) {
      draft.detectedApiProtocol = result.protocol
      detectionStatusMessage.value = t('settings.provider.detectedAs', { protocol: protocolDisplayName(result.protocol) })
    } else {
      draft.detectedApiProtocol = undefined
      detectionFailed.value = true
      const failures = result.probes
        .filter(probe => !probe.ok && probe.error)
        .map(probe => `${protocolLabelShort(probe.protocol)}: ${probe.error}`)
        .join(' · ')
      detectionStatusMessage.value = t('settings.provider.detectFailed', { detail: failures || t('settings.provider.detectFailedNoDetail') })
    }
  } catch (err) {
    draft.detectedApiProtocol = undefined
    detectionFailed.value = true
    detectionStatusMessage.value = (err as Error).message
  } finally {
    detectionBusy.value = false
  }
}

function protocolLabelShort (protocol: string): string {
  if (protocol === 'anthropic') return 'Anthropic'
  if (protocol === 'openai-responses') return 'Responses'
  if (protocol === 'openai-chat') return 'Chat Completions'
  return protocol || '?'
}

function clonePricing (pricing?: Partial<ModelPricing> | Partial<ModelPricingEntry>): ModelPricingEntry {
  return {
    inputPerMillion: Number.isFinite(Number(pricing?.inputPerMillion)) ? Number(pricing?.inputPerMillion) : 0,
    outputPerMillion: Number.isFinite(Number(pricing?.outputPerMillion)) ? Number(pricing?.outputPerMillion) : 0,
    cacheReadPerMillion: Number.isFinite(Number(pricing?.cacheReadPerMillion)) ? Number(pricing?.cacheReadPerMillion) : 0
  }
}

function getDefaultPricing (model: string): ModelPricingEntry {
  return clonePricing(resolveDefaultModelPricing(model))
}

function buildPricingMap (settings: CostSettings): Record<string, ModelPricingEntry> {
  return settings.modelPricing.reduce<Record<string, ModelPricingEntry>>((acc, entry) => {
    if (!entry.model) return acc
    acc[entry.model] = clonePricing(entry)
    return acc
  }, {})
}

function hydrateProvider (provider: AIProvider, pricingMap: Record<string, ModelPricingEntry>): AIProvider {
  const modelPricing: Record<string, ModelPricingEntry> = {}
  const modelCapabilities: NonNullable<AIProvider['modelCapabilities']> = {}
  for (const model of provider.models) {
    modelPricing[model] = clonePricing(pricingMap[model] || provider.modelPricing?.[model] || getDefaultPricing(model))
    modelCapabilities[model] = getModelCapabilities(provider, model)
  }

  return {
    ...provider,
    models: [...provider.models],
    modelContextWindows: { ...(provider.modelContextWindows || {}) },
    modelCapabilities,
    modelPricing,
    embeddingModels: (provider.embeddingModels || []).map(row => ({ ...row }))
  }
}

async function loadSettings () {
  if (!window.electronAPI?.getProviders || !window.electronAPI?.getCostSettings) return

  try {
    const [providersConfig, costSettings] = await Promise.all([
      window.electronAPI.getProviders(),
      window.electronAPI.getCostSettings()
    ])

    const pricingMap = buildPricingMap(costSettings)
    providers.value = providersConfig.providers.map(provider => hydrateProvider(provider, pricingMap))
    enabledProviderIds.value = [...providersConfig.enabledProviderIds]
    const languageDefaults = providers.value.filter(provider => languageModels(provider).length)
    defaultProviderId.value = languageDefaults.some(provider => provider.id === providersConfig.activeProviderId)
      ? providersConfig.activeProviderId
      : languageDefaults.find(provider => enabledProviderIds.value.includes(provider.id))?.id ?? languageDefaults[0]?.id ?? ''
    budgetLimit.value = costSettings.budgetLimit != null ? String(costSettings.budgetLimit) : ''

    if (providers.value.length > 0) {
      if (!selectedTemplateId.value && !editing.value && !providers.value.some(provider => provider.id === selectedProviderId.value)) {
        selectedProviderId.value = providers.value[0].id
      }
    } else if (!editing.value) {
      selectedProviderId.value = ''
    }
  } catch (err) {
    statusMsg.value = t('settings.provider.loadFailed', { message: (err as Error).message })
  }
}

function isEnabled (id: string): boolean {
  return enabledProviderIds.value.includes(id)
}

function isDefault (id: string): boolean {
  return defaultProviderId.value === id
}

function getOrderedEnabledIds (nextIds: string[]): string[] {
  return Array.from(new Set(nextIds.filter(id => providers.value.some(provider => provider.id === id))))
}

function selectProvider (id: string) {
  if (editing.value) return
  selectedTemplateId.value = ''
  selectedProviderId.value = id
}

function startAdd () {
  const id = 'provider_' + Date.now().toString(36)
  cancelRenameModel()
  editDraft.value = {
    id,
    name: '',
    baseUrl: '',
    apiKey: '',
    catalogAccessKeyId: '',
    catalogSecretAccessKey: '',
    catalogEdition: 'personal',
    models: [],
    modelContextWindows: {},
    modelPricing: {},
    modelCapabilities: {},
    embeddingModels: [],
    activeModel: '',
    enableThinking: true
  }
  selectedTemplateId.value = ''
  selectedProviderId.value = id
  editorSection.value = 'language'
  editBudgetLimit.value = budgetLimit.value
  editing.value = true
  cancelRenameModel()
  cancelModelDraft()
  resetRemoteModels()
}

function startEdit () {
  const provider = selectedProvider.value
  if (!provider) return
  cancelRenameModel()
  cancelModelDraft()

  const modelPricing: Record<string, ModelPricingEntry> = {}
  const modelCapabilities: NonNullable<AIProvider['modelCapabilities']> = {}
  for (const model of provider.models) {
    modelPricing[model] = clonePricing(provider.modelPricing?.[model] || getDefaultPricing(model))
    // getModelCapabilities carries the reasoning-effort declarations and the
    // per-model chosen strength; rebuilding them here would silently drop
    // them on the next save.
    modelCapabilities[model] = getModelCapabilities(provider, model)
  }

  editDraft.value = {
    ...provider,
    catalogAccessKeyId: '',
    catalogSecretAccessKey: '',
    catalogEdition: provider.catalogEdition || 'personal',
    models: [...provider.models],
    modelContextWindows: { ...(provider.modelContextWindows || {}) },
    modelCapabilities,
    modelPricing,
    embeddingModels: (provider.embeddingModels || []).map(row => ({ ...row }))
  }
  editBudgetLimit.value = budgetLimit.value
  editing.value = true
  resetRemoteModels()
}

function cancelEdit () {
  const draftId = editDraft.value?.id
  if (draftId && !providers.value.find(provider => provider.id === draftId)) {
    selectedProviderId.value = providers.value[0]?.id || ''
  }
  editDraft.value = null
  editing.value = false
  awaitingKeyFromWeb.value = false
  clipboardKeyCandidate.value = ''
  cancelModelDraft()
  resetRemoteModels()
}

function addModelByName (model: string): boolean {
  const draft = editDraft.value
  if (!draft || !model || chatModelRows.value.some(row => row.model === model)) return false
  if (draft.models.includes(model)) {
    setModelCapability(model, 'languageModel', true)
  } else {
    appendModel(draft, model)
    setModelCapability(model, 'languageModel', true)
    const metadata = remoteModelMetadata.value[model]
    const defaultEffort = metadata?.defaultReasoningEffort
    if (defaultEffort && metadata?.supportedReasoningEfforts.includes(defaultEffort)) {
      draft.modelCapabilities![model].reasoningEffort = defaultEffort as NonNullable<AIProvider['modelCapabilities']>[string]['reasoningEffort']
    }
  }
  return true
}

function appendModel (draft: AIProvider, model: string) {
  draft.models.push(model)
  const contextWindows = draft.modelContextWindows ??= {}
  const pricing = draft.modelPricing ??= {}
  const capabilities = draft.modelCapabilities ??= {}
  const metadata = remoteModelMetadata.value[model]
  contextWindows[model] = metadata?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  pricing[model] = getDefaultPricing(model)
  capabilities[model] = {
    imageGeneration: false,
    imageEditing: false,
    ...(metadata?.supportedReasoningEfforts?.length ? { reasoningEfforts: [...metadata.supportedReasoningEfforts] } : {}),
    ...(metadata?.defaultReasoningEffort ? { defaultReasoningEffort: metadata.defaultReasoningEffort } : {})
  }
}

// In-table draft row: one blank, fully editable model row appended to the
// table. Enter commits it (and blanks the row for the next rapid add);
// Esc or × dismisses it; the form's save button commits a pending row.
const modelDraftActive = ref(false)
const modelDraftNameInputRef = ref<HTMLInputElement | null>(null)
const modelDraft = reactive({
  name: '',
  contextK: '',
  inputPerMillion: '',
  outputPerMillion: '',
  cacheReadPerMillion: ''
})

// Effort multi-pick made while the draft card is open; carried into the
// committed model. undefined = all levels allowed (default).
const modelDraftAllowedEfforts = ref<string[] | undefined>(undefined)

function blankModelDraft (): void {
  modelDraft.name = ''
  modelDraft.contextK = ''
  modelDraft.inputPerMillion = ''
  modelDraft.outputPerMillion = ''
  modelDraft.cacheReadPerMillion = ''
  modelDraftAllowedEfforts.value = undefined
}

/** Draft-card effort universe: remote metadata for the typed name, else canonical. */
const draftEffortUniverse = computed(() => {
  const name = modelDraft.name.trim()
  const declared = name ? remoteModelMetadata.value[name]?.supportedReasoningEfforts : undefined
  return declared?.length ? [...declared] : [...REASONING_CANONICAL_LEVELS]
})

function beginModelDraft (): void {
  modelDraftActive.value = true
  void nextTick(() => modelDraftNameInputRef.value?.focus())
}

function cancelModelDraft (): void {
  modelDraftActive.value = false
  blankModelDraft()
}

function parseDraftNumber (value: string): number | undefined {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function confirmModelDraft (): void {
  const draft = editDraft.value
  const name = modelDraft.name.trim()
  if (!draft || !name) return
  if (chatModelRows.value.some(row => row.model === name)) {
    statusMsg.value = t('settings.provider.modelExists')
    return
  }
  if (!draft.models.includes(name)) appendModel(draft, name)
  const contextWindows = draft.modelContextWindows ??= {}
  const pricing = draft.modelPricing ??= {}
  const modelCapabilities = draft.modelCapabilities ??= {}
  const contextK = parseDraftNumber(modelDraft.contextK)
  if (contextK !== undefined && contextK > 0) contextWindows[name] = Math.round(contextK * CONTEXT_WINDOW_UNIT)
  const fallbackPricing = getPricing(draft, name)
  pricing[name] = {
    inputPerMillion: parseDraftNumber(modelDraft.inputPerMillion) ?? fallbackPricing.inputPerMillion,
    outputPerMillion: parseDraftNumber(modelDraft.outputPerMillion) ?? fallbackPricing.outputPerMillion,
    cacheReadPerMillion: parseDraftNumber(modelDraft.cacheReadPerMillion) ?? fallbackPricing.cacheReadPerMillion
  }
  const prePicked = modelDraftAllowedEfforts.value
  modelCapabilities[name] = { ...getModelCapabilities(draft, name), languageModel: true }
  // Levels picked while the draft card was open carry into the committed
  // model, intersected with what the gateway declares for it.
  if (prePicked?.length) {
    const universe = modelEffortUniverse(draft, name)
    const next = prePicked.filter(level => universe.includes(level))
    if (next.length > 0 && next.length < universe.length) {
      modelCapabilities[name].allowedReasoningEfforts = next
    }
  }
  normalizeDraftLanguageModel()
  statusMsg.value = ''
  blankModelDraft()
  void nextTick(() => modelDraftNameInputRef.value?.focus())
}

function addEmbeddingModelById (id: string, dimensions?: number): boolean {
  const draft = editDraft.value
  const model = id.trim()
  if (!draft || !model) return false
  if (!draft.embeddingModels) draft.embeddingModels = []
  if (draft.embeddingModels.some(row => row.id === model)) return false
  draft.embeddingModels.push({ id: model, ...(dimensions ? { dimensions } : {}) })
  return true
}

function addGenerationModelByName (name: string, capability: GenerationServiceCapability): boolean {
  const draft = editDraft.value
  const model = name.trim()
  if (!draft || !model) return false
  const configured = draft.models.includes(model)
  if (configured && isModelInGenerationService(model, capability, draft.modelCapabilities?.[model])) return false
  const languageModel = configured && isLanguageModel(model, draft.modelCapabilities?.[model])
  if (!configured) appendModel(draft, model)
  const capabilities = draft.modelCapabilities ??= {}
  capabilities[model] = { ...getModelCapabilities(draft, model), languageModel, [capability]: true }
  normalizeDraftLanguageModel()
  return true
}

function addSelectedRemoteModels () {
  const section = editorSection.value
  let added = 0
  for (const model of selectedRemoteModels.value) {
    if (section === 'embedding') {
      if (addEmbeddingModelById(model)) added += 1
    } else if (section === 'language') {
      if (addModelByName(model)) added += 1
    } else if (addGenerationModelByName(model, GENERATION_SERVICE_BY_SECTION[section])) {
      added += 1
    }
  }
  selectedRemoteModels.value = []
  const message = remoteModels.value.length ? 'remoteModelsAdded' : 'configuredModelsAdded'
  statusMsg.value = added > 0 ? t(`settings.provider.${message}`, { count: added }) : ''
}

function resetRemoteModels () {
  for (const capability of Object.values(GENERATION_SERVICE_BY_SECTION)) generationModelNames[capability] = ''
  newEmbeddingModelInput.value = ''
  newEmbeddingDimensionsInput.value = ''
  embeddingTestState.value = {}
  if (remoteModelsTimer !== undefined) {
    window.clearTimeout(remoteModelsTimer)
    remoteModelsTimer = undefined
  }
  remoteModelsRequestId += 1
  remoteModels.value = []
  remoteModelMetadata.value = {}
  selectedRemoteModels.value = []
  remoteModelsLoading.value = false
  remoteModelsError.value = ''
  // Entering/leaving the edit form invalidates the models-table selection.
  clearModelSelection()
}

function removeModelFromService (index: number, service: 'language' | GenerationServiceCapability) {
  const draft = editDraft.value
  const model = draft?.models[index]
  if (!draft || !model) return
  const capabilities = { ...getModelCapabilities(draft, model), languageModel: isLanguageModel(model, draft.modelCapabilities?.[model]) }
  if (service === 'language') {
    capabilities.languageModel = false
  } else if (service === 'imageGeneration') {
    capabilities.imageGeneration = false
    capabilities.imageEditing = false
  } else {
    capabilities[service] = false
    if (service === 'videoGeneration') delete capabilities.videoReferenceInput
  }
  if (capabilities.languageModel || isGenerationModel(model, capabilities)) {
    const modelCapabilities = draft.modelCapabilities ??= {}
    modelCapabilities[model] = capabilities
  } else {
    draft.models.splice(index, 1)
    if (draft.modelContextWindows) delete draft.modelContextWindows[model]
    if (draft.modelPricing) delete draft.modelPricing[model]
    if (draft.modelCapabilities) delete draft.modelCapabilities[model]
  }
  normalizeDraftLanguageModel()
}

function getCtx (provider: AIProvider, model: string): number {
  const value = provider.modelContextWindows?.[model]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_CONTEXT_WINDOW
}

function getCtxInK (provider: AIProvider, model: string): number {
  return getCtx(provider, model) / CONTEXT_WINDOW_UNIT
}

function handleCtxInput (model: string, event: Event) {
  if (!editDraft.value) return
  const parsed = Number.parseFloat((event.target as HTMLInputElement).value)
  if (!editDraft.value.modelContextWindows) editDraft.value.modelContextWindows = {}
  editDraft.value.modelContextWindows[model] = Number.isFinite(parsed) && parsed > 0
    ? Math.round(parsed * CONTEXT_WINDOW_UNIT)
    : DEFAULT_CONTEXT_WINDOW
}

function getPricing (provider: AIProvider, model: string): ModelPricingEntry {
  return clonePricing(provider.modelPricing?.[model] || getDefaultPricing(model))
}

function getModelCapabilities (provider: AIProvider, model: string): {
  imageGeneration: boolean
  imageEditing: boolean
  videoGeneration?: boolean
  videoReferenceInput?: boolean
  audioGeneration?: boolean
  languageModel?: boolean
  visionUnderstanding?: boolean
  reasoningEfforts?: string[]
  defaultReasoningEffort?: string
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  allowedReasoningEfforts?: string[]
  persistentReasoning?: boolean
} {
  return {
    imageGeneration: provider.modelCapabilities?.[model]?.imageGeneration === true,
    imageEditing: provider.modelCapabilities?.[model]?.imageEditing === true,
    ...(typeof provider.modelCapabilities?.[model]?.languageModel === 'boolean' ? { languageModel: provider.modelCapabilities[model].languageModel } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.visionUnderstanding === 'boolean' ? { visionUnderstanding: provider.modelCapabilities[model].visionUnderstanding } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.videoGeneration === 'boolean' ? { videoGeneration: provider.modelCapabilities[model].videoGeneration } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.videoReferenceInput === 'boolean' ? { videoReferenceInput: provider.modelCapabilities[model].videoReferenceInput } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.audioGeneration === 'boolean' ? { audioGeneration: provider.modelCapabilities[model].audioGeneration } : {}),
    // Declared reasoning-effort metadata must survive hydrate/save round-trips;
    // it drives the reasoning-effort clamp on every request.
    ...(provider.modelCapabilities?.[model]?.reasoningEfforts?.length
      ? { reasoningEfforts: [...provider.modelCapabilities[model]!.reasoningEfforts!] }
      : {}),
    ...(provider.modelCapabilities?.[model]?.defaultReasoningEffort
      ? { defaultReasoningEffort: provider.modelCapabilities[model]!.defaultReasoningEffort }
      : {}),
    ...(provider.modelCapabilities?.[model]?.reasoningEffort
      ? { reasoningEffort: provider.modelCapabilities[model]!.reasoningEffort }
      : {}),
    ...(provider.modelCapabilities?.[model]?.persistentReasoning === true && isPersistentReasoningModel(model) ? { persistentReasoning: true } : {}),
    ...(provider.modelCapabilities?.[model]?.allowedReasoningEfforts?.length
      ? { allowedReasoningEfforts: [...provider.modelCapabilities[model]!.allowedReasoningEfforts!] }
      : {})
  }
}

function setModelCapability (model: string, field: keyof GenerationCapabilities, value: boolean) {
  const draft = editDraft.value
  if (!draft) return
  const wasLanguageModel = isLanguageModel(model, draft.modelCapabilities?.[model])
  if (!draft.modelCapabilities) draft.modelCapabilities = {}
  const next = { ...getModelCapabilities(draft, model), [field]: value }
  const affectsChat = field !== 'visionUnderstanding' && field !== 'videoReferenceInput'
  if ((field === 'imageGeneration' || field === 'imageEditing') && wasLanguageModel) next.languageModel = true
  else if (affectsChat && !isGenerationModel(model, next)) next.languageModel = true
  draft.modelCapabilities[model] = next
  if (affectsChat) normalizeDraftLanguageModel()
}

function normalizeDraftLanguageModel () {
  const draft = editDraft.value
  if (!draft) return
  const models = languageModels(draft)
  if (!models.includes(draft.activeModel)) draft.activeModel = models[0] ?? ''
  selectedModelNames.value = selectedModelNames.value.filter(model => models.includes(model))
}

function addGenerationModel (capability: GenerationServiceCapability) {
  const model = generationModelNames[capability].trim()
  if (!model) return
  if (addGenerationModelByName(model, capability)) {
    generationModelNames[capability] = ''
    statusMsg.value = ''
  } else {
    statusMsg.value = t('settings.provider.modelExists')
  }
}

function parsePricingNumber (value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function clampTemperature (value: number): number {
  return Math.min(Math.max(value, 0), 2)
}

function handleTemperatureSlider (event: Event) {
  if (!editDraft.value) return
  const value = Number.parseFloat((event.target as HTMLInputElement).value)
  editDraft.value.temperature = Number.isFinite(value) ? clampTemperature(value) : undefined
}

function handleTemperatureNumber (event: Event) {
  if (!editDraft.value) return
  const raw = (event.target as HTMLInputElement).value.trim()
  if (raw === '') {
    editDraft.value.temperature = undefined
    return
  }
  const value = Number.parseFloat(raw)
  editDraft.value.temperature = Number.isFinite(value) ? clampTemperature(value) : undefined
}

function clearTemperature () {
  if (editDraft.value) editDraft.value.temperature = undefined
}

function formatTemperature (value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : t('settings.provider.defaultTemperature')
}

function handlePricingInput (model: string, field: PricingField, event: Event) {
  if (!editDraft.value) return
  if (!editDraft.value.modelPricing) editDraft.value.modelPricing = {}

  editDraft.value.modelPricing[model] = {
    ...getPricing(editDraft.value, model),
    [field]: parsePricingNumber((event.target as HTMLInputElement).value)
  }
}

function syncPricingAcrossProviders (model: string, pricing: ModelPricingEntry) {
  for (const provider of providers.value) {
    if (!provider.models.includes(model)) continue
    if (!provider.modelPricing) provider.modelPricing = {}
    provider.modelPricing[model] = clonePricing(pricing)
  }
}

function parseBudgetLimit (): number | null {
  const parsed = Number.parseFloat(budgetLimit.value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function isDefaultPricing (model: string, pricing: ModelPricingEntry): boolean {
  const defaultPricing = getDefaultPricing(model)
  return pricing.inputPerMillion === defaultPricing.inputPerMillion
    && pricing.outputPerMillion === defaultPricing.outputPerMillion
    && pricing.cacheReadPerMillion === defaultPricing.cacheReadPerMillion
}

function buildPersistedCostSettings (): CostSettings {
  const pricingByModel = new Map<string, ModelPricingEntry>()

  for (const provider of providers.value) {
    for (const model of provider.models) {
      pricingByModel.set(model, getPricing(provider, model))
    }
  }

  return {
    modelPricing: Array.from(pricingByModel.entries())
      .map(([model, pricing]) => ({ model, ...clonePricing(pricing) }))
      .filter(entry => !isDefaultPricing(entry.model, entry))
      .sort((left, right) => left.model.localeCompare(right.model)),
    budgetLimit: parseBudgetLimit()
  }
}

async function saveAll (successMessage = t('settings.provider.saved')) {
  if (!window.electronAPI?.saveProviders || !window.electronAPI?.saveCostSettings) return

  saving.value = true
  statusMsg.value = ''

  try {
    const providerPayload = providers.value.map(({ modelPricing, ...provider }) => ({
      ...provider,
      models: [...provider.models],
      modelContextWindows: { ...(provider.modelContextWindows || {}) },
      embeddingModels: provider.embeddingModels ? [...provider.embeddingModels] : undefined
    }))

    await Promise.all([
      window.electronAPI.saveProviders(JSON.parse(JSON.stringify({
        providers: providerPayload,
        activeProviderId: defaultProviderId.value,
        enabledProviderIds: enabledProviderIds.value
      } satisfies AIProvidersConfig))),
      window.electronAPI.saveCostSettings(buildPersistedCostSettings())
    ])

    statusMsg.value = successMessage
  } catch (err) {
    statusMsg.value = t('common.saveFailed', { message: (err as Error).message })
  } finally {
    saving.value = false
    window.setTimeout(() => {
      statusMsg.value = ''
    }, FEEDBACK_DISPLAY_DURATION_MS)
  }
}

function addEmbeddingModel () {
  if (!editDraft.value) return
  const id = newEmbeddingModelInput.value.trim()
  if (!id) {
    statusMsg.value = t('settings.provider.embeddingIdRequired')
    return
  }
  const dimensions = Number.parseInt(newEmbeddingDimensionsInput.value, 10)
  if (!addEmbeddingModelById(id, Number.isFinite(dimensions) && dimensions > 0 ? dimensions : undefined)) {
    statusMsg.value = t('settings.provider.embeddingIdDuplicate')
    return
  }
  newEmbeddingModelInput.value = ''
  newEmbeddingDimensionsInput.value = ''
  statusMsg.value = ''
}

function removeEmbeddingModel (index: number) {
  if (!editDraft.value?.embeddingModels) return
  const removed = editDraft.value.embeddingModels.splice(index, 1)[0]
  if (removed) delete embeddingTestState.value[removed.id]
}

function handleEmbeddingDimensionsInput (id: string, event: Event) {
  if (!editDraft.value?.embeddingModels) return
  const row = editDraft.value.embeddingModels.find(item => item.id === id)
  if (!row) return
  const parsed = Number.parseInt((event.target as HTMLInputElement).value, 10)
  if (Number.isFinite(parsed) && parsed > 0) row.dimensions = parsed
  else delete row.dimensions
}

async function testEmbeddingModel (modelId: string) {
  const providerId = editDraft.value?.id
  if (!providerId || embeddingTestState.value[modelId]?.running) return
  embeddingTestState.value = {
    ...embeddingTestState.value,
    [modelId]: { running: true }
  }
  try {
    const result = await window.electronAPI?.testEmbeddingModel?.({ providerId, modelId })
    if (!result) {
      embeddingTestState.value = { ...embeddingTestState.value, [modelId]: { running: false, ok: false, error: 'IPC unavailable' } }
      return
    }
    embeddingTestState.value = {
      ...embeddingTestState.value,
      [modelId]: { running: false, ok: result.ok, dimensions: result.dimensions, latencyMs: result.latencyMs, error: result.error }
    }
  } catch (err) {
    embeddingTestState.value = {
      ...embeddingTestState.value,
      [modelId]: { running: false, ok: false, error: (err as Error).message }
    }
  }
}

async function saveEdit () {
  if (!editDraft.value) return

  // A pending in-table draft row commits with the form's save button — no
  // separate confirm press inside the row.
  if (modelDraftActive.value) {
    if (modelDraft.name.trim()) confirmModelDraft()
    cancelModelDraft()
  }

  for (const capability of Object.values(GENERATION_SERVICE_BY_SECTION)) addGenerationModel(capability)
  const nextProvider = editDraft.value
  if (!nextProvider.name.trim()) {
    statusMsg.value = t('settings.provider.requiredName')
    return
  }
  if (!nextProvider.baseUrl.trim()) {
    statusMsg.value = t('settings.provider.requiredUrl')
    return
  }
  if (nextProvider.models.length === 0 && !nextProvider.embeddingModels?.length) {
    statusMsg.value = t('settings.provider.requiredModel')
    return
  }
  normalizeDraftLanguageModel()
  if (!nextProvider.modelContextWindows) nextProvider.modelContextWindows = {}
  if (!nextProvider.modelPricing) nextProvider.modelPricing = {}
  if (!nextProvider.modelCapabilities) nextProvider.modelCapabilities = {}

  for (const model of nextProvider.models) {
    nextProvider.modelContextWindows[model] = getCtx(nextProvider, model)
    nextProvider.modelPricing[model] = getPricing(nextProvider, model)
    nextProvider.modelCapabilities[model] = getModelCapabilities(nextProvider, model)
  }

  const normalizedProvider: AIProvider = {
    ...nextProvider,
    models: [...nextProvider.models],
    modelContextWindows: { ...(nextProvider.modelContextWindows || {}) },
    modelCapabilities: Object.fromEntries(nextProvider.models.map(model => [model, getModelCapabilities(nextProvider, model)])),
    modelPricing: Object.fromEntries(nextProvider.models.map(model => [model, getPricing(nextProvider, model)])),
    embeddingModels: nextProvider.embeddingModels ? nextProvider.embeddingModels.map(row => ({ ...row })) : undefined
  }

  const index = providers.value.findIndex(provider => provider.id === normalizedProvider.id)
  if (index >= 0) providers.value[index] = normalizedProvider
  else providers.value.push(normalizedProvider)

  for (const model of normalizedProvider.models) {
    syncPricingAcrossProviders(model, getPricing(normalizedProvider, model))
  }

  if (!enabledProviderIds.value.includes(normalizedProvider.id)) {
    enabledProviderIds.value = getOrderedEnabledIds([...enabledProviderIds.value, normalizedProvider.id])
  }
  if (!defaultProviderId.value) defaultProviderId.value = normalizedProvider.id

  budgetLimit.value = editBudgetLimit.value
  selectedProviderId.value = normalizedProvider.id
  editDraft.value = null
  editing.value = false
  awaitingKeyFromWeb.value = false
  clipboardKeyCandidate.value = ''
  resetRemoteModels()
  await saveAll()
}

async function deleteProvider (id: string) {
  providers.value = providers.value.filter(provider => provider.id !== id)
  enabledProviderIds.value = enabledProviderIds.value.filter(providerId => providerId !== id)

  if (defaultProviderId.value === id) {
    defaultProviderId.value = providers.value.find(provider => enabledProviderIds.value.includes(provider.id) && languageModels(provider).length)?.id
      ?? providers.value.find(provider => languageModels(provider).length)?.id ?? ''
  }
  if (defaultProviderId.value && !enabledProviderIds.value.includes(defaultProviderId.value)) {
    enabledProviderIds.value = getOrderedEnabledIds([defaultProviderId.value, ...enabledProviderIds.value])
  }
  if (selectedProviderId.value === id) selectedProviderId.value = providers.value[0]?.id || ''

  editing.value = false
  editDraft.value = null
  await saveAll(t('settings.provider.deleted'))
}

async function toggleEnabled (id: string) {
  if (isEnabled(id)) {
    const provider = providers.value.find(item => item.id === id)
    const enabledLanguageIds = enabledProviderIds.value.filter(providerId => {
      const candidate = providers.value.find(item => item.id === providerId)
      return candidate && languageModels(candidate).length > 0
    })
    if (provider && languageModels(provider).length > 0 && enabledLanguageIds.length <= 1) {
      statusMsg.value = t('settings.provider.keepOneEnabled')
      return
    }
    enabledProviderIds.value = enabledProviderIds.value.filter(providerId => providerId !== id)
    if (defaultProviderId.value === id) {
      defaultProviderId.value = providers.value.find(provider => enabledProviderIds.value.includes(provider.id) && languageModels(provider).length)?.id ?? ''
    }
  } else {
    enabledProviderIds.value = getOrderedEnabledIds([...enabledProviderIds.value, id])
    const provider = providers.value.find(item => item.id === id)
    if (!defaultProviderId.value && provider && languageModels(provider).length > 0) {
      defaultProviderId.value = id
    }
  }

  statusMsg.value = ''
  await saveAll(t('settings.provider.enabledUpdated'))
}

async function setDefault (id: string) {
  const provider = providers.value.find(item => item.id === id)
  if (!provider || !languageModels(provider).length) return
  defaultProviderId.value = id
  if (!enabledProviderIds.value.includes(id)) {
    enabledProviderIds.value = getOrderedEnabledIds([id, ...enabledProviderIds.value])
  }
  await saveAll(t('settings.provider.defaultUpdated'))
}

function toggleKey (id: string) {
  showKey.value[id] = !showKey.value[id]
}

function maskKey (key: string): string {
  if (!key) return ''
  if (key.length <= 8) return '••••••••'
  return key.substring(0, 4) + '••••' + key.substring(key.length - 4)
}

function formatPricing (value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0/M'
  const digits = value >= 1 ? 2 : 4
  return `$${value.toFixed(digits).replace(/\.?0+$/, '')}/M`
}

function formatContextWindow (value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return t('settings.provider.contextWindowK', { count: DEFAULT_CONTEXT_WINDOW / CONTEXT_WINDOW_UNIT })
  }
  if (value % CONTEXT_WINDOW_MILLION === 0) {
    return t('settings.provider.contextWindowM', { count: value / CONTEXT_WINDOW_MILLION })
  }
  if (value % CONTEXT_WINDOW_UNIT === 0) {
    return t('settings.provider.contextWindowK', { count: value / CONTEXT_WINDOW_UNIT })
  }
  return t('settings.provider.contextWindowTokens', { count: value.toLocaleString(locale.value) })
}
</script>

<template>
  <div class="pp-root">
    <div class="pp-list">
      <div class="pp-list-top">
        <UiInput as-child><input v-model="searchQuery" type="text" class="pp-search" :placeholder="$t('settings.provider.searchPlaceholder')" /></UiInput>
      </div>

      <div class="pp-providers">
        <div class="pp-group-label">{{ $t('settings.provider.sections.mine') }}</div>
        <UiButton variant="ghost" size="row"
          v-for="provider in filteredProviders"
          :key="provider.id"
          :class="['pp-item', { active: selectedProviderId === provider.id && !selectedTemplateId }]"
          @click="selectProvider(provider.id)"
        >
          <span class="pp-item-name">{{ provider.name || $t('settings.provider.unnamed') }}</span>
          <span class="pp-item-badges">
            <span v-if="provider.templateId" class="pp-template-badge" :title="$t('settings.provider.templates.badgeHint')">{{ $t('settings.provider.templates.badge') }}</span>
            <span v-if="isEnabled(provider.id)" class="pp-on-badge">{{ $t('settings.provider.on') }}</span>
            <span v-if="isDefault(provider.id)" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
          </span>
        </UiButton>
        <p v-if="providers.length === 0" class="pp-group-empty">{{ $t('settings.provider.mineEmpty') }}</p>

        <div class="pp-group-label">{{ $t('settings.provider.sections.templates') }}</div>
        <div
          v-for="template in filteredTemplates"
          :key="template.id"
          :class="['pp-item', 'pp-item-template', { active: selectedTemplateId === template.id }]"
          role="button"
          tabindex="0"
          @click="selectTemplate(template.id)"
          @keydown.enter.prevent="selectTemplate(template.id)"
        >
          <span class="pp-item-name">{{ template.name }}</span>
          <span class="pp-item-badges">
            <span v-if="template.recommended" class="pp-default-badge">{{ $t('settings.provider.templates.recommended') }}</span>
            <UiButton variant="secondary" size="sm"
              type="button"
              class="pp-use-btn"
              :disabled="editing"
              :title="templateUsageCount(template.id) > 0 ? $t('settings.provider.templates.alreadyCreated', { count: templateUsageCount(template.id) }) : ''"
              @click.stop="useTemplate(template)"
            >
              {{ $t('settings.provider.templates.use') }}
            </UiButton>
          </span>
        </div>
      </div>

      <UiButton variant="secondary" size="sm" class="pp-add-btn" :disabled="editing" @click="startAdd">{{ $t('settings.provider.customProvider') }}</UiButton>
    </div>

    <div class="pp-detail">
      <div class="pp-detail-scroll">
        <header class="pp-global-header">
          <h3 class="pp-detail-title">{{ $t('settings.provider.title') }}</h3>
          <div class="pp-global-actions">
            <span v-if="editing && editDraft?.templateId" class="pp-template-badge">{{ editDraftTemplate()?.name || editDraft.templateId }}</span>
            <span v-if="saving || statusMsg" class="pp-status" role="status">{{ saving ? $t('common.saving') : statusMsg }}</span>
            <div v-if="editing && editDraft" class="pp-actions">
              <UiButton variant="default" size="sm" class="pp-btn-primary" type="button" :disabled="saving" @click="saveEdit">{{ $t('settings.provider.save') }}</UiButton>
              <UiButton variant="ghost" size="sm" class="pp-btn-ghost" type="button" :disabled="saving" @click="cancelEdit">{{ $t('common.cancel') }}</UiButton>
            </div>
            <div v-else-if="selectedProvider && !selectedTemplate" class="pp-actions">
              <UiButton variant="default" size="sm" class="pp-btn-primary" type="button" :disabled="saving" @click="startEdit">{{ $t('settings.provider.edit') }}</UiButton>
              <UiButton variant="destructive" size="sm" class="pp-btn-danger" type="button" :disabled="saving" @click="deleteProvider(selectedProvider.id)">{{ $t('common.delete') }}</UiButton>
            </div>
          </div>
        </header>

        <!-- Read-only template detail -->
        <template v-if="selectedTemplate && !editing">
          <div class="pp-detail-head">
            <h3 class="pp-section-title-main">
              {{ selectedTemplate.name }}
              <span class="pp-template-badge">{{ $t('settings.provider.templates.badge') }}</span>
              <span v-if="selectedTemplate.recommended" class="pp-default-badge">{{ $t('settings.provider.templates.recommended') }}</span>
            </h3>
            <UiButton variant="default" size="sm" class="pp-btn-primary pp-btn-small" type="button" @click="useTemplate(selectedTemplate)">{{ $t('settings.provider.templates.useThis') }}</UiButton>
          </div>
          <p v-if="templateTagline(selectedTemplate)" class="pp-hint">{{ templateTagline(selectedTemplate) }}</p>
          <p class="pp-hint">{{ $t('settings.provider.templates.readOnlyHint') }}</p>

          <div class="pp-separator" />

          <div class="pp-row">
            <span class="pp-row-label">{{ $t('settings.provider.apiUrl') }}</span>
            <span class="pp-row-value">{{ selectedTemplate.baseUrl }}</span>
          </div>

          <div class="pp-separator" />

          <div class="pp-row">
            <span class="pp-row-label">{{ $t('settings.provider.apiProtocol') }}</span>
            <span class="pp-row-value">{{ protocolDisplayName(selectedTemplate.apiProtocol) }}</span>
          </div>

          <div class="pp-separator" />

          <div class="pp-section-label">{{ $t('settings.provider.models') }} <small>{{ selectedTemplate.models.length }}</small></div>
          <div v-for="model in selectedTemplate.models" :key="model.id" class="pp-model-view-row">
            <div class="pp-model-view-main">
              <span class="pp-model-view-name">{{ model.id }}</span>
              <div class="pp-model-view-meta">
                <span>{{ formatContextWindow(model.contextWindow) }}</span>
                <template v-if="model.pricing">
                  <span>{{ $t('settings.provider.inputMeta', { price: formatPricing(model.pricing.inputPerMillion) }) }}</span>
                  <span>{{ $t('settings.provider.outputMeta', { price: formatPricing(model.pricing.outputPerMillion) }) }}</span>
                  <span>{{ $t('settings.provider.cacheMeta', { price: formatPricing(model.pricing.cacheReadPerMillion) }) }}</span>
                </template>
              </div>
            </div>
            <span v-if="model.id === selectedTemplate.defaultModel" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
          </div>

          <div class="pp-separator" />

          <div class="pp-row">
            <span class="pp-row-label">{{ $t('settings.provider.links.title') }}</span>
            <span class="pp-row-value pp-link-row">
              <UiButton variant="ghost" size="sm" type="button" class="pp-link" @click="openProviderLink(selectedTemplate.links.homepage)">{{ $t('settings.provider.links.homepage') }}</UiButton>
              <UiButton variant="ghost" size="sm" v-if="selectedTemplate.links.console" type="button" class="pp-link" @click="openProviderLink(selectedTemplate.links.console)">{{ $t('settings.provider.links.console') }}</UiButton>
              <UiButton variant="ghost" size="sm" v-if="selectedTemplate.links.pricing" type="button" class="pp-link" @click="openProviderLink(selectedTemplate.links.pricing)">{{ $t('settings.provider.links.pricing') }}</UiButton>
            </span>
          </div>

          <div class="pp-separator" />

          <div class="pp-row">
            <span class="pp-row-label">{{ $t('settings.provider.templates.verifiedAt') }}</span>
            <span class="pp-row-value">{{ selectedTemplate.verifiedAt }}</span>
          </div>

        </template>

        <!-- Nothing selected: three-step guide around the recommended template -->
        <div v-else-if="!selectedProvider && !editing" class="pp-guide">
          <h3 class="pp-guide-title">{{ $t('settings.provider.guide.title', { name: recommendedTemplate.name }) }}</h3>
          <ol class="pp-guide-steps">
            <li><span class="pp-guide-step">1</span><span>{{ $t('settings.provider.guide.step1') }}</span></li>
            <li><span class="pp-guide-step">2</span><span>{{ $t('settings.provider.guide.step2') }}</span></li>
            <li><span class="pp-guide-step">3</span><span>{{ $t('settings.provider.guide.step3') }}</span></li>
          </ol>
          <div class="pp-actions">
            <UiButton variant="default" size="sm" class="pp-btn-primary" type="button" @click="useTemplate(recommendedTemplate)">{{ $t('settings.provider.guide.useRecommended', { name: recommendedTemplate.name }) }}</UiButton>
            <UiButton variant="ghost" size="sm" class="pp-btn-ghost" type="button" @click="startAdd">{{ $t('settings.provider.customProvider') }}</UiButton>
          </div>
          <p v-if="templateTagline(recommendedTemplate)" class="pp-hint">{{ templateTagline(recommendedTemplate) }}</p>
        </div>

        <template v-else>
          <section v-if="editing && editDraft" class="pp-connection-card" :aria-label="mediaLabel('供应商连接配置', 'Provider connection settings')">
            <div class="pp-connection-grid">
              <div class="pp-field">
                <label>{{ $t('settings.provider.name') }}</label>
                <UiInput as-child><input v-model="editDraft.name" type="text" :placeholder="$t('settings.provider.namePlaceholder')" /></UiInput>
              </div>

              <div class="pp-field">
                <label for="pp-chat-protocol">{{ mediaLabel('对话 API 协议', 'Chat API protocol') }}</label>
                <UiNativeSelect as-child><select id="pp-chat-protocol" v-model="editApiProtocol" class="pp-select">
                  <option value="">{{ $t('settings.provider.apiProtocolAuto') }}</option>
                  <option value="openai-chat">OpenAI Chat Completions</option>
                  <option value="openai-responses">OpenAI Responses</option>
                  <option value="anthropic">{{ $t('settings.provider.apiProtocolAnthropic') }}</option>
                </select></UiNativeSelect>
                <div v-if="editApiProtocol === ''" class="pp-protocol-detect">
                  <UiButton variant="ghost" size="sm"
                    class="pp-btn-ghost pp-btn-small"
                    type="button"
                    :disabled="detectionBusy"
                    @click="runDetection('manual')"
                  >
                    {{ detectionBusy
                      ? $t('settings.provider.detecting')
                      : (editDraft?.detectedApiProtocol
                          ? $t('settings.provider.redetect')
                          : $t('settings.provider.detectNow')) }}
                  </UiButton>
                  <span
                    v-if="detectionStatusMessage"
                    class="pp-detect-status"
                    :class="{ 'pp-detect-status-failed': detectionFailed }"
                  >{{ detectionStatusMessage }}</span>
                </div>
              </div>

              <div class="pp-field pp-connection-full">
                <label>{{ $t('settings.provider.apiUrl') }}</label>
                <UiInput as-child><input v-model="editDraft.baseUrl" type="text" :placeholder="$t('settings.provider.apiUrlPlaceholder')" /></UiInput>
                <span v-if="driftedFromTemplate" class="pp-hint pp-drift">
                  {{ $t('settings.provider.driftedFromTemplate') }}
                  <UiButton variant="ghost" size="sm" type="button" class="pp-link" @click="restoreTemplateDefaults">{{ $t('settings.provider.restoreTemplate') }}</UiButton>
                </span>
              </div>

              <div class="pp-field pp-connection-full">
                <label>{{ $t('settings.provider.apiKey') }}</label>
                <div v-if="clipboardKeyCandidate" class="pp-clip-banner" role="status">
                  <span>{{ $t('settings.provider.clipboardKeyDetected') }}</span>
                  <span class="pp-clip-actions">
                    <UiButton variant="default" size="sm" type="button" class="pp-btn-primary pp-btn-small" @click="fillClipboardKey">{{ $t('settings.provider.clipboardKeyFill') }}</UiButton>
                    <UiButton variant="ghost" size="sm" type="button" class="pp-btn-ghost pp-btn-small" @click="ignoreClipboardKey">{{ $t('settings.provider.clipboardKeyIgnore') }}</UiButton>
                  </span>
                </div>
                <UiInput as-child><input ref="keyInputRef" v-model="editDraft.apiKey" type="password" :placeholder="editKeyPlaceholder" /></UiInput>
                <div v-if="editLinks" class="pp-key-links">
                  <UiButton variant="default" size="sm" type="button" class="pp-btn-primary pp-btn-small" @click="openKeyPage">{{ $t('settings.provider.getKeyFromWebsite') }}</UiButton>
                  <UiButton variant="ghost" size="sm" v-if="editLinks.signup" type="button" class="pp-link" @click="openProviderLink(editLinks.signup)">{{ $t('settings.provider.links.signup') }}</UiButton>
                  <UiButton variant="ghost" size="sm" v-if="editLinks.billing" type="button" class="pp-link" @click="openProviderLink(editLinks.billing)">{{ $t('settings.provider.links.billing') }}</UiButton>
                  <UiButton variant="ghost" size="sm" v-if="editLinks.pricing" type="button" class="pp-link" @click="openProviderLink(editLinks.pricing)">{{ $t('settings.provider.links.pricing') }}</UiButton>
                </div>
                <label class="pp-budget-inline">
                  <span>{{ $t('settings.provider.budgetLimit') }}</span>
                  <div class="pp-budget-input-wrap">
                    <span class="pp-budget-prefix" aria-hidden="true">$</span>
                    <UiInput as-child><input
                      v-model="editBudgetLimit"
                      type="number"
                      step="0.01"
                      min="0"
                      :placeholder="$t('settings.provider.unlimited')"
                      class="pp-budget-input"
                    ></UiInput>
                  </div>
                </label>
              </div>

              <div v-if="isArkAgentPlanProvider" class="pp-field pp-connection-full pp-catalog-credentials">
                <label>{{ $t('settings.provider.catalogAccessKeyId') }}</label>
                <UiInput as-child><input v-model="editDraft.catalogAccessKeyId" type="text" autocomplete="off" /></UiInput>
                <label>{{ $t('settings.provider.catalogSecretAccessKey') }}</label>
                <UiInput as-child><input v-model="editDraft.catalogSecretAccessKey" type="password" autocomplete="new-password" /></UiInput>
                <label>{{ $t('settings.provider.catalogEdition') }}</label>
                <UiNativeSelect as-child><select v-model="editDraft.catalogEdition" class="pp-select">
                  <option value="personal">{{ $t('settings.provider.catalogEditionPersonal') }}</option>
                  <option value="enterprise">{{ $t('settings.provider.catalogEditionEnterprise') }}</option>
                </select></UiNativeSelect>
                <span class="pp-hint">{{ $t('settings.provider.catalogCredentialsHint') }}</span>
              </div>
            </div>
          </section>

          <section v-else-if="selectedProvider" class="pp-connection-card" :aria-label="mediaLabel('供应商连接配置', 'Provider connection settings')">
            <div class="pp-detail-head pp-overview-head">
              <h3 class="pp-section-title-main">
                {{ selectedProvider.name || $t('settings.provider.unnamed') }}
                <span v-if="selectedProvider.templateId" class="pp-template-badge" :title="$t('settings.provider.templates.badgeHint')">{{ $t('settings.provider.templates.badge') }}</span>
              </h3>
              <div class="pp-detail-head-actions">
                <template v-if="languageModels(selectedProvider).length">
                  <span v-if="isDefault(selectedProvider.id)" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
                  <UiButton v-else variant="ghost" size="sm" type="button" :disabled="saving" @click="setDefault(selectedProvider.id)">{{ $t('settings.provider.setDefault') }}</UiButton>
                </template>
                <UiSwitch
                  :model-value="isEnabled(selectedProvider.id)"
                  :aria-label="$t('settings.provider.toggleEnabled')"
                  :title="$t('settings.provider.toggleEnabled')"
                  :disabled="saving"
                  @update:model-value="toggleEnabled(selectedProvider.id)"
                />
              </div>
            </div>

            <dl class="pp-connection-grid">
              <div class="pp-view-field">
                <dt>{{ $t('settings.provider.apiUrl') }}</dt>
                <dd class="pp-view-value">{{ selectedProvider.baseUrl || '—' }}</dd>
              </div>
              <div class="pp-view-field">
                <dt>{{ mediaLabel('对话 API 协议', 'Chat API protocol') }}</dt>
                <dd class="pp-view-value">{{ providerProtocolLabel(selectedProvider) }}</dd>
              </div>
              <div class="pp-view-field pp-connection-full">
                <dt>{{ $t('settings.provider.apiKey') }}</dt>
                <dd class="pp-view-value pp-api-key-value">
                  <span>{{ (showKey[selectedProvider.id] ? selectedProvider.apiKey : maskKey(selectedProvider.apiKey)) || '—' }}</span>
                  <UiButton v-if="selectedProvider.apiKey" variant="ghost" size="sm" type="button" @click="toggleKey(selectedProvider.id)">
                    {{ showKey[selectedProvider.id] ? mediaLabel('隐藏密钥', 'Hide key') : mediaLabel('显示密钥', 'Show key') }}
                  </UiButton>
                </dd>
              </div>
            </dl>

            <div class="pp-overview-footer">
              <dl class="pp-overview-pair">
                <dt>{{ $t('settings.provider.budgetLimit') }}</dt>
                <dd>{{ budgetLimit ? `$${budgetLimit}` : $t('settings.provider.unlimited') }}</dd>
              </dl>
              <div v-if="selectedProvider.links" class="pp-link-row">
                <UiButton variant="ghost" size="sm" type="button" class="pp-link" @click="openProviderLink(selectedProvider.links.homepage)">{{ $t('settings.provider.links.homepage') }}</UiButton>
                <UiButton variant="ghost" size="sm" type="button" v-if="selectedProvider.links.console" class="pp-link" @click="openProviderLink(selectedProvider.links.console)">{{ $t('settings.provider.links.console') }}</UiButton>
                <UiButton variant="ghost" size="sm" type="button" v-if="selectedProvider.links.apiKeys" class="pp-link" @click="openProviderLink(selectedProvider.links.apiKeys)">{{ $t('settings.provider.links.apiKeys') }}</UiButton>
                <UiButton variant="ghost" size="sm" type="button" v-if="selectedProvider.links.billing" class="pp-link" @click="openProviderLink(selectedProvider.links.billing)">{{ $t('settings.provider.links.billing') }}</UiButton>
              </div>
            </div>
          </section>

          <Tabs v-model="editorSection" class="pp-editor">
            <div class="pp-model-management-card">
              <TabsList class="pp-editor-tabs" :aria-label="mediaLabel('模型服务类型', 'Model service type')">
                <TabsTrigger v-for="section in modelSections" :key="section.id" :value="section.id" class="pp-editor-tab">
                  <span>{{ section.label }}</span>
                  <small>{{ section.count }}</small>
                </TabsTrigger>
              </TabsList>

              <template v-if="editing && editDraft">
              <section class="pp-remote-models-shared" :aria-label="mediaLabel('模型目录与添加', 'Model catalog and add models')">
                <div class="pp-field">
                  <MultiSelectDropdown
                    v-model="selectedRemoteModels"
                    :options="remoteModelOptions"
                    :label="$t('settings.provider.remoteModels')"
                    :placeholder="remoteModelsPlaceholder"
                    :search-placeholder="$t('settings.provider.remoteModelsSearch')"
                    :empty-text="remoteModels.length > 0 ? $t('settings.provider.remoteModelsAllAdded') : $t('settings.provider.remoteModelsEmpty')"
                    :disabled="remoteModelsLoading || remoteModelOptions.length === 0"
                  />
                  <div class="pp-remote-model-actions">
                    <span v-if="remoteModelsLoading" class="pp-hint">{{ $t('settings.provider.remoteModelsLoading') }}</span>
                    <span v-else-if="remoteModelsError" class="pp-remote-model-error">{{ $t('settings.provider.remoteModelsFailed', { message: remoteModelsError }) }}</span>
                    <span v-else-if="remoteModels.length > 0" class="pp-hint">{{ $t('settings.provider.remoteModelsLoaded', { count: remoteModels.length, available: remoteModelOptions.length }) }}</span>
                    <div class="pp-remote-model-buttons">
                      <UiButton variant="ghost" size="sm" class="pp-btn-ghost pp-btn-small" type="button" :disabled="remoteModelsLoading || !canFetchRemoteModels" @click="fetchRemoteModels">{{ $t('settings.provider.remoteModelsRefresh') }}</UiButton>
                      <UiButton variant="default" size="sm" class="pp-btn-primary pp-btn-small" type="button" :disabled="selectedRemoteModels.length === 0" @click="addSelectedRemoteModels">{{ $t('settings.provider.remoteModelsAdd', { count: selectedRemoteModels.length }) }}</UiButton>
                    </div>
                  </div>
                </div>
              </section>

          <TabsContent v-for="section in draftModelSections" :key="section.id" :value="section.id" force-mount class="pp-editor-panel">
          <div class="pp-field">
            <div v-if="section.id === 'image'" class="pp-generation-add">
              <UiInput as-child><input
                v-model="generationModelNames.imageGeneration"
                type="text"
                maxlength="200"
                :placeholder="mediaLabel('图片模型 ID', 'Image model ID')"
                :aria-label="mediaLabel('图片模型 ID', 'Image model ID')"
                @keydown.enter.prevent="addGenerationModel('imageGeneration')"
              ></UiInput>
              <UiButton variant="secondary" size="sm" type="button" :disabled="!generationModelNames.imageGeneration.trim()" @click="addGenerationModel('imageGeneration')">{{ $t('settings.provider.addModelAction') }}</UiButton>
            </div>
            <div v-else class="pp-models-head-row">
              <label class="pp-models-select-all">
                <UiCheckbox as-child><input
                  type="checkbox"
                  class="pp-model-check"
                  :checked="allModelsSelected"
                  :indeterminate.prop="someModelsSelected"
                  :disabled="languageOptions.length === 0"
                  :aria-label="$t('settings.provider.selectAllModels')"
                  @change="toggleAllModels"
                ></UiCheckbox>
                <span>{{ mediaLabel('模型设置与计费', 'Model settings and pricing') }}</span>
              </label>
              <div class="pp-models-head-controls">
                <span v-if="languageOptions.length > 0" class="pp-models-default-pick">
                  <span class="pp-thinking-label">{{ $t('settings.provider.defaultModel') }}</span>
                  <UiNativeSelect as-child><select v-model="editDraft.activeModel" class="pp-select pp-models-default-select">
                    <option v-for="model in languageOptions" :key="model" :value="model">{{ model }}</option>
                  </select></UiNativeSelect>
                </span>
                <UiButton variant="ghost" size="sm"
                  v-if="!modelDraftActive"
                  class="pp-btn-ghost pp-btn-small"
                  type="button"
                  @click="beginModelDraft"
                >{{ $t('settings.provider.addModelAction') }}</UiButton>
              </div>
            </div>
            <div v-if="section.id === 'language' && selectedModelNames.length > 0" class="pp-model-batch-bar">
              <span class="pp-model-batch-count">{{ $t('settings.provider.selectedModelsCount', { count: selectedModelNames.length }) }}</span>
              <div class="pp-model-batch-actions">
                <div class="pp-model-batch-effort">
                  <EffortLevelSelect
                    :model-value="batchEffortSelection"
                    :universe="batchEffortUniverse"
                    :aria-label="$t('settings.provider.batchEffortLabel')"
                    @update:model-value="batchEffortSelection = $event"
                  />
                </div>
                <UiButton variant="default" size="sm"
                  class="pp-btn-primary pp-btn-small"
                  type="button"
                  @click="applyBatchAllowedEfforts"
                >{{ $t('settings.provider.batchEffortApply') }}</UiButton>
                <UiButton variant="destructive" size="sm" class="pp-btn-danger pp-btn-small" type="button" @click="removeSelectedModels">{{ $t('settings.provider.batchDeleteModels') }}</UiButton>
                <UiButton variant="ghost" size="sm" class="pp-btn-ghost pp-btn-small" type="button" @click="clearModelSelection">{{ $t('settings.provider.batchClearSelection') }}</UiButton>
              </div>
            </div>
            <div class="pp-model-table">
              <div v-for="{ model, index } in section.rows" :key="model" class="pp-model-row" :class="{ checked: section.id === 'language' && selectedModelNames.includes(model) }">
                <div class="pp-model-row-top">
                  <UiCheckbox v-if="section.id === 'language' && isLanguageModel(model, editDraft.modelCapabilities?.[model])" as-child><input
                    type="checkbox"
                    class="pp-model-check"
                    :value="model"
                    :aria-label="$t('settings.provider.selectModelForBatch')"
                    v-model="selectedModelNames"
                  ></UiCheckbox>
                  <UiInput v-if="editorSection === section.id && renamingModelIndex === index" as-child><input
                    :ref="element => (renameInputRef = element as HTMLInputElement | null)"
                    v-model="renamingModelName"
                    class="pp-model-rename-input"
                    :aria-label="$t('settings.provider.renameModelAction')"
                    @keydown.enter.prevent="confirmRenameModel(index)"
                    @keydown.esc.prevent="cancelRenameModel"
                    @blur="confirmRenameModel(index)"
                  ></UiInput>
                  <div v-else class="pp-model-identity">
                    <span class="pp-model-name" :title="model">{{ model }}</span>
                    <div class="pp-model-row-chips">
                      <template v-if="section.id === 'image'">
                        <UiButton v-for="capability in IMAGE_CAPABILITIES" :key="capability" variant="ghost" size="row" type="button" class="pp-capability-chip"
                          :aria-pressed="hasGenerationCapability(model, capability, editDraft.modelCapabilities?.[model])"
                          @click="setModelCapability(model, capability, !hasGenerationCapability(model, capability, editDraft.modelCapabilities?.[model]))">{{ capabilityLabel(capability) }}</UiButton>
                        <UiButton variant="ghost" size="row" type="button" class="pp-capability-chip"
                          :aria-pressed="isLanguageModel(model, editDraft.modelCapabilities?.[model])"
                          @click="setModelCapability(model, 'languageModel', !isLanguageModel(model, editDraft.modelCapabilities?.[model]))">{{ mediaLabel('同时用于对话', 'Also use for chat') }}</UiButton>
                      </template>
                      <UiButton v-else variant="ghost" size="row" type="button" class="pp-capability-chip"
                        :aria-pressed="editDraft.modelCapabilities?.[model]?.visionUnderstanding === true"
                        @click="setModelCapability(model, 'visionUnderstanding', editDraft.modelCapabilities?.[model]?.visionUnderstanding !== true)">{{ visionUnderstandingLabel }}</UiButton>
                    </div>
                  </div>
                  <span v-if="section.id === 'language' && model === editDraft.activeModel && isLanguageModel(model, editDraft.modelCapabilities?.[model])" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
                  <div class="pp-model-row-actions">
                    <UiButton variant="ghost" size="row"
                      class="pp-row-action"
                      type="button"
                      :title="$t('settings.provider.renameModelAction')"
                      :aria-label="$t('settings.provider.renameModelAction')"
                      :disabled="renamingModelIndex >= 0"
                      @click="startRenameModel(index)"
                    ><UiIcon name="pencil" /></UiButton>
                    <UiButton variant="destructive" size="row"
                      class="pp-row-action pp-row-action-danger"
                      type="button"
                      :title="$t('common.delete')"
                      :aria-label="$t('common.delete')"
                      @click="removeModelFromService(index, section.service)"
                    >×</UiButton>
                  </div>
                </div>
                <div class="pp-model-row-fields">
                  <label class="pp-model-field pp-model-field-context">
                    <span>{{ $t('settings.provider.contextWindow') }}</span>
                    <UiInput as-child><input
                      :value="getCtxInK(editDraft, model)"
                      type="number"
                      min="1"
                      step="1"
                      :aria-label="$t('settings.provider.contextWindow')"
                      @input="handleCtxInput(model, $event)"
                    ></UiInput>
                  </label>
                  <label class="pp-model-field">
                    <span>{{ $t('settings.provider.inputPrice') }}</span>
                    <UiInput as-child><input
                      :value="getPricing(editDraft, model).inputPerMillion"
                      type="number"
                      min="0"
                      step="0.01"
                      :aria-label="$t('settings.provider.inputPrice')"
                      @input="handlePricingInput(model, 'inputPerMillion', $event)"
                    ></UiInput>
                  </label>
                  <label class="pp-model-field">
                    <span>{{ $t('settings.provider.outputPrice') }}</span>
                    <UiInput as-child><input
                      :value="getPricing(editDraft, model).outputPerMillion"
                      type="number"
                      min="0"
                      step="0.01"
                      :aria-label="$t('settings.provider.outputPrice')"
                      @input="handlePricingInput(model, 'outputPerMillion', $event)"
                    ></UiInput>
                  </label>
                  <label class="pp-model-field">
                    <span>{{ $t('settings.provider.cacheRead') }}</span>
                    <UiInput as-child><input
                      :value="getPricing(editDraft, model).cacheReadPerMillion"
                      type="number"
                      min="0"
                      step="0.01"
                      :aria-label="$t('settings.provider.cacheRead')"
                      @input="handlePricingInput(model, 'cacheReadPerMillion', $event)"
                    ></UiInput>
                  </label>
                  <div class="pp-model-field pp-model-field-effort">
                    <span>{{ $t('settings.provider.reasoningLevelLabel') }}</span>
                    <EffortLevelSelect
                      :model-value="getModelCapabilities(editDraft, model).allowedReasoningEfforts"
                      :universe="modelEffortUniverse(editDraft, model)"
                      :default-level="getModelCapabilities(editDraft, model).defaultReasoningEffort"
                      :aria-label="$t('settings.provider.reasoningLevelLabel')"
                      @update:model-value="updateModelAllowedEfforts(model, $event)"
                    />
                  </div>
                  <label v-if="section.id === 'language' && canUsePersistentReasoning(editDraft, model)" class="pp-model-field" :title="$t('settings.provider.persistentReasoningHint')">
                    <span>{{ $t('settings.provider.persistentReasoning') }}</span>
                    <UiSwitch
                      :model-value="editDraft.modelCapabilities?.[model]?.persistentReasoning === true"
                      :aria-label="$t('settings.provider.persistentReasoning')"
                      :aria-description="$t('settings.provider.persistentReasoningHint')"
                      @update:model-value="updateModelPersistentReasoning(model, $event)"
                    />
                  </label>
                </div>
              </div>

              <!-- Full in-table draft card: every field editable before the
                   model is committed. Enter appends and keeps the card open
                   for rapid consecutive adds; the form's save button commits
                   a pending row too. -->
              <div v-if="section.id === 'language' && modelDraftActive" class="pp-model-row pp-model-draft-row">
                <div class="pp-model-row-top">
                  <UiInput as-child><input
                    ref="modelDraftNameInputRef"
                    v-model="modelDraft.name"
                    class="pp-model-rename-input"
                    type="text"
                    :placeholder="$t('settings.provider.modelPlaceholder')"
                    :aria-label="$t('settings.provider.modelColumnLabel')"
                    @keydown.enter.prevent="confirmModelDraft"
                    @keydown.esc.prevent="cancelModelDraft"
                  ></UiInput>
                  <div class="pp-model-row-chips">
                    <span
                      v-if="declaredReasoningLevels(editDraft, modelDraft.name.trim()).length > 0"
                      class="pp-capability-chip pp-effort-chip"
                      :title="$t('settings.provider.reasoningLevelsSupported')"
                    >
                      {{ declaredReasoningLevelsLabel(editDraft, modelDraft.name.trim()) }}
                    </span>
                  </div>
                  <div class="pp-model-row-actions">
                    <UiButton variant="destructive" size="row"
                      class="pp-row-action pp-row-action-danger"
                      type="button"
                      :title="$t('common.cancel')"
                      :aria-label="$t('common.cancel')"
                      @click="cancelModelDraft"
                    >×</UiButton>
                  </div>
                </div>
                <div class="pp-model-row-fields">
                  <label class="pp-model-field pp-model-field-context">
                    <span>{{ $t('settings.provider.contextWindow') }}</span>
                    <UiInput as-child><input
                      v-model="modelDraft.contextK"
                      type="number"
                      min="1"
                      step="1"
                      :aria-label="$t('settings.provider.contextWindow')"
                    ></UiInput>
                  </label>
                  <label class="pp-model-field">
                    <span>{{ $t('settings.provider.inputPrice') }}</span>
                    <UiInput as-child><input
                      v-model="modelDraft.inputPerMillion"
                      type="number"
                      min="0"
                      step="0.01"
                      :aria-label="$t('settings.provider.inputPrice')"
                    ></UiInput>
                  </label>
                  <label class="pp-model-field">
                    <span>{{ $t('settings.provider.outputPrice') }}</span>
                    <UiInput as-child><input
                      v-model="modelDraft.outputPerMillion"
                      type="number"
                      min="0"
                      step="0.01"
                      :aria-label="$t('settings.provider.outputPrice')"
                    ></UiInput>
                  </label>
                  <label class="pp-model-field">
                    <span>{{ $t('settings.provider.cacheRead') }}</span>
                    <UiInput as-child><input
                      v-model="modelDraft.cacheReadPerMillion"
                      type="number"
                      min="0"
                      step="0.01"
                      :aria-label="$t('settings.provider.cacheRead')"
                    ></UiInput>
                  </label>
                  <div class="pp-model-field pp-model-field-effort">
                    <span>{{ $t('settings.provider.reasoningLevelLabel') }}</span>
                    <EffortLevelSelect
                      :model-value="modelDraftAllowedEfforts"
                      :universe="draftEffortUniverse"
                      :default-level="remoteModelMetadata[modelDraft.name.trim()]?.defaultReasoningEffort"
                      :aria-label="$t('settings.provider.reasoningLevelLabel')"
                      @update:model-value="modelDraftAllowedEfforts = $event"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div v-if="section.id === 'language'" class="pp-chat-controls">
            <label class="pp-thinking-control" :title="$t('settings.provider.thinkingHint')">
              <span>{{ $t('settings.provider.enableThinking') }}</span>
              <UiSwitch v-model="editDraft.enableThinking" :aria-description="$t('settings.provider.thinkingHint')" />
            </label>
            <div class="pp-temp-control">
              <span :title="$t('settings.provider.temperatureHint')">{{ $t('settings.provider.temperature') }}</span>
              <UiInput as-child><input
                class="pp-temp-slider"
                type="range"
                min="0"
                max="2"
                step="0.1"
                :value="editDraft.temperature ?? 0.3"
                :style="{ '--pp-temp-progress': `${((editDraft.temperature ?? 0.3) / 2) * 100}%` }"
                :aria-label="$t('settings.provider.temperature')"
                :aria-description="$t('settings.provider.temperatureHint')"
                @input="handleTemperatureSlider"
              ></UiInput>
              <UiInput as-child><input
                class="pp-temp-number"
                type="number"
                min="0"
                max="2"
                step="0.1"
                placeholder="0.3"
                :value="editDraft.temperature ?? ''"
                :aria-label="$t('settings.provider.temperature')"
                :aria-description="$t('settings.provider.temperatureHint')"
                @input="handleTemperatureNumber"
              ></UiInput>
              <UiButton variant="ghost" size="icon-sm" type="button" :disabled="editDraft.temperature === undefined" :title="$t('settings.provider.reset')" :aria-label="$t('settings.provider.reset')" @click="clearTemperature"><UiIcon name="refresh" /></UiButton>
            </div>
          </div>

          </TabsContent>

          <TabsContent value="embedding" force-mount class="pp-editor-panel">
            <section class="pp-field" :aria-label="mediaLabel('Embedding 模型', 'Embedding models')">
              <label>{{ $t('settings.provider.embeddingSectionTitle') }}</label>
              <div v-if="embeddingModelRows.length > 0" class="pp-model-list">
                <div v-for="(row, index) in embeddingModelRows" :key="row.id" class="pp-model-card pp-embedding-card">
                  <div class="pp-model-card-head">
                    <span class="pp-model-name">{{ row.id }}</span>
                    <UiButton variant="ghost" size="icon-sm" class="pp-model-rm" :aria-label="$t('common.delete')" @click="removeEmbeddingModel(index)">×</UiButton>
                  </div>
                  <div class="pp-model-fields">
                    <label class="pp-inline-field">
                      <span>{{ $t('settings.provider.embeddingDimensions') }}</span>
                      <UiInput as-child><input :value="row.dimensions" type="number" min="1" step="1" class="pp-inline-input" :placeholder="$t('settings.provider.embeddingDimensionsPlaceholder')" @input="handleEmbeddingDimensionsInput(row.id, $event)"></UiInput>
                    </label>
                    <div class="pp-inline-field pp-embedding-test"><span>{{ $t('settings.provider.embeddingDistance') }}</span><span class="pp-embedding-distance">{{ row.distance || 'cosine' }}</span></div>
                  </div>
                  <div class="pp-embedding-test-row">
                    <UiButton variant="ghost" size="sm" class="pp-btn-ghost pp-btn-small" type="button" :disabled="embeddingTestState[row.id]?.running" @click="testEmbeddingModel(row.id)">{{ embeddingTestState[row.id]?.running ? $t('settings.provider.embeddingTesting') : $t('settings.provider.embeddingTestButton') }}</UiButton>
                    <span v-if="embeddingTestState[row.id] && !embeddingTestState[row.id].running" :class="['pp-embedding-test-result', embeddingTestState[row.id].ok ? 'ok' : 'error']">{{ embeddingTestState[row.id].ok ? $t('settings.provider.embeddingTestOk', { dimensions: embeddingTestState[row.id].dimensions, latency: embeddingTestState[row.id].latencyMs }) : $t('settings.provider.embeddingTestFailed', { message: embeddingTestState[row.id].error || '' }) }}</span>
                  </div>
                </div>
              </div>
              <p v-else class="pp-hint pp-embedding-empty">{{ $t('settings.provider.embeddingEmpty') }}</p>
              <div class="pp-model-add">
                <UiInput as-child><input v-model="newEmbeddingModelInput" type="text" :placeholder="$t('settings.provider.embeddingAddPlaceholder')" @keydown.enter.prevent="addEmbeddingModel" /></UiInput>
                <UiInput as-child><input v-model="newEmbeddingDimensionsInput" type="number" min="1" step="1" class="pp-embedding-dims-input" :placeholder="$t('settings.provider.embeddingDimensions')" @keydown.enter.prevent="addEmbeddingModel" /></UiInput>
                <UiButton variant="secondary" size="sm" @click="addEmbeddingModel">{{ $t('settings.provider.embeddingAddButton') }}</UiButton>
              </div>
            </section>
          </TabsContent>

          <TabsContent v-for="section in draftMediaSections" :key="section.id" :value="section.id" force-mount class="pp-editor-panel">
            <section class="pp-field" :aria-label="capabilityLabel(section.capability)">
              <label v-if="section.id === 'video'" class="pp-generation-protocol">
                <span>{{ mediaLabel('视频接口协议', 'Video API protocol') }}</span>
                <UiNativeSelect as-child><select v-model="editDraft.videoAdapter" class="pp-select">
                  <option :value="undefined">{{ draftVideoAdapter === 'ark' ? mediaLabel('自动 · 火山方舟 / BytePlus Ark', 'Auto · Volcengine / BytePlus Ark') : mediaLabel('请选择协议', 'Select a protocol') }}</option>
                  <option v-for="(label, adapter) in videoAdapterLabels" :key="adapter" :value="adapter">{{ label }}</option>
                </select></UiNativeSelect>
              </label>
              <label v-else class="pp-generation-protocol">
                <span>{{ mediaLabel('音频接口协议', 'Audio API protocol') }}</span>
                <UiNativeSelect as-child><select v-model="editDraft.audioAdapter" class="pp-select">
                  <option :value="undefined">{{ draftAudioAdapter ? audioAdapterLabels[draftAudioAdapter] : mediaLabel('请选择协议', 'Select a protocol') }}</option>
                  <option v-for="(label, adapter) in audioAdapterLabels" :key="adapter" :value="adapter">{{ label }}</option>
                </select></UiNativeSelect>
              </label>
              <div class="pp-generation-add">
                <UiInput as-child><input
                  v-model="generationModelNames[section.capability]"
                  type="text"
                  maxlength="200"
                  :placeholder="section.id === 'video' ? mediaLabel('模型 ID 或接入点 ID', 'Model ID or endpoint ID') : mediaLabel('模型 ID', 'Model ID')"
                  :aria-label="section.id === 'video' ? mediaLabel('视频模型 ID', 'Video model ID') : mediaLabel('音频模型 ID', 'Audio model ID')"
                  @keydown.enter.prevent="addGenerationModel(section.capability)"
                ></UiInput>
                <UiButton variant="secondary" size="sm" type="button" :disabled="!generationModelNames[section.capability].trim()" @click="addGenerationModel(section.capability)">{{ $t('settings.provider.addModelAction') }}</UiButton>
              </div>
              <div v-for="{ model, index, videoReferenceInput } in section.rows" :key="model" class="pp-model-row">
                <div class="pp-model-row-top">
                  <UiInput v-if="editorSection === section.id && renamingModelIndex === index" as-child><input
                    :ref="element => (renameInputRef = element as HTMLInputElement | null)"
                    v-model="renamingModelName"
                    class="pp-model-rename-input"
                    :aria-label="$t('settings.provider.renameModelAction')"
                    @keydown.enter.prevent="confirmRenameModel(index)"
                    @keydown.esc.prevent="cancelRenameModel"
                    @blur="confirmRenameModel(index)"
                  ></UiInput>
                  <div v-else class="pp-model-identity">
                    <span class="pp-model-name" :title="model">{{ model }}</span>
                    <div class="pp-model-row-chips">
                      <UiButton v-if="draftVideoAdapter === 'ark' && videoReferenceInput !== undefined" variant="ghost" size="row" type="button" class="pp-capability-chip"
                        :aria-pressed="videoReferenceInput"
                        @click="setModelCapability(model, 'videoReferenceInput', !videoReferenceInput)">{{ videoReferenceInputLabel }}</UiButton>
                      <UiButton variant="ghost" size="row" type="button" class="pp-capability-chip"
                        :aria-pressed="isLanguageModel(model, editDraft.modelCapabilities?.[model])"
                        @click="setModelCapability(model, 'languageModel', !isLanguageModel(model, editDraft.modelCapabilities?.[model]))">{{ mediaLabel('同时用于对话', 'Also use for chat') }}</UiButton>
                    </div>
                  </div>
                  <div class="pp-model-row-actions">
                    <UiButton variant="ghost" size="row" class="pp-row-action" type="button" :aria-label="$t('settings.provider.renameModelAction')" :disabled="renamingModelIndex >= 0" @click="startRenameModel(index)"><UiIcon name="pencil" /></UiButton>
                    <UiButton variant="destructive" size="row" class="pp-row-action" type="button" :aria-label="$t('common.delete')" @click="removeModelFromService(index, section.capability)">×</UiButton>
                  </div>
                </div>
              </div>
            </section>
          </TabsContent>
              </template>

              <template v-else-if="selectedProvider">
                <TabsContent v-for="section in modelSections" :key="section.id" :value="section.id" class="pp-editor-panel">
                  <template v-if="section.id === editorSection">
                    <dl v-if="overviewProtocol" class="pp-overview-pair pp-overview-protocol">
                      <dt>{{ overviewProtocol.label }}</dt>
                      <dd>{{ overviewProtocol.value }}</dd>
                    </dl>
                    <div v-if="overviewModels.length" class="pp-model-table">
                      <article v-for="model in overviewModels" :key="model.name" class="pp-model-row">
                        <div class="pp-model-row-top">
                          <div class="pp-model-identity">
                            <span class="pp-model-name" :title="model.name">{{ model.name }}</span>
                            <span v-for="tag in model.tags" :key="tag" class="pp-overview-tag">{{ tag }}</span>
                          </div>
                          <span v-if="model.isDefault" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
                        </div>
                        <dl v-if="model.fields.length" class="pp-model-row-fields">
                          <div v-for="field in model.fields" :key="field.label" class="pp-model-field">
                            <dt>{{ field.label }}</dt>
                            <dd class="pp-overview-value">{{ field.value }}</dd>
                          </div>
                        </dl>
                      </article>
                    </div>
                    <p v-else class="pp-empty">{{ mediaLabel('此分类暂无模型', 'No models in this category.') }}</p>

                    <dl v-if="section.id === 'language' && section.count" class="pp-chat-controls">
                      <div class="pp-overview-pair">
                        <dt>{{ $t('settings.provider.thinkingMode') }}</dt>
                        <dd>{{ selectedProvider.enableThinking ? $t('settings.provider.enabled') : $t('settings.provider.notEnabled') }}</dd>
                      </div>
                      <div class="pp-overview-pair">
                        <dt>{{ $t('settings.provider.temperature') }}</dt>
                        <dd>{{ formatTemperature(selectedProvider.temperature) }}</dd>
                      </div>
                    </dl>
                  </template>
                </TabsContent>
              </template>
            </div>
          </Tabs>
        </template>

      </div>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.pp-root {
  --pp-card-surface: color-mix(in srgb, var(--app-main-surface) 55%, var(--ui-content-surface));
  --pp-model-surface: color-mix(in srgb, var(--ui-check-border) 7%, var(--pp-card-surface));
  display: flex;
  height: 100%;
  @apply text-foreground;
}

.pp-list {
  width: 220px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--app-border);
}

.pp-list-top {
  padding: 14px 12px 8px;
}

.pp-search,
.pp-field input[type='text'],
.pp-field input[type='password'],
.pp-select,
.pp-model-add input,
.pp-budget-input,
.pp-inline-input {
  width: 100%;
}

.pp-remote-model-actions,
.pp-remote-model-buttons {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pp-remote-model-actions {
  justify-content: space-between;
  flex-wrap: wrap;
}

.pp-remote-model-buttons {
  margin-left: auto;
  justify-content: flex-end;
}

.pp-remote-model-error {
  @apply text-[#ef4444] text-ui-caption;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.pp-protocol-detect {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 6px;
}

.pp-detect-status {
  @apply text-ui-caption;
  line-height: 1.5;
  @apply text-muted-foreground;
  overflow-wrap: anywhere;
}

.pp-detect-status-failed {
  @apply text-[#ef4444];
}

.pp-remote-model-buttons button:disabled {
  @apply cursor-not-allowed;
  opacity: 0.5;
}

.pp-capability-chip {
  border: 1px solid color-mix(in srgb, var(--ui-check-border) 30%, transparent);
  background: transparent;
  color: var(--app-text-soft);
  padding: 6px 12px;
  @apply cursor-pointer;
  transition: border-color 0.15s, background-color 0.15s, color 0.15s, opacity 0.15s;
}

.pp-capability-chip[aria-pressed='true'] {
  border-color: color-mix(in srgb, var(--app-accent-strong) 52%, transparent);
  background: var(--app-accent-soft);
  color: var(--app-accent-strong);
  font-weight: 600;
}

.pp-capability-chip:not(:disabled):hover {
  border-color: var(--app-accent);
}

.pp-capability-chip:disabled {
  opacity: 0.45;
  @apply cursor-not-allowed;
}

.pp-chat-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 20px;
  padding: 8px 12px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)];
  background: var(--pp-model-surface);
}

.pp-thinking-control,
.pp-temp-control {
  display: flex;
  align-items: center;
  gap: 8px;
  @apply text-ui-caption text-(--app-text-strong);
}

.pp-thinking-control {
  @apply whitespace-nowrap cursor-pointer;
}

.pp-temp-control {
  flex: 1 1 245px;
  min-width: 0;
}

.pp-temp-slider {
  flex: 1 1 85px;
  min-width: 36px;
  max-width: 160px;
  height: 24px;
  margin: 0;
  appearance: none;
  background: transparent;
  @apply cursor-pointer;
}

.pp-temp-slider::-webkit-slider-runnable-track {
  height: 5px;
  border-radius: 999px;
  background: linear-gradient(to right, var(--app-accent) 0 var(--pp-temp-progress), color-mix(in srgb, var(--ui-check-border) 40%, transparent) var(--pp-temp-progress) 100%);
}

.pp-temp-slider::-webkit-slider-thumb {
  width: 15px;
  height: 15px;
  margin-top: -5px;
  appearance: none;
  border: 2px solid var(--pp-card-surface);
  border-radius: 50%;
  background: var(--app-accent);
  box-shadow: 0 0 0 1px var(--app-accent);
}

.pp-temp-slider:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: 2px;
  border-radius: var(--ui-radius-xs);
}

.pp-temp-number[data-slot='input'] {
  width: 54px;
  height: 30px;
  padding: 0 4px;
  flex-shrink: 0;
  text-align: center;
  font-variant-numeric: tabular-nums;
  @apply text-ui-caption rounded-[var(--ui-radius-xs)];
}

.pp-providers {
  flex: 1;
  overflow-y: auto;
  padding: 4px 0;
}

.pp-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 10px 16px;
  @apply cursor-pointer;
}

.pp-item.active {
  @apply text-(--app-text-strong);
}

.pp-item-name {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

/* ── Template section ────────────────────────────────────────────────── */
.pp-group-label {
  padding: 10px 16px 4px;
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  @apply uppercase text-(--app-text-faint);
}

.pp-group-empty {
  margin: 0;
  padding: 6px 16px 10px;
  @apply text-ui-caption text-(--app-text-faint);
}

.pp-item-template {
  @apply cursor-pointer;
}

.pp-template-badge {
  flex-shrink: 0;
  @apply text-ui-caption font-semibold text-muted-foreground [background:var(--app-panel-subtle)];
  border: 1px solid var(--app-border);
  padding: 1px 7px;
  @apply rounded-[var(--ui-radius-sm)] whitespace-nowrap;
  vertical-align: middle;
}

.pp-section-title-main .pp-template-badge,
.pp-section-title-main .pp-default-badge {
  margin-left: 8px;
  @apply text-ui-caption;
  vertical-align: middle;
}

.pp-use-btn {
  flex-shrink: 0;
  @apply cursor-pointer;
}

.pp-use-btn:disabled,
.pp-add-btn:disabled {
  opacity: 0.5;
  @apply cursor-not-allowed;
}

.pp-link {
  @apply cursor-pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.pp-link-row {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 10px;
}

.pp-drift {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  @apply text-[#d97706];
}

.pp-key-links {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 8px;
  @apply text-ui-caption;
}

.pp-clip-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
  padding: 8px 12px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 45%, var(--app-border));
  @apply rounded-sm [background:var(--app-accent-soft)] text-ui-caption;
}

.pp-clip-actions {
  display: inline-flex;
  gap: 8px;
}

.pp-guide {
  padding: 20px 4px;
}

.pp-guide-title {
  margin: 0 0 14px;
  @apply text-ui-section text-(--app-text-strong);
}

.pp-guide-steps {
  list-style: none;
  margin: 0 0 16px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pp-guide-steps li {
  display: flex;
  align-items: center;
  gap: 10px;
  @apply text-ui-caption text-(--app-text-soft);
}

.pp-guide-step {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[999px] [background:var(--app-accent)] text-[#fff] text-ui-caption font-bold; corner-shape: round;
}

.pp-item-badges,
.pp-detail-head-actions,
.pp-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.pp-on-badge {
  flex-shrink: 0;
  @apply text-ui-caption font-bold text-[#fff];
  background: #22c55e;
  padding: 1px 7px;
  @apply rounded-[var(--ui-radius-sm)];
  letter-spacing: normal;
}

.pp-default-badge {
  @apply text-ui-caption text-ui-accent [background:var(--app-accent-soft)];
  padding: 1px 7px;
  @apply rounded-[var(--ui-radius-sm)] whitespace-nowrap;
}

.pp-add-btn,
.pp-btn-primary,
.pp-btn-ghost,
.pp-btn-danger,
.pp-model-add button {
  @apply cursor-pointer whitespace-nowrap;
  flex-shrink: 0;
}

.pp-add-btn {
  margin: 8px 12px 12px;
}

.pp-add-btn:hover {
  @apply text-ui-accent;
}

.pp-detail {
  --pp-detail-gutter: 24px;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.pp-detail-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--pp-detail-gutter) 20px;
  scroll-padding-top: 64px;
}

.pp-global-header,
.pp-detail-head,
.pp-model-card-head,
.pp-budget-inline,
.pp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.pp-global-header {
  position: sticky;
  top: 0;
  z-index: 4;
  min-height: 60px;
  margin: 0 calc(-1 * var(--pp-detail-gutter)) 14px;
  padding: 16px var(--pp-detail-gutter) 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--app-border) 60%, transparent);
  background: color-mix(in srgb, var(--app-main-surface) 80%, transparent);
  backdrop-filter: blur(10px);
}

.pp-detail-title {
  flex: 1 0 auto;
  margin: 0;
  @apply text-ui-title font-semibold text-(--app-text-strong);
}

.pp-global-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.pp-global-actions .pp-template-badge {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pp-global-actions .pp-status {
  max-width: min(36vw, 420px);
  overflow-wrap: anywhere;
  text-align: right;
}

.pp-section-title-main {
  margin: 0 0 4px;
  @apply text-ui-dialog text-(--app-text-strong);
}

.pp-hint,
.pp-row-label,
.pp-model-view-meta,
.pp-field label,
.pp-section-label {
  @apply text-muted-foreground;
}

.pp-hint,
.pp-model-view-meta {
  @apply text-ui-caption;
  line-height: 1.6;
}

.pp-budget-inline {
  justify-content: flex-start;
  flex-wrap: wrap;
  margin-top: 4px;
}

.pp-budget-input-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.pp-budget-prefix {
  @apply text-(--app-text-faint) text-ui-caption;
}

.pp-budget-input {
  max-width: 104px;
}

.pp-status {
  @apply text-ui-caption text-ui-accent;
}

.pp-empty {
  min-height: 180px;
  display: flex;
  align-items: center;
  justify-content: center;
  @apply text-(--app-text-faint) text-ui-caption;
}

.pp-separator {
  height: 1px;
  @apply [background:var(--app-border)];
  margin: 16px 0;
}

.pp-thinking-label {
  @apply text-ui-caption text-muted-foreground;
}

.pp-effort-chip {
  @apply cursor-default;
}

.pp-effort-chip.declared-default {
  border-color: var(--app-accent);
  @apply text-ui-accent;
}

.pp-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pp-field label {
  @apply text-ui-caption;
}

.pp-model-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 10px;
}

/* Model cards: each model is a multi-line card (name line + labelled field
   grid that wraps), so the layout never needs a horizontal scrollbar. */
.pp-model-table {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}

.pp-model-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)];
  background: var(--pp-model-surface);
}

.pp-model-row.checked {
  border-color: color-mix(in srgb, var(--app-accent) 55%, var(--app-border));
  background: color-mix(in srgb, var(--app-accent) 9%, var(--pp-model-surface));
}

.pp-model-row-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.pp-model-check {
  flex-shrink: 0;
  margin: 0;
  accent-color: var(--app-accent);
}

.pp-model-row input:not([type='checkbox']),
.pp-model-row .pp-select {
  width: 100%;
  min-width: 0;
}

.pp-model-identity {
  display: flex;
  flex: 1 1 140px;
  flex-wrap: wrap;
  align-items: center;
  min-width: 0;
  gap: 4px 8px;
}

.pp-model-row .pp-model-name {
  @apply text-ui-caption font-medium;
  min-width: 0;
  overflow-wrap: anywhere;
}

.pp-model-row-top .pp-model-rename-input {
  flex: 1 1 140px;
}

/* Field row: flex with per-field bases so prices stay narrow and the effort
   multi-select lines up on the same row; wraps only when truly narrow. */
.pp-model-row-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--app-border);
}

.pp-model-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 84px;
  @apply text-ui-caption text-(--app-text-faint);
}

.pp-model-field-context {
  flex: 1.25 1 106px;
}

.pp-model-field-effort {
  flex: 1.9 1 172px;
}

.pp-model-field > span {
  @apply whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.pp-model-row-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.pp-model-row .pp-capability-chip {
  padding: 2px 7px;
  min-height: 24px;
  @apply text-ui-caption whitespace-nowrap;
  flex: none;
}

.pp-model-row-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  margin-left: auto;
}

.pp-row-action {
  width: 24px;
  height: 24px;
  @apply cursor-pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: border-color 0.15s, color 0.15s;
}

.pp-row-action:hover:not(:disabled) {
  @apply text-ui-accent;
}

.pp-row-action-danger:hover:not(:disabled) {
  @apply text-[#ff453a];
}

.pp-model-rename-input {
  width: 100%;
  min-width: 0;
}

.pp-models-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.pp-models-head-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.pp-models-default-pick {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  @apply whitespace-nowrap;
}

.pp-models-default-select {
  max-width: 220px;
}

.pp-models-select-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  @apply cursor-pointer;
  user-select: none;
}

.pp-models-select-all small {
  @apply text-(--app-text-faint) text-ui-caption;
}

/* cc-switch-style batch bar: appears once at least one model card is
   checked; applies the reasoning strength or removes every selection. */
.pp-model-batch-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin: 8px 0;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 40%, var(--app-border));
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-accent-soft) 45%, var(--app-panel));
}

.pp-model-batch-count {
  @apply text-ui-caption text-foreground;
}

.pp-model-batch-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* Keep the batch effort multi-select compact inside the batch bar. */
.pp-model-batch-effort {
  min-width: 230px;
  max-width: 340px;
  flex: 1 1 230px;
}

.pp-model-card {
  border: 1px solid var(--app-border);
  @apply rounded-md [background:var(--pp-model-surface)];
  padding: 12px;
}

.pp-model-name,
.pp-model-view-name,
.pp-row-value {
  overflow-wrap: anywhere;
  @apply text-foreground;
}

.pp-model-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
  margin-top: 10px;
}

.pp-inline-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  @apply text-ui-caption text-(--app-text-faint);
}

.pp-model-rm {
  @apply cursor-pointer;
}

.pp-model-rm:hover {
  @apply text-[#ff453a];
}

.pp-model-add {
  display: flex;
  gap: 8px;
}

.pp-row {
  align-items: baseline;
}

.pp-row-label {
  @apply text-ui-caption;
  flex-shrink: 0;
}

.pp-row-value {
  @apply text-ui-caption text-right;
  word-break: break-all;
}

.pp-section-label {
  @apply text-ui-caption;
  margin-bottom: 8px;
}

.pp-section-label small {
  margin-left: 6px;
  @apply text-(--app-text-faint);
}

.pp-connection-card,
.pp-model-management-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-card)];
  background: var(--pp-card-surface);
}

.pp-connection-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 16px;
}

.pp-connection-grid > .pp-field {
  min-width: 0;
}

.pp-overview-head {
  flex-wrap: wrap;
}

.pp-overview-head .pp-section-title-main {
  flex: 1 1 160px;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
}

.pp-overview-head .pp-detail-head-actions {
  margin-left: auto;
}

.pp-view-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  @apply text-ui-caption text-muted-foreground;
}

.pp-view-value {
  min-height: 36px;
  padding: 8px 12px;
  border: 1px solid var(--app-border);
  background: var(--pp-model-surface);
  overflow-wrap: anywhere;
  @apply rounded-[var(--ui-radius-control)] text-foreground;
}

.pp-api-key-value {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding-block: 3px;
}

.pp-api-key-value > span {
  min-width: 0;
  font-family: var(--font-mono);
}

.pp-api-key-value button {
  flex-shrink: 0;
}

.pp-overview-footer,
.pp-overview-pair {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  @apply text-ui-caption text-muted-foreground;
}

.pp-overview-footer {
  justify-content: space-between;
}

.pp-overview-pair dd,
.pp-overview-value {
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
  @apply font-medium text-foreground;
}

.pp-overview-tag {
  padding: 2px 7px;
  background: var(--app-accent-soft);
  @apply rounded-[var(--ui-radius-sm)] text-ui-caption text-ui-accent;
}

.pp-overview-protocol {
  padding: 8px 12px;
  border: 1px solid var(--app-border);
  background: var(--pp-model-surface);
  @apply rounded-[var(--ui-radius-control)];
}

.pp-connection-full {
  grid-column: 1 / -1;
}

.pp-connection-grid input,
.pp-connection-grid .pp-select {
  width: 100%;
  min-width: 0;
}

.pp-catalog-credentials {
  padding-top: 12px;
  border-top: 1px solid var(--app-border);
}

.pp-editor {
  margin-top: 16px;
}

.pp-editor-tabs {
  display: flex;
  align-items: stretch;
  justify-content: flex-start;
  width: 100%;
  height: auto;
  gap: 4px;
  margin: 0;
  padding: 2px 2px 10px;
  overflow-x: auto;
  border: 0;
  border-bottom: 1px solid var(--app-border);
  border-radius: 0;
  background: transparent;
}

.pp-editor-tab {
  display: flex;
  flex: 1 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 34px;
  height: auto;
  padding: 6px 10px;
  border: 1px solid var(--app-border);
  background: transparent;
  @apply text-ui-caption text-muted-foreground rounded-[var(--ui-radius-sm)] whitespace-nowrap;
}

.pp-editor-tab:hover {
  background: var(--pp-model-surface);
}

.pp-editor-tab[data-state='active'] {
  border-color: color-mix(in srgb, var(--app-accent-strong) 46%, transparent);
  color: var(--app-accent-strong);
  background: var(--app-accent-soft);
  font-weight: 600;
}

.pp-editor-tab small {
  flex: none;
  color: inherit;
  font-variant-numeric: tabular-nums;
}

.pp-editor-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.pp-editor-panel[data-state='inactive'] {
  display: none;
}

.pp-editor-panel > .pp-model-table {
  margin: 0;
}

.pp-remote-models-shared {
  margin: 0;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--app-border);
}

.pp-remote-model-buttons {
  flex-wrap: wrap;
}

.pp-generation-protocol {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  @apply text-ui-caption;
}

.pp-generation-protocol .pp-select {
  width: auto;
  max-width: 100%;
}

.pp-generation-add {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.pp-generation-add input {
  flex: 1 1 180px;
}

.pp-model-view-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid var(--app-border);
}

.pp-model-view-row:last-of-type {
  border-bottom: none;
}

.pp-model-view-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.pp-model-view-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
}

@container settings-content (max-width: 760px) {
  .pp-root {
    flex-direction: column;
  }

  .pp-list {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    width: 100%;
    border-right: none;
    border-bottom: 1px solid var(--app-border);
  }

  .pp-providers {
    grid-area: 2 / 1 / 3 / -1;
    max-height: min(20vh, 152px);
  }

  .pp-add-btn {
    margin: 14px 16px 8px 0;
  }

  .pp-detail {
    --pp-detail-gutter: 16px;
  }
}

@container settings-content (max-width: 620px) {
  .pp-connection-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .pp-detail-head,
  .pp-global-header {
    flex-wrap: wrap;
  }
}

/* Embedding model catalog */
.pp-embedding-card .pp-embedding-distance {
  @apply text-(--app-text-soft);
  padding: 6px 0;
}

.pp-embedding-test-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 6px;
}

.pp-embedding-test-result {
  @apply text-ui-caption;
}

.pp-embedding-test-result.ok {
  color: var(--app-success, #2e9e5b);
}

.pp-embedding-test-result.error {
  color: var(--app-danger, #d64545);
  word-break: break-all;
}

.pp-embedding-dims-input {
  max-width: 140px;
}

.pp-embedding-empty {
  @apply text-(--app-text-soft);
}
</style>

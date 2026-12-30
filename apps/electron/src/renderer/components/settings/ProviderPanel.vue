<script setup lang="ts">
import { GripVertical } from '@lucide/vue'
import CatalogDeleteDialog from '../CatalogDeleteDialog.vue'
import { catalogModelNames, moveModels, moveProviders, updateCatalog, deleteCatalogEntry, type CatalogTarget } from '../provider-catalog'
import { useCatalogDrag } from '../useCatalogDrag'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import UiSwitch from '../ui/switch/Switch.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ModelCalibration } from '../../../shared/model-calibration'
import type { ProviderModelMetadata } from '../../../main/settings/provider-model-service'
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
import { GENERATION_CAPABILITIES, hasGenerationCapability, inferMediaModel, isGenerationModel, isLanguageModel, languageModels, normalizeAudioGenerationAdapter, resolveAudioGenerationAdapter, resolveModelAudioAdapter, resolveModelVideoAdapter, resolveVideoGenerationAdapter, supportsGeneration, supportsVideoReferenceInput } from '../../../shared/generation-models'
import type { AudioGenerationAdapter, GenerationCapabilities, GenerationCapability, VideoGenerationAdapter } from '../../../shared/generation-models'
import MultiSelectDropdown from './MultiSelectDropdown.vue'
import EffortLevelSelect from './EffortLevelSelect.vue'
import { classificationInput, classificationInstruction, inspectProviderModels, parseClassification } from './provider-model-review'
import type { ModelCorrection, ModelUse, ProtocolCorrection } from './provider-model-review'

const props = defineProps<{
  /** Template id to open straight into "use this template"; consumed once. */
  useTemplate?: string | null
  reviewProviderId?: string
}>()

const emit = defineEmits<{
  (e: 'templateConsumed'): void
}>()

interface ModelPricingEntry {
  inputPerMillion: number
  outputPerMillion: number
  cacheReadPerMillion: number
}

type PluginApiProtocol = `plugin:${string}`
type ChatApiProtocol = '' | 'openai-chat' | 'openai-responses' | 'anthropic' | PluginApiProtocol
type ConcreteChatApiProtocol = Exclude<ChatApiProtocol, ''>

interface AIProvider {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  catalogAccessKeyId?: string
  catalogSecretAccessKey?: string
  catalogEdition?: 'personal' | 'enterprise'
  /** '' = auto-detect (probe-based, cached in detectedApiProtocol). */
  apiProtocol?: ChatApiProtocol
  /** Last successful probe-based detection result while apiProtocol is ''. */
  detectedApiProtocol?: ConcreteChatApiProtocol
  models: string[]
  modelOrder?: string[]
  modelContextWindows?: Record<string, number>
  modelCalibrations?: Record<string, ModelCalibration>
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
const embeddingTestState = ref<Record<string, { running: boolean; ok?: boolean; dimensions?: number; latencyMs?: number; error?: string }>>({})
const searchQuery = ref('')
const selectedProviderId = ref('')
const selectedProvider = computed(() => providers.value.find(provider => provider.id === selectedProviderId.value) ?? null)
const editing = ref(false)
const editDraft = ref<AIProvider | null>(null)
const manualPrices = ref(new Set<string>())
const currentProvider = computed(() => editDraft.value ?? selectedProvider.value)
const mediaLabel = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
type ModelUsage = 'languageModel' | GenerationCapability | 'embedding'
const modelUsages = ['languageModel', ...GENERATION_CAPABILITIES, 'embedding'] as const
const usageLabels = computed<Record<ModelUsage, string>>(() => ({
  languageModel: mediaLabel('对话', 'Chat'),
  imageGeneration: t('settings.provider.imageGeneration'),
  imageEditing: t('settings.provider.imageEditing'),
  videoGeneration: mediaLabel('视频生成', 'Video generation'),
  audioGeneration: mediaLabel('音频生成', 'Audio generation'),
  embedding: 'Embedding'
}))
const visionUnderstandingLabel = computed(() => mediaLabel('视觉理解', 'Vision understanding'))
const videoReferenceInputLabel = computed(() => mediaLabel('视频参考输入', 'Video reference input'))
const languageOptions = computed(() => currentProvider.value ? languageModels(currentProvider.value) : [])
const videoAdapter = computed(() => resolveVideoGenerationAdapter(currentProvider.value?.videoAdapter, currentProvider.value?.baseUrl))
const audioAdapter = computed(() => resolveAudioGenerationAdapter(currentProvider.value?.audioAdapter, currentProvider.value?.apiProtocol || currentProvider.value?.detectedApiProtocol))

// Embeddings use a separate storage schema. Present a single editable record
// even when one endpoint ID serves both chat/generation and embeddings.
const modelNames = computed(() => currentProvider.value ? catalogModelNames(currentProvider.value) : [])
const modelRows = computed(() => {
  const provider = currentProvider.value
  if (!provider) return []
  const videoDefault = videoAdapter.value ?? (editing.value ? 'openai-compatible' : undefined)
  const providerWithVideoDefault = videoDefault === provider.videoAdapter ? provider : { ...provider, videoAdapter: videoDefault }
  const endpoints = new Set(provider.models)
  const embeddings = new Map(provider.embeddingModels?.map(row => [row.id, row]))
  return modelNames.value.map(model => {
    const capabilities = provider.modelCapabilities?.[model]
    const embedding = embeddings.get(model)
    const usages: ModelUsage[] = []
    if (endpoints.has(model)) {
      if (isLanguageModel(model, capabilities)) usages.push('languageModel')
      for (const key of GENERATION_CAPABILITIES) {
        if (hasGenerationCapability(model, key, capabilities)) usages.push(key)
      }
    }
    if (embedding) usages.push('embedding')
    const chat = usages.includes('languageModel')
    const hasPricing = chat || usages.includes('imageGeneration') || usages.includes('imageEditing')
    const detailsHint = [
      hasPricing && mediaLabel('上下文与价格', 'Context and pricing'),
      chat && t('settings.provider.reasoningLevelLabel'),
      embedding && mediaLabel('向量参数', 'Embedding parameters'),
      embedding && editing.value && t('settings.provider.embeddingTestButton')
    ].filter(Boolean).join(' · ')
    const inheritedVideo = videoDefault
    return {
      model, usages, embedding, hasPricing, detailsHint,
      videoReferenceInput: usages.includes('videoGeneration') && resolveModelVideoAdapter(provider, model) === 'ark' ? supportsVideoReferenceInput(model, capabilities) : undefined,
      videoOverride: capabilities?.videoAdapter,
      audioOverride: capabilities?.audioAdapter,
      inheritedVideo,
      videoAdapterIssue: usages.includes('videoGeneration') && Boolean(provider.baseUrl?.trim()) && !supportsGeneration(providerWithVideoDefault, model, 'videoGeneration'),
      audioAdapterIssue: usages.includes('audioGeneration') && Boolean(provider.baseUrl?.trim()) && !supportsGeneration(provider, model, 'audioGeneration')
    }
  })
})
// Keep rows open when entering edit mode so the same settings stay in view.
// Two providers may offer the same model ID, but their settings are independent.
const expandedModels = ref(new Set<string>())
watch(selectedProviderId, () => expandedModels.value.clear(), { flush: 'sync' })

function toggleModelDetails (model: string) {
  if (!expandedModels.value.delete(model)) expandedModels.value.add(model)
}

const hasVideoModels = computed(() => modelRows.value.some(row => row.usages.includes('videoGeneration')))
const hasAudioModels = computed(() => modelRows.value.some(row => row.usages.includes('audioGeneration')))

const selectedModelNames = ref<string[]>([])
const modelReview = computed(() => currentProvider.value ? inspectProviderModels(currentProvider.value) : null)
const reviewOpen = ref(false)
const reviewPending = ref(false)
const reviewMessage = ref('')
const reviewSuggestions = ref<ModelCorrection[]>([])
const reviewerId = ref('')
const reviewers = computed(() => providers.value.filter(provider => isEnabled(provider.id) && provider.apiKey?.trim()).flatMap(provider => {
  const misclassified = new Set(inspectProviderModels(provider).fixes.map(item => item.model))
  return languageModels(provider).filter(model => !misclassified.has(model)).map(model => ({
    providerId: provider.id, model, label: provider.name + ' · ' + model, value: JSON.stringify([provider.id, model]),
    preferred: provider.id === defaultProviderId.value && provider.activeModel === model
  }))
}))
const reviewer = computed(() => reviewers.value.find(option => option.value === reviewerId.value) ??
  reviewers.value.find(option => option.preferred) ?? reviewers.value[0])
const reviewCandidates = computed(() => {
  const provider = currentProvider.value
  if (!provider) return []
  const secrets = [provider.apiKey, provider.catalogAccessKeyId, provider.catalogSecretAccessKey].filter(Boolean)
  const selected = new Set(selectedModelNames.value)
  return (modelReview.value?.candidates ?? []).filter(({ model }) =>
    (!selected.size || selected.has(model)) && !secrets.some(key => key && model.includes(key))).slice(0, 40)
})
const reviewChanges = computed(() => [...(modelReview.value?.fixes ?? []), ...reviewSuggestions.value])
const reviewFixCount = computed(() => reviewChanges.value.length + Number(!!modelReview.value?.protocol))
const reviewIssueCount = computed(() => reviewFixCount.value +
  Number(!!modelReview.value?.videoIssue && modelReview.value.protocol?.field !== 'videoAdapter') +
  Number(!!modelReview.value?.audioIssue && modelReview.value.protocol?.field !== 'audioAdapter'))
const reviewUsage = (uses: ModelUse[]) => uses.map(key => usageLabels.value[key]).join(' · ') || mediaLabel('未分类', 'Unassigned')
let reviewSerial = 0
function clearReview () {
  reviewSerial++
  reviewPending.value = false
  reviewMessage.value = ''
  reviewSuggestions.value = []
}
// Invalidate the proposal on model changes, not on unrelated pricing edits.
const reviewContext = computed(() => JSON.stringify([
  currentProvider.value?.id, modelReview.value, reviewCandidates.value, reviewer.value?.value,
  editing.value, saving.value,
]))
watch(reviewContext, clearReview)
watch([() => currentProvider.value?.baseUrl, () => currentProvider.value?.apiKey], clearReview)
watch([selectedProviderId, editing], () => {
  reviewOpen.value = false
  reviewUndo.value = []
  clearReview()
}, { flush: 'sync' })
onBeforeUnmount(clearReview)
async function classifyModels () {
  const target = reviewer.value
  const candidates = reviewCandidates.value
  const ask = window.electronAPI?.requestCanvasText
  if (!target || !candidates.length || reviewPending.value || saving.value) return
  if (!ask) {
    reviewMessage.value = mediaLabel('当前环境无法调用语言模型。', 'Language models are unavailable in this environment.')
    return
  }
  clearReview()
  const serial = reviewSerial
  const context = reviewContext.value
  reviewPending.value = true
  try {
    const response = await ask({
      providerId: target.providerId, model: target.model,
      instruction: classificationInstruction, input: classificationInput(candidates)
    })
    if (serial !== reviewSerial || context !== reviewContext.value) return
    if (!response.ok) throw new Error()
    reviewSuggestions.value = parseClassification(response.text, candidates)
    if (!reviewSuggestions.value.length) reviewMessage.value = mediaLabel('AI 没有找到足够明确的修改建议。', 'AI found no clear changes to suggest.')
  } catch {
    if (serial === reviewSerial) reviewMessage.value = mediaLabel('未获得有效建议，请检查语言模型或重试。', 'No valid suggestions. Check the language model or try again.')
  } finally {
    if (serial === reviewSerial) reviewPending.value = false
  }
}

// Undo only the fields we changed. Keep edits made later to pricing,
// reasoning, provider credentials and any manually reclassified models.
const useKeys: ModelUse[] = ['languageModel', ...GENERATION_CAPABILITIES]
const useSignature = (caps?: GenerationCapabilities) => JSON.stringify(useKeys.map(key => caps?.[key]))
const reviewUndo = ref<{
  before: string; after: string
  protocol?: ProtocolCorrection
  rows: { model: string; previous: GenerationCapabilities; applied: string }[]
}[]>([])
function applyModelCorrections (changes: ModelCorrection[], protocol?: ProtocolCorrection) {
  if (saving.value || reviewPending.value || (!changes.length && !protocol) || !changes.every(change => reviewChanges.value.includes(change))) return
  if (protocol && protocol !== modelReview.value?.protocol) return
  const remaining = reviewSuggestions.value.filter(item => !changes.includes(item))
  if (!editing.value) startEdit()
  const draft = editDraft.value
  if (!draft?.modelCapabilities) return
  const before = draft.activeModel
  const rows = []
  for (const { model, suggested } of changes) {
    const previous = draft.modelCapabilities[model]
    if (!previous || !draft.models.includes(model)) continue
    const updated = { ...previous, languageModel: false }
    for (const key of GENERATION_CAPABILITIES) updated[key] = suggested.includes(key)
    draft.modelCapabilities[model] = updated
    rows.push({ model, previous, applied: useSignature(updated) })
  }
  // Recheck the whole interface after applying any model changes in this batch.
  if (protocol && inspectProviderModels(draft).protocol?.field !== protocol.field) protocol = undefined
  if (protocol?.field === 'videoAdapter') draft.videoAdapter = protocol.suggested
  if (protocol?.field === 'audioAdapter') draft.audioAdapter = protocol.suggested
  if (rows.length) normalizeDraftLanguageModel()
  reviewUndo.value.push({ before, after: draft.activeModel, rows, protocol })
  reviewOpen.value = true
  clearReview()
  // Keep other suggestions from the same request when applying one row.
  const context = reviewContext.value
  if (remaining.length) void nextTick(() => {
    if (draft === editDraft.value && context === reviewContext.value && !reviewPending.value) reviewSuggestions.value = remaining
  })
}
function undoModelCorrections () {
  const draft = editDraft.value
  if (!draft?.modelCapabilities || saving.value) return
  const last = reviewUndo.value.pop()
  if (!last) return
  const protocol = last.protocol
  if (protocol?.field === 'videoAdapter' && draft.videoAdapter === protocol.suggested) draft.videoAdapter = protocol.previous
  if (protocol?.field === 'audioAdapter' && draft.audioAdapter === protocol.suggested) draft.audioAdapter = protocol.previous
  for (const { model, previous, applied } of last.rows) {
    const current = draft.modelCapabilities[model]
    if (!current || useSignature(current) !== applied) continue
    for (const key of useKeys) {
      if (previous[key] === undefined) delete current[key]
      else current[key] = previous[key]
    }
  }
  if (draft.activeModel === last.after && languageModels(draft).includes(last.before)) draft.activeModel = last.before
  if (last.rows.length) normalizeDraftLanguageModel()
}

function inferModelUsages (model: string): ModelUsage[] {
  if (/(?:^|[/_.-])(?:embed(?:ding|dings)?|bge(?:-m3|-large|-base|-small)|e5-(?:large|base|small))(?:$|[/_.-])/i.test(model)) return ['embedding']
  const inferred = inferMediaModel(model)
  const media = GENERATION_CAPABILITIES.filter(key => inferred[key])
  return media.length ? media : ['languageModel']
}

function usageSummary (model: string): string {
  return inferModelUsages(model).map(usage => usageLabels.value[usage]).join(' · ')
}

const remoteModels = ref<string[]>([])
// Per-model declarations from the last catalog fetch (reasoning effort
// levels, context window); merged into the draft when models are added so
// requests follow what the gateway declares.
const remoteModelMetadata = ref<Record<string, ProviderModelMetadata>>({})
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
      imageGeneration: hasGenerationCapability(model.id, 'imageGeneration', model.capabilities),
      imageEditing: hasGenerationCapability(model.id, 'imageEditing', model.capabilities)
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

const filteredProviders = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  if (!query) return providers.value

  return providers.value.filter(provider => {
    return provider.name.toLowerCase().includes(query)
      || provider.baseUrl.toLowerCase().includes(query)
      || provider.models.some(model => model.toLowerCase().includes(query))
      || provider.embeddingModels?.some(row => row.id.toLowerCase().includes(query))
  })
})

const videoAccessLabel = computed(() => mediaLabel('视频接入方式', 'Video connection method'))
const audioAccessLabel = computed(() => mediaLabel('音频接入方式', 'Audio connection method'))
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

const videoAdapterLabel = (adapter: VideoGenerationAdapter | undefined) =>
  adapter ? videoAdapterLabels.value[adapter] : mediaLabel('未选择', 'Unset')
const overviewModels = computed(() => {
  const provider = selectedProvider.value
  if (!provider || editing.value) return []
  return modelRows.value.map(({ model, usages, embedding, hasPricing, videoReferenceInput, detailsHint }) => {
    const tags = usages.map(usage => usageLabels.value[usage])
    const chat = usages.includes('languageModel')
    if (provider.modelCapabilities?.[model]?.visionUnderstanding) tags.push(visionUnderstandingLabel.value)
    if (isModelPersistentReasoningEnabled(provider, model)) tags.push(t('settings.provider.persistentReasoning'))
    if (videoReferenceInput) tags.push(videoReferenceInputLabel.value)
    if (usages.includes('videoGeneration')) {
      const adapter = resolveModelVideoAdapter(provider, model)
      tags.push(`${videoAccessLabel.value}：${videoAdapterLabel(adapter)}`)
    }
    if (usages.includes('audioGeneration')) {
      const adapter = resolveModelAudioAdapter(provider, model)
      tags.push(`${audioAccessLabel.value}：${adapter ? audioAdapterLabels.value[adapter] : mediaLabel('未选择', 'Unset')}`)
    }
    const fields: { label: string; value: string }[] = []
    if (hasPricing) {
      const pricing = getPricing(provider, model)
      const facts = provider.modelCalibrations?.[model]
      const sources = {
        catalog: mediaLabel('供应商目录', 'Provider catalog'),
        builtin: mediaLabel('内置参考', 'Built-in estimate'),
        rejection: mediaLabel('接口纠正', 'Observed API limit')
      }
      if (facts?.contextSource && facts.contextWindow === getCtx(provider, model)) {
        fields.push({ label: mediaLabel('上下文来源', 'Context source'), value: sources[facts.contextSource] })
      }
      const manual = manualPrices.value.has(model)
      const hasRates = manual || !!facts?.pricing || !!resolveDefaultModelPricing(model)
      const priceSource = manual ? mediaLabel('手动设置', 'Manual')
        : facts?.pricingSource ? sources[facts.pricingSource]
          : hasRates ? sources.builtin : mediaLabel('未核实', 'Unverified')
      const unknown = mediaLabel('未知', 'Unknown')
      fields.push(
        { label: mediaLabel('价格来源', 'Pricing source'), value: priceSource },
        { label: mediaLabel('上下文窗口', 'Context window'), value: formatContextWindow(getCtx(provider, model)) },
        { label: t('settings.provider.inputPrice'), value: hasRates ? formatPricing(pricing.inputPerMillion) : unknown },
        { label: t('settings.provider.outputPrice'), value: hasRates ? formatPricing(pricing.outputPerMillion) : unknown },
        { label: t('settings.provider.cacheRead'), value: hasRates && (manual || !facts?.pricing || facts.pricing.cacheReadPerMillion !== undefined)
          ? formatPricing(pricing.cacheReadPerMillion) : unknown }
      )
    }
    if (chat) {
      const supported = declaredReasoningLevelsLabel(provider, model)
      fields.push({ label: t('settings.provider.reasoningLevelLabel'), value: formatAllowedEfforts(provider, model) })
      if (supported) fields.push({ label: t('settings.provider.reasoningLevelsSupported'), value: supported })
    }
    if (embedding) {
      fields.push(
        { label: t('settings.provider.embeddingDimensions'), value: embedding.dimensions?.toLocaleString(locale.value) ?? mediaLabel('自动', 'Auto') },
        { label: t('settings.provider.embeddingDistance'), value: embedding.distance ?? 'cosine' }
      )
    }
    return { name: model, isDefault: chat && model === provider.activeModel, tags, fields, detailsHint }
  })
})

const remoteModelOptions = computed(() => {
  if (!editDraft.value) return []
  const ids = new Set(modelNames.value)
  return remoteModels.value.filter(model => !ids.has(model)).map(model => ({
    value: model, label: model, description: usageSummary(model)
  }))
})

watch(remoteModelOptions, options => {
  const available = new Set(options.map(option => option.value))
  selectedRemoteModels.value = selectedRemoteModels.value.filter(model => available.has(model))
})

/** Trigger text for the remote-model picker; says so when every fetched model is already configured. */
const remoteModelsPlaceholder = computed(() => {
  if (remoteModelsLoading.value) return t('settings.provider.remoteModelsLoading')
  if (remoteModels.value.length > 0 && remoteModelOptions.value.length === 0) return t('settings.provider.remoteModelsAllAdded')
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
  if (isPluginProtocol(draft.apiProtocol)) return true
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
const allModelsSelected = computed(() => {
  const models = modelNames.value
  return models.length > 0 && selectedModelNames.value.length === models.length
})

const someModelsSelected = computed(() => selectedModelNames.value.length > 0 && !allModelsSelected.value)

function toggleAllModels (): void {
  const models = modelNames.value
  if (models.length === 0) return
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

const selectedChatModels = computed(() => languageOptions.value.filter(model => selectedModelNames.value.includes(model)))
const batchEffortUniverse = computed(() => {
  const draft = editDraft.value
  if (!draft) return []
  const union = new Set<string>()
  for (const model of selectedChatModels.value) {
    for (const level of modelEffortUniverse(draft, model)) union.add(level)
  }
  return REASONING_CANONICAL_LEVELS.filter(level => union.has(level))
})

function applyBatchAllowedEfforts (): void {
  const draft = editDraft.value
  if (!draft || selectedModelNames.value.length === 0) return
  const picked = batchEffortSelection.value?.length ? batchEffortSelection.value : undefined
  let applied = 0
  for (const model of selectedChatModels.value) {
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
  const removed = selectedModelNames.value.filter(model => modelNames.value.includes(model))
  for (const model of removed) removeModel(model)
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
  if (!draft || !modelNames.value[index]) return
  renamingModelIndex.value = index
  renamingModelName.value = modelNames.value[index]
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
  const oldName = modelNames.value[index]
  const newName = renamingModelName.value.trim()
  if (draft && oldName && newName && newName !== oldName && !modelNames.value.includes(newName)) {
    const modelIndex = draft.models.indexOf(oldName)
    if (modelIndex >= 0) draft.models[modelIndex] = newName
    if (draft.modelOrder) draft.modelOrder = draft.modelOrder.map(id => id === oldName ? newName : id)
    const embedding = draft.embeddingModels?.find(row => row.id === oldName)
    if (embedding) {
      embedding.id = newName
      delete embeddingTestState.value[oldName]
    }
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
    if (expandedModels.value.delete(oldName)) expandedModels.value.add(newName)
    const selectionIndex = selectedModelNames.value.indexOf(oldName)
    if (selectionIndex >= 0) selectedModelNames.value.splice(selectionIndex, 1, newName)
    normalizeDraftLanguageModel()
  } else if (newName && newName !== oldName) {
    statusMsg.value = t('settings.provider.modelExists')
  }
  renamingModelIndex.value = -1
  renamingModelName.value = ''
}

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
const editApiProtocol = computed<ChatApiProtocol>({
  get: () => editDraft.value?.apiProtocol ?? '',
  set: (value) => {
    if (editDraft.value) {
      editDraft.value.apiProtocol = value
    }
  }
})

const PLUGIN_PROTOCOL_PATTERN = /^plugin:[a-z][a-z0-9-]{1,40}$/

function isPluginProtocol (protocol: string | undefined): protocol is PluginApiProtocol {
  return typeof protocol === 'string' && PLUGIN_PROTOCOL_PATTERN.test(protocol)
}

function pluginIdFromProtocol (protocol: string): string {
  return protocol.startsWith('plugin:') ? protocol.slice('plugin:'.length) : ''
}

const providerPlugins = ref<PluginSummary[]>([])
const providerPluginsState = ref<'loading' | 'ready' | 'error'>('loading')
let pluginsChangedCleanup: (() => void) | null = null
let pluginsRevision = 0

const chatProviderPlugins = computed(() => providerPlugins.value.filter(plugin =>
  Boolean(plugin) && plugin.kind === 'provider' && Array.isArray(plugin.capabilities) && plugin.capabilities.includes('provider.chat')))

function findProviderPlugin (id: string): PluginSummary | undefined {
  return chatProviderPlugins.value.find(plugin => plugin.id === id)
}

async function loadProviderPlugins (): Promise<void> {
  const api = window.electronAPI?.plugins
  if (!api?.list) {
    providerPluginsState.value = 'ready'
    return
  }
  const revision = ++pluginsRevision
  providerPluginsState.value = 'loading'
  try {
    const result = await api.list()
    if (revision !== pluginsRevision) return
    providerPlugins.value = Array.isArray(result?.plugins) ? result.plugins : []
    providerPluginsState.value = 'ready'
  } catch {
    if (revision === pluginsRevision) providerPluginsState.value = 'error'
  }
}

const protocolPluginOptions = computed(() => chatProviderPlugins.value.map(plugin => ({
  value: `plugin:${plugin.id}` as PluginApiProtocol,
  label: plugin.enabled === false
    ? `${t('settings.provider.apiProtocolPluginOption', { name: plugin.name })} · ${t('settings.plugins.disabled')}`
    : t('settings.provider.apiProtocolPluginOption', { name: plugin.name })
})))

// A saved provider can reference a plugin that was deleted or is not installed;
// keep an option for it so the select never renders blank.
const selectedMissingPluginProtocol = computed<PluginApiProtocol | ''>(() => {
  const protocol = editDraft.value?.apiProtocol
  if (!isPluginProtocol(protocol)) return ''
  return findProviderPlugin(pluginIdFromProtocol(protocol)) ? '' : protocol
})

const protocolHintText = computed(() => {
  const protocol = editDraft.value?.apiProtocol
  if (!chatProviderPlugins.value.length && providerPluginsState.value === 'loading') {
    return t('settings.provider.apiProtocolPluginsLoading')
  }
  if (isPluginProtocol(protocol)) return t('settings.provider.apiProtocolPluginHint')
  if (!protocol && !chatProviderPlugins.value.length) return t('settings.provider.apiProtocolPluginDisabled')
  return t('settings.provider.apiProtocolHint')
})

watch(editing, (active) => {
  if (active) void loadProviderPlugins()
})

function protocolDisplayName (protocol: string): string {
  if (isPluginProtocol(protocol)) {
    const plugin = findProviderPlugin(pluginIdFromProtocol(protocol))
    return plugin
      ? t('settings.provider.apiProtocolPluginLabel', { name: plugin.name })
      : protocol
  }
  if (protocol === 'anthropic') return t('settings.provider.apiProtocolAnthropic')
  if (protocol === 'openai-responses') return t('settings.provider.apiProtocolOpenAIResponses')
  return t('settings.provider.apiProtocolOpenAIChat')
}

function providerProtocolLabel (provider: AIProvider): string {
  if (provider.apiProtocol) return protocolDisplayName(provider.apiProtocol)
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
let settingsRevision = 0

onMounted(async () => {
  window.addEventListener('focus', onWindowFocus)
  providersChangedCleanup = window.electronAPI?.onProvidersChanged?.(() => {
    clearReview()
    if (!editing.value) void loadSettings()
  }) || null
  pluginsChangedCleanup = window.electronAPI?.plugins?.onChanged?.(() => {
    void loadProviderPlugins()
  }) || null
  void loadProviderPlugins()
  await loadSettings()
  const target = props.reviewProviderId
  if (target && !editing.value && !selectedTemplateId.value && providers.value.some(item => item.id === target)) {
    selectProvider(target)
    reviewOpen.value = true
  }
})

onBeforeUnmount(() => {
  settingsRevision++
  pluginsRevision++
  window.removeEventListener('focus', onWindowFocus)
  providersChangedCleanup?.()
  pluginsChangedCleanup?.()
  if (remoteModelsTimer !== undefined) window.clearTimeout(remoteModelsTimer)
  remoteModelsRequestId += 1
})

watch(
  () => [editDraft.value?.baseUrl.trim() ?? '', editDraft.value?.apiKey.trim() ?? '', editDraft.value?.apiProtocol ?? '', editDraft.value?.catalogAccessKeyId?.trim() ?? '', editDraft.value?.catalogSecretAccessKey?.trim() ?? ''],
  ([baseUrl, apiKey, apiProtocol, catalogAccessKeyId, catalogSecretAccessKey]) => {
    if (remoteModelsTimer !== undefined) window.clearTimeout(remoteModelsTimer)
    remoteModelsRequestId += 1
    remoteModels.value = []
    remoteModelMetadata.value = {}
    selectedRemoteModels.value = []
    remoteModelsError.value = ''
    remoteModelsLoading.value = false
    const canUseArkCatalogAuth = isArkAgentPlanUrl(baseUrl) && Boolean(catalogAccessKeyId && catalogSecretAccessKey)
    if (!editing.value || !baseUrl || (!apiKey && !canUseArkCatalogAuth && !isPluginProtocol(apiProtocol))) return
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
  const model = candidates.find(item => item === draft.activeModel) || candidates[0] || remoteModelOptions.value.find(item => inferModelUsages(item.value).includes('languageModel'))?.value || ''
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
  if (isPluginProtocol(protocol)) {
    const plugin = findProviderPlugin(pluginIdFromProtocol(protocol))
    return plugin ? plugin.name : protocol
  }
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
    modelPricing[model] = clonePricing(pricingMap[model] || provider.modelCalibrations?.[model]?.pricing || provider.modelPricing?.[model] || getDefaultPricing(model))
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

  const revision = ++settingsRevision
  try {
    const [providersConfig, costSettings] = await Promise.all([
      window.electronAPI.getProviders(),
      window.electronAPI.getCostSettings()
    ])
    if (revision !== settingsRevision) return

    const pricingMap = buildPricingMap(costSettings)
    manualPrices.value = new Set(Object.keys(pricingMap))
    providers.value = providersConfig.providers.map(provider => hydrateProvider(provider, pricingMap))
    enabledProviderIds.value = [...providersConfig.enabledProviderIds]
    const languageDefaults = providers.value.filter(provider => isEnabled(provider.id) && languageModels(provider).length)
    defaultProviderId.value = languageDefaults.some(provider => provider.id === providersConfig.activeProviderId)
      ? providersConfig.activeProviderId
      : languageDefaults[0]?.id ?? ''
    budgetLimit.value = costSettings.budgetLimit != null ? String(costSettings.budgetLimit) : ''

    if (providers.value.length > 0) {
      if (!selectedTemplateId.value && !editing.value && !providers.value.some(provider => provider.id === selectedProviderId.value)) {
        selectedProviderId.value = providers.value[0].id
      }
    } else if (!editing.value) {
      selectedProviderId.value = ''
    }
  } catch (err) {
    if (revision === settingsRevision) statusMsg.value = t('settings.provider.loadFailed', { message: (err as Error).message })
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
  editBudgetLimit.value = budgetLimit.value
  editing.value = true
  cancelRenameModel()
  resetRemoteModels()
}

function startEdit () {
  const provider = selectedProvider.value
  if (!provider) return
  cancelRenameModel()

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
    modelCalibrations: provider.modelCalibrations && { ...provider.modelCalibrations },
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
  resetRemoteModels()
}

const newModelName = ref('')
const newModelUsage = ref<ModelUsage | ''>('')
const newModelInput = ref<HTMLInputElement | null>(null)

// Compare only at navigation time. Catalog lookups and automatic protocol
// detection shouldn't prompt someone who was just looking around.
function draftSnapshot (): string {
  if (!editDraft.value) return ''
  const draft = { ...editDraft.value, detectedApiProtocol: undefined }
  return JSON.stringify([draft, String(editBudgetLimit.value).trim()])
}

let initialDraft = ''
watch(editing, active => { initialDraft = active ? draftSnapshot() : '' }, { flush: 'sync' })

function canLeave (): boolean {
  if (!editing.value) return true
  const renaming = renamingModelIndex.value >= 0 && renamingModelName.value.trim() !== modelNames.value[renamingModelIndex.value]
  const modified = renaming || Boolean(newModelName.value.trim()) || draftSnapshot() !== initialDraft
  return !modified || window.confirm(t('settings.agentWorkspace.discardChanges'))
}

defineExpose({ canLeave })

watch(() => props.useTemplate, (id) => {
  if (!id) return
  const template = getProviderTemplate(id)
  if (template && canLeave()) {
    if (editing.value) cancelEdit()
    useTemplate(template)
  }
  emit('templateConsumed')
}, { immediate: true })

function appendModel (draft: AIProvider, model: string, usages: ModelUsage[]) {
  draft.models.push(model)
  const contextWindows = draft.modelContextWindows ??= {}
  const pricing = draft.modelPricing ??= {}
  const capabilities = draft.modelCapabilities ??= {}
  const metadata = remoteModelMetadata.value[model]
  const defaultEffort = metadata?.defaultReasoningEffort
  contextWindows[model] = metadata?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  if (metadata?.maxOutputTokens && usages.includes('languageModel') && !Object.hasOwn(Object.prototype, model) && model !== 'prototype') {
    const facts = draft.modelCalibrations ??= {}
    facts[model] = { ...facts[model], maxOutputTokens: metadata.maxOutputTokens }
  }
  pricing[model] = getDefaultPricing(model)
  // Store explicit overrides too: a video-looking endpoint can be chat-only.
  capabilities[model] = {
    ...Object.fromEntries(GENERATION_CAPABILITIES.map(key => [key, usages.includes(key)])),
    ...(metadata?.supportedReasoningEfforts?.length ? { reasoningEfforts: [...metadata.supportedReasoningEfforts] } : {}),
    ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {})
  }
  if (defaultEffort && metadata?.supportedReasoningEfforts.includes(defaultEffort)) {
    capabilities[model].reasoningEffort = defaultEffort as NonNullable<AIProvider['modelCapabilities']>[string]['reasoningEffort']
  }
}

function addModelByName (model: string, usage?: ModelUsage): boolean {
  const draft = editDraft.value
  if (!draft || !model || draft.models.includes(model) || draft.embeddingModels?.some(row => row.id === model)) return false
  const usages = usage ? [usage] : inferModelUsages(model)
  if (usages.includes('embedding')) {
    const embeddings = draft.embeddingModels ??= []
    embeddings.push({ id: model })
  } else {
    appendModel(draft, model, usages)
  }
  return true
}

function addManualModel (): boolean {
  const model = newModelName.value.trim()
  if (!model) return false
  if (!addModelByName(model, newModelUsage.value || undefined)) {
    statusMsg.value = t('settings.provider.modelExists')
    return false
  }
  normalizeDraftLanguageModel()
  statusMsg.value = ''
  newModelName.value = ''
  newModelUsage.value = ''
  void nextTick(() => newModelInput.value?.focus())
  return true
}

function addSelectedRemoteModels () {
  let added = 0
  for (const model of selectedRemoteModels.value) {
    if (addModelByName(model)) added++
  }
  normalizeDraftLanguageModel()
  selectedRemoteModels.value = []
  statusMsg.value = added > 0 ? t('settings.provider.remoteModelsAdded', { count: added }) : ''
}

function resetRemoteModels () {
  newModelName.value = ''
  newModelUsage.value = ''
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

function removeEndpoint (draft: AIProvider, model: string) {
  draft.models = draft.models.filter(item => item !== model)
  if (draft.modelContextWindows) delete draft.modelContextWindows[model]
  if (draft.modelPricing) delete draft.modelPricing[model]
  if (draft.modelCapabilities) delete draft.modelCapabilities[model]
}

function removeModel (model: string) {
  const draft = editDraft.value
  if (!draft) return
  removeEndpoint(draft, model)
  if (draft.modelOrder) draft.modelOrder = draft.modelOrder.filter(id => id !== model)
  draft.embeddingModels = draft.embeddingModels?.filter(row => row.id !== model)
  delete embeddingTestState.value[model]
  expandedModels.value.delete(model)
  selectedModelNames.value = selectedModelNames.value.filter(name => name !== model)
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
  videoAdapter?: VideoGenerationAdapter
  audioAdapter?: AudioGenerationAdapter
  languageModel?: boolean
  visionUnderstanding?: boolean
  reasoningEfforts?: string[]
  defaultReasoningEffort?: string
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  allowedReasoningEfforts?: string[]
  persistentReasoning?: boolean
} {
  const caps = provider.modelCapabilities?.[model]
  return {
    imageGeneration: hasGenerationCapability(model, 'imageGeneration', provider.modelCapabilities?.[model]),
    imageEditing: hasGenerationCapability(model, 'imageEditing', provider.modelCapabilities?.[model]),
    ...(typeof provider.modelCapabilities?.[model]?.languageModel === 'boolean' ? { languageModel: provider.modelCapabilities[model].languageModel } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.visionUnderstanding === 'boolean' ? { visionUnderstanding: provider.modelCapabilities[model].visionUnderstanding } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.videoGeneration === 'boolean' ? { videoGeneration: provider.modelCapabilities[model].videoGeneration } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.videoReferenceInput === 'boolean' ? { videoReferenceInput: provider.modelCapabilities[model].videoReferenceInput } : {}),
    ...(typeof provider.modelCapabilities?.[model]?.audioGeneration === 'boolean' ? { audioGeneration: provider.modelCapabilities[model].audioGeneration } : {}),
    ...(caps?.videoAdapter ? { videoAdapter: caps.videoAdapter } : {}),
    ...(caps?.audioAdapter ? { audioAdapter: caps.audioAdapter } : {}),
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

function setModelMediaAdapter (model: string, kind: 'video' | 'audio', value: string) {
  const draft = editDraft.value
  if (!draft?.models.includes(model) || saving.value) return
  const capabilities = draft.modelCapabilities ??= {}
  const caps = getModelCapabilities(draft, model)
  if (kind === 'video' && hasGenerationCapability(model, 'videoGeneration', caps)) {
    const adapter = resolveVideoGenerationAdapter(value)
    if (adapter) caps.videoAdapter = adapter
    else delete caps.videoAdapter
  } else if (kind === 'audio' && hasGenerationCapability(model, 'audioGeneration', caps)) {
    const adapter = normalizeAudioGenerationAdapter(value)
    if (adapter) caps.audioAdapter = adapter
    else delete caps.audioAdapter
  } else return
  capabilities[model] = caps
}

function setModelCapability (model: string, field: Exclude<keyof GenerationCapabilities, 'videoAdapter' | 'audioAdapter'> | 'embedding', value: boolean) {
  const draft = editDraft.value
  if (!draft) return
  const row = modelRows.value.find(item => item.model === model)
  if (!row || (!value && row.usages.length === 1 && row.usages[0] === field)) return
  if (field === 'embedding') {
    if (value && !row.embedding) {
      const embeddings = draft.embeddingModels ??= []
      embeddings.push({ id: model })
    } else if (!value && draft.models.includes(model)) {
      draft.embeddingModels = draft.embeddingModels?.filter(item => item.id !== model)
      delete embeddingTestState.value[model]
    }
    return
  }

  if (!draft.models.includes(model)) {
    if (!value || field === 'visionUnderstanding' || field === 'videoReferenceInput') return
    appendModel(draft, model, [field])
    // A previously embedding-only row may already have a custom position.
    if (draft.modelOrder) {
      const endpoints = new Set(draft.models)
      draft.models = catalogModelNames(draft).filter(id => endpoints.has(id))
    }
  } else {
    const next = { ...getModelCapabilities(draft, model), [field]: value }
    if (field !== 'videoGeneration' && row.usages.includes('videoGeneration')) next.videoGeneration = true
    if (field === 'videoGeneration' && !value) delete next.videoReferenceInput
    if (field !== 'visionUnderstanding' && field !== 'videoReferenceInput') {
      if (field !== 'languageModel') next.languageModel = row.usages.includes('languageModel')
      if (!next.languageModel && !isGenerationModel(model, next)) {
        if (row.embedding) removeEndpoint(draft, model)
        normalizeDraftLanguageModel()
        return
      }
    }
    const capabilities = draft.modelCapabilities ??= {}
    capabilities[model] = next
  }
  normalizeDraftLanguageModel()
}

function normalizeDraftLanguageModel () {
  const draft = editDraft.value
  if (!draft) return
  const models = languageModels(draft)
  if (!models.includes(draft.activeModel)) draft.activeModel = models[0] ?? ''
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
      if (provider.modelCalibrations?.[model]?.pricing && !manualPrices.value.has(model)) continue
      pricingByModel.set(model, getPricing(provider, model))
    }
  }

  return {
    modelPricing: Array.from(pricingByModel.entries())
      .map(([model, pricing]) => ({ model, ...clonePricing(pricing) }))
      .filter(entry => manualPrices.value.has(entry.model) || !isDefaultPricing(entry.model, entry))
      .sort((left, right) => left.model.localeCompare(right.model)),
    budgetLimit: parseBudgetLimit()
  }
}

async function saveAll (successMessage = t('settings.provider.saved'), includeCosts = true): Promise<boolean> {
  if (!window.electronAPI?.saveProviders || (includeCosts && !window.electronAPI.saveCostSettings) || saving.value) return false

  // A reload started before this switch may still be waiting for pricing.
  settingsRevision++
  saving.value = true
  statusMsg.value = ''

  try {
    const providerPayload = providers.value.map(({ modelPricing, ...provider }) => ({
      ...provider,
      models: [...provider.models],
      modelContextWindows: { ...(provider.modelContextWindows || {}) },
      embeddingModels: provider.embeddingModels ? [...provider.embeddingModels] : undefined
    }))

    const result = await window.electronAPI.saveProviders(JSON.parse(JSON.stringify({
      providers: providerPayload,
      activeProviderId: defaultProviderId.value,
      enabledProviderIds: enabledProviderIds.value
    } satisfies AIProvidersConfig)))
    if (result?.success === false) throw new Error(t('settings.provider.title'))
    if (includeCosts) {
      const costResult = await window.electronAPI.saveCostSettings(buildPersistedCostSettings())
      if (costResult?.success === false) throw new Error(t('settings.provider.modelsAndPricing'))
    }
    statusMsg.value = successMessage
    window.setTimeout(() => {
      if (statusMsg.value === successMessage) statusMsg.value = ''
    }, FEEDBACK_DISPLAY_DURATION_MS)
    return true
  } catch (err) {
    // Preserve any edit draft and restore the list to its persisted state.
    await loadSettings()
    statusMsg.value = t('common.saveFailed', { message: (err as Error).message })
    return false
  } finally {
    saving.value = false
  }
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
  if (!editDraft.value || saving.value) return

  if (newModelName.value.trim() && !addManualModel()) return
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
    // Ark can infer its protocol from the URL. Other video endpoints need
    // a concrete adapter before the canvas can offer them.
    videoAdapter: hasVideoModels.value && !videoAdapter.value ? 'openai-compatible' : nextProvider.videoAdapter,
    models: [...nextProvider.models],
    modelContextWindows: { ...(nextProvider.modelContextWindows || {}) },
    modelCapabilities: Object.fromEntries(nextProvider.models.map(model => [model, getModelCapabilities(nextProvider, model)])),
    modelPricing: Object.fromEntries(nextProvider.models.map(model => [model, getPricing(nextProvider, model)])),
    embeddingModels: nextProvider.embeddingModels ? nextProvider.embeddingModels.map(row => ({ ...row })) : undefined
  }

  const index = providers.value.findIndex(provider => provider.id === normalizedProvider.id)
  const before = providers.value[index]
  if (index >= 0) providers.value[index] = normalizedProvider
  else providers.value.push(normalizedProvider)

  for (const model of normalizedProvider.models) {
    const next = getPricing(normalizedProvider, model)
    const previous = before?.models.includes(model) ? getPricing(before, model) : getDefaultPricing(model)
    if (JSON.stringify(previous) === JSON.stringify(next)) continue
    manualPrices.value.add(model)
    syncPricingAcrossProviders(model, next)
  }

  // Only a new provider starts enabled. Editing a disabled provider must
  // not undo a deliberate change made with the list switch.
  if (index < 0) enabledProviderIds.value = getOrderedEnabledIds([...enabledProviderIds.value, normalizedProvider.id])
  if (!defaultProviderId.value || (isDefault(normalizedProvider.id) && !languageModels(normalizedProvider).length)) {
    defaultProviderId.value = providers.value.find(item => isEnabled(item.id) && languageModels(item).length)?.id ?? ''
  }

  budgetLimit.value = editBudgetLimit.value
  if (!await saveAll()) return
  // Catalog credentials belong to secure storage, not subsequent switch updates.
  delete normalizedProvider.catalogAccessKeyId
  delete normalizedProvider.catalogSecretAccessKey
  selectedProviderId.value = normalizedProvider.id
  editDraft.value = null
  editing.value = false
  awaitingKeyFromWeb.value = false
  clipboardKeyCandidate.value = ''
  resetRemoteModels()
}

async function saveOrder (change: (config: AIProvidersConfig) => boolean) {
  if (saving.value || !window.electronAPI?.saveProviders) return
  saving.value = true
  statusMsg.value = ''
  const revision = ++settingsRevision
  try {
    await updateCatalog(change, t('settings.provider.title'))
    // The change broadcast normally reloads the panel while the save is in flight.
    if (settingsRevision === revision) await loadSettings()
  } catch (err) {
    statusMsg.value = t('common.saveFailed', { message: (err as Error).message })
  } finally {
    saving.value = false
  }
}

const providerDrag = useCatalogDrag(move => {
  const visible = filteredProviders.value.map(row => row.id)
  void saveOrder(config => moveProviders(config, visible, move))
})
const modelDrag = useCatalogDrag(move => {
  const provider = currentProvider.value
  if (!provider || saving.value) return
  const visible = modelNames.value
  if (editing.value) {
    moveModels(provider, visible, move)
    return
  }
  void saveOrder(config => {
    const saved = config.providers.find(row => row.id === provider.id)
    return !!saved && moveModels(saved, visible, move)
  })
})
watch([selectedProviderId, editing], modelDrag.reset)

const pendingDelete = ref<CatalogTarget | null>(null)
async function deleteProvider (target: CatalogTarget) {
  if (!pendingDelete.value) return
  pendingDelete.value = null
  if (saving.value || editing.value) return
  const config = { providers: providers.value, activeProviderId: defaultProviderId.value, enabledProviderIds: enabledProviderIds.value }
  if (!deleteCatalogEntry(config, target)) {
    statusMsg.value = t('settings.provider.catalogChanged')
    return
  }
  providers.value = config.providers
  defaultProviderId.value = config.activeProviderId
  enabledProviderIds.value = config.enabledProviderIds
  if (selectedProviderId.value === target.providerId) selectedProviderId.value = providers.value[0]?.id || ''
  await saveAll(t('settings.provider.deleted'))
}

async function toggleEnabled (id: string) {
  const provider = providers.value.find(item => item.id === id)
  if (!provider || saving.value || !window.electronAPI?.saveProviders) return
  if (isEnabled(id)) {
    const nextChatProvider = providers.value.find(item => item.id !== id && isEnabled(item.id) && languageModels(item).length)
    if (enabledProviderIds.value.length <= 1 || (languageModels(provider).length > 0 && !nextChatProvider)) {
      statusMsg.value = t('settings.provider.keepOneEnabled')
      return
    }
    enabledProviderIds.value = enabledProviderIds.value.filter(providerId => providerId !== id)
    if (defaultProviderId.value === id) {
      defaultProviderId.value = nextChatProvider?.id ?? ''
    }
  } else {
    enabledProviderIds.value = getOrderedEnabledIds([...enabledProviderIds.value, id])
    if (!defaultProviderId.value && languageModels(provider).length > 0) {
      defaultProviderId.value = id
    }
  }

  await saveAll(t('settings.provider.enabledUpdated'), false)
}

async function setDefault (id: string) {
  const provider = providers.value.find(item => item.id === id)
  if (!provider || !languageModels(provider).length) return
  defaultProviderId.value = id
  if (!enabledProviderIds.value.includes(id)) {
    enabledProviderIds.value = getOrderedEnabledIds([id, ...enabledProviderIds.value])
  }
  await saveAll(t('settings.provider.defaultUpdated'), false)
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
    <CatalogDeleteDialog v-if="pendingDelete" :target="pendingDelete" @cancel="pendingDelete = null" @confirm="deleteProvider" />
    <div class="pp-list">
      <div class="pp-list-top">
        <UiInput as-child><input v-model="searchQuery" type="text" class="pp-search" :placeholder="$t('settings.provider.searchPlaceholder')" /></UiInput>
      </div>

      <div class="pp-providers">
        <div class="pp-group-label">{{ $t('settings.provider.sections.mine') }}</div>
        <div
          v-for="provider in filteredProviders"
          :key="provider.id"
          v-bind="providerDrag.row(provider.id, !saving && filteredProviders.length > 1)"
          :class="['pp-provider-row', { active: selectedProviderId === provider.id && !selectedTemplateId }]"
        >
          <UiButton variant="ghost" size="row" class="pp-provider-pick" type="button"
            :aria-current="selectedProviderId === provider.id && !selectedTemplateId"
            :aria-disabled="editing"
            :title="provider.name"
            @click="selectProvider(provider.id)"
          >
            <span v-if="filteredProviders.length > 1" class="catalog-grip" :title="t('settings.provider.dragToSort')"><GripVertical class="size-3.5" aria-hidden="true" /></span>
            <span class="pp-item-name">{{ provider.name || $t('settings.provider.unnamed') }}</span>
            <span v-if="isDefault(provider.id)" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
            <span v-else-if="provider.templateId" class="pp-template-badge" :title="$t('settings.provider.templates.badgeHint')">{{ $t('settings.provider.templates.badge') }}</span>
          </UiButton>
          <UiSwitch
            :model-value="isEnabled(provider.id)"
            :aria-label="`${$t('settings.provider.toggleEnabled')} · ${provider.name || $t('settings.provider.unnamed')}`"
            :title="isEnabled(provider.id) ? mediaLabel('停用供应商', 'Disable provider') : mediaLabel('启用供应商', 'Enable provider')"
            :disabled="saving"
            @update:model-value="toggleEnabled(provider.id)"
          />
        </div>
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
              <UiButton variant="destructive" size="sm" class="pp-btn-danger" type="button" :disabled="saving" @click="pendingDelete = { providerId: selectedProvider.id, providerName: selectedProvider.name }">{{ $t('common.delete') }}</UiButton>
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
          <section v-if="modelReview && currentProvider?.models.length" class="pp-review">
            <div class="pp-review-line">
              <UiButton type="button" size="row" variant="ghost" class="pp-review-open" :aria-expanded="reviewOpen" @click="reviewOpen = !reviewOpen">
                <UiIcon :name="reviewIssueCount ? 'alert' : 'sparkles'" />
                {{ mediaLabel('生成模型检查', 'Generation model check') }}
                <span v-if="reviewIssueCount">{{ mediaLabel(reviewIssueCount + ' 项待核对', reviewIssueCount + ' to review') }}</span>
                <UiIcon name="chevron-right" :class="{ 'rotate-90': reviewOpen }" />
              </UiButton>
              <UiButton v-if="reviewFixCount" type="button" size="xs" variant="secondary"
                :disabled="saving || reviewPending" @click="applyModelCorrections(reviewChanges, modelReview.protocol)">
                {{ mediaLabel('一键修正 ' + reviewFixCount + ' 项到草稿', 'Fix ' + reviewFixCount + ' in draft') }}
              </UiButton>
              <UiButton v-if="reviewUndo.length" type="button" size="xs" variant="ghost" :disabled="saving" @click="undoModelCorrections">
                <UiIcon name="undo" />{{ mediaLabel('撤销修正', 'Undo fix') }}
              </UiButton>
            </div>
            <div v-if="reviewOpen" class="pp-review-body">
              <p>{{ mediaLabel('有一个能对话的模型后，就可以在聊天里说“帮我校准所有已启用模型的上下文、价格和推理档位”。', 'Once chat works, try asking “Check and fix context limits, prices and reasoning levels for all enabled providers.”') }}</p>
              <p v-if="reviewUndo.length" role="status">{{ mediaLabel('修正已写入草稿，保存后生效。', 'Draft updated. Save to apply.') }}</p>
              <p v-else-if="!reviewIssueCount">{{ mediaLabel('本地检查未发现明确冲突。未调用生成接口。', 'No obvious conflicts found locally. No generation API was called.') }}</p>
              <p v-if="modelReview.videoIssue && modelReview.protocol?.field !== 'videoAdapter'">{{ videoAdapter
                ? mediaLabel('视频接口与地址未匹配。请核对视频协议和 API 地址，保存后再生成。', 'Check the video API protocol and URL, then save before generating.')
                : mediaLabel('视频协议尚未选择。保存时默认使用 OpenAI 兼容视频，也可以在“媒体模型接入”中更改。', 'Saving will use OpenAI-compatible video. You can change this under Media model connections.') }}</p>
              <p v-if="modelReview.audioIssue && modelReview.protocol?.field !== 'audioAdapter'">{{ mediaLabel('配音接口与地址未匹配。请核对音频协议和 API 地址，保存后再生成。', 'Check the speech API protocol and URL, then save before generating.') }}</p>
              <div v-if="reviewFixCount" class="pp-review-list">
                <div v-if="modelReview.protocol" class="pp-review-line">
                  <div>
                    <strong>{{ mediaLabel('按官方地址与模型匹配协议', 'Protocol matched by official URL and model') }}</strong>
                    <p v-if="modelReview.protocol.field === 'videoAdapter'">Seedance · {{ videoAdapter && videoAdapterLabels[videoAdapter] }} → {{ videoAdapterLabels.ark }}</p>
                    <p v-else>Seed TTS · {{ audioAdapter ? audioAdapterLabels[audioAdapter] : mediaLabel('未选择', 'Unset') }} → {{ audioAdapterLabels['ark-agent-plan'] }}</p>
                  </div>
                  <UiButton type="button" size="xs" variant="ghost" :disabled="saving || reviewPending" @click="applyModelCorrections([], modelReview.protocol)">{{ mediaLabel('写入草稿', 'Use in draft') }}</UiButton>
                </div>
                <div v-for="item in reviewChanges" :key="item.model" class="pp-review-line">
                  <div>
                    <strong>{{ item.model }}</strong>
                    <p>{{ reviewSuggestions.includes(item) ? mediaLabel('AI 建议', 'AI suggestion') : mediaLabel('按名称识别', 'Name match') }}
                      · {{ reviewUsage(item.uses) }} → {{ reviewUsage(item.suggested) }}</p>
                  </div>
                  <UiButton type="button" size="xs" variant="ghost" :disabled="saving || reviewPending" @click="applyModelCorrections([item])">{{ mediaLabel('写入草稿', 'Use in draft') }}</UiButton>
                </div>
              </div>
              <template v-if="reviewCandidates.length">
                <div v-if="reviewer" class="pp-review-line">
                  <UiNativeSelect as-child><select class="pp-review-select" :value="reviewer.value" :aria-label="mediaLabel('用于检查的语言模型', 'Review language model')"
                    @change="reviewerId = ($event.target as HTMLSelectElement).value">
                    <option v-for="item in reviewers" :key="item.value" :value="item.value">{{ item.label }}</option>
                  </select></UiNativeSelect>
                  <UiButton type="button" size="xs" variant="secondary" class="pp-classify" :disabled="saving || reviewPending" @click="classifyModels">
                    <UiIcon name="sparkles" />{{ reviewPending ? mediaLabel('分析中…', 'Checking…') : mediaLabel('AI 复核 ' + reviewCandidates.length + ' 项', 'Review ' + reviewCandidates.length + ' with AI') }}
                  </UiButton>
                </div>
                <p v-if="reviewer">{{ mediaLabel('只发送待核对的模型名和用途，可能收费。编辑时可勾选模型缩小范围，每次最多 40 项。', 'Only model names and uses are sent. Fees may apply. Select models in edit mode to narrow the list. Up to 40 per request.') }}</p>
                <p v-else>{{ mediaLabel('请先启用语言模型并保存 API 密钥，再让 AI 复核用途。', 'Enable a language model and save its API key to review uses with AI.') }}</p>
              </template>
              <p v-if="reviewMessage" role="status">{{ reviewMessage }}</p>
            </div>
          </section>
          <section v-if="editing && editDraft" class="pp-connection-card" :aria-label="mediaLabel('供应商连接配置', 'Provider connection settings')">
            <div class="pp-connection-grid">
              <div class="pp-field">
                <label>{{ $t('settings.provider.name') }}</label>
                <UiInput as-child><input v-model="editDraft.name" type="text" :placeholder="$t('settings.provider.namePlaceholder')" /></UiInput>
              </div>

              <div class="pp-field">
                <label for="pp-chat-protocol">{{ $t('settings.provider.apiProtocolConnection') }}</label>
                <UiNativeSelect as-child><select id="pp-chat-protocol" v-model="editApiProtocol" class="pp-select">
                  <option value="">{{ $t('settings.provider.apiProtocolAuto') }}</option>
                  <option value="openai-chat">OpenAI Chat Completions</option>
                  <option value="openai-responses">OpenAI Responses</option>
                  <option value="anthropic">{{ $t('settings.provider.apiProtocolAnthropic') }}</option>
                  <optgroup v-if="protocolPluginOptions.length" :label="$t('settings.provider.apiProtocolPlugin')">
                    <option v-for="option in protocolPluginOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
                  </optgroup>
                  <option v-if="selectedMissingPluginProtocol" :value="selectedMissingPluginProtocol">{{ providerPluginsState === 'ready' ? $t('settings.provider.apiProtocolPluginMissing', { id: selectedMissingPluginProtocol }) : selectedMissingPluginProtocol }}</option>
                </select></UiNativeSelect>
                <span v-if="providerPluginsState === 'error'" class="pp-hint" role="status">
                  {{ $t('settings.provider.apiProtocolPluginsLoadFailed') }}
                  <UiButton variant="ghost" size="sm" type="button" class="pp-link" @click="loadProviderPlugins">{{ $t('common.retry') }}</UiButton>
                </span>
                <span v-else class="pp-hint">{{ protocolHintText }}</span>
                <span v-if="selectedMissingPluginProtocol && providerPluginsState === 'ready'" class="pp-hint">{{ $t('settings.provider.apiProtocolPluginUnavailable') }}</span>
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
                <dt>{{ $t('settings.provider.apiProtocolConnection') }}</dt>
                <dd class="pp-view-value">{{ providerProtocolLabel(selectedProvider) }}</dd>
              </div>
              <div v-if="hasVideoModels || selectedProvider.videoAdapter" class="pp-view-field">
                <dt>{{ videoAccessLabel }}</dt>
                <dd class="pp-view-value">{{ videoAdapter ? videoAdapterLabels[videoAdapter] : mediaLabel('保存后使用 OpenAI 兼容视频', 'Save to use OpenAI-compatible video') }}</dd>
              </div>
              <div v-if="hasAudioModels || selectedProvider.audioAdapter" class="pp-view-field">
                <dt>{{ audioAccessLabel }}</dt>
                <dd class="pp-view-value">{{ audioAdapter ? audioAdapterLabels[audioAdapter] : '—' }}</dd>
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

          <section class="pp-editor pp-model-management-card" :aria-label="$t('settings.provider.models')">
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
                <div class="pp-manual-add">
                  <UiInput as-child><input
                    ref="newModelInput"
                    v-model="newModelName"
                    type="text"
                    :placeholder="mediaLabel('输入模型 ID 或接入点 ID', 'Enter a model or endpoint ID')"
                    :aria-label="$t('settings.provider.modelColumnLabel')"
                    @keydown.enter.prevent="addManualModel"
                  ></UiInput>
                  <UiNativeSelect as-child><select v-model="newModelUsage" class="pp-select" :aria-label="mediaLabel('模型用途', 'Model usage')">
                    <option value="">{{ mediaLabel('自动识别', 'Auto-detect') }}{{ newModelName.trim() ? ' · ' + usageSummary(newModelName.trim()) : '' }}</option>
                    <option v-for="usage in modelUsages" :key="usage" :value="usage">{{ usageLabels[usage] }}</option>
                  </select></UiNativeSelect>
                  <UiButton variant="secondary" size="sm" type="button" :disabled="!newModelName.trim()" @click="addManualModel">{{ $t('settings.provider.addModelAction') }}</UiButton>
                </div>
              </section>

              <section class="pp-media-access" aria-labelledby="pp-media-access-title">
                <h4 id="pp-media-access-title" class="pp-models-title">{{ mediaLabel('媒体模型接入', 'Media model connections') }}</h4>
                <p class="pp-hint">{{ mediaLabel('这里设置供应商默认值，也可以在视频或音频模型行里单独选择。', 'Set the provider defaults here, or choose a different method on a video or audio model row.') }}</p>
                <div class="pp-connection-grid">
                  <div class="pp-field">
                    <label for="pp-video-adapter">{{ videoAccessLabel }}</label>
                    <UiNativeSelect as-child><select id="pp-video-adapter" v-model="editDraft.videoAdapter" class="pp-select">
                      <option :value="undefined">{{ mediaLabel('自动', 'Auto') }} · {{ videoAdapterLabels[resolveVideoGenerationAdapter(undefined, editDraft.baseUrl) || 'openai-compatible'] }}</option>
                      <option v-for="(label, adapter) in videoAdapterLabels" :key="adapter" :value="adapter">{{ label }}</option>
                    </select></UiNativeSelect>
                  </div>
                  <div class="pp-field">
                    <label for="pp-audio-adapter">{{ audioAccessLabel }}</label>
                    <UiNativeSelect as-child><select id="pp-audio-adapter" v-model="editDraft.audioAdapter" class="pp-select">
                      <option :value="undefined">{{ mediaLabel('自动', 'Auto') }} · {{ resolveAudioGenerationAdapter(undefined, editDraft.apiProtocol || editDraft.detectedApiProtocol) ? audioAdapterLabels['openai-speech'] : mediaLabel('未匹配，请手动选择', 'No match; choose manually') }}</option>
                      <option v-for="(label, adapter) in audioAdapterLabels" :key="adapter" :value="adapter">{{ label }}</option>
                    </select></UiNativeSelect>
                  </div>
                </div>
              </section>

              <div class="pp-models-head-row">
                <label class="pp-models-select-all">
                  <UiCheckbox as-child><input
                    type="checkbox"
                    class="pp-model-check"
                    :checked="allModelsSelected"
                    :indeterminate.prop="someModelsSelected"
                    :disabled="modelNames.length === 0"
                    :aria-label="$t('settings.provider.selectAllModels')"
                    @change="toggleAllModels"
                  ></UiCheckbox>
                  <span>{{ $t('settings.provider.models') }} <small>{{ modelNames.length }}</small></span>
                </label>
                <div class="pp-models-head-controls">
                  <span v-if="languageOptions.length > 0" class="pp-models-default-pick">
                    <span class="pp-thinking-label">{{ mediaLabel('默认对话模型', 'Default chat model') }}</span>
                    <UiNativeSelect as-child><select v-model="editDraft.activeModel" class="pp-select pp-models-default-select" :aria-label="mediaLabel('默认对话模型', 'Default chat model')">
                      <option v-for="model in languageOptions" :key="model" :value="model">{{ model }}</option>
                    </select></UiNativeSelect>
                  </span>
                </div>
              </div>
              <div v-if="selectedModelNames.length > 0" class="pp-model-batch-bar">
                <span class="pp-model-batch-count">{{ $t('settings.provider.selectedModelsCount', { count: selectedModelNames.length }) }}</span>
                <div class="pp-model-batch-actions">
                  <div v-if="selectedChatModels.length" class="pp-model-batch-effort">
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
                    v-if="selectedChatModels.length"
                    @click="applyBatchAllowedEfforts"
                  >{{ $t('settings.provider.batchEffortApply') }}</UiButton>
                  <UiButton variant="destructive" size="sm" class="pp-btn-danger pp-btn-small" type="button" @click="removeSelectedModels">{{ $t('settings.provider.batchDeleteModels') }}</UiButton>
                  <UiButton variant="ghost" size="sm" class="pp-btn-ghost pp-btn-small" type="button" @click="clearModelSelection">{{ $t('settings.provider.batchClearSelection') }}</UiButton>
                </div>
              </div>
              <p v-if="modelRows.length" class="pp-hint">{{ mediaLabel('点击标签可调整模型用途，支持多选。', 'Select one or more uses for each model.') }}</p>
              <div v-if="modelRows.length" class="pp-model-table">
                <div v-for="({ model, usages, embedding, hasPricing, videoReferenceInput, detailsHint, videoOverride, audioOverride, inheritedVideo, videoAdapterIssue, audioAdapterIssue }, index) in modelRows" :key="model" class="pp-model-row"
                  v-bind="modelDrag.row(model, !saving && renamingModelIndex < 0 && modelRows.length > 1)" :class="{ checked: selectedModelNames.includes(model) }">
                  <div class="pp-model-row-top">
                    <span v-if="modelRows.length > 1" class="catalog-grip" :title="t('settings.provider.dragToSort')"><GripVertical class="size-3.5" aria-hidden="true" /></span>
                    <UiCheckbox as-child><input
                      type="checkbox"
                      class="pp-model-check"
                      :value="model"
                      :aria-label="$t('settings.provider.selectModelForBatch')"
                      v-model="selectedModelNames"
                    ></UiCheckbox>
                    <UiInput v-if="renamingModelIndex === index" as-child><input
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
                        <UiButton v-for="usage in modelUsages" :key="usage" variant="ghost" size="row" type="button" class="pp-capability-chip"
                          :aria-pressed="usages.includes(usage)"
                          :aria-disabled="usages.length === 1 && usages[0] === usage"
                          @click="setModelCapability(model, usage, !usages.includes(usage))">{{ usageLabels[usage] }}</UiButton>
                        <UiButton v-if="usages.includes('languageModel') || editDraft.modelCapabilities?.[model]?.visionUnderstanding" variant="ghost" size="row" type="button" class="pp-capability-chip"
                          :aria-pressed="editDraft.modelCapabilities?.[model]?.visionUnderstanding === true"
                          @click="setModelCapability(model, 'visionUnderstanding', editDraft.modelCapabilities?.[model]?.visionUnderstanding !== true)">{{ visionUnderstandingLabel }}</UiButton>
                        <UiButton v-if="videoReferenceInput !== undefined" variant="ghost" size="row" type="button" class="pp-capability-chip"
                          :aria-pressed="videoReferenceInput"
                          @click="setModelCapability(model, 'videoReferenceInput', !videoReferenceInput)">{{ videoReferenceInputLabel }}</UiButton>
                      </div>
                    </div>
                    <span v-if="model === editDraft.activeModel && usages.includes('languageModel')" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
                    <span v-if="embedding && embeddingTestState[model]?.ok === false && !expandedModels.has(model)" class="pp-embedding-test-result error" role="status">
                      {{ mediaLabel('连接失败', 'Test failed') }}
                    </span>
                    <div class="pp-model-row-actions">
                      <UiButton v-if="detailsHint" variant="ghost" size="xs" type="button" class="pp-model-details-toggle"
                        :aria-expanded="expandedModels.has(model)" :title="detailsHint"
                        :aria-label="`${model} · ${mediaLabel('参数', 'Details')} · ${detailsHint}`"
                        @click="toggleModelDetails(model)">
                        {{ mediaLabel('参数', 'Details') }}
                        <UiIcon name="chevron-right" :class="{ 'rotate-90': expandedModels.has(model) }" />
                      </UiButton>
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
                        @click="removeModel(model)"
                      >×</UiButton>
                    </div>
                  </div>
                  <div v-if="usages.includes('videoGeneration') || usages.includes('audioGeneration')" class="pp-model-media-access">
                    <div v-if="usages.includes('videoGeneration')" class="pp-model-field pp-model-media-field">
                      <span>{{ videoAccessLabel }}</span>
                      <UiNativeSelect as-child><select class="pp-select" data-media-adapter="video" :aria-label="`${model} · ${videoAccessLabel}`" :value="videoOverride ?? ''" :disabled="saving"
                        @change="setModelMediaAdapter(model, 'video', ($event.target as HTMLSelectElement).value)">
                        <option value="">{{ mediaLabel('继承供应商默认', 'Inherit provider default') }} · {{ videoAdapterLabel(inheritedVideo) }}</option>
                        <option v-for="(label, adapter) in videoAdapterLabels" :key="adapter" :value="adapter">{{ label }}</option>
                      </select></UiNativeSelect>
                      <p v-if="videoAdapterIssue" class="pp-hint">{{ mediaLabel('接入方式与供应商 API 地址不匹配。', 'This method does not match the provider API URL.') }}</p>
                    </div>
                    <div v-if="usages.includes('audioGeneration')" class="pp-model-field pp-model-media-field">
                      <span>{{ audioAccessLabel }}</span>
                      <UiNativeSelect as-child><select class="pp-select" data-media-adapter="audio" :aria-label="`${model} · ${audioAccessLabel}`" :value="audioOverride ?? ''" :disabled="saving"
                        @change="setModelMediaAdapter(model, 'audio', ($event.target as HTMLSelectElement).value)">
                        <option value="">{{ mediaLabel('继承供应商默认', 'Inherit provider default') }} · {{ audioAdapter ? audioAdapterLabels[audioAdapter] : mediaLabel('未选择', 'Unset') }}</option>
                        <option v-for="(label, adapter) in audioAdapterLabels" :key="adapter" :value="adapter">{{ label }}</option>
                      </select></UiNativeSelect>
                      <p v-if="audioAdapterIssue" class="pp-hint">{{ mediaLabel('请核对接入方式与供应商 API 地址。', 'Check that the connection method matches the provider API URL.') }}</p>
                    </div>
                  </div>
                  <div v-if="hasPricing && expandedModels.has(model)" class="pp-model-row-fields">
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
                    <div v-if="usages.includes('languageModel')" class="pp-model-field pp-model-field-effort">
                      <span>{{ $t('settings.provider.reasoningLevelLabel') }}</span>
                      <EffortLevelSelect
                        :model-value="getModelCapabilities(editDraft, model).allowedReasoningEfforts"
                        :universe="modelEffortUniverse(editDraft, model)"
                        :default-level="getModelCapabilities(editDraft, model).defaultReasoningEffort"
                        :aria-label="$t('settings.provider.reasoningLevelLabel')"
                        @update:model-value="updateModelAllowedEfforts(model, $event)"
                      />
                    </div>
                    <label v-if="canUsePersistentReasoning(editDraft, model)" class="pp-model-field" :title="$t('settings.provider.persistentReasoningHint')">
                      <span>{{ $t('settings.provider.persistentReasoning') }}</span>
                      <UiSwitch
                        :model-value="editDraft.modelCapabilities?.[model]?.persistentReasoning === true"
                        :aria-label="$t('settings.provider.persistentReasoning')"
                        :aria-description="$t('settings.provider.persistentReasoningHint')"
                        @update:model-value="updateModelPersistentReasoning(model, $event)"
                      />
                    </label>
                  </div>
                  <div v-if="embedding && expandedModels.has(model)" class="pp-model-row-fields">
                    <label class="pp-model-field">
                      <span>{{ $t('settings.provider.embeddingDimensions') }}</span>
                      <UiInput as-child><input :value="embedding.dimensions" type="number" min="1" step="1" :placeholder="$t('settings.provider.embeddingDimensionsPlaceholder')" @input="handleEmbeddingDimensionsInput(model, $event)"></UiInput>
                    </label>
                    <div class="pp-model-field">
                      <span>{{ $t('settings.provider.embeddingDistance') }}</span>
                      <span class="pp-overview-value">{{ embedding.distance || 'cosine' }}</span>
                    </div>
                    <div class="pp-embedding-test-row">
                      <UiButton variant="ghost" size="sm" class="pp-btn-ghost pp-btn-small" type="button" :disabled="embeddingTestState[model]?.running" @click="testEmbeddingModel(model)">{{ embeddingTestState[model]?.running ? $t('settings.provider.embeddingTesting') : $t('settings.provider.embeddingTestButton') }}</UiButton>
                      <span v-if="embeddingTestState[model] && !embeddingTestState[model].running" :class="['pp-embedding-test-result', embeddingTestState[model].ok ? 'ok' : 'error']">{{ embeddingTestState[model].ok ? $t('settings.provider.embeddingTestOk', { dimensions: embeddingTestState[model].dimensions, latency: embeddingTestState[model].latencyMs }) : $t('settings.provider.embeddingTestFailed', { message: embeddingTestState[model].error || '' }) }}</span>
                    </div>
                  </div>
                </div>
              </div>

              <div v-if="languageOptions.length" class="pp-chat-controls">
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

            </template>

            <template v-else-if="selectedProvider">
              <h4 class="pp-models-title">{{ $t('settings.provider.models') }} <small>{{ overviewModels.length }}</small></h4>
              <div v-if="overviewModels.length" class="pp-model-table">
                <article v-for="model in overviewModels" :key="model.name" class="pp-model-row"
                  v-bind="modelDrag.row(model.name, !saving && overviewModels.length > 1)">
                  <div class="pp-model-row-top">
                    <span v-if="overviewModels.length > 1" class="catalog-grip" :title="t('settings.provider.dragToSort')"><GripVertical class="size-3.5" aria-hidden="true" /></span>
                    <div class="pp-model-identity">
                      <span class="pp-model-name" :title="model.name">{{ model.name }}</span>
                      <span v-for="tag in model.tags" :key="tag" class="pp-overview-tag">{{ tag }}</span>
                    </div>
                    <span v-if="model.isDefault" class="pp-default-badge">{{ $t('settings.provider.default') }}</span>
                    <UiButton v-if="model.fields.length" variant="ghost" size="xs" type="button" class="pp-model-details-toggle"
                      :aria-expanded="expandedModels.has(model.name)" :title="model.detailsHint"
                      :aria-label="`${model.name} · ${mediaLabel('参数', 'Details')} · ${model.detailsHint}`"
                      @click="toggleModelDetails(model.name)">
                      {{ mediaLabel('参数', 'Details') }}
                      <UiIcon name="chevron-right" :class="{ 'rotate-90': expandedModels.has(model.name) }" />
                    </UiButton>
                  </div>
                  <dl v-if="model.fields.length && expandedModels.has(model.name)" class="pp-model-row-fields">
                    <div v-for="field in model.fields" :key="field.label" class="pp-model-field">
                      <dt>{{ field.label }}</dt>
                      <dd class="pp-overview-value">{{ field.value }}</dd>
                    </div>
                  </dl>
                </article>
              </div>
              <p v-else class="pp-empty">{{ mediaLabel('暂无模型', 'No models yet.') }}</p>

              <dl v-if="languageOptions.length" class="pp-chat-controls">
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
          </section>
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
.pp-budget-input {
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

.pp-capability-chip[aria-disabled='true'] {
  cursor: default;
}

.pp-capability-chip:not([aria-disabled='true']):hover {
  border-color: var(--app-accent);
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

.pp-provider-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-right: 12px;
  @apply rounded-[var(--ui-radius-control)] transition-colors;
}

.catalog-grip {
  display: inline-flex;
  flex: none;
  cursor: grab;
  color: var(--ui-muted);
  opacity: 0.55;
}
.pp-provider-pick:has(.catalog-grip) { padding-left: 6px; }
.pp-provider-pick .pp-item-name { margin-right: auto; }
:is(.pp-provider-row, .pp-model-row):hover .catalog-grip { opacity: 1; }
:is(.pp-provider-row, .pp-model-row)[data-dragging] { opacity: 0.45; }
:is(.pp-provider-row, .pp-model-row)[data-drop-side='before'] { box-shadow: inset 0 2px var(--ui-primary); }
:is(.pp-provider-row, .pp-model-row)[data-drop-side='after'] { box-shadow: inset 0 -2px var(--ui-primary); }

.pp-provider-row:hover {
  @apply bg-ui-field;
}

.pp-provider-row.active {
  @apply bg-ui-field text-(--app-text-strong);
}

.pp-provider-pick {
  flex: 1 1 auto;
  justify-content: space-between;
  min-width: 0;
  padding: 10px 0 10px 16px;
}

.pp-provider-pick:hover {
  background: transparent;
}

.pp-provider-pick[aria-current='true'] {
  color: var(--app-text-strong);
}

.pp-provider-pick[aria-disabled='true'] {
  cursor: default;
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

.pp-default-badge {
  @apply text-ui-caption text-ui-accent [background:var(--app-accent-soft)];
  padding: 1px 7px;
  @apply rounded-[var(--ui-radius-sm)] whitespace-nowrap;
}

.pp-add-btn,
.pp-btn-primary,
.pp-btn-ghost,
.pp-btn-danger {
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
  width: min(100%, 1028px);
  margin-inline: auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--pp-detail-gutter) 20px;
  scroll-padding-top: 64px;
}

.pp-global-header,
.pp-detail-head,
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

.pp-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pp-field label {
  @apply text-ui-caption;
}

.pp-models-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 0;
  @apply text-ui-body text-foreground font-semibold;
}

.pp-models-title small {
  @apply text-ui-caption font-normal text-muted-foreground;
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
.pp-model-media-access {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding-top: 8px;
  border-top: 1px solid var(--app-border);
}

.pp-model-media-access .pp-model-media-field {
  flex: 1 1 230px;
  max-width: 340px;
}

.pp-model-media-field .pp-select {
  width: 100%;
  min-width: 0;
}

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

.pp-model-details-toggle {
  padding-inline: 6px;
  gap: 3px;
}

.pp-model-details-toggle[aria-expanded='true'] {
  @apply text-ui-accent;
  background: var(--app-accent-soft);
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

.pp-model-name,
.pp-model-view-name,
.pp-row-value {
  overflow-wrap: anywhere;
  @apply text-foreground;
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

.pp-review {
  margin-bottom: 12px;
  padding: 5px 10px;
  background: var(--pp-card-surface);
  border-radius: var(--ui-radius-card);
  @apply text-ui-caption text-muted-foreground;
}

.pp-review-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.pp-review-open {
  padding: 4px;
  flex-wrap: wrap;
  justify-content: start;
  margin-right: auto;
  color: var(--ui-ink);
}

.pp-review-open span,
.pp-review-open [data-slot=ui-icon]:first-child,
.pp-review-body [role=status] { color: var(--ui-accent-ink); }
.pp-review-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 6px 4px; overflow-wrap: anywhere; }
.pp-review-list { max-height: 180px; overflow: auto; }
.pp-review-list .pp-review-line { border-top: 1px solid var(--ui-stroke); padding-block: 6px; }
.pp-review-list strong { font-weight: 550; color: var(--ui-ink); }
.pp-review-list .pp-review-line > div,
.pp-review-line :deep(.pp-review-select) { flex: 1 1 175px; min-width: 0; }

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

.pp-editor .pp-model-table {
  margin: 0;
}

.pp-remote-models-shared {
  container: pp-model-add / inline-size;
  margin: 0;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--app-border);
}
.pp-media-access {
  display: grid;
  gap: 8px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--app-border);
}


.pp-remote-model-buttons {
  flex-wrap: wrap;
}

.pp-manual-add {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 32%) auto;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}

@container pp-model-add (max-width: 460px) {
  .pp-manual-add {
    grid-template-columns: minmax(0, 1fr) auto;
  }

  .pp-manual-add input {
    grid-column: 1 / -1;
  }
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

</style>

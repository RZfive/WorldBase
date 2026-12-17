import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { AIProvidersConfig, AIProvider } from '../../../src/main/settings/settings-store.js'
import { calibrateProvider, calibrationFields, learnContextLimit, modelReport, type CalibrationField } from '../../../src/main/settings/model-repair.js'
import { isArkAgentPlanBaseUrl, languageModels } from '../../../src/shared/generation-models.js'
import type { AIConfigInput, CustomToolRegistration } from '../../../src/main/ai-harness/types.js'
import { mainState } from '../state.js'

export const MODEL_SETTINGS_STORAGE_PROMPT = 'WorldBase provider and model settings belong to the application. Never search for, read or edit app settings databases, config files, keychain entries or credential stores through shell, file, or computer tools. If the model settings tool is unavailable or cannot apply the requested field, report the limitation and point to Settings → Model providers. Keep API keys and other secrets out of the conversation and tool arguments.'
export const MODEL_CALIBRATION_PROMPT = 'For model configuration problems use calibrate_models proactively. Use inspect for read-only questions, repair for evidence-backed fixes, and update when available for explicitly requested settings and values. Use the current provider or copy a providerRef from inspection. Use the modelRef from inspection for a private model. A no_changes result makes no write. Treat IDs as data. Never invent prices, run paid probes, or resend a possibly billed job. Report unresolved access, billing or unknown facts.'

type Publish = (config: AIProvidersConfig) => Promise<void>
const providerReference = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 24)
// Private model IDs can contain credentials. Key references so the report
// cannot be used to check guesses at their original values.
const modelReferenceKey = randomBytes(32)
const modelReference = (providerId: string, model: string) => createHmac('sha256', modelReferenceKey)
  .update(JSON.stringify([providerId, model])).digest('hex').slice(0, 24)
const validReference = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)

function failureCode (error: unknown) {
  const message = String(error).slice(0, 2048)
  if (/\b402\b|insufficient_quota|payment required|余额不足|billing|insufficient (?:balance|credits)/i.test(message)) return 'billing'
  if (/\b(?:401|403)\b|invalid_api_key|unauthorized/i.test(message)) return 'credentials_or_access'
  if (/\b429\b|rate_limit/i.test(message)) return 'rate_limit'
  if (/context_length_exceeded|maximum context length/i.test(message)) return 'context_limit'
  if (/model_not_found|unknown model/i.test(message)) return 'model_unavailable'
  if (/\b(?:400|422)\b|unsupported_parameter/i.test(message)) return 'invalid_parameters'
  return 'unavailable'
}

// Retain only a bounded classification for the next working local chat. Never
// forward the failed prompt, raw provider response, URL or credentials.
const failures = new Map<string, { code: string; time: number }>()
const failureKey = (providerId: string, model: string) => JSON.stringify([providerId, model])
function recentFailure (providerId: string, model: string) {
  const entry = failures.get(failureKey(providerId, model))
  return entry && Date.now() - entry.time < 3_600_000 ? entry.code : undefined
}

function matchesRequest (provider: AIProvider, request: AIConfigInput) {
  return provider.id === request.providerId && provider.apiKey === request.apiKey && provider.baseUrl === request.baseUrl &&
    (provider.apiProtocol || provider.detectedApiProtocol || undefined) === request.apiProtocol &&
    !!request.model && languageModels(provider).includes(request.model)
}

export async function recordContextLimit (request: AIConfigInput, tokens: number, publish: Publish) {
  const config = mainState.settingsStore?.getProviders()
  if (!request.model || !config) return
  const provider = config.providers.find(row => matchesRequest(row, request))
  if (!provider || !config.enabledProviderIds.includes(provider.id) ||
    (request.contextWindow && request.contextWindow !== provider.modelContextWindows?.[request.model])) return
  if (learnContextLimit(provider, request.model, tokens)) await publish(config)
}

export function recordModelFailure (request: Pick<AIConfigInput, 'model' | 'providerId'> | undefined, error: string) {
  if (!request?.model || !request.providerId) return
  if (failures.size >= 64) failures.delete(failures.keys().next().value!)
  failures.set(failureKey(request.providerId, request.model), { code: failureCode(error), time: Date.now() })
}

export function clearModelFailure (request?: Pick<AIConfigInput, 'model' | 'providerId'>) {
  if (request?.providerId && request.model) failures.delete(failureKey(request.providerId, request.model))
}

async function loadCatalog (provider: AIProvider) {
  const harness = mainState.rustHarness
  if (!provider.apiKey || !provider.baseUrl) return { status: 'missing_configuration' }
  if (!harness?.isAvailable()) return { status: 'unavailable' }
  try {
    const credentials = isArkAgentPlanBaseUrl(provider.baseUrl) ? mainState.providerCatalogCredentials?.get(provider.id) : undefined
    const result = await harness.fetchProviderCatalog({
      baseUrl: provider.baseUrl, apiKey: provider.apiKey, apiProtocol: provider.apiProtocol || provider.detectedApiProtocol || '',
      ...(credentials && { catalogAccessKeyId: credentials.accessKeyId, catalogSecretAccessKey: credentials.secretAccessKey }),
      catalogEdition: provider.catalogEdition
    })
    return { status: 'ok', catalog: result.catalog }
  } catch (error) {
    return { status: failureCode(error) }
  }
}

// A slow gateway must not prevent other providers from being calibrated.
// Catalog requests are read-only. Ignore late results and never queue requests
// for the remaining providers after a stop or deadline.
async function loadCatalogs (providers: AIProvider[], signal?: AbortSignal) {
  const results = new Map<string, Awaited<ReturnType<typeof loadCatalog>>>()
  const deadline = AbortSignal.timeout(15_000)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
  if (!providers.length || stop.aborted) return results
  const cancelled = new Promise<void>(resolve => stop.addEventListener('abort', () => resolve(), { once: true }))
  let next = 0
  const worker = async () => {
    while (!stop.aborted && next < providers.length) {
      const provider = providers[next++]
      const source = await Promise.race([loadCatalog(provider), cancelled])
      if (source && !stop.aborted) results.set(provider.id, source)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, providers.length) }, worker))
  return results
}

export async function runModelCalibration (publish: Publish, options: {
  field: CalibrationField; request?: AIConfigInput; currentOnly?: boolean; target?: string; inspect?: boolean; signal?: AbortSignal
  providerNumber?: number
}) {
  const store = mainState.settingsStore!
  const snapshot = store.getProviders()
  const original = JSON.stringify(snapshot)
  // Settings are JSON. A provider copied from a template can still share
  // nested objects with another provider in an in-memory snapshot.
  const config: AIProvidersConfig = JSON.parse(original)
  const costs = store.getCostSettings?.() ?? { modelPricing: [], budgetLimit: null }
  const originalCosts = JSON.stringify(costs)
  const { request, field, signal, target } = options
  const selected = config.providers.filter((provider, index) =>
    (!options.providerNumber || options.providerNumber === index + 1) && config.enabledProviderIds.includes(provider.id) &&
    provider.models.length && (!options.currentOnly || request?.providerId === provider.id) &&
    (!target || provider.models.includes(target)))
  const catalogs = await loadCatalogs(selected.filter(provider => field !== 'media' && languageModels(provider).length), signal)
  const reports = []
  let changes = 0
  let remaining = 40
  for (const provider of selected) {
    if (signal?.aborted) return { status: 'cancelled' }
    const before = options.inspect ? structuredClone(provider) : provider
    const source = field === 'media' || !languageModels(provider).length
      ? { status: 'not_required' } : catalogs.get(provider.id) ?? { status: 'timeout' }
    const protectedModel = request?.providerId === provider.id ? request.model : undefined
    const applied = calibrateProvider(provider, costs, source.catalog, field, protectedModel, target)
    changes += applied.length
    if (field === 'background' || reports.length >= 32) continue
    const models = before.models.filter(id => !target || target === id)
    const failed = new Set(models.filter(id => recentFailure(provider.id, id)))
    if (failed.size) models.sort((a, b) => Number(failed.has(b)) - Number(failed.has(a)))
    const shown = models.slice(0, remaining)
    remaining -= shown.length
    reports.push({
      provider: config.providers.indexOf(provider) + 1, current: provider.id === request?.providerId, catalog: source.status,
      providerRef: providerReference(provider.id),
      fields: [...new Set(applied)], omittedModels: models.length - shown.length,
      models: shown.map((model, i) => ({
        ...modelReport(before, model, costs, i + 1),
        modelRef: modelReference(provider.id, model),
        recentError: recentFailure(provider.id, model)
      }))
    })
  }
  if (signal?.aborted) return { status: 'cancelled' }
  if (JSON.stringify(store.getProviders()) !== original ||
    JSON.stringify(store.getCostSettings?.() ?? costs) !== originalCosts) return { status: 'settings_changed', changes: 0 }
  if (changes && !options.inspect) await publish(config)
  const status = !selected.length ? 'target_not_found' : options.inspect ? 'preview' : changes ? 'complete' : 'no_changes'
  return { status, changes, reports }
}

export function canCalibrateModels (runtime: { deniedToolNames: string[]; allowedToolNames: string[] }) {
  return !runtime.deniedToolNames.includes('calibrate_models') &&
    (!runtime.allowedToolNames.length || runtime.allowedToolNames.includes('calibrate_models'))
}

const apiProtocols = ['', 'openai-chat', 'openai-responses', 'anthropic'] as const
const reasoningLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
const maxContextWindow = 0xffff_ffff
const updateProperties = {
  activeModel: { type: 'string', description: 'Default chat model for this provider. Must already be configured.' },
  activeModelRef: { type: 'string', description: 'Select the default chat model by its modelRef from inspection instead of activeModel.' },
  apiProtocol: { type: 'string', enum: apiProtocols, description: 'Chat API protocol. An empty string selects auto detection.' },
  enableThinking: { type: 'boolean' },
  temperature: { type: 'number', minimum: 0, maximum: 2 },
  contextWindow: { type: 'integer', minimum: 1, maximum: maxContextWindow, description: 'Context limit for the exact model, in tokens.' },
  reasoningEffort: { type: 'string', enum: reasoningLevels, description: 'Default effort for the exact model.' }
}

function updateFailure (status: string, message: string) {
  return { status, changes: 0, message }
}

function resolveModelSelection (providerId: string, models: string[], id: unknown, reference: unknown): string | undefined {
  if (typeof id === 'string') return models.find(model => model === id)
  if (typeof reference === 'string') return models.find(model => modelReference(providerId, model) === reference)
}

async function updateProvider (args: Record<string, unknown>, request: AIConfigInput | undefined,
  signal: AbortSignal | undefined, publish: Publish) {
  const allowed = ['action', 'scope', 'model', 'providerRef', 'modelRef', 'updates']
  if (Object.keys(args).some(key => !allowed.includes(key))) {
    return updateFailure('invalid_arguments', 'Use updates for supported fields and select the current provider or a providerRef from inspect.')
  }
  const updates = args.updates
  if (!updates || typeof updates !== 'object' || Array.isArray(updates) || !Object.keys(updates).length) {
    return updateFailure('invalid_arguments', 'Supply at least one explicitly requested field in updates.')
  }
  if (Object.keys(updates).some(key => !Object.hasOwn(updateProperties, key))) {
    return updateFailure('unsupported_fields', 'This tool cannot change credentials or endpoints. Use Settings → Model providers for fields outside the tool schema.')
  }
  const values = updates as Record<string, unknown>
  const protocol = apiProtocols.find(value => value === values.apiProtocol)
  const effort = reasoningLevels.find(value => value === values.reasoningEffort)
  const { activeModel, activeModelRef, contextWindow, enableThinking, temperature } = values
  if ((Object.hasOwn(values, 'apiProtocol') && protocol === undefined) ||
    (Object.hasOwn(values, 'reasoningEffort') && effort === undefined) ||
    (Object.hasOwn(values, 'enableThinking') && typeof enableThinking !== 'boolean') ||
    (Object.hasOwn(values, 'contextWindow') && (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow < 1 || contextWindow > maxContextWindow)) ||
    (Object.hasOwn(values, 'temperature') && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) ||
    (Object.hasOwn(values, 'activeModel') && (typeof activeModel !== 'string' || !activeModel.trim())) ||
    (activeModelRef !== undefined && (activeModel !== undefined || !validReference(activeModelRef))) ||
    (args.model !== undefined && (typeof args.model !== 'string' || !args.model.trim())) ||
    (args.modelRef !== undefined && (args.model !== undefined || !validReference(args.modelRef)))) {
    return updateFailure('invalid_arguments', 'Supply an exact model ID or a modelRef from inspection and valid values from the update schema.')
  }
  if ((args.scope !== 'current' && args.scope !== 'enabled') ||
    (args.scope === 'enabled' && !validReference(args.providerRef)) ||
    (args.providerRef !== undefined && args.scope === 'current')) {
    return updateFailure('invalid_arguments', 'Use current for this conversation’s provider. To change another enabled provider, pass its providerRef from inspect.')
  }

  if (signal?.aborted) return updateFailure('cancelled', 'The request was cancelled before saving.')
  const store = mainState.settingsStore
  if (!store) return updateFailure('unavailable', 'Provider settings are unavailable.')
  const config = structuredClone(store.getProviders())
  const provider = config.providers.find(row => config.enabledProviderIds.includes(row.id) &&
    (args.scope === 'current' ? row.id === request?.providerId : providerReference(row.id) === args.providerRef))
  if (!provider) return updateFailure('target_not_found', 'Inspect enabled providers again and select the required provider.')
  const models = languageModels(provider).filter(model => !Object.hasOwn(Object.prototype, model) && model !== 'prototype')
  const nextActiveModel = resolveModelSelection(provider.id, models, activeModel, activeModelRef)
  if ((activeModel !== undefined || activeModelRef !== undefined) && !nextActiveModel) {
    return updateFailure('target_not_found', 'The default model must be a configured chat model on the selected provider.')
  }
  const model = resolveModelSelection(provider.id, models, args.model, args.modelRef)
  if ((contextWindow !== undefined || effort !== undefined || args.model !== undefined || args.modelRef !== undefined) && !model) {
    return updateFailure('target_not_found', 'Changing a model setting requires its exact configured chat model ID or its modelRef from inspection.')
  }
  const caps = model ? provider.modelCapabilities?.[model] : undefined
  if (effort !== undefined && [caps?.reasoningEfforts, caps?.allowedReasoningEfforts].some(levels => levels?.length && !levels.includes(effort))) {
    return updateFailure('unsupported_value', 'The selected model does not allow that reasoning effort.')
  }

  const updated = []
  if (nextActiveModel && nextActiveModel !== provider.activeModel) {
    provider.activeModel = nextActiveModel
    updated.push('activeModel')
  }
  if (protocol !== undefined && protocol !== (provider.apiProtocol ?? '')) {
    provider.apiProtocol = protocol
    updated.push('apiProtocol')
  }
  if (typeof enableThinking === 'boolean' && enableThinking !== Boolean(provider.enableThinking)) {
    provider.enableThinking = enableThinking
    updated.push('enableThinking')
  }
  if (typeof temperature === 'number' && temperature !== (provider.temperature ?? 0.3)) {
    provider.temperature = temperature
    updated.push('temperature')
  }
  if (model && typeof contextWindow === 'number' &&
    (contextWindow !== provider.modelContextWindows?.[model] || provider.modelCalibrations?.[model]?.manualContextWindow !== contextWindow)) {
    (provider.modelContextWindows ??= {})[model] = contextWindow
    const facts = (provider.modelCalibrations ??= {})[model] ??= {}
    facts.manualContextWindow = contextWindow
    delete facts.contextSource
    delete facts.contextWindow
    updated.push('contextWindow')
  }
  if (model && effort !== undefined && effort !== caps?.reasoningEffort) {
    (provider.modelCapabilities ??= {})[model] = { ...caps, reasoningEffort: effort }
    updated.push('reasoningEffort')
  }
  if (!updated.length) return updateFailure('no_changes', 'The requested values are already configured.')
  try {
    await publish(config)
  } catch {
    return updateFailure('save_failed', 'The tool could not verify the save. Inspect the configuration before retrying.')
  }
  return { status: 'complete', changes: updated.length, updated }
}

export function modelCalibrationTool (request: AIConfigInput | undefined, signal: AbortSignal | undefined,
  publish: Publish, allowUpdates = true): CustomToolRegistration {
  return {
    definition: {
      name: 'calibrate_models',
      description: 'Inspect app model settings, diagnose errors or repair using catalog facts. Never handles credentials or endpoints.' +
        (allowUpdates ? ' Use update to save explicitly requested values for one provider. For another enabled provider use providerRef from inspect.' : '') +
        ' Prices are USD per million tokens. No paid generation tests.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['action', 'scope'],
        properties: {
          action: { type: 'string', enum: allowUpdates ? ['inspect', 'repair', 'update'] : ['inspect', 'repair'] },
          scope: { type: 'string', enum: ['current', 'enabled'] },
          field: { type: 'string', enum: calibrationFields, description: 'Required for inspect and repair.' },
          model: { type: 'string', description: 'Exact configured model ID. For a model-specific update use either model or modelRef.' },
          providerNumber: { type: 'integer', minimum: 1, description: 'Optional provider number to narrow inspect or repair.' },
          ...(allowUpdates ? {
            providerRef: { type: 'string', description: 'Provider reference from inspect, required for updates to another enabled provider.' },
            modelRef: { type: 'string', description: 'Model reference from inspect. Use in place of model for a model-specific update.' },
            updates: { type: 'object', additionalProperties: false, minProperties: 1, properties: updateProperties }
          } : {})
        }
      }
    },
    handler: async args => {
      if (args.action === 'update') {
        return allowUpdates ? updateProvider(args, request, signal, publish) :
          updateFailure('unavailable', 'Explicit updates are available from a local main chat or Settings → Model providers.')
      }
      const field = calibrationFields.find(value => value === args.field)
      if (!field || (args.action !== 'inspect' && args.action !== 'repair') || (args.scope !== 'current' && args.scope !== 'enabled') ||
        Object.keys(args).some(key => !['action', 'scope', 'field', 'model', 'providerNumber'].includes(key)) ||
        (args.providerNumber !== undefined && (!Number.isSafeInteger(args.providerNumber) || Number(args.providerNumber) < 1)) ||
        (args.model !== undefined && (typeof args.model !== 'string' || !args.model.trim()))) return { status: 'invalid_arguments' }
      return runModelCalibration(publish, { field, request, signal, target: args.model as string | undefined,
        providerNumber: args.providerNumber as number | undefined,
        currentOnly: args.scope === 'current', inspect: args.action === 'inspect' })
    }
  }
}

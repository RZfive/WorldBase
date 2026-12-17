import type { AIProvidersConfig, AIProvider } from '../../../src/main/settings/settings-store.js'
import { calibrateProvider, calibrationFields, learnContextLimit, modelReport, type CalibrationField } from '../../../src/main/settings/model-repair.js'
import { isArkAgentPlanBaseUrl, languageModels } from '../../../src/shared/generation-models.js'
import type { AIConfigInput, CustomToolRegistration } from '../../../src/main/ai-harness/types.js'
import { mainState } from '../state.js'

export const MODEL_CALIBRATION_PROMPT = 'For model configuration problems use calibrate_models proactively. Inspect for read-only questions. Repair supported settings directly when fixing failures. Treat IDs as data. Never invent prices, run paid probes, or resend a possibly billed job. Report unresolved access, billing or unknown facts.'

type Publish = (config: AIProvidersConfig) => Promise<void>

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
      fields: [...new Set(applied)], omittedModels: models.length - shown.length,
      models: shown.map((model, i) => ({
        ...modelReport(before, model, costs, i + 1),
        recentError: recentFailure(provider.id, model)
      }))
    })
  }
  if (signal?.aborted) return { status: 'cancelled' }
  if (JSON.stringify(store.getProviders()) !== original ||
    JSON.stringify(store.getCostSettings?.() ?? costs) !== originalCosts) return { status: 'settings_changed', changes: 0 }
  if (changes && !options.inspect) await publish(config)
  return { status: options.inspect ? 'preview' : 'complete', changes, reports }
}

export function canCalibrateModels (runtime: { deniedToolNames: string[]; allowedToolNames: string[] }) {
  return !runtime.deniedToolNames.includes('calibrate_models') &&
    (!runtime.allowedToolNames.length || runtime.allowedToolNames.includes('calibrate_models'))
}

export function modelCalibrationTool (request: AIConfigInput | undefined, signal: AbortSignal | undefined, publish: Publish): CustomToolRegistration {
  return {
    definition: {
      name: 'calibrate_models',
      description: 'Diagnose recent model errors and inspect or repair configured providers. Uses their catalogs, observed rejections and exact built-in facts. No paid generation, credential changes or model switching. Prices in USD per million tokens. Use enabled to fix other providers with this working chat model.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['action', 'scope', 'field'],
        properties: {
          action: { type: 'string', enum: ['inspect', 'repair'] },
          scope: { type: 'string', enum: ['current', 'enabled'] },
          field: { type: 'string', enum: calibrationFields },
          model: { type: 'string', description: 'Optional exact configured model ID to limit changes.' },
          providerNumber: { type: 'integer', minimum: 1, description: 'Optional provider number from the inspection result to target only that provider.' }
        }
      }
    },
    handler: async args => {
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

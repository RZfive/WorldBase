import { randomUUID } from 'node:crypto'
import { isPluginApiProtocol, type AIProvider, type AIProvidersConfig, type ProviderApiProtocol } from '../../../src/main/settings/settings-store.js'
import type { ProviderEmbeddingModel } from '../../../src/shared/agent-workspace-types.js'
import type { AIConfigInput, CustomToolRegistration } from '../../../src/main/ai-harness/types.js'
import { languageModels } from '../../../src/shared/generation-models.js'
import { mainState } from '../state.js'
import type { ProviderCatalogCredentialStore } from '../provider-catalog-credentials.js'
import type { PluginSummary } from '../rust-harness-client.js'

export const PROVIDER_CONFIG_PROMPT = 'For provider configuration changes use manage_providers. Call list first to get exact provider IDs, then add, update, delete or set_default. It can change credentials, endpoints, protocols, model lists, reasoning defaults and embedding models. apiProtocol may be "" (auto-detect), "openai-chat", "openai-responses", "anthropic", or "plugin:<id>" for an installed provider plugin (kind "provider" with capability "provider.chat"); check that the plugin exists and is enabled with manage_plugins list or the plugin list before assigning it (disabled plugins can be assigned but only work once enabled). Never invent or guess API keys or secrets; use only values the user explicitly supplied, and never repeat stored secrets in replies or tool results. Mutating actions require user approval.'

type Publish = (config: AIProvidersConfig) => Promise<void>

const apiProtocols = ['', 'openai-chat', 'openai-responses', 'anthropic'] as const
const catalogEditions = ['personal', 'enterprise'] as const

const PLUGIN_PROTOCOL_ERROR = (id: string) => `plugin ${id} is not installed or is not a chat provider plugin`

type PluginSummaryOutput = { id: string; name: string; version: string; enabled: boolean }

function pluginSummaryOutput (plugin: PluginSummary): PluginSummaryOutput {
  return { id: plugin.id, name: plugin.name, version: plugin.version, enabled: plugin.enabled === true }
}

function pluginIdFromProtocol (protocol: ProviderApiProtocol | undefined): string | null {
  return isPluginApiProtocol(protocol) ? protocol.slice('plugin:'.length) : null
}

/** Best-effort plugin catalog for annotating provider list results. */
async function loadPluginSummaries (): Promise<PluginSummary[]> {
  const harness = mainState.rustHarness
  if (!harness) return []
  try {
    const result = await harness.call('plugin.list', {}) as { plugins?: PluginSummary[] }
    return Array.isArray(result?.plugins) ? result.plugins.filter(plugin => Boolean(plugin && typeof plugin.id === 'string')) : []
  } catch {
    return []
  }
}

type PluginResolution =
  | { plugin?: PluginSummary }
  | { failure: { status: string; changes: number; message: string } }

/**
 * Validate that a `plugin:<id>` protocol points at an installed chat provider
 * plugin (kind "provider", capability "provider.chat"). Disabled plugins are
 * accepted: a provider may be configured before the plugin is enabled.
 */
async function resolvePluginForProtocol (protocol: ProviderApiProtocol | undefined): Promise<PluginResolution> {
  const pluginId = pluginIdFromProtocol(protocol)
  if (!pluginId) return {}
  const harness = mainState.rustHarness
  if (!harness) {
    return { failure: failure('unavailable', 'Plugin management requires the Rust harness, which is not initialized.') }
  }
  let plugins: PluginSummary[]
  try {
    const result = await harness.call('plugin.list', {}) as { plugins?: PluginSummary[] }
    plugins = Array.isArray(result?.plugins) ? result.plugins : []
  } catch (error) {
    return { failure: failure('unavailable', error instanceof Error ? error.message : String(error)) }
  }
  const plugin = plugins.find(item => item && item.id === pluginId)
  if (!plugin || plugin.error || plugin.kind !== 'provider' ||
    !Array.isArray(plugin.capabilities) || !plugin.capabilities.includes('provider.chat')) {
    return { failure: failure('invalid_arguments', PLUGIN_PROTOCOL_ERROR(pluginId)) }
  }
  return { plugin }
}

const embeddingModelProperties = {
  id: { type: 'string' },
  dimensions: { type: 'integer', minimum: 1 },
  maxInputTokens: { type: 'integer', minimum: 1 },
  distance: { type: 'string', enum: ['cosine', 'dot', 'l2'] },
  normalized: { type: 'boolean' },
  queryPrefix: { type: 'string' },
  documentPrefix: { type: 'string' },
  enabled: { type: 'boolean' }
}

const providerProperties = {
  name: { type: 'string', description: 'Display name for the provider.' },
  baseUrl: { type: 'string', description: 'Provider API base URL, for example https://api.openai.com/v1.' },
  apiKey: { type: 'string', description: 'API key. Use only a user-supplied value; an empty string clears it.' },
  apiProtocol: { type: 'string', description: 'Chat wire protocol: "" auto-detects; "openai-chat", "openai-responses", "anthropic", or "plugin:<id>" for an installed provider plugin (kind "provider" with capability "provider.chat"; prefer enabled plugins).' },
  models: { type: 'array', items: { type: 'string' }, description: 'Complete replacement list of model IDs for this provider.' },
  activeModel: { type: 'string', description: 'Default chat model. Must be one of the configured language models.' },
  temperature: { type: 'number', minimum: 0, maximum: 2 },
  enableThinking: { type: 'boolean' },
  embeddingModels: {
    type: 'array',
    items: {
      anyOf: [
        { type: 'string' },
        { type: 'object', additionalProperties: false, required: ['id'], properties: embeddingModelProperties }
      ]
    },
    description: 'Embedding model catalog. Strings are treated as model IDs with default metadata.'
  },
  catalogAccessKeyId: { type: 'string', description: 'Catalog Access Key ID. Set both catalog fields, or both empty to clear.' },
  catalogSecretAccessKey: { type: 'string', description: 'Catalog Secret Access Key. Set both catalog fields, or both empty to clear.' },
  catalogEdition: { type: 'string', enum: catalogEditions },
  enabled: { type: 'boolean', description: 'Whether the provider is enabled for chat selection.' }
}

type CatalogChange = { accessKeyId: string; secretAccessKey: string } | { clear: true }

interface ParsedValues {
  name?: string
  baseUrl?: string
  apiKey?: string
  apiProtocol?: ProviderApiProtocol
  models?: string[]
  activeModel?: string
  temperature?: number
  enableThinking?: boolean
  embeddingModels?: ProviderEmbeddingModel[]
  catalogEdition?: 'personal' | 'enterprise'
  enabled?: boolean
}

interface ParsedMutation {
  values: ParsedValues
  fields: string[]
  catalog?: CatalogChange
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const failure = (status: string, message: string) => ({ status, changes: 0, message })

function parseStringList (value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const id = item.trim()
    if (!id) return null
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function parseEmbeddingModels (value: unknown): ProviderEmbeddingModel[] | null {
  if (!Array.isArray(value)) return null
  const seen = new Set<string>()
  const result: ProviderEmbeddingModel[] = []
  for (const item of value) {
    let id = ''
    let record: Record<string, unknown> | null = null
    if (typeof item === 'string') {
      id = item.trim()
    } else if (isRecord(item)) {
      if (typeof item.id !== 'string') return null
      id = item.id.trim()
      record = item
    } else {
      return null
    }
    if (!id) return null
    if (seen.has(id)) continue
    seen.add(id)
    const entry: ProviderEmbeddingModel = { id }
    if (record) {
      if (Object.hasOwn(record, 'dimensions')) {
        if (typeof record.dimensions !== 'number' || !Number.isInteger(record.dimensions) || record.dimensions < 1) return null
        entry.dimensions = record.dimensions
      }
      if (Object.hasOwn(record, 'maxInputTokens')) {
        if (typeof record.maxInputTokens !== 'number' || !Number.isInteger(record.maxInputTokens) || record.maxInputTokens < 1) return null
        entry.maxInputTokens = record.maxInputTokens
      }
      if (Object.hasOwn(record, 'distance')) {
        if (record.distance !== 'cosine' && record.distance !== 'dot' && record.distance !== 'l2') return null
        entry.distance = record.distance
      }
      if (Object.hasOwn(record, 'normalized')) {
        if (typeof record.normalized !== 'boolean') return null
        if (record.normalized) entry.normalized = true
      }
      if (Object.hasOwn(record, 'queryPrefix')) {
        if (typeof record.queryPrefix !== 'string') return null
        entry.queryPrefix = record.queryPrefix
      }
      if (Object.hasOwn(record, 'documentPrefix')) {
        if (typeof record.documentPrefix !== 'string') return null
        entry.documentPrefix = record.documentPrefix
      }
      if (Object.hasOwn(record, 'enabled')) {
        if (typeof record.enabled !== 'boolean') return null
        if (record.enabled === false) entry.enabled = false
      }
    }
    result.push(entry)
  }
  return result
}

function parseMutationFields (raw: Record<string, unknown>): ParsedMutation | { error: string } {
  const allowed = new Set([
    'name', 'baseUrl', 'apiKey', 'apiProtocol', 'models', 'activeModel', 'temperature',
    'enableThinking', 'embeddingModels', 'catalogAccessKeyId', 'catalogSecretAccessKey',
    'catalogEdition', 'enabled'
  ])
  if (Object.keys(raw).some(key => !allowed.has(key))) {
    return { error: 'Unsupported provider field.' }
  }
  const values: ParsedValues = {}
  const fields: string[] = []
  if (Object.hasOwn(raw, 'name')) {
    if (typeof raw.name !== 'string' || !raw.name.trim()) return { error: 'name must be a non-empty string.' }
    values.name = raw.name.trim()
    fields.push('name')
  }
  if (Object.hasOwn(raw, 'baseUrl')) {
    if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) return { error: 'baseUrl must be a non-empty string.' }
    values.baseUrl = raw.baseUrl.trim()
    fields.push('baseUrl')
  }
  if (Object.hasOwn(raw, 'apiKey')) {
    if (typeof raw.apiKey !== 'string') return { error: 'apiKey must be a string.' }
    values.apiKey = raw.apiKey.trim()
    fields.push('apiKey')
  }
  if (Object.hasOwn(raw, 'apiProtocol')) {
    const value = typeof raw.apiProtocol === 'string' ? raw.apiProtocol.trim() : null
    const protocol = value === null
      ? undefined
      : apiProtocols.includes(value as typeof apiProtocols[number])
        ? value as ProviderApiProtocol
        : isPluginApiProtocol(value) ? value : undefined
    if (protocol === undefined) {
      return { error: 'apiProtocol must be "", openai-chat, openai-responses, anthropic, or plugin:<id>.' }
    }
    values.apiProtocol = protocol
    fields.push('apiProtocol')
  }
  if (Object.hasOwn(raw, 'models')) {
    const models = parseStringList(raw.models)
    if (!models) return { error: 'models must be an array of model IDs.' }
    values.models = models
    fields.push('models')
  }
  if (Object.hasOwn(raw, 'activeModel')) {
    if (typeof raw.activeModel !== 'string' || !raw.activeModel.trim()) return { error: 'activeModel must be a non-empty string.' }
    values.activeModel = raw.activeModel.trim()
    fields.push('activeModel')
  }
  if (Object.hasOwn(raw, 'temperature')) {
    if (typeof raw.temperature !== 'number' || !Number.isFinite(raw.temperature) || raw.temperature < 0 || raw.temperature > 2) {
      return { error: 'temperature must be a number between 0 and 2.' }
    }
    values.temperature = raw.temperature
    fields.push('temperature')
  }
  if (Object.hasOwn(raw, 'enableThinking')) {
    if (typeof raw.enableThinking !== 'boolean') return { error: 'enableThinking must be a boolean.' }
    values.enableThinking = raw.enableThinking
    fields.push('enableThinking')
  }
  if (Object.hasOwn(raw, 'embeddingModels')) {
    const embeddingModels = parseEmbeddingModels(raw.embeddingModels)
    if (!embeddingModels) return { error: 'embeddingModels must be a list of model IDs or embedding model objects.' }
    values.embeddingModels = embeddingModels
    fields.push('embeddingModels')
  }
  if (Object.hasOwn(raw, 'catalogEdition')) {
    const edition = catalogEditions.find(value => value === raw.catalogEdition)
    if (edition === undefined) return { error: 'catalogEdition must be personal or enterprise.' }
    values.catalogEdition = edition
    fields.push('catalogEdition')
  }
  if (Object.hasOwn(raw, 'enabled')) {
    if (typeof raw.enabled !== 'boolean') return { error: 'enabled must be a boolean.' }
    values.enabled = raw.enabled
    fields.push('enabled')
  }
  let catalog: CatalogChange | undefined
  const hasAccessKey = Object.hasOwn(raw, 'catalogAccessKeyId')
  const hasSecretKey = Object.hasOwn(raw, 'catalogSecretAccessKey')
  if (hasAccessKey || hasSecretKey) {
    if (!hasAccessKey || !hasSecretKey) {
      return { error: 'Set both catalogAccessKeyId and catalogSecretAccessKey, or both empty to clear.' }
    }
    if (typeof raw.catalogAccessKeyId !== 'string' || typeof raw.catalogSecretAccessKey !== 'string') {
      return { error: 'catalogAccessKeyId and catalogSecretAccessKey must be strings.' }
    }
    const accessKeyId = raw.catalogAccessKeyId.trim()
    const secretAccessKey = raw.catalogSecretAccessKey.trim()
    if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
      return { error: 'Set both catalogAccessKeyId and catalogSecretAccessKey, or both empty to clear.' }
    }
    catalog = accessKeyId ? { accessKeyId, secretAccessKey } : { clear: true }
    fields.push('catalogAccessKeyId', 'catalogSecretAccessKey')
  }
  return { values, fields, ...(catalog ? { catalog } : {}) }
}

function newProviderId (config: AIProvidersConfig): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = `provider_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    if (!config.providers.some(provider => provider.id === id)) return id
  }
  return `provider_${Date.now().toString(36)}`
}

function hasCatalogCredentials (store: ProviderCatalogCredentialStore | null, providerId: string): boolean {
  if (!store) return false
  try {
    return store.has(providerId)
  } catch {
    return false
  }
}

function applyCatalogChange (providerId: string, change: CatalogChange | undefined): string | undefined {
  if (!change) return undefined
  const credentialStore = mainState.providerCatalogCredentials
  if (!credentialStore) return 'Catalog credential storage is unavailable.'
  try {
    if ('clear' in change) credentialStore.remove(providerId)
    else credentialStore.save(providerId, change)
    return undefined
  } catch {
    return 'Catalog credentials could not be saved.'
  }
}

function captureCatalogCredentials (providerId: string): { accessKeyId: string; secretAccessKey: string } | undefined {
  try {
    return mainState.providerCatalogCredentials?.get(providerId)
  } catch {
    return undefined
  }
}

function restoreCatalogCredentials (providerId: string, previous: { accessKeyId: string; secretAccessKey: string } | undefined) {
  try {
    if (previous) mainState.providerCatalogCredentials?.save(providerId, previous)
    else mainState.providerCatalogCredentials?.remove(providerId)
  } catch { /* a failed rollback is reported by the save failure itself */ }
}

// URLs with embedded credentials must never reach the model context.
function displayBaseUrl (value: string): string {
  try {
    const url = new URL(value)
    if (url.username || url.password) return `${url.protocol}//${url.host}${url.pathname}`
    return value
  } catch {
    return value.replace(/\/\/[^/]*@/, '//')
  }
}

function sameJson (left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

async function listProviders (request: AIConfigInput | undefined) {
  const store = mainState.settingsStore
  if (!store) return failure('unavailable', 'Provider settings are unavailable.')
  const config = store.getProviders()
  const pluginProtocols = config.providers.some(provider => isPluginApiProtocol(provider.apiProtocol))
  const pluginSummaries = pluginProtocols ? await loadPluginSummaries() : []
  return {
    status: 'ok',
    defaultProviderId: config.activeProviderId,
    providers: config.providers.map(provider => {
      const pluginId = pluginIdFromProtocol(provider.apiProtocol)
      const plugin = pluginId ? pluginSummaries.find(item => item.id === pluginId) : undefined
      return {
        id: provider.id,
        name: provider.name,
        baseUrl: displayBaseUrl(provider.baseUrl),
        apiProtocol: provider.apiProtocol ?? '',
        ...(plugin ? { plugin: pluginSummaryOutput(plugin) } : {}),
        models: [...provider.models],
        activeModel: provider.activeModel,
        enabled: config.enabledProviderIds.includes(provider.id),
        default: provider.id === config.activeProviderId,
        current: provider.id === request?.providerId,
        hasApiKey: Boolean(provider.apiKey),
        hasCatalogCredentials: hasCatalogCredentials(mainState.providerCatalogCredentials, provider.id),
        ...(provider.temperature !== undefined ? { temperature: provider.temperature } : {}),
        enableThinking: provider.enableThinking === true,
        embeddingModels: (provider.embeddingModels ?? []).map(model => model.id)
      }
    })
  }
}

async function addProvider (args: Record<string, unknown>, signal: AbortSignal | undefined, publish: Publish) {
  if (Object.keys(args).some(key => !['action', 'provider'].includes(key))) {
    return failure('invalid_arguments', 'Use provider with its fields for add.')
  }
  if (!isRecord(args.provider)) return failure('invalid_arguments', 'provider object is required for add.')
  const parsed = parseMutationFields(args.provider)
  if ('error' in parsed) return failure('invalid_arguments', parsed.error)
  const values = parsed.values
  if (!values.name || !values.baseUrl || (!values.models?.length && !values.embeddingModels?.length)) {
    return failure('invalid_arguments', 'provider.name, provider.baseUrl and provider.models are required (or embeddingModels when there are no chat models).')
  }
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  const pluginResolution = await resolvePluginForProtocol(values.apiProtocol)
  if ('failure' in pluginResolution) return pluginResolution.failure
  const resolvedPlugin = pluginResolution.plugin
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  const store = mainState.settingsStore
  if (!store) return failure('unavailable', 'Provider settings are unavailable.')
  const config = structuredClone(store.getProviders())
  const original = JSON.stringify(store.getProviders())
  const models = values.models ?? []
  const language = languageModels({ models })
  if (values.activeModel !== undefined && !language.includes(values.activeModel)) {
    return failure('target_not_found', 'activeModel must be a configured chat model on this provider.')
  }
  const id = newProviderId(config)
  const provider: AIProvider = {
    id,
    name: values.name,
    baseUrl: values.baseUrl,
    apiKey: values.apiKey ?? '',
    apiProtocol: values.apiProtocol ?? '',
    models,
    activeModel: values.activeModel ?? language[0] ?? '',
    ...(values.temperature !== undefined ? { temperature: values.temperature } : {}),
    ...(values.enableThinking !== undefined ? { enableThinking: values.enableThinking } : {}),
    ...(values.embeddingModels !== undefined ? { embeddingModels: values.embeddingModels } : {}),
    ...(values.catalogEdition !== undefined ? { catalogEdition: values.catalogEdition } : {})
  }
  const enabled = values.enabled !== false
  config.providers.push(provider)
  if (enabled) config.enabledProviderIds.push(id)
  if (!config.activeProviderId && enabled && language.length) config.activeProviderId = id

  if (JSON.stringify(store.getProviders()) !== original) {
    return failure('settings_changed', 'Provider settings changed while preparing this update. List providers again.')
  }
  const credentialError = applyCatalogChange(id, parsed.catalog)
  if (credentialError) return failure('unavailable', credentialError)
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  try {
    await publish(config)
  } catch {
    if (parsed.catalog) {
      try { mainState.providerCatalogCredentials?.remove(id) } catch { /* best effort */ }
    }
    return failure('save_failed', 'The tool could not verify the save. List providers before retrying.')
  }
  return {
    status: 'complete',
    action: 'add',
    providerId: id,
    changes: parsed.fields.length || 1,
    updated: parsed.fields,
    provider: {
      id,
      name: provider.name,
      baseUrl: displayBaseUrl(provider.baseUrl),
      apiProtocol: provider.apiProtocol ?? '',
      models: [...provider.models],
      activeModel: provider.activeModel,
      enabled
    },
    ...(resolvedPlugin ? { plugin: pluginSummaryOutput(resolvedPlugin) } : {})
  }
}

async function updateProvider (args: Record<string, unknown>, signal: AbortSignal | undefined, publish: Publish) {
  if (Object.keys(args).some(key => !['action', 'providerId', 'updates'].includes(key))) {
    return failure('invalid_arguments', 'Use providerId and updates for update.')
  }
  if (typeof args.providerId !== 'string' || !args.providerId.trim()) {
    return failure('invalid_arguments', 'providerId from list is required.')
  }
  if (!isRecord(args.updates) || !Object.keys(args.updates).length) {
    return failure('invalid_arguments', 'Supply at least one field in updates.')
  }
  const parsed = parseMutationFields(args.updates)
  if ('error' in parsed) return failure('invalid_arguments', parsed.error)
  const values = parsed.values
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  const pluginResolution = values.apiProtocol !== undefined
    ? await resolvePluginForProtocol(values.apiProtocol)
    : {}
  if ('failure' in pluginResolution) return pluginResolution.failure
  const resolvedPlugin = 'plugin' in pluginResolution ? pluginResolution.plugin : undefined
  const store = mainState.settingsStore
  if (!store) return failure('unavailable', 'Provider settings are unavailable.')
  const original = JSON.stringify(store.getProviders())
  const config = structuredClone(store.getProviders())
  const providerId = args.providerId.trim()
  const provider = config.providers.find(row => row.id === providerId)
  if (!provider) return failure('target_not_found', 'Call list to choose an existing provider ID.')

  const updated: string[] = []
  if (values.name !== undefined && values.name !== provider.name) {
    provider.name = values.name
    updated.push('name')
  }
  if (values.baseUrl !== undefined && values.baseUrl !== provider.baseUrl) {
    provider.baseUrl = values.baseUrl
    updated.push('baseUrl')
  }
  if (values.apiKey !== undefined && values.apiKey !== provider.apiKey) {
    provider.apiKey = values.apiKey
    updated.push('apiKey')
  }
  if (values.apiProtocol !== undefined && values.apiProtocol !== (provider.apiProtocol ?? '')) {
    provider.apiProtocol = values.apiProtocol
    updated.push('apiProtocol')
  }
  let modelsChanged = false
  if (values.models !== undefined && !sameJson(values.models, provider.models)) {
    provider.models = [...values.models]
    modelsChanged = true
    updated.push('models')
  }
  if (values.activeModel !== undefined) {
    if (!languageModels(provider).includes(values.activeModel)) {
      return failure('target_not_found', 'activeModel must be a configured chat model on this provider.')
    }
    if (values.activeModel !== provider.activeModel) {
      provider.activeModel = values.activeModel
      updated.push('activeModel')
    }
  } else if (modelsChanged && !languageModels(provider).includes(provider.activeModel)) {
    const fallback = languageModels(provider)[0] ?? ''
    if (fallback !== provider.activeModel) {
      provider.activeModel = fallback
      updated.push('activeModel')
    }
  }
  if (values.temperature !== undefined && values.temperature !== provider.temperature) {
    provider.temperature = values.temperature
    updated.push('temperature')
  }
  if (values.enableThinking !== undefined && values.enableThinking !== Boolean(provider.enableThinking)) {
    provider.enableThinking = values.enableThinking
    updated.push('enableThinking')
  }
  if (values.embeddingModels !== undefined && !sameJson(values.embeddingModels, provider.embeddingModels ?? [])) {
    provider.embeddingModels = values.embeddingModels
    updated.push('embeddingModels')
  }
  if (values.catalogEdition !== undefined && values.catalogEdition !== provider.catalogEdition) {
    provider.catalogEdition = values.catalogEdition
    updated.push('catalogEdition')
  }
  if (values.enabled !== undefined) {
    const wasEnabled = config.enabledProviderIds.includes(provider.id)
    if (values.enabled !== wasEnabled) {
      if (values.enabled) {
        config.enabledProviderIds.push(provider.id)
        if (!config.activeProviderId && languageModels(provider).length) config.activeProviderId = provider.id
      } else {
        const remaining = config.enabledProviderIds.filter(id => id !== provider.id)
        if (!remaining.length) {
          return failure('invalid_arguments', 'At least one provider must remain enabled.')
        }
        config.enabledProviderIds = remaining
        if (config.activeProviderId === provider.id) {
          const next = remaining
            .map(id => config.providers.find(row => row.id === id))
            .find((row): row is AIProvider => Boolean(row && languageModels(row).length)) ??
            remaining.map(id => config.providers.find(row => row.id === id)).find((row): row is AIProvider => Boolean(row))
          config.activeProviderId = next?.id ?? ''
        }
      }
      updated.push('enabled')
    }
  }

  if (!updated.length && !parsed.catalog) {
    return failure('no_changes', 'The requested values are already configured.')
  }
  if (parsed.catalog) {
    updated.push('catalogAccessKeyId', 'catalogSecretAccessKey')
  }
  if (JSON.stringify(store.getProviders()) !== original) {
    return failure('settings_changed', 'Provider settings changed while preparing this update. List providers again.')
  }
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  const previousCatalog = parsed.catalog ? captureCatalogCredentials(provider.id) : undefined
  const credentialError = applyCatalogChange(provider.id, parsed.catalog)
  if (credentialError) return failure('unavailable', credentialError)
  try {
    await publish(config)
  } catch {
    if (parsed.catalog) restoreCatalogCredentials(provider.id, previousCatalog)
    return failure('save_failed', 'The tool could not verify the save. List providers before retrying.')
  }
  return {
    status: 'complete',
    action: 'update',
    providerId: provider.id,
    changes: updated.length,
    updated,
    provider: {
      id: provider.id,
      name: provider.name,
      baseUrl: displayBaseUrl(provider.baseUrl),
      apiProtocol: provider.apiProtocol ?? '',
      models: [...provider.models],
      activeModel: provider.activeModel,
      enabled: config.enabledProviderIds.includes(provider.id)
    },
    ...(resolvedPlugin ? { plugin: pluginSummaryOutput(resolvedPlugin) } : {})
  }
}

async function deleteProvider (args: Record<string, unknown>, signal: AbortSignal | undefined, publish: Publish) {
  if (Object.keys(args).some(key => !['action', 'providerId'].includes(key))) {
    return failure('invalid_arguments', 'Use providerId for delete.')
  }
  if (typeof args.providerId !== 'string' || !args.providerId.trim()) {
    return failure('invalid_arguments', 'providerId from list is required.')
  }
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  const store = mainState.settingsStore
  if (!store) return failure('unavailable', 'Provider settings are unavailable.')
  const original = JSON.stringify(store.getProviders())
  const config = structuredClone(store.getProviders())
  const providerId = args.providerId.trim()
  const index = config.providers.findIndex(row => row.id === providerId)
  if (index < 0) return failure('target_not_found', 'Call list to choose an existing provider ID.')
  config.providers.splice(index, 1)
  config.enabledProviderIds = config.enabledProviderIds.filter(id => id !== providerId)
  if (config.activeProviderId === providerId) {
    const remaining = config.providers
    const enabled = config.enabledProviderIds
      .map(id => remaining.find(row => row.id === id))
      .filter((row): row is AIProvider => Boolean(row))
    const fallback = enabled.find(row => languageModels(row).length) ??
      enabled[0] ??
      remaining.find(row => languageModels(row).length) ??
      remaining[0]
    config.activeProviderId = fallback?.id ?? ''
    if (config.activeProviderId && !config.enabledProviderIds.includes(config.activeProviderId)) {
      config.enabledProviderIds = [config.activeProviderId, ...config.enabledProviderIds]
    }
  }
  if (JSON.stringify(store.getProviders()) !== original) {
    return failure('settings_changed', 'Provider settings changed while preparing this update. List providers again.')
  }
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  const previousCatalog = captureCatalogCredentials(providerId)
  try { mainState.providerCatalogCredentials?.remove(providerId) } catch { /* stale secure entry is harmless */ }
  try {
    await publish(config)
  } catch {
    restoreCatalogCredentials(providerId, previousCatalog)
    return failure('save_failed', 'The tool could not verify the save. List providers before retrying.')
  }
  return { status: 'complete', action: 'delete', providerId, changes: 1, updated: ['delete'] }
}

async function setDefaultProvider (args: Record<string, unknown>, signal: AbortSignal | undefined, publish: Publish) {
  if (Object.keys(args).some(key => !['action', 'providerId'].includes(key))) {
    return failure('invalid_arguments', 'Use providerId for set_default.')
  }
  if (typeof args.providerId !== 'string' || !args.providerId.trim()) {
    return failure('invalid_arguments', 'providerId from list is required.')
  }
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  const store = mainState.settingsStore
  if (!store) return failure('unavailable', 'Provider settings are unavailable.')
  const original = JSON.stringify(store.getProviders())
  const config = structuredClone(store.getProviders())
  const providerId = args.providerId.trim()
  const provider = config.providers.find(row => row.id === providerId)
  if (!provider) return failure('target_not_found', 'Call list to choose an existing provider ID.')
  if (!languageModels(provider).length) {
    return failure('target_not_found', 'The default provider must have at least one configured chat model.')
  }
  const enabled = config.enabledProviderIds.includes(providerId)
  if (config.activeProviderId === providerId && enabled) {
    return failure('no_changes', 'This is already the default provider.')
  }
  config.activeProviderId = providerId
  if (!enabled) config.enabledProviderIds = [providerId, ...config.enabledProviderIds]
  if (JSON.stringify(store.getProviders()) !== original) {
    return failure('settings_changed', 'Provider settings changed while preparing this update. List providers again.')
  }
  if (signal?.aborted) return failure('cancelled', 'The request was cancelled before saving.')
  try {
    await publish(config)
  } catch {
    return failure('save_failed', 'The tool could not verify the save. List providers before retrying.')
  }
  return { status: 'complete', action: 'set_default', providerId, changes: 1, updated: ['activeProviderId'] }
}

export function canManageProviderConfig (runtime: { deniedToolNames: string[]; allowedToolNames: string[] }) {
  return !runtime.deniedToolNames.includes('manage_providers') &&
    (!runtime.allowedToolNames.length || runtime.allowedToolNames.includes('manage_providers'))
}

export function providerConfigTool (request: AIConfigInput | undefined, signal: AbortSignal | undefined,
  publish: Publish, allowMutations = true): CustomToolRegistration {
  return {
    definition: {
      name: 'manage_providers',
      description: 'List and configure AI model providers in app settings: add, update, delete or set the default provider. Can change credentials, endpoints, protocols, model lists, reasoning defaults and embedding models. apiProtocol accepts "", openai-chat, openai-responses, anthropic, or plugin:<id> for an installed provider plugin (kind "provider" with capability "provider.chat"; prefer enabled plugins). Never returns stored secrets. Mutating actions require user approval.' +
        (allowMutations ? '' : ' This run is read-only: only list is available.'),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: allowMutations ? ['list', 'add', 'update', 'delete', 'set_default'] : ['list'] },
          providerId: { type: 'string', description: 'Exact existing provider ID from list. Required for update, delete and set_default.' },
          provider: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'baseUrl'],
            properties: providerProperties
          },
          updates: {
            type: 'object',
            additionalProperties: false,
            minProperties: 1,
            properties: providerProperties
          }
        }
      }
    },
    handler: async args => {
      const action = args.action
      if (action === 'list') return await listProviders(request)
      if (!allowMutations) {
        return failure('unavailable', 'Provider configuration changes are available from a local main chat or Settings → Model providers.')
      }
      if (action === 'add') return await addProvider(args, signal, publish)
      if (action === 'update') return await updateProvider(args, signal, publish)
      if (action === 'delete') return await deleteProvider(args, signal, publish)
      if (action === 'set_default') return await setDefaultProvider(args, signal, publish)
      return failure('invalid_arguments', 'action must be list, add, update, delete or set_default.')
    }
  }
}

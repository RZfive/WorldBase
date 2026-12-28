import { languageModels } from '../../shared/generation-models'
import type { CatalogMove } from './useCatalogDrag'

export interface CatalogTarget {
  providerId: string
  providerName: string
  model?: string
  enableProviderId?: string
}

// Each picker sees a different subset of the saved catalog. Move only its
// visible slots so, for example, a hidden image model keeps its position.
function moveVisible<T> (rows: T[], key: (row: T) => string, visible: string[], move: CatalogMove): boolean {
  if (move.from === move.to) return false
  const ids = new Set(visible)
  const items = rows.filter(row => ids.has(key(row)))
  const from = items.findIndex(row => key(row) === move.from)
  if (from < 0) return false
  const [item] = items.splice(from, 1)
  const target = items.findIndex(row => key(row) === move.to)
  if (target < 0) return false
  const to = target + Number(move.side === 'after')
  if (from === to) return false
  items.splice(to, 0, item)
  let index = 0
  for (let i = 0; i < rows.length; i++) {
    if (ids.has(key(rows[i]))) rows[i] = items[index++]
  }
  return true
}

export function moveProviders (config: AIProvidersConfig, visible: string[], move: CatalogMove): boolean {
  if (!moveVisible(config.providers, row => row.id, visible, move)) return false
  const enabled = new Set(config.enabledProviderIds)
  config.enabledProviderIds = config.providers.map(row => row.id).filter(id => enabled.has(id))
  return true
}

// Settings combines endpoints and embeddings in one row per ID. The extra
// order is only necessary if an embedding-only row is interleaved.
export function catalogModelNames (provider: AIProviderConfig): string[] {
  const ids = new Set([...provider.models, ...(provider.embeddingModels ?? []).map(row => row.id)])
  const ordered = provider.modelOrder?.filter(id => ids.delete(id)) ?? []
  return ordered.concat([...ids])
}

export function moveModels (provider: AIProviderConfig, visible: string[], move: CatalogMove): boolean {
  const order = catalogModelNames(provider)
  if (!moveVisible(order, id => id, visible, move)) return false
  const endpoints = new Set(provider.models)
  provider.models = order.filter(id => endpoints.has(id))
  if (provider.embeddingModels?.length) {
    const embeddings = new Map(provider.embeddingModels.map(row => [row.id, row]))
    provider.embeddingModels = order.filter(id => embeddings.has(id)).map(id => embeddings.get(id)!)
  }
  if (provider.models.some((id, i) => id !== order[i])) provider.modelOrder = order
  else delete provider.modelOrder
  return true
}

// The existing default-provider policy can re-enable a disabled gateway.
// Name it before confirmation and refuse an unconfirmed switch after a refresh.
export function providerToEnable (config: AIProvidersConfig, target: CatalogTarget) {
  if (config.activeProviderId !== target.providerId) return
  const enabled = new Set(config.enabledProviderIds)
  let backup: AIProviderConfig | undefined
  for (const provider of config.providers) {
    const chat = languageModels(provider)
    if (provider.id === target.providerId) {
      if (target.model !== undefined && chat.some(id => id !== target.model)) return
    } else if (chat.length) {
      if (enabled.has(provider.id)) return
      backup ??= provider
    }
  }
  return backup
}

export function deleteCatalogEntry (config: AIProvidersConfig, target: CatalogTarget): boolean {
  const { providerId, model } = target
  const provider = config.providers.find(row => row.id === providerId)
  if (!provider || provider.name !== target.providerName) return false
  const enable = providerToEnable(config, target)
  if (enable && enable.id !== target.enableProviderId) return false
  if (model !== undefined) {
    if (!provider.models.includes(model)) return false
    // The picker never lists embedding-only entries. A separate embedding
    // configuration with the same ID must remain available to memory.
    provider.models = provider.models.filter(id => id !== model)
    if (provider.modelOrder && !provider.embeddingModels?.some(row => row.id === model)) {
      provider.modelOrder = provider.modelOrder.filter(id => id !== model)
    }
    delete provider.modelCapabilities?.[model]
    delete provider.modelContextWindows?.[model]
    delete provider.modelCalibrations?.[model]
    const remaining = languageModels(provider)
    if (!remaining.includes(provider.activeModel)) provider.activeModel = remaining[0] ?? ''
    if (provider.activeModel) return true
  } else {
    config.providers = config.providers.filter(row => row.id !== providerId)
    config.enabledProviderIds = config.enabledProviderIds.filter(id => id !== providerId)
  }

  if (config.activeProviderId === providerId) {
    if (enable) config.enabledProviderIds.unshift(enable.id)
    config.activeProviderId = config.providers.find(row =>
      config.enabledProviderIds.includes(row.id) && languageModels(row).length)?.id ?? ''
  }
  return true
}

// The views have filtered or enriched rows. Persist a fresh, unfiltered IPC
// snapshot instead so ordering never rewrites prices or other model settings.
export async function updateCatalog (change: (config: AIProvidersConfig) => boolean, failureMessage: string): Promise<void> {
  const api = window.electronAPI
  if (!api?.getProviders || !api.saveProviders) throw new Error(failureMessage)
  const config = structuredClone(await api.getProviders())
  if (!change(config)) return
  const result = await api.saveProviders(config)
  if (result?.success === false) throw new Error(failureMessage)
}

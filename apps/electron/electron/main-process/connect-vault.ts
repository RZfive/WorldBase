import type { Binding, ConnectRequest, VaultEntry, VaultResult } from '../../src/shared/connect.js'
import type { AIProvider, AIProvidersConfig } from '../../src/main/settings/settings-store.js'

export type VaultStore = {
  load(): AIProvidersConfig
  save(config: AIProvidersConfig): Promise<void>
}
type Context = {
  call(input: ConnectRequest): Promise<unknown>
  vault: VaultStore
  trusted(): boolean
  t(key: string): string
  confirm(message: string, detail: string, action: string): Promise<void>
  invalid(): never
  printable(name: string): string
}

function preview (p: AIProvider, account: string): VaultEntry | null {
  if (p.id.startsWith('wbk-') && !p.id.startsWith(`wbk-${account}-`)) return null
  const apiProtocol = p.apiProtocol || p.detectedApiProtocol || ''
  if (!['', 'openai-chat', 'openai-responses', 'anthropic'].includes(apiProtocol)) return null
  if (!p.apiKey || !p.id || !p.name.trim() || !URL.canParse(p.baseUrl)) return null
  const url = new URL(p.baseUrl)
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(p.baseUrl)) return null
  const { id, name, baseUrl, activeModel } = p
  if ([id, name, baseUrl, activeModel].some(s => /\p{Cc}/u.test(s) || (p.apiKey.length >= 6 && s.includes(p.apiKey)))) return null
  return { id, name, baseUrl, apiProtocol, activeModel }
}

function install (config: AIProvidersConfig, entry: AIProvider, t: Context['t']): AIProvidersConfig {
  const existing = config.providers.find(p => p.id === entry.id)
  if (existing) {
    if (existing.baseUrl !== entry.baseUrl || (existing.apiProtocol ?? '') !== entry.apiProtocol ||
      existing.detectedApiProtocol?.startsWith('plugin:')) throw new Error(t('connect.vaultDestinationChanged'))
    return { ...config, providers: config.providers.map(p => p === existing ? { ...p, apiKey: entry.apiKey } : p) }
  }
  const { id, name, baseUrl, apiProtocol, activeModel, apiKey } = entry
  const value = { id, name, baseUrl, apiProtocol, apiKey, activeModel, models: activeModel ? [activeModel] : [] }
  return {
    providers: [...config.providers, value],
    enabledProviderIds: [...config.enabledProviderIds, id],
    activeProviderId: config.activeProviderId || id
  }
}

// The renderer can request a saved provider by id. It supplies neither the
// provider configuration nor the destination for a restored API key.
export async function vaultAction (
  input: ConnectRequest & { spaceId: string },
  { vault, call, trusted, t, confirm, invalid, printable }: Context
): Promise<VaultResult> {
  const { spaceId, action, sourceId, entryId, revision, recovery, newRecovery, confirmation, expectedUrl } = input
  if (typeof action !== 'string' || 'source' in input || 'transfer' in input || 'apiKey' in input) return invalid()
  const base: ConnectRequest = { op: 'vault', spaceId, action }
  async function run (params: ConnectRequest) {
    const result = await call(params) as VaultResult
    if (!trusted() || !result || 'transfer' in result || 'apiKey' in result) return invalid()
    return result
  }
  if (action === 'status' || action === 'generate') return run(base)
  if (action === 'unlock') return run({ ...base, revision, recovery })
  const { accounts } = await call({ op: 'accounts' }) as { accounts: Binding[] }
  const account = accounts.find(b => b.spaceId === spaceId)?.account
  if (!account || !trusted()) return invalid()
  const identity = printable(account.name) + '\n' + account.id
  const display = (p: VaultEntry) => [identity, printable(p.name), new URL(p.baseUrl).href].join('\n')
  const ask = async (key: string, details: string) => confirm(t('connect.' + key), details, t('connect.confirm'))
  if (action === 'sources') {
    const sources = vault.load().providers.map(p => preview(p, account.id)).filter((p): p is VaultEntry => !!p)
    return { sources }
  }
  if (action === 'clear') {
    if (confirmation !== account.id.slice(-8)) return invalid()
    await ask('vaultClear', identity + '\n\n' + t('connect.vaultClearWarning'))
    return run({ ...base, revision, confirmation })
  }
  if (typeof recovery !== 'string' || !Number.isSafeInteger(revision)) return invalid()
  if (action === 'put') {
    const p = vault.load().providers.find(item => item.id === sourceId)
    const item = p && preview(p, account.id)
    if (!p || !item || item.baseUrl !== expectedUrl) return invalid()
    await ask('vaultUpload', display(item) + '\n\n' + t('connect.vaultUploadDetail'))
    const current = vault.load().providers.find(provider => provider.id === sourceId)
    if (!current || current.apiKey !== p.apiKey || JSON.stringify(preview(current, account.id)) !== JSON.stringify(item)) {
      throw new Error(t('connect.vaultDestinationChanged'))
    }
    const { name, baseUrl, apiProtocol, activeModel } = item
    return run({ ...base, revision, recovery, sourceId, source: { name, baseUrl, apiProtocol, activeModel, apiKey: p.apiKey } })
  }
  if (action === 'rotate') {
    await ask('vaultRotate', identity + '\n\n' + t('connect.vaultRotateWarning'))
    return run({ ...base, revision, recovery, newRecovery })
  }
  if (typeof entryId !== 'string') return invalid()
  if (action === 'remove') {
    const state = await run({ ...base, action: 'unlock', revision, recovery })
    const item = state.entries?.find(p => p.id === entryId)
    if (!item) return invalid()
    await ask('vaultRemove', display(item) + '\n\n' + t('connect.vaultRemoveWarning'))
    return run({ ...base, revision, recovery, entryId })
  }
  if (action !== 'import' || typeof expectedUrl !== 'string') return invalid()
  const { transfer: p } = await call({ ...base, revision, recovery, entryId, expectedUrl }) as { transfer: AIProvider }
  if (!p || p.id !== `wbk-${account.id}-${entryId}` || !trusted()) return invalid()
  const item = preview(p, account.id)
  if (!item || item.baseUrl !== expectedUrl) return invalid()
  await ask('vaultImport', display(item) + '\n\n' + t('connect.vaultImportDetail'))
  if (!trusted()) return invalid()
  await vault.save(install(vault.load(), p, t))
  return { saved: true }
}

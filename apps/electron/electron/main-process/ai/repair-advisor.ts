import { parseProviderModelMetadata } from '../../../src/main/settings/provider-model-service.js'
import { languageModels } from '../../../src/shared/generation-models.js'
import { getMessageText } from '../chat-message-utils.js'
import { mainState } from '../state.js'

const vocabulary = /\b(?:resolution|pixels?|1080p|720p|480p|duration|seconds?|length|frames?|seed|voice|speaker|id|model|value|field|argument|parameter|unsupported|invalid|unknown|out of range|required|must be|not supported|not allowed|exceeds|maximum|minimum|only|allowed|for|with|when|at|cannot|combine|compatible|incompatible|and|or)\b|分辨率|时长|秒|种子|音色|发音人|参数|只支持|不支持|无效|不能|必须|超出|范围|取值/gi

type Repair = 'duration' | 'resolution' | 'seed' | 'omitVoice' | 'defaultVoice'

// Ambiguous *pre-acceptance* errors only. The advisor can rank local fixes,
// never construct an API request, provide a parameter value or authorize a retry.
export async function chooseRepair<T extends Repair> (reason: string, candidates: T[]): Promise<T | undefined> {
  const engine = mainState.rustHarnessEngine
  const store = mainState.settingsStore
  if (!engine || !store || !candidates.length) return
  try {
    const config = store.getProviders()
    const provider = config.providers.find(row => row.id === config.activeProviderId)
    if (!provider?.apiKey || !config.enabledProviderIds.includes(provider.id)) return
    const model = provider.activeModel
    const facts = provider.modelCalibrations?.[model]
    // A missing price, an estimator fallback or a user-entered zero is not
    // evidence that the additional analysis is free.
    if (!languageModels(provider).includes(model) || facts?.pricingSource !== 'catalog' ||
      facts.pricing?.inputPerMillion !== 0 || facts.pricing.outputPerMillion !== 0 ||
      facts.pricing.cacheReadPerMillion || store.getCostSettings().modelPricing.some(row => row.model === model)) return
    const signals = reason.toLowerCase().replaceAll('_', ' ').match(vocabulary)?.slice(0, 36)
    const harness = mainState.rustHarness
    if (!signals?.length || !harness?.isAvailable()) return
    // Do not authorize a new model call from a possibly stale cached rate.
    const timeout = AbortSignal.timeout(8000)
    const { catalog } = await Promise.race([
      harness.fetchProviderCatalog({ baseUrl: provider.baseUrl, apiKey: provider.apiKey,
        apiProtocol: provider.apiProtocol || provider.detectedApiProtocol, catalogEdition: provider.catalogEdition }),
      new Promise<never>((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason), { once: true }))
    ])
    const current = parseProviderModelMetadata(catalog, provider.baseUrl)[model]?.pricing
    if (current?.inputPerMillion !== 0 || current.outputPerMillion !== 0 || current.cacheReadPerMillion ||
      JSON.stringify(config) !== JSON.stringify(store.getProviders()) || timeout.aborted) return
    const reply = await engine.chat([{ role: 'user', content: JSON.stringify({ signals, candidates }) }], {
      providerConfig: {
        providerId: provider.id, model, apiKey: provider.apiKey, baseUrl: provider.baseUrl,
        apiProtocol: provider.apiProtocol || provider.detectedApiProtocol,
        enableThinking: false, reasoningEffort: 'none'
      },
      sideChat: true, codingMode: false, planModeActive: false, persistentReasoning: false,
      targetProjectId: null, workspaceRoot: null, memoryScopes: [], memoryQuery: '', inheritActiveSkills: false,
      allowedToolNames: ['__repair_no_tools__'], allowedMcpServerIds: [], abortSignal: timeout,
      systemPromptSections: [
        'Diagnose one rejected media request from ordered validation keywords. Select one listed repair only if clearly supported. duration shortens the clip, resolution lowers it, seed removes an unsupported seed. Use omitVoice for an unsupported field, defaultVoice for an unsupported value. Return exactly one candidate name or stop. No tools.'
      ]
    })
    const choice = getMessageText(reply.content).trim()
    return candidates.find(field => field === choice)
  } catch {
    // Do not replace the original failure with an advisor error.
    return
  }
}

export async function ambiguousVideoRepair (reason: string, available: Array<'duration' | 'resolution' | 'seed'>) {
  if (/\b(?:aspect[-_ ]?)?ratio\b|audio|reference|input image|first frame|首帧|参考|画幅|比例|音频|声音/i.test(reason)) return
  const fields = {
    duration: /\b(?:duration|seconds?|length)\b|时长/i,
    resolution: /\b(?:resolution|pixels?|1080p|720p|480p)\b|分辨率/i,
    seed: /\bseed\b|随机种子/i
  }
  return chooseRepair(reason, available.filter(field => fields[field].test(reason.replaceAll('_', ' '))))
}

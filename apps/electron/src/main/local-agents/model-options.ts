import { LOCAL_CLI_REASONING_EFFORTS, type LocalAgentKind, type LocalCliRunOptions } from '../../shared/local-agent-types.js'
import { t } from '../i18n/main-i18n.js'

export function normalizeLocalCliRunOptions (kind: LocalAgentKind, options: unknown): LocalCliRunOptions {
  if (options == null) return {}
  const invalid = () => new Error(t('mainDialog.roomWorkerInvalidModelSettings'))
  if (typeof options !== 'object' || Array.isArray(options)) throw invalid()
  const { modelId, reasoningEffort } = options as Record<string, unknown>
  if ((modelId != null && typeof modelId !== 'string') || (reasoningEffort != null && typeof reasoningEffort !== 'string')) throw invalid()
  const model = modelId?.trim()
  const effort = reasoningEffort?.trim()
  if ((model && (model.length > 200 || /\s|\p{Cc}/u.test(model)))
    || (effort && (kind === 'opencode'
      ? !/^[\w.-]{1,64}$/u.test(effort)
      : !LOCAL_CLI_REASONING_EFFORTS[kind].some(level => level === effort)))) throw invalid()
  return { ...(model ? { modelId: model } : {}), ...(effort ? { reasoningEffort: effort } : {}) }
}

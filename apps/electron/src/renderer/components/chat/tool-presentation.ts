import type { ComposerTranslation } from 'vue-i18n'
import { displayText } from '../../../shared/tool-display-text.js'
import { isToolFactKey, type ToolFact } from '../../../shared/tool-run-details.js'
import { approvalFailureHint } from './auth-i18n'
import { translateProgressEntry } from './progress-i18n'
import { describeResult, describeTool, toolRunStatus } from './tool-labels'
import type { ToolProgressEntry, ToolRun } from './types'

export const toolIcons = { read: 'document', edit: 'pencil', run: 'code', search: 'search', web: 'globe', other: 'wrench' }

function formatFact ({ key, value }: ToolFact, t: ComposerTranslation): string {
  if (!isToolFactKey(key) || (typeof value !== 'string' && !Number.isSafeInteger(value))) return ''
  if (key === 'state' && /^(queued|running|completed|failed|cancelled|pending|ready|stopped|applied|posted|stored|deleted|unchanged|verified|unverified)$/.test(String(value))) {
    return t('chatUi.toolTrace.state.' + value)
  }
  return t('chatUi.toolTrace.facts.' + key, { count: value })
}

export function toolFacts (run: ToolRun, t: ComposerTranslation) {
  const description = describeTool(run, t)
  const input = run.input?.map(fact => formatFact(fact, t)).filter(Boolean) ?? []
  const output = run.output?.map(fact => formatFact(fact, t)).filter(Boolean) ?? []
  const stats = describeResult(run.stats, t)
  if (stats) output.unshift(stats)
  let target = description.target
  // Keep the full identifying text for the expanded view, even when the
  // short summary was clipped for history search.
  if (target.endsWith('…') && run.input?.[0]?.key === 'target') target = input.shift() || target
  if (run.media?.length) {
    for (const media of run.media) {
      if (media.id) output.push(t('chatUi.toolTrace.mediaId', { id: media.id }))
    }
  }
  return { ...description, target, input, output }
}

// Legacy progress can contain a serialized receipt or raw permission args.
// Only show the diagnostic itself. Keep the approval in its own request card.
function diagnosticText (detail: string | undefined): string {
  if (!detail || /-----BEGIN .*PRIVATE KEY-----/.test(detail)) return ''
  let message = detail
  if (/^\s*(?:\{|\[\s*[{"\[])/.test(detail)) {
    try {
      if (detail.length > 262144) return ''
      const data = JSON.parse(detail)
      message = data?.error?.message || data?.error || data?.message || ''
    } catch { return '' }
  }
  if (typeof message !== 'string' || /data:[^;\s]+;base64,/.test(message)) return ''
  return displayText(message)
}

export function toolProgress (step: ToolProgressEntry, t: ComposerTranslation, toolName?: string) {
  if (step.stage === 'permission') return { stage: t('chatUi.operationAuth'), detail: '' }
  const { stage, detail } = translateProgressEntry(step, t)
  const message = diagnosticText(detail)
  return step.stage === 'error'
    ? { stage: t('chatUi.toolStageError'), detail: approvalFailureHint(message, t, toolName) }
    : { stage, detail: message }
}

export function commandFailure (run: ToolRun, t: ComposerTranslation): string {
  return approvalFailureHint(diagnosticText(run.command?.error), t, run.name)
}

function compact (value: string): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > 180 ? text.slice(0, 179).trimEnd() + '…' : text
}

/** A single row and the group header use the same priority for evidence.
 * Only the latest step is read while collapsed, even for a long trace. */
export function describeRun (run: ToolRun, t: ComposerTranslation) {
  const { action, category, target, input, output } = toolFacts(run, t)
  const last = run.progress?.at(-1)
  const step = last && last.stage !== 'permission' ? toolProgress(last, t, run.name) : undefined
  const failed = toolRunStatus(run) === 'failed'
  const cmd = run.command
  const exit = cmd?.exitCode == null ? '' : t('chatUi.progressDetailExitCode', { code: cmd.exitCode })
  const diagnostic = failed && (diagnosticText(cmd?.stderr?.trim().split('\n', 1)[0]) ||
    commandFailure(run, t) || (run.status === 'failed' && step?.detail))
  const progress = step?.detail || (step && step.stage !== t('chatUi.toolStatusCompleted') ? step.stage : '')
  const primary = target || input.shift() || ''
  const result = run.media?.length ? [] : output.filter(text => text !== primary).slice(0, 3)
  const evidence = cmd ? [exit, diagnostic || cmd.cwd || progress]
    : diagnostic ? [diagnostic]
      : result.length ? result : [progress, ...input].filter(text => text && !primary.includes(text) && text !== action).slice(0, 2)
  const hint = compact(evidence.filter(Boolean).join(' · '))
  return { action, category, target: primary || hint, hint: primary ? hint : '' }
}

/** Local Bot history can be searched using the same labels and bounded
 * facts the row actually displays, without indexing raw tool payloads. */
export function toolSearchFields (run: ToolRun, t: ComposerTranslation) {
  const { action, target, input, output } = toolFacts(run, t)
  return [run.name, action, run.callId, target, ...input, ...output]
}

export function openableFilePath ({ name, filePath, summary }: ToolRun) {
  if (filePath?.trim()) return filePath.trim()
  if (!/^(read|write|edit|patch|delete)_workspace_file$/.test(name)) return ''
  if (!summary || /…|\[redacted\]|:\/\/|^data:/i.test(summary)) return ''
  return summary.trim().replace(/ · (?:replace_all|\d+ patch(?:es)?)$/, '').replace(/:\d+$/, '')
}

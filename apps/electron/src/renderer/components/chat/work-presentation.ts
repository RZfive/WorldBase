import type { ComposerTranslation } from 'vue-i18n'
import { displayText } from '../../../shared/tool-display-text.js'
import { describeRun } from './tool-presentation'
import type { summarizeWork } from './work-summary'
import type { WorkBurstBlock } from './message-segments'

type WorkSummary = ReturnType<typeof summarizeWork>
type WebBlock = Extract<WorkBurstBlock, { kind: 'web_fetch' | 'web_search' }>

export function webHost (url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' }
}

export function webHint (block: WebBlock, t: ComposerTranslation) {
  if (block.kind === 'web_search') {
    if (block.access === 'blocked') return t('chatUi.webSearchUnavailableHint')
    const sources = new Set(block.results.map(item => webHost(item.url)).filter(Boolean))
    return [...sources].slice(0, 3).join(' · ') || block.engine
  }
  const result = block.result
  const host = result.title ? webHost(result.final_url || result.url) : ''
  const outcome = result.ok ? (block.query || result.content_type)
    : displayText(result.error).slice(0, 140)
  return [host, outcome, result.truncated && t('chatUi.contentTruncated')].filter(Boolean).join(' · ')
}

function describeStep (block: WorkSummary['latest'], t: ComposerTranslation) {
  if (!block) return { detail: '', hint: '' }
  if (block.kind === 'thinking') return { detail: t('chatUi.thinkingStreaming'), hint: '' }
  if (block.kind === 'tool') {
    const { action, target, hint } = describeRun(block.toolRun, t)
    return { detail: [action, target].filter(Boolean).join(' '), hint }
  }
  const detail = block.kind === 'web_search'
    ? t('chatUi.toolVerbWebSearch') + ' ' + block.query
    : t('chatUi.toolVerbFetch') + ' ' + (block.result.title || webHost(block.result.url))
  return { detail, hint: webHint(block, t) }
}

// Don't turn a mixed burst into just a set of counters. Keep one actual
// invocation visible without walking or rendering the entire collapsed log.
export function describeWork (summary: WorkSummary, live: boolean, t: ComposerTranslation) {
  const { current, latest, categories, total, failures } = summary
  const step = describeStep(latest, t)
  if (live && current) {
    if (current.kind === 'thinking') return { detail: t('chatUi.thinkingStreaming'), hint: step.detail }
    return describeStep(current, t)
  }
  if (total <= 1) return step
  const groups = Object.entries(categories).filter(([, count]) => count > 0)
  const detail = groups.length > 1
    ? groups.map(([key, count]) => t('chatUi.workCategories.' + key, { count })).join(' · ')
    : step.detail
  const failed = failures.at(-1)
  if (failed) {
    const issue = describeStep(failed.block, t)
    const action = detail === issue.detail ? '' : issue.detail
    return { detail, hint: [t('chatUi.toolStatusFailed'), action, issue.hint].filter(Boolean).join(' · ') }
  }
  if (detail === step.detail) return step
  return { detail, hint: [step.detail, step.hint].filter(Boolean).join(' · ') }
}

import type { ComposerTranslation } from 'vue-i18n'
import type { LongTermGoalRun, LongTermGoalRunToolRun } from '../../../../shared/long-term-goal-types'
import type { BotAcceptanceCheck, BotAcceptanceCheckResult } from '../../../../shared/bot-acceptance-types'
import { displayText } from '../../../../shared/tool-display-text.js'
import { commandTools } from '../../../../shared/tool-run-details.js'
import { toolRunStatus } from '../tool-labels'
import { describeRun, toolProgress } from '../tool-presentation'
import { botRunStopped, botRunSummary } from './bot-report'

// Old plans often included the implementation in parentheses. Keep the full
// plan accessible, including any conditions omitted from the short label.
const implementation = /\b(?:SQL|POST|GET|PUT|PATCH|DELETE|app__\w+|mcp__\w+)\b/
const diagnostic = /(?:\b(?:app__|mcp__|long_term_goal_)\w+|\bSELECT\s+[\s\S]*?\bFROM\b|\b(?:INSERT INTO|DELETE FROM|UPDATE \w+ SET)\b|\/(?:Users|home|private|var|tmp)\/|[A-Z]:\\|^`{3}|^\s*[\[{]["{])/i

export function botPlanPreview (value?: string): string {
  const text = value?.trim() || ''
  const short = text.replace(/[（(][^()（）]+[)）]/g, note => implementation.test(note) ? '' : note).trim()
  // Keep the first action when the rest is a multi-step implementation note.
  const first = short.split(/[；;。\n]/, 1)[0]
  const preview = short.length > 54 && first.length >= 10 ? first : short
  if (diagnostic.test(preview)) return ''
  return preview.length > 70 ? preview.slice(0, 69).trimEnd() + '…' : preview
}

export function botPlainText (value?: string): string {
  const text = displayText(value).trim()
  return diagnostic.test(text) ? '' : text
}

export function botStepPreview (tool: LongTermGoalRunToolRun, t: ComposerTranslation) {
  const { action, category, target, hint } = describeRun(tool, t)
  const failed = toolRunStatus(tool) === 'failed'
  const method = tool.name === 'call_project_api' && target.match(/^(GET|HEAD|POST|PUT|PATCH|DELETE)\b/i)?.[1].toUpperCase()
  let title = action
  if (tool.name === 'query_project_database' || tool.name === 'app__worldbase_data__project_query') title = t('chatUi.botRun.lookup')
  else if (method) title = t('chatUi.botRun.' + (method === 'GET' || method === 'HEAD' ? 'read' : method === 'DELETE' ? 'remove' : 'send'))
  let detail = target
  if (tool.command || commandTools.includes(tool.name) || method || tool.name.startsWith('long_term_goal_') ||
    tool.name.startsWith('app__') || /^proj_[a-z0-9_-]+$/i.test(target)) detail = ''
  else if (/^https?:\/\//i.test(target)) detail = URL.parse(target)?.hostname || ''
  else if (category === 'read' || category === 'edit') detail = (tool.filePath || target).split(/[\\/]/).at(-1) || ''
  const result = tool.output?.find(fact => fact.key === 'rows' || fact.key === 'items')
  if (result && typeof result.value === 'number' && !failed && !tool.filePath) {
    detail = t('chatUi.toolTrace.facts.' + result.key, { count: result.value })
  }
  const last = failed && tool.progress?.at(-1)
  const state = tool.output?.find(fact => fact.key === 'state')?.value
  const outcome = state === 'verified' || state === 'unverified' || state === 'unchanged'
    ? t('chatUi.toolTrace.state.' + state) : ''
  const reason = failed ? botPlainText((last && toolProgress(last, t, tool.name).detail) || hint) : outcome
  const subject = botPlainText(detail)
  return { action: title, target: subject || reason, hint: subject && subject !== reason ? reason : '', category }
}

/** The chat shows the most recent work. Keep an earlier failure visible
 * even if the Bot then saved its report or finished other steps. */
export function botRecentSteps (run: LongTermGoalRun) {
  const steps = (run.toolRuns || []).filter(step => step.status !== 'completed' ||
    !['long_term_goal_get_context', 'long_term_goal_record_run_result', 'finish_task', 'search_tools'].includes(step.name))
  const recent = steps.slice(-3)
  const important = steps.findLast(step => toolRunStatus(step) === 'running') ||
    (run.status === 'failed' && steps.findLast(step => toolRunStatus(step) === 'failed'))
  if (important && !recent.includes(important)) recent[0] = important
  return recent
}

export function botCheckLabel (item: BotAcceptanceCheck | BotAcceptanceCheckResult, t: ComposerTranslation) {
  const description = botPlainText(item.description)
  if (description) return description
  // A saved result may predate the current check, even when the ID matches.
  const path = 'path' in item ? item.path : 'detail' in item
    ? /^(?:exists: |not found: |pattern (?:matched|not found) in )(.+)$/.exec(item.detail)?.[1] : ''
  const subject = 'url' in item ? URL.parse(item.url)?.hostname : path?.split(/[\\/]/).at(-1)
  return [t('chatUi.bot.preferences.acceptanceKind_' + item.kind), subject].filter(Boolean).join(' · ')
}

export function botCheckState (item: BotAcceptanceCheckResult) {
  if (item.detail === '执行未运行验收检查' || item.detail === 'cancelled') return 'skipped'
  return item.passed ? 'passed' : 'failed'
}

export function botRunGap (run: LongTermGoalRun) {
  // Host-generated check diagnostics include check IDs and command output.
  // The individual results are available separately in this run's report.
  const gap = run.gapToGoal || ''
  return run.acceptanceChecks ? gap.split('验收检查未通过（')[0].trim() : gap
}

export function botRunOverview (run: LongTermGoalRun, t: ComposerTranslation) {
  if (run.status === 'running' || run.status === 'reviewing') {
    const step = run.toolRuns?.findLast(item => item.status === 'running')
    const progress = run.progress?.findLast(item => item.kind === 'progress')
    const preview = step && botStepPreview(step, t)
    const summary = preview ? [preview.action, preview.target].filter(Boolean).join(' · ')
      : (progress && botPlainText(toolProgress(progress, t).stage)) || t('chatUi.longTermGoalRunningNow')
    return { summary, gap: '' }
  }
  if (botRunStopped(run)) return { summary: t('chatUi.toolStageStopped'), gap: '' }

  const failed = run.status === 'failed'
  const error = botRunSummary(run)?.replace(/^\[TOOL_LOOP\]\s*/, '')
  const partial = failed && (error === t('chatUi.incompletePartial') || error === t('chatUi.incompleteBlocked'))
  let summary = partial ? '' : botPlainText(error)
  let gap = botRunGap(run)
  if (/^本轮未完成。$|^本次未发现新的关键差距。$|^本次未记录结构化差距分析/.test(gap.trim())) gap = ''
  gap = botPlainText(gap)
  if (failed && !summary) {
    const failure = run.toolRuns?.findLast(item => toolRunStatus(item) === 'failed')
    if (failure) {
      const step = botStepPreview(failure, t)
      summary = t('chatUi.botRun.failedStep', { action: step.action })
    } else if (run.outputFiles?.length) {
      summary = t('chatUi.botRun.partialFiles', { count: run.outputFiles.length })
    }
  }
  if (!summary) summary = t(failed ? 'chatUi.botRun.unconfirmed' : 'chatUi.executionCompleted')
  if (run.acceptanceChecks && !run.acceptanceChecks.passed) {
    const issue = run.acceptanceChecks.results.find(item => !item.passed)
    if (issue) {
      const result = botCheckLabel(issue, t) + ' · ' + t('chatUi.botRun.' + botCheckState(issue))
      if (!gap) gap = result
      if (summary === t('chatUi.executionCompleted')) summary = result
    }
  }
  return { summary, gap: gap && !summary.includes(gap) ? gap : '' }
}

import type { ScheduledTaskRunReport } from '../settings/scheduled-task-store.js'
import type { BotMetricReading, LongTermGoalDefinition } from '../../shared/long-term-goal-types.js'
import { botMetricGap } from '../../shared/bot-metric.js'
import { isMetricSource } from './bot-metric-observations.js'

export interface BotCheck {
  evidence: string[]
  goalReached: boolean
  verificationTool: string
  metricReading?: BotMetricReading
  nextPlan: string[]
  needsUserInput: boolean
  blockers: string[]
  userQuestions: unknown[]
  /** False when host-run structured acceptance checks did not all pass. */
  acceptancePassed?: boolean
}

/** Only an observed, successful call can support a claim of completion. A
 * summary or a call that simply writes the Bot's own state is not evidence. */
export function assessBotProgress (goal: LongTermGoalDefinition, report: ScheduledTaskRunReport, check: BotCheck) {
  const successful = new Set<string>()
  let observedBeforeRecord: boolean | undefined
  let denied = false
  for (const step of report.progress || []) {
    if (step.kind !== 'tool_end' || !step.toolName) continue
    if (step.toolName === 'long_term_goal_record_run_result' && !step.toolFailed) {
      observedBeforeRecord = successful.has(check.verificationTool)
    }
    if (/^(long_term_goal_|discover_local_agents$|search_tools$|todo_|manage_todo_list$|finish_task$|update_plan$|ask_user$|spawn_subagents$|run_local_agent$)/.test(step.toolName)) continue
    if (step.toolFailed) {
      if (botNeedsDecision(step.detail || '')) denied = true
      successful.delete(step.toolName)
    } else successful.add(step.toolName)
  }
  const hasEvidence = check.evidence.length > 0 && successful.has(check.verificationTool)
  const metricReading = goal.metricTarget && hasEvidence && observedBeforeRecord !== false &&
    check.metricReading?.verificationTool === check.verificationTool && isMetricSource(check.verificationTool)
    ? check.metricReading : undefined
  const verified = hasEvidence && (!goal.metricTarget || !!metricReading)
  const metricMet = !goal.metricTarget || (!!metricReading && botMetricGap(goal.metricTarget, metricReading.value) === 0)
  const acceptancePassed = check.acceptancePassed !== false
  const canFinish = goal.completionPolicy === 'until_verified' && check.goalReached && verified && metricMet && acceptancePassed && !denied &&
    check.nextPlan.length === 0 && !check.needsUserInput && !check.blockers.length && !check.userQuestions.length
  // An unchanged result is legitimate for a monitor if it actually re-checked
  // the source. A finite project needs new evidence or a new strategy.
  const prior = new Set(goal.lastEvidence)
  const advanced = verified && (goal.completionPolicy !== 'until_verified' ||
    (metricReading && metricReading.value !== goal.lastMetricReading?.value) ||
    check.evidence.some(item => !prior.has(item)) || canFinish)
  const stalledRuns = advanced ? 0 : (goal.stalledRuns || 0) + 1
  return { verified, canFinish, stalledRuns, denied, metricReading }
}

export function botMayRun (goal: LongTermGoalDefinition): boolean {
  return goal.status === 'active' && !goal.openInterventions.some(item => item.status === 'open')
}

export function botNeedsDecision (error: string): boolean {
  return /permission denied|access denied|unauthori[sz]ed|forbidden|(?:auth|permission|approval|user)[ _-]*(?:required|denied|rejected|declined|cancelled|timeout)|invalid[ _-]*api[ _-]*key|\b(?:401|403)\b|拒绝|未授权|权限不足|需要授权|需要登录|凭证无效/i.test(error)
}

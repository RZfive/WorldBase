import { botWorkspaceId } from '../../shared/bot-workspace.js'
import type { LongTermGoalDefinition } from '../../shared/long-term-goal-types.js'
import { normalizeSubagentOptions, subagentActive, type SubagentOptions, type TeamTurn } from '../../shared/subagents.js'
import { executorName, requestedLocalExecutors, runOptions, teamTurn } from '../../shared/team.js'
import type { AIRequestOptions } from '../ai-harness/types.js'
import type { LocalAgentRegistry } from '../local-agents/registry.js'
import type { TeamJournal, TeamSession } from './journal.js'
import type { TeamFiles } from './files.js'
import { TeamLocalHost, type TeamApproval } from './local.js'
import type { TeamProcesses } from './processes.js'

interface BotTeamServices {
  preferences: () => SubagentOptions | undefined
  registry: () => LocalAgentRegistry | null
  sender: () => number
  authorize: (sessionId: string, conversationId: string, approval: TeamApproval, signal: AbortSignal) => Promise<boolean>
  translate: ConstructorParameters<typeof TeamLocalHost>[5]
  journal: TeamJournal
  files: TeamFiles
  processes: TeamProcesses
  stop: (sessionId: string) => void
  purge: (conversationId: string) => Promise<void>
}

type BotDelegation = Pick<AIRequestOptions, 'openTeam' | 'subagents'>

/** Only the saved opt-in and fresh, direct user text can activate a team.
 * Scheduled prompts, quoted messages, and webhook payloads are never intent. */
export class BotTeamHost {
  private readonly active = new Map<string, TeamSession>()
  private readonly services: BotTeamServices
  constructor (services: BotTeamServices) { this.services = services }

  prepare (goal: LongTermGoalDefinition, workspace: string | null, intent?: string, signal?: AbortSignal): BotDelegation {
    const defaults = normalizeSubagentOptions(this.services.preferences())
    const base: SubagentOptions = { ...defaults, mode: defaults.mode === 'off' ? 'off' : 'auto' }
    if (base.mode === 'off' && intent && requestedLocalExecutors(intent).length) {
      throw new Error(this.services.translate('team.disabled'))
    }
    const direct = teamTurn(base, undefined, intent ?? '', true)
    if (base.mode === 'off' || (goal.teamEnabled !== true && direct.mode !== 'team')) return { subagents: base }
    const selected = new Set(goal.selectedLocalAgentIds ?? [])
    const turn: TeamTurn = teamTurn(base, {
      mode: 'team', maxParallel: goal.teamMaxParallel ?? base.maxParallel,
      proposals: !!workspace && goal.localAgentWriteEnabled === true,
      executors: (this.services.registry()?.installedNames() ?? [])
        .filter(profile => selected.has(profile.agentId)).map(({ kind }) => ({ kind }))
    }, '', true)
    const requested = direct.executors.map(item => item.kind)
    const missing = requested.filter(kind => !turn.executors.some(item => item.kind === kind))
    if (missing.length) throw new Error(this.services.translate('team.botExecutorMissing', { executor: missing.map(executorName).join(', ') }))
    const options = runOptions(defaults, turn)
    const conversationId = botWorkspaceId(goal.id)
    const label = intent?.trim() || goal.objective || goal.title
    const botTitle = goal.title || 'Bot'
    return {
      subagents: options,
      openTeam: sessionId => {
        signal?.throwIfAborted()
        if (this.active.has(sessionId)) throw new Error('Duplicate Bot execution')
        const teamSession = this.services.journal.start({
          sessionId, conversationId, senderId: this.services.sender(), options, label, workspace: workspace ?? undefined, botTitle
        })
        const registry = this.services.registry()
        const localTeam = registry && turn.executors.length
          ? new TeamLocalHost(teamSession, turn, registry, this.services.files, (approval, abort) => {
            if (teamSession.closed || signal?.aborted) return Promise.resolve(false)
            return this.services.authorize(sessionId, conversationId, approval, abort)
          }, this.services.translate, this.services.processes, { requested, authMode: goal.authMode, intent })
          : undefined
        this.active.set(sessionId, teamSession)
        teamSession.detach = () => { this.active.delete(sessionId) }
        return { teamSession, localTeam }
      }
    }
  }

  controls (sessionId: string, taskId: string): boolean {
    const session = this.active.get(sessionId)
    const task = session?.lastTask(taskId)
    return !!session && !session.closed && !!task && subagentActive(task.status)
  }

  shutdown (conversationId?: string) {
    for (const [sessionId, session] of this.active) {
      if (conversationId && session.info.conversationId !== conversationId) continue
      session.finish('interrupted')
      this.services.stop(sessionId)
    }
  }

  async remove (goalId: string) {
    const owner = botWorkspaceId(goalId)
    this.shutdown(owner)
    await this.services.purge(owner)
  }
}


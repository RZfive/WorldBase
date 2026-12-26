import { localAgentId, type LocalAgentRegistry } from '../local-agents/registry.js'
import { TeamProcesses } from './processes.js'
import { runLocalAgent } from '../local-agents/runtime.js'
import type { TeamContact, TeamQuestion, TeamReply } from '../../shared/team.js'
import type { TeamFiles } from './files.js'
import { publicText, type RetainedBinding, type TeamJournal } from './journal.js'

type Confirm = (executor: string, model: string | undefined, question: string) => Promise<boolean>
type Pending = TeamContact & { controller: AbortController }

/** Manual, text-only follow-ups. Never reuse the original file permission or
 * reopen a run. One question at a time per run, including the confirmation. */
export class TeamFollowups {
  private readonly pending = new Map<string, Pending>()
  private readonly journal: TeamJournal
  private readonly files: TeamFiles
  private readonly processes: TeamProcesses

  constructor (journal: TeamJournal, files: TeamFiles, processes = new TeamProcesses()) {
    this.processes = processes
    this.journal = journal
    this.files = files
  }

  stop (request: TeamContact) {
    const active = this.pending.get(request.rootId)
    if (!active || active.conversationId !== request.conversationId || active.taskId !== request.taskId) return false
    active.controller.abort()
    return true
  }

  remove (conversation: string) {
    for (const task of this.pending.values()) {
      if (task.conversationId === conversation) task.controller.abort()
    }
  }

  busy (root: string) {
    return this.pending.has(root)
  }

  private async directory (root: string, binding: RetainedBinding, registry: LocalAgentRegistry) {
    const cwd = await this.files.existingDirectory(root, binding.assignment).catch(() => undefined)
    if (!cwd) return
    const bound = registry.getSession('team:' + root, localAgentId(binding.executor), cwd)
    if (bound?.sessionId === binding.sessionId && !registry.isSessionRetired(binding.sessionId)) return cwd
  }

  async ask (request: TeamQuestion, registry: LocalAgentRegistry | undefined | null, confirm: Confirm): Promise<TeamReply> {
    const { conversationId, rootId, taskId } = request
    const question = typeof request.question === 'string' ? request.question.trim() : ''
    if (!question || question.length > 2000 || publicText(question, 2000) !== question ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/u.test(question)) return 'invalid'
    const binding = this.journal.binding(conversationId, rootId, taskId)
    if (!registry || !binding) return 'unavailable'
    if (this.busy(rootId)) return 'busy'
    const controller = new AbortController()
    const signal = this.processes.signal(controller.signal)
    if (signal.aborted) return 'stopped'
    this.pending.set(rootId, { conversationId, rootId, taskId, controller })
    let started = false
    try {
      const workspaceRoot = await this.directory(rootId, binding, registry)
      if (!workspaceRoot) {
        this.journal.unbind(rootId, binding.assignment)
        return 'unavailable'
      }
      signal.throwIfAborted()
      if (!await confirm(binding.executor, binding.model, question)) return 'declined'
      signal.throwIfAborted()
      if (this.journal.binding(conversationId, rootId, taskId)?.sessionId !== binding.sessionId) return 'unavailable'
      this.journal.contact(rootId, taskId, 'followup', question)
      started = true
      const result = await this.processes.track(() => runLocalAgent({
        groupId: 'team:' + rootId, agentId: localAgentId(binding.executor), workspaceRoot,
        prompt: 'Answer from this prior conversation only. No delegation, file access, tools or changes. Give a short text answer and point out any limitations.\n\n' + question,
        modelId: binding.model, allowWorkspaceWrites: false, isolatedPackage: true,
        resumeOnlySessionId: binding.sessionId, requireResume: true, abortSignal: signal
      }, registry))
      signal.throwIfAborted()
      this.journal.contact(rootId, taskId, 'answered', result.text)
      return 'answered'
    } catch {
      if (started) this.journal.contact(rootId, taskId, signal.aborted ? 'followupStopped' : 'followupFailed')
      return signal.aborted ? 'stopped' : 'failed'
    } finally {
      this.pending.delete(rootId)
    }
  }
}

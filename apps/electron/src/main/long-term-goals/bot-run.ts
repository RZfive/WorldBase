import { waitWithAbort } from '../ai-harness/abort-utils.js'
import type { AIRequestOptions, StreamEvent } from '../ai-harness/types.js'
import { BOT_RUN_CANCELLED, type BotRunOutputs } from '../../shared/long-term-goal-types.js'
import { displayText } from '../../shared/tool-display-text.js'
import { botNeedsDecision, isToolPolicyDenial } from './bot-progress.js'
import { BotRunFiles, type BotProjectRoot } from './bot-run-files.js'

export function botHitRunLimit (error: string): boolean {
  return error.includes('[TOOL_LOOP]')
}

export function toolErrorSummary (error: string): string {
  let detail = error
  if (error.startsWith('{')) {
    try {
      const result = JSON.parse(error)
      const code = result.exitCode ?? result.exit_code
      detail = [result.error || result.message || (typeof code === 'number' ? 'exit code ' + code : ''), result.stderr]
        .filter(value => typeof value === 'string' && value.trim()).join(' ') || '工具执行失败'
    } catch {}
  }
  return displayText(detail).replace(/\s+/g, ' ').trim().slice(0, 240)
}

// A notification can outlive the local transcript. Keep only a tool label
// and a fixed diagnostic category, never the command, arguments or stderr.
function failureLabel (event: Extract<StreamEvent, { type: 'tool_end' }>, detail: string): string {
  const name = displayText(event.name)
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) return ''
  const code = event.command?.exitCode
  if (/\bcommand not found\b/i.test(detail)) return name + ' (command not found)'
  if (/^unknown tool\b/i.test(detail)) return name + ' (unknown tool)'
  if (Number.isSafeInteger(code)) return name + ' (exit code ' + code + ')'
  return name
}

/** One cancellation scope per foreground conversation or scheduler run.
 * The scheduler's own signal stays live on a run limit so it can persist
 * a failure and ask the user what to do, unlike an explicit user pause. */
export class BotRun {
  private readonly controller = new AbortController()
  private readonly files = new BotRunFiles()
  outputs: BotRunOutputs = {}
  readonly signal: AbortSignal

  constructor (parent?: AbortSignal) {
    this.signal = parent ? AbortSignal.any([parent, this.controller.signal]) : this.controller.signal
  }

  cancel (): void {
    this.controller.abort(new Error(BOT_RUN_CANCELLED))
  }

  async trackFiles (options: AIRequestOptions, projectRoot?: BotProjectRoot): Promise<void> {
    await this.files.start(options, this.signal, projectRoot).catch(() => {})
    this.signal.throwIfAborted()
  }

  async *stream (events: AsyncGenerator<StreamEvent>, authMode?: AIRequestOptions['authMode']): AsyncGenerator<StreamEvent> {
    // As in ordinary chat, Rust owns recovery. Only it can compare full
    // arguments/results and distinguish a retry from a smaller continuation.
    let lastFailure = ''
    try {
      while (true) {
        this.signal.throwIfAborted()
        const step = await waitWithAbort(this.signal, () => events.next())
        if (step.done) return
        const event = step.value
        this.files.record(event)
        if (event.type === 'error' && botHitRunLimit(event.error)) throw new Error(event.error)
        // Record the terminal failure in activity/history before stopping.
        yield event
        this.signal.throwIfAborted()
        if (event.type === 'tool_start' || event.type === 'tool_end' || event.type === 'steered') lastFailure = ''
        if (event.type !== 'tool_end' || event.error === undefined) continue
        const detail = toolErrorSummary(event.error)
        if (botNeedsDecision(detail) && !(authMode === 'auto' && isToolPolicyDenial(detail))) {
          throw new Error('[TOOL_LOOP] ' + event.name + ' 未获授权，已停止。' + detail)
        }
        lastFailure = failureLabel(event, detail)
      }
    } catch (error) {
      // A native loop error can arrive as a thrown transport error or a
      // terminal frame. In both cases discard pending foreground proposals.
      if (error instanceof Error && botHitRunLimit(error.message)) {
        const failure = lastFailure ? new Error(error.message + ' 上次失败的工具为 ' + lastFailure + '。') : error
        this.controller.abort(failure)
        throw failure
      }
      throw error
    } finally {
      this.outputs = await this.files.finish(this.signal).catch(() => ({ outputFiles: [], outputFilesTruncated: true }))
      if (this.signal.aborted) void events.return(undefined).catch(() => {})
      else await waitWithAbort(this.signal, () => events.return(undefined))
    }
  }
}

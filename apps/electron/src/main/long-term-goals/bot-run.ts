import { waitWithAbort } from '../ai-harness/abort-utils.js'
import type { AIRequestOptions, StreamEvent } from '../ai-harness/types.js'
import { BOT_RUN_CANCELLED, type BotRunOutputs } from '../../shared/long-term-goal-types.js'
import { botNeedsDecision } from './bot-progress.js'
import { BotRunFiles, type BotProjectRoot } from './bot-run-files.js'

// A discovery or bookkeeping call between failures must not buy another
// attempt at the same broken tool. Successful use of that tool clears it.
const MAX_TOOL_FAILURES = 3
const MAX_CONSECUTIVE_FAILURES = 5
const MAX_STREAM_RESETS = 3
const MAX_TOOL_CALLS = 128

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
  return detail.replace(/\s+/g, ' ').trim().slice(0, 240)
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

  private fail (reason: string): never {
    const error = new Error('[TOOL_LOOP] ' + reason)
    this.controller.abort(error)
    throw error
  }

  async *stream (events: AsyncGenerator<StreamEvent>): AsyncGenerator<StreamEvent> {
    const failures = new Map<string, number>()
    let consecutive = 0
    let calls = 0
    let resets = 0
    try {
      while (true) {
        this.signal.throwIfAborted()
        const step = await waitWithAbort(this.signal, () => events.next())
        if (step.done) return
        const event = step.value
        this.files.record(event)
        // Record the terminal failure in activity/history before stopping.
        yield event
        this.signal.throwIfAborted()
        if (event.type === 'reset' && ++resets >= MAX_STREAM_RESETS) {
          this.fail('模型连续重试仍未完成回复，已停止。请检查模型服务。')
        }
        if (event.type === 'tool_start' && ++calls > MAX_TOOL_CALLS) {
          this.fail('本轮工具调用过多，已停止。请检查执行记录并调整任务。')
        }
        if (event.type !== 'tool_end') continue
        resets = 0
        if (event.error === undefined) {
          consecutive = 0
          failures.delete(event.name)
          continue
        }
        const count = (failures.get(event.name) || 0) + 1
        failures.set(event.name, count)
        consecutive++
        const detail = toolErrorSummary(event.error)
        if (botNeedsDecision(detail)) this.fail(event.name + ' 未获授权，已停止。' + detail)
        if (count >= MAX_TOOL_FAILURES || consecutive >= MAX_CONSECUTIVE_FAILURES) {
          this.fail('工具反复失败，已停止重试。' + event.name + ' ' + detail)
        }
      }
    } finally {
      this.outputs = await this.files.finish(this.signal).catch(() => ({ outputFiles: [], outputFilesTruncated: true }))
      if (this.signal.aborted) void events.return(undefined).catch(() => {})
      else await waitWithAbort(this.signal, () => events.return(undefined))
    }
  }
}

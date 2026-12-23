import type { WebContents } from 'electron'
import { BOT_RUN_CANCELLED, type LongTermGoalStreamEvent } from '../../src/shared/long-term-goal-types.js'

type Forward = (event: LongTermGoalStreamEvent) => void

/** Stream IDs are chosen by the renderer. A window can only stop its own requests. */
export class BotStreams {
  private readonly active = new Map<string, AbortController>()

  stop (sender: WebContents, id: string): boolean {
    const controller = this.active.get(sender.id + ':' + id)
    if (!controller || controller.signal.aborted) return false
    controller.abort(new Error(BOT_RUN_CANCELLED))
    return true
  }

  async run<T> (
    sender: WebContents,
    id: string | undefined,
    start: (forward: Forward | undefined, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const key = id ? sender.id + ':' + id : undefined
    if (key && this.active.has(key)) throw new Error('Bot stream already active')
    if (sender.isDestroyed()) throw new Error(BOT_RUN_CANCELLED)
    const controller = new AbortController()
    if (key) this.active.set(key, controller)
    const cancel = () => controller.abort(new Error(BOT_RUN_CANCELLED))
    sender.once('destroyed', cancel)
    sender.once('render-process-gone', cancel)
    const forward = (event: LongTermGoalStreamEvent) => {
      if (controller.signal.aborted || sender.isDestroyed()) return
      try {
        sender.send('longTermGoals:stream-event:' + id, event)
      } catch {
        cancel()
      }
    }
    try {
      return await start(id ? forward : undefined, controller.signal)
    } finally {
      sender.removeListener('destroyed', cancel)
      sender.removeListener('render-process-gone', cancel)
      if (key) this.active.delete(key)
    }
  }
}

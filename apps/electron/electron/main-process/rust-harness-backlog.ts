import type { RustEventFrame } from './rust-harness-client.js'

// One budget for all unbound chat/Studio streams, not one per guessed stream ID.
const MAX_FRAMES = 512
const MAX_BYTES = 2 * 1024 * 1024
const MAX_AGE_MS = 5_000

interface EarlyFrame {
  streamId: string
  frame: RustEventFrame
  bytes: number
  /** Last start issued at arrival. Later RPCs must never inherit this frame. */
  through: number
  expires: number
}

function terminal (frame: RustEventFrame): boolean {
  return frame.kind === 'done' || frame.kind === 'error'
}

function isResult (frame: RustEventFrame): boolean {
  return terminal(frame) || frame.kind === 'image_ready' || frame.kind === 'assistant_message'
}

function protectedFrame (frame: RustEventFrame): boolean {
  return isResult(frame) || frame.kind === 'host_request' || frame.kind === 'permission_request' || frame.kind === 'permission_resolved'
}

/** Only a stream-creating RPC already in flight when a frame arrived can claim it. */
export class RustStreamBacklog {
  private readonly starts = new Set<number>()
  private readonly frames = new Set<EarlyFrame>()
  private readonly discard: (frame: RustEventFrame) => void
  private lastStart = 0
  private readonly lostResults = new Map<string, number>()
  private overflowThrough = 0
  private bytes = 0
  private timer?: ReturnType<typeof setTimeout>

  constructor (discard: (frame: RustEventFrame) => void) {
    this.discard = discard
  }

  get active (): boolean { return this.starts.size > 0 }
  get size (): number { return this.frames.size }

  has (streamId: string): boolean {
    for (const entry of this.frames) if (entry.streamId === streamId) return true
    return false
  }

  begin (): number {
    this.starts.add(++this.lastStart)
    return this.lastStart
  }

  private drop (streamId: string, frame: RustEventFrame, through: number): void {
    if (isResult(frame)) {
      // Keep only a bounded ID, not an expired/oversized payload. If even this
      // budget is exhausted, fail ambiguous starts rather than hang a caller.
      if (streamId.length <= 128 && (this.lostResults.size < MAX_FRAMES || this.lostResults.has(streamId))) {
        this.lostResults.set(streamId, Math.max(this.lostResults.get(streamId) ?? 0, through))
      } else {
        this.overflowThrough = Math.max(this.overflowThrough, through)
      }
    }
    this.discard(frame)
  }

  push (streamId: string, frame: RustEventFrame, line?: string): void {
    if (!this.active || !streamId || streamId.startsWith('schedule-')) {
      // Managed status updates can arrive after the original card has closed.
      if (frame.kind === 'permission_request' && frame.managed === true) return
      return this.discard(frame)
    }
    // Measure the original NDJSON line if present. Mapped and scheduled traffic
    // never has to be serialized or measured for the backlog.
    const bytes = Buffer.byteLength(line ?? JSON.stringify(frame))
    const fits = () => this.size < MAX_FRAMES && this.bytes + bytes <= MAX_BYTES
    if (!fits()) this.expire()
    if (!fits() && bytes <= MAX_BYTES && protectedFrame(frame)) {
      for (const entry of this.frames) {
        if (!protectedFrame(entry.frame)) this.remove(entry)
        if (fits()) break
      }
    }
    if (!fits()) return this.drop(streamId, frame, this.lastStart)
    this.frames.add({ streamId, frame, bytes, through: this.lastStart, expires: Date.now() + MAX_AGE_MS })
    this.bytes += bytes
    this.scheduleExpiry()
  }

  finish (start: number, streamId?: string): RustEventFrame[] {
    // A burst of NDJSON lines can delay the timeout until after the RPC reply.
    this.expire()
    this.starts.delete(start)
    // Set iteration is in start order. If only newer starts remain, no one
    // can claim the old frame, even if RPCs keep overlapping indefinitely.
    const oldest = this.starts.values().next().value ?? Infinity
    const lost = streamId !== undefined && (this.lostResults.get(streamId) ?? 0) >= start
    for (const [id, through] of this.lostResults) {
      if (through < oldest || (lost && id === streamId)) this.lostResults.delete(id)
    }
    const replay: RustEventFrame[] = []
    for (const entry of this.frames) {
      const claimed = entry.streamId === streamId && entry.through >= start
      if (!claimed && entry.through >= oldest) continue
      this.remove(entry)
      if (claimed && !lost) replay.push(entry.frame)
      else this.discard(entry.frame)
    }
    if (streamId && (lost || (start <= this.overflowThrough && !replay.some(terminal)))) {
      replay.push({
        streamId, seq: 0, ts: new Date().toISOString(), kind: 'error',
        message: 'Rust stream startup backlog overflowed or expired'
      })
    }
    return replay
  }

  private expire (): void {
    const now = Date.now()
    for (const entry of this.frames) {
      if (entry.expires > now) break
      this.remove(entry)
      this.drop(entry.streamId, entry.frame, entry.through)
    }
  }

  private scheduleExpiry (): void {
    if (this.timer) return
    const first = this.frames.values().next().value
    if (!first) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.expire()
      this.scheduleExpiry()
    }, first.expires - Date.now()).unref()
  }

  private remove (entry: EarlyFrame): void {
    this.frames.delete(entry)
    this.bytes -= entry.bytes
    if (!this.size) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  clear (): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.starts.clear()
    this.frames.clear()
    this.lostResults.clear()
    this.overflowThrough = 0
    this.bytes = 0
  }
}

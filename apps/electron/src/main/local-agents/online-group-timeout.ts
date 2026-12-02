/**
 * How long this machine lets an online-group Agent run for one message.
 *
 * The harness waits 21 minutes for `onlineGroups.runAgent` before it gives
 * up on the host (`AGENT_REQUEST_TIMEOUT` in `harness-rs/crates/lan`). The
 * local CLI runtime also allows a turn to take 20 minutes. Stopping here a
 * minute before the harness gives up lets the timeout come back to the group
 * as this Agent's error instead of losing the answer to the harness timeout.
 *
 * The previous five-minute cap cut ordinary CLI turns short. It also aborted
 * without a reason, so the group recorded the AbortSignal DOMException text
 * "This operation was aborted" instead of saying what had happened.
 */
export const ONLINE_GROUP_AGENT_TIMEOUT_MS = 20 * 60_000

/** What the group is told when an Agent is stopped at that ceiling. */
export const ONLINE_GROUP_AGENT_TIMEOUT_MESSAGE =
  `这个 Agent 运行超过 ${Math.round(ONLINE_GROUP_AGENT_TIMEOUT_MS / 60_000)} 分钟，已自动停止。`

export interface OnlineGroupAgentTimeout {
  signal: AbortSignal
  cancel: () => void
}

/**
 * Starts the clock for one online-group Agent run.
 *
 * `durationMs` is for tests; application callers leave it out.
 */
export function onlineGroupAgentTimeout (durationMs: number = ONLINE_GROUP_AGENT_TIMEOUT_MS): OnlineGroupAgentTimeout {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(ONLINE_GROUP_AGENT_TIMEOUT_MESSAGE))
  }, durationMs)
  return {
    signal: controller.signal,
    cancel: () => clearTimeout(timer)
  }
}

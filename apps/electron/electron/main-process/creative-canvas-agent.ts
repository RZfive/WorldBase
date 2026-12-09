import { randomUUID } from 'node:crypto'
import type { IpcMain, WebContents } from 'electron'
import { CANVAS_AGENT_CHANNELS, CANVAS_AGENT_TOOL_LIMIT, CANVAS_AGENT_TOOLS } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import type { CanvasAgentEvent, CanvasAgentRequest, CanvasAgentResult, CanvasAgentToolResult } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import type { CustomToolRegistration } from '../../src/main/ai-harness/types.js'

type CanvasHarness = (request: CanvasAgentRequest, context: {
  tools: CustomToolRegistration[]
  signal: AbortSignal
  publish: (event: CanvasAgentEvent) => void
}) => Promise<string>

const RUN_ID = /^[\w-]{1,128}$/
const MAX_TOOL_RESULT_CHARS = 29_000
const TOOL_RESPONSE_TIMEOUT = 30_000
const RUN_TIMEOUT = 15 * 60_000

export function unreportedCanvasToolError (error: string) {
  try {
    const result = JSON.parse(error)
    if (result?.reported === true) return
    if (typeof result?.error === 'string') return result.error.slice(0, 1000)
  } catch {}
  return error.slice(0, 1000)
}

function parseRequest (raw: unknown): CanvasAgentRequest {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid canvas Agent request.')
  const request = raw as CanvasAgentRequest
  if (typeof request.id !== 'string' || !RUN_ID.test(request.id) || typeof request.projectId !== 'string' || !RUN_ID.test(request.projectId)) {
    throw new Error('Invalid canvas Agent run or project ID.')
  }
  if (typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 2400 ||
    typeof request.context !== 'string' || request.context.length > 28_000 ||
    (request.scope !== 'project' && request.scope !== 'node')) throw new Error('Invalid canvas Agent prompt or context.')
  if ([request.model, request.providerId].some(value => value !== undefined && (typeof value !== 'string' || value.length > 200))) {
    throw new Error('Invalid canvas Agent model.')
  }
  return request
}

export function registerCreativeCanvasAgentIpc (ipc: Pick<IpcMain, 'handle'>, runHarness: CanvasHarness) {
  const runs = new Map<string, {
    sender: WebContents
    projectId: string
    controller: AbortController
    pending: Map<string, (result: CanvasAgentToolResult) => void>
  }>()
  const keyOf = (sender: WebContents, id: string) => `${sender.id}:${id}`

  ipc.handle(CANVAS_AGENT_CHANNELS.run, async ({ sender }, raw: unknown): Promise<CanvasAgentResult> => {
    try {
      const request = parseRequest(raw)
      const key = keyOf(sender, request.id)
      const owned = Array.from(runs.values()).filter(run => run.sender === sender)
      if (runs.has(key) || owned.length >= 4 || owned.some(run => run.projectId === request.projectId)) {
        throw new Error('The canvas Agent is already running.')
      }
      const controller = new AbortController()
      let abortMessage = 'Canvas Agent run stopped.'
      const deadline = setTimeout(() => {
        abortMessage = 'Canvas Agent planning timed out. Drafts were kept.'
        controller.abort()
      }, RUN_TIMEOUT)
      const pending = new Map<string, (result: CanvasAgentToolResult) => void>()
      const cancel = () => controller.abort()
      const cancelPending = () => { for (const resolve of pending.values()) resolve({ error: abortMessage }) }
      const publish = (event: CanvasAgentEvent) => {
        if (!sender.isDestroyed() && !controller.signal.aborted) sender.send(CANVAS_AGENT_CHANNELS.event, request.id, event)
      }
      sender.once('destroyed', cancel)
      controller.signal.addEventListener('abort', cancelPending, { once: true })
      runs.set(key, { sender, projectId: request.projectId, controller, pending })
      let dispatched = 0
      try {
        const tools = CANVAS_AGENT_TOOLS.map((definition): CustomToolRegistration => ({
          definition,
          handler: async args => {
            if (controller.signal.aborted) return { error: 'Canvas Agent run stopped.' }
            if (++dispatched > CANVAS_AGENT_TOOL_LIMIT) return { error: 'Tool call budget exhausted. Summarize the canvas changes now.' }
            return await new Promise<CanvasAgentToolResult>(resolve => {
              const callId = randomUUID()
              const finish = (result: CanvasAgentToolResult) => {
                clearTimeout(timer)
                pending.delete(callId)
                resolve(result)
              }
              const timer = setTimeout(() => finish({ error: 'The canvas did not answer this tool call.' }), TOOL_RESPONSE_TIMEOUT)
              pending.set(callId, finish)
              try {
                publish({ type: 'tool', call: { id: callId, name: definition.name, args } })
              } catch {
                finish({ error: 'Could not deliver the tool call to the canvas.' })
              }
            })
          },
        }))
        const answer = await runHarness(request, { tools, signal: controller.signal, publish })
        return controller.signal.aborted ? { ok: false, error: abortMessage } : { ok: true, answer }
      } catch (error) {
        if (controller.signal.aborted) return { ok: false, error: abortMessage }
        throw error
      } finally {
        clearTimeout(deadline)
        runs.delete(key)
        controller.abort()
        sender.removeListener('destroyed', cancel)
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipc.handle(CANVAS_AGENT_CHANNELS.respond, ({ sender }, runId: unknown, callId: unknown, result: unknown) => {
    if (typeof runId !== 'string' || typeof callId !== 'string') return
    const resolve = runs.get(keyOf(sender, runId))?.pending.get(callId)
    if (!resolve) return
    if (!result || typeof result !== 'object' || Array.isArray(result) || JSON.stringify(result).length > MAX_TOOL_RESULT_CHARS) {
      resolve({ error: 'Invalid or oversized canvas tool result.' })
      return
    }
    resolve(result as CanvasAgentToolResult)
  })

  ipc.handle(CANVAS_AGENT_CHANNELS.stop, ({ sender }, id: unknown) => {
    if (typeof id === 'string') runs.get(keyOf(sender, id))?.controller.abort()
  })
}

import type { RustEventFrame } from '../../../electron/main-process/rust-harness-client.js'
import { computerToolOutcome, isComputerTool } from './computer-use-presentation.js'
import { generatedMediaResult } from './generated-media-result.js'
import { commandResult, receipt as parseReceipt, resultStats } from './tool-run-details.js'
import { isToolPreviewId } from '../../shared/tool-run-details.js'
import type { StreamEvent } from './types.js'
import { toolOutputFacts } from './tool-run-output.js'
import { toolRunInput } from './tool-run-input.js'

export { filePathForToolRun } from './tool-run-input-files.js'

export function buildToolRunSummary (name: string, args: unknown): string {
  return toolRunInput(name, args).summary || ''
}

export function toolRunEventFromFrame (frame: RustEventFrame): Extract<StreamEvent, { type: 'tool_start' | 'tool_end' }> | null {
  if (frame.kind !== 'tool_call' && frame.kind !== 'tool_result') return null
  const name = typeof frame.name === 'string' ? frame.name : 'tool'
  const callId = typeof frame.callId === 'string' ? frame.callId : typeof frame.call_id === 'string' ? frame.call_id : undefined
  if (frame.kind === 'tool_result') {
    const previewId = frame.previewId ?? frame.preview_id
    if (!frame.isError && (name === 'view_image' || name === 'read_current_page') && isToolPreviewId(previewId)) {
      return { type: 'tool_end', name, ...(callId ? { callId } : {}), previewId }
    }
    if (name === 'create_lightweight_app' && !frame.isError) {
      try {
        const receipt = typeof frame.content === 'string' ? JSON.parse(frame.content) : frame.content
        const app = receipt?.app
        if (typeof app?.id === 'string' && typeof app.name === 'string') {
          const { id, name: title, description, format } = app
          return { type: 'tool_end', name, callId, detail: JSON.stringify({ app: { id, name: title, description, format } }) }
        }
      } catch { /* A legacy text receipt still gets a normal completion row. */ }
    }
    if (isComputerTool(name)) {
      return { type: 'tool_end', name, ...(callId ? { callId } : {}), ...computerToolOutcome(frame.content, frame.isError === true) }
    }
    const receipt = generatedMediaResult(name, frame.content, frame.isError === true)
    if (receipt) return { type: 'tool_end', name, ...(callId ? { callId } : {}), ...receipt }
    const result = commandResult(name, frame.content, frame.isError === true)
    if (result) return { type: 'tool_end', name, ...(callId ? { callId } : {}), ...result }
    const end = { type: 'tool_end' as const, name, ...(callId ? { callId } : {}) }
    const data = parseReceipt(frame.content)
    // Older harnesses reported HTTP transport success even when the route
    // failed. Keep the status for diagnostics, never the body or headers.
    if (name === 'call_project_api' && data) {
      const output = toolOutputFacts(name, data)
      const status = output.find(item => item.key === 'httpStatus')?.value
      if (typeof status === 'number' && (frame.isError || data.ok === false || status < 200 || status >= 300)) {
        return { ...end, output, error: 'Project API returned HTTP ' + status }
      }
    }
    if (frame.isError) return { ...end, error: typeof frame.content === 'string' ? frame.content : 'tool failed' }

    const stats = data && resultStats(name, data)
    const output = toolOutputFacts(name, data ?? frame.content)
    return { ...end, ...(stats ? { stats } : {}), ...(output.length ? { output } : {}) }
  }
  return { type: 'tool_start', name, ...(callId ? { callId } : {}), ...toolRunInput(name, frame.args) }
}

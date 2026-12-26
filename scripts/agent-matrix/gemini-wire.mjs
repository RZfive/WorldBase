// Gemini CLI uses generateContent. Translate text and local function calls
// only. The upstream model, pricing counters and budget belong to the relay.
export function geminiRoute (url) {
  const match = /^\/v1(?:beta)?\/models\/([\w.-]+):(streamGenerateContent|generateContent)(?:\?alt=sse)?$/.exec(url)
  return match && { name: match[1], stream: match[2] === 'streamGenerateContent' }
}

function schema (value) {
  if (Array.isArray(value)) return value.map(schema)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, k === 'type' && typeof v === 'string' ? v.toLowerCase() : schema(v)]))
}

export function fromGemini (request, model) {
  const messages = []
  const pending = []
  let sequence = 0
  if (request.systemInstruction?.parts?.length) {
    messages.push({ role: 'system', content: request.systemInstruction.parts.map(p => p.text).join('\n') })
  }
  for (const turn of request.contents) {
    const assistant = turn.role === 'model'
    const text = []
    const calls = []
    for (const part of turn.parts) {
      if (part.functionResponse) {
        const { name, response, id } = part.functionResponse
        const index = pending.findIndex(call => call.function.name === name && (!id || !call.explicit || call.id === id))
        if (index < 0) throw new Error('Unpaired function response')
        const [call] = pending.splice(index, 1)
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(response) })
      } else if (part.functionCall && assistant) {
        const { id, name, args } = part.functionCall
        const call = { id: id || 'call_' + ++sequence, type: 'function', function: { name, arguments: JSON.stringify(args || {}) } }
        pending.push({ ...call, explicit: !!id })
        calls.push(call)
      } else if (typeof part.text === 'string') {
        if (!part.thought) text.push(part.text)
      } else throw new Error('Unsupported Gemini content')
    }
    if (text.length || calls.length) {
      const message = { role: assistant ? 'assistant' : 'user', content: text.join('\n') }
      if (calls.length) message.tool_calls = calls
      messages.push(message)
    }
  }
  if (pending.length) throw new Error('Missing function response')
  const tools = (request.tools || []).flatMap(tool => tool.functionDeclarations.map(fn => ({
    type: 'function',
    function: { name: fn.name, description: fn.description, parameters: schema(fn.parametersJsonSchema || fn.parameters || { type: 'object', properties: {} }) }
  })))
  const body = { model, messages, stream: false }
  if (tools.length) body.tools = tools
  const cfg = request.generationConfig || {}
  if (Number.isFinite(cfg.temperature)) body.temperature = cfg.temperature
  if (Number.isFinite(cfg.topP)) body.top_p = cfg.topP
  if (cfg.responseMimeType === 'application/json') body.response_format = { type: 'json_object' }
  return body
}

export function toGemini (response, route, usage) {
  const { message, finish_reason: reason } = response.choices[0]
  const parts = []
  if (message.content) parts.push({ text: message.content })
  if (reason !== 'length') {
    for (const call of message.tool_calls || []) {
      parts.push({ functionCall: { id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) } })
    }
  }
  const payload = JSON.stringify({
    candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: reason === 'length' ? 'MAX_TOKENS' : 'STOP' }],
    modelVersion: route.name,
    usageMetadata: { promptTokenCount: usage.input, candidatesTokenCount: usage.output,
      totalTokenCount: usage.input + usage.output, cachedContentTokenCount: usage.cached }
  })
  return route.stream ? 'data: ' + payload + '\n\n' : payload
}

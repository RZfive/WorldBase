import assert from 'node:assert/strict'
import test from 'node:test'
import { fromGemini, geminiRoute, toGemini } from './gemini-wire.mjs'
import { model, relay } from './relay.mjs'

const path = '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
const request = {
  systemInstruction: { parts: [{ text: 'system' }] },
  contents: [{ role: 'user', parts: [{ text: 'context' }, { text: 'read a, b' }] }],
  tools: [{ functionDeclarations: [{ name: 'read_file', parametersJsonSchema: {
    type: 'OBJECT', properties: { file_path: { type: 'STRING' } }, required: ['file_path']
  } }] }],
  generationConfig: { temperature: 1, topP: 0.95, topK: 64 }
}

test('Gemini bridge translates tools and pairs parallel results by call ID', () => {
  const calls = ['a', 'b'].map(id => ({ functionCall: { id, args: { file_path: id }, name: 'read_file' } }))
  const replies = ['b', 'a'].map(id => ({ functionResponse: { id, response: { output: id }, name: 'read_file' } }))
  const body = fromGemini({ ...request, contents: [...request.contents,
    { role: 'model', parts: calls }, { role: 'user', parts: replies }] }, model)
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool'])
  assert.equal(body.messages[1].content, 'context\nread a, b')
  assert.deepEqual(body.messages.slice(-2).map(m => m.tool_call_id), ['b', 'a'])
  assert.equal(body.messages[2].tool_calls[0].function.arguments, '{"file_path":"a"}')
  assert.equal(body.tools[0].function.parameters.properties.file_path.type, 'string')
  assert.deepEqual(body.tools[0].function.parameters.required, ['file_path'])
  assert.equal(body.top_p, 0.95)
  assert.throws(() => fromGemini({ contents: [{ role: 'user', parts: replies }] }, model))
  assert.throws(() => fromGemini({ contents: [{ role: 'model', parts: calls }] }, model))
})

test('a truncated completion never turns into an executable Gemini function', () => {
  const route = geminiRoute('/v1beta/models/gemini-2.5-flash:generateContent')
  const response = toGemini({ choices: [{ finish_reason: 'length',
    message: { tool_calls: [{ function: { arguments: '{' } }] } }] }, route, { input: 2, output: 2, cached: 0 })
  assert.deepEqual(JSON.parse(response).candidates[0], {
    index: 0, content: { role: 'model', parts: [] }, finishReason: 'MAX_TOKENS'
  })
})

test('Gemini requests stay on the metered upstream and respect the same output limit', async () => {
  let sent
  const proxy = await relay({ agent: 'gemini', apiKey: 'parent', maxOutput: 8192, budget: 60000,
    send: async (url, options) => {
      sent = { url, ...JSON.parse(options.body) }
      return Response.json({
        choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [
          { id: 'c1', function: { name: 'read_file', arguments: '{"file_path":"a"}' } }
        ] } }],
        usage: { prompt_tokens: 100, completion_tokens: 37, prompt_cache_hit_tokens: 70 }
      })
    } })
  const submit = key => fetch(new URL(path, proxy.baseURL), {
    method: 'POST', headers: { 'x-goog-api-key': key }, body: JSON.stringify(request)
  })
  let record
  try {
    assert.equal((await submit('wrong')).status, 403)
    assert.equal(sent, undefined)
    const reply = await submit(proxy.key)
    assert.equal(reply.headers.get('content-type'), 'text/event-stream')
    const payload = JSON.parse((await reply.text()).slice(6))
    assert.deepEqual(payload.candidates[0].content.parts[0].functionCall,
      { id: 'c1', name: 'read_file', args: { file_path: 'a' } })
    assert.equal(payload.usageMetadata.totalTokenCount, 137)
  } finally { record = await proxy.close() }
  assert.equal(sent.url, 'https://opencode.ai/inference/go/openai/v1/chat/completions')
  assert.equal(sent.max_tokens, 8192)
  assert.equal(sent.model, model)
  assert.deepEqual([record.input, record.cached, record.output, record.requests], [100, 70, 37, 1])
})

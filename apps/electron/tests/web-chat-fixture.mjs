import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { setTimeout as delay } from 'node:timers/promises'
import { WebConversations, updateWebTurn } from '../electron/main-process/web-conversations.ts'
import { ChatHistoryStore } from '../src/main/settings/chat-history.ts'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'

// Deliberately deterministic loopback model. The test still uses the real
// harness, IPC provider adapter, history files, encrypted transport and UI.
export async function webChatFixture (client, dir, { empty = false } = {}) {
  const providerId = 'web-chat-fixture'
  const model = 'fixture-chat'
  const calls = []
  const selectedModels = []
  const projectTools = []
  let managedProjectId
  let projectRead = false
  const violations = []
  const worker = path.join(dir, 'chat-history-worker.cjs')
  const entry = fileURLToPath(new URL('../src/main/settings/chat-history-worker.ts', import.meta.url))
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: worker })
  const db = new ChatHistoryStore(dir, pathToFileURL(worker))
  const desktopId = 'desktop-source'
  const desktopQuestion = '这条消息由电脑发起'
  const release = Promise.withResolvers()
  let nativeRun, finished
  const http = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end()
      const parts = []
      for await (const part of req) parts.push(part)
      const body = JSON.parse(Buffer.concat(parts))
      const prompts = body.messages.filter(m => m.role === 'user' || m.role === 'assistant')
      const text = JSON.stringify(prompts.at(-1)?.content ?? '')
      const fromDesktop = text.includes(desktopQuestion)
      const tools = (body.tools ?? []).map(t => t.function?.name)
      const projectRequest = prompts.some(p => p.role === 'user' && JSON.stringify(p.content).includes('只读检查当前应用项目'))
      if (projectRequest) projectTools.push(tools)
      const unexpected = tools.some(name => !projectRequest || !['list_project_files', 'read_project_file'].includes(name))
      if (!fromDesktop && (unexpected || /fixture-secret|hidden-tool|hidden-project/.test(JSON.stringify(body)))) {
        violations.push(unexpected ? 'unexpected tools: ' + tools.filter(s => /^[\w-]+$/.test(s)).join(', ') : 'unexpected private data')
      }
      if (!fromDesktop) {
        calls.push(prompts)
        selectedModels.push(body.model)
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
        id: 'reply-' + calls.length, object: 'chat.completion.chunk', created: 123, model,
        choices: [{ index: 0, delta, finish_reason }]
      }) + '\n\n')
      if (fromDesktop) {
        chunk({ role: 'assistant', content: '电脑正在整理结果。' })
        await release.promise
        if (!res.destroyed) {
          chunk({ content: '电脑发起的对话也已经完成。' })
          chunk({}, 'stop')
          res.end('data: [DONE]\n\n')
        }
        return
      }
      if (projectRequest) {
        const result = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'fixture-project-list')
        if (!result && projectTools.length === 1 && managedProjectId) {
          assert.ok(body.messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes(managedProjectId)))
          chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'fixture-project-list', type: 'function',
            function: { name: 'list_project_files', arguments: JSON.stringify({ project_id: managedProjectId }) } }] })
          chunk({}, 'tool_calls')
          return res.end('data: [DONE]\n\n')
        }
        projectRead = !!result && JSON.stringify(result.content).includes('entries')
      }
      chunk({ role: 'assistant', content: '先核对了三个步骤。' })
      if (text.includes('等待停止')) {
        const interval = setInterval(() => res.write(': waiting\n\n'), 5000)
        res.once('close', () => clearInterval(interval))
        return
      }
      await delay(2450)
      if (res.destroyed) return
      const content = text.includes('上一个问题')
        ? '\n\n上一个问题和第一条回复都保留在同一段对话里。'
        : '\n\n**验证结果**\n\n1. 电脑已保存你的消息。\n2. 手机和网页可以查看进度。\n3. 重新连接后可继续追问。\n\n```text\n3 / 3 passed\n```'
      chunk({ content })
      chunk({}, 'stop')
      res.end('data: [DONE]\n\n')
    } catch (error) {
      violations.push(error.message)
      res.end()
    }
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  await client.call('provider.save', { provider: {
    id: providerId, name: 'Local text provider', apiProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:' + http.address().port + '/v1',
    apiKey: 'fixture-secret', activeModel: model, models: [{ id: model }, { id: 'fixture-fast' }]
  } })
  const createdAt = new Date().toISOString()
  const msg = (role, content) => ({ id: crypto.randomUUID(), role, content })
  if (!empty) await db.save({ id: 'chat-history', createdAt, title: '电脑上的已有对话', workspaceRootPath: '/hidden-project', workspaceRootName: '验收清单',
    messages: [
      msg('user', '帮我列一份检查清单'), msg('assistant', '先测试新建，再测试追问。'),
      ...Array.from({ length: 20 }, (_, n) => [msg('user', '第 ' + (n + 1) + ' 个问题'), msg('assistant', '已检查第 ' + (n + 1) + ' 项。')]).flat(),
      { ...msg('assistant', '这条回复来自电脑保存的历史记录。'), thinking: 'hidden-tool' }
    ] })
  await db.save({ id: 'private', createdAt, title: 'hidden-group', messages: [], groupId: 'group' })
  const engine = new RustHarnessEngine({ client, services: {} })
  const changes = []
  const api = new WebConversations({
    history: () => db, provider: (id, requested) => ({ providerId, model: requested || model }),
    devices: {
      projects: async () => (await client.call('project.list', {})).projects,
      models: () => [model, 'fixture-fast'].map(name => ({ providerId, model: name, provider: 'Local text provider' }))
    },
    desktopRun: id => id === desktopId ? nativeRun : undefined,
    streamId: (session, id) => client.chatTaskStream(session, id),
    stream: (messages, options) => engine.chatStream(messages, undefined, options),
    changed: id => changes.push(id)
  })
  return {
    async seedChats () {
      const { projects } = await client.call('project.list', {})
      const shared = projects.find(p => p.name === 'Shared project')
      assert.ok(shared)
      managedProjectId = shared.id
      for (let i = 1; i <= 47; ++i) {
        await db.save({ id: 'history-' + i, createdAt, title: '电脑历史第 ' + i + ' 条',
          ...(i === 1 ? { projectId: shared.id, targetProjectId: shared.id } : {}),
          messages: [msg('user', '检查第 ' + i + ' 份记录'), msg('assistant', '完成了第 ' + i + ' 份记录。')] })
      }
      return true
    },
    async beginDesktopChat () {
      const sessionId = 'native-desktop-chat'
      const row = { id: desktopId, createdAt, title: '电脑发起的对话', messages: [
        { ...msg('user', desktopQuestion + '\n\nhidden-project'), blocks: [
          { id: 'visible', kind: 'content', content: desktopQuestion },
          { id: 'file', kind: 'attachment', fileName: 'hidden-project.txt', previewText: 'hidden-tool' }
        ] }
      ] }
      await db.save(row)
      const text = { user: '', answer: '' }
      nativeRun = { sessionId, text }
      const ready = Promise.withResolvers()
      finished = (async () => {
        try {
          for await (const event of engine.chatStream([msg('user', desktopQuestion)], undefined, {
            providerConfig: { providerId, model }, authMode: 'strict',
            sessionId, conversationId: desktopId, abortSignal: AbortSignal.timeout(60_000),
            allowedToolNames: ['__electron_policy_denied_all_tools__'], deniedToolNames: ['search_tools']
          })) {
            updateWebTurn(text, event)
            if (text.answer) ready.resolve(true)
            if (event.type === 'error') throw new Error('Native desktop generation failed')
            if (event.type === 'done') {
              row.messages.push(msg('assistant', event.message.content))
              await db.save(row)
              return true
            }
          }
          return false
        } catch (error) {
          ready.reject(error)
          return false
        } finally { nativeRun = undefined }
      })()
      return await Promise.race([ready.promise, finished.then(() => false)])
    },
    async finishDesktopChat () { release.resolve(); return await finished },
    async addDesktopChat (name) {
      const title = '电脑新增 · ' + name
      await db.save({ id: crypto.randomUUID(), title, createdAt: new Date().toISOString(),
        messages: [msg('user', '整理一下' + name), msg('assistant', name + '已更新。')] })
      return title
    },
    deviceRequest (req) {
      assert.match(req.streamId, /^lan\.request:taskLink\.deviceChat:[0-9a-f-]{36}$/)
      assert.ok(!req.conversationId)
      return api.deviceRequest(req.payload)
    },
    request (req) {
      assert.match(req.streamId, /^lan\.request:taskLink\.webChat:[0-9a-f-]{36}$/)
      assert.ok(!req.conversationId)
      return api.request(req.payload)
    },
    inspect () {
      const stored = new ChatHistoryStorage(dir)
      return {
        calls, violations, changes, selectedModels, projectTools, projectRead,
        deviceRows: stored.list().filter(r => /^(phone|web)-/.test(r.id)).map(r => {
          const { title, projectId, workspaceRootName, selectedModel, messages } = stored.get(r.id)
          return { title, projectId, workspaceRootName, selectedModel, turns: messages.length }
        }),
        rows: stored.list().filter(r => r.id.startsWith('web-')).map(r =>
          stored.get(r.id).messages.map(m => ({ role: m.role, content: m.content })))
      }
    },
    async close () { release.resolve(); http.close(); http.closeAllConnections(); await db.dispose() }
  }
}

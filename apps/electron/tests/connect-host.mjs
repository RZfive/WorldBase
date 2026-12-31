// Stdio-only fixture used by apps/mobile/test/connect_ffi_test.dart. Exercise
// the real Electron RPC client and native approval boundary against ephemeral
// app-server processes. Never touch the user's workspace or cloud service.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { desktopTaskRows, controlDesktopBot } from '../electron/main-process/task-link.ts'
import { connectHandler } from '../electron/main-process/connect.ts'

assert.match(process.env.WORLDBASE_CONNECT_ORIGIN ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
process.env.WORLDBASE_RUST_HARNESS = process.env.WB_FIXTURE_APP_SERVER || fileURLToPath(new URL('../../../harness-rs/target/debug/worldbase-app-server', import.meta.url))
async function testSite () {
  const port = Number(new URL(process.env.WORLDBASE_CONNECT_ORIGIN).port)
  assert.ok(port > 0)
  const { startWorker, localMailbox } = await import('../../../../worldbase-admin/scripts/connect-fixture.mjs')
  const { mf } = await startWorker(port, {
    mailbox: process.env.WB_FIXTURE_MAILBOX ? localMailbox(process.env.WB_FIXTURE_MAILBOX) : undefined,
    bindings: {
      SITE_ORIGIN: 'http://127.0.0.1:18889', PUBLIC_ORIGIN: process.env.WORLDBASE_CONNECT_ORIGIN,
      PUBLIC_SUBSCRIPTIONS: process.env.WB_FIXTURE_PUBLIC_SUBSCRIPTIONS === '1' ? 'on' : 'off'
    }
  })
  return mf
}

const site = process.argv.includes('--website') ? await testSite() : null
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-connect-desktops-'))
if (site) {
  process.env.HOME = root
  process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1,localhost'
}
const hosts = new Map()
const write = line => process.stdout.write(JSON.stringify(line) + '\n')

// Hold a real interactive Rust run at a local provider boundary. A correction
// interrupts that stream and starts the next one on the same loopback server.
async function startTestChat (client) {
  const title = '网页协作验收'
  const session = 'website-steer'
  const texts = []
  const provider = createServer((req, res) => {
    req.resume()
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(': waiting\n\n')
    const interval = setInterval(() => res.write(': waiting\n\n'), 10_000)
    res.once('close', () => clearInterval(interval))
    provider.emit('stream-open')
  })
  const stop = async () => {
    if (client.isRunning()) await client.stopSession(session).catch(() => {})
    provider.close()
    provider.closeAllConnections()
  }
  try {
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    const model = 'fixture-model'
    await client.call('provider.save', { provider: {
      id: session, name: 'Local test stream', apiProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
      apiKey: 'fixture-only', activeModel: model, models: [{ id: model }]
    } })
    const conversation = await client.call('conversation.create', { title })
    const ready = once(provider, 'stream-open', { signal: AbortSignal.timeout(15_000) })
    await Promise.all([
      ready,
      client.chatStream(session, conversation.id, '等待补充指令。', { providerId: session, model }, frame => {
        // The Rust agent emits this event after committing the user message.
        if (frame.kind === 'steered') texts.push(frame.content)
      })
    ])
    assert.ok(client.hasSession(session))
    return { title, texts, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

async function start (id, reopen = false) {
  assert.match(id, /^[a-d]$/)
  const workspace = path.join(root, id)
  await fs.mkdir(workspace, { recursive: true })
  const goal = { id: 'test-bot', title: 'Shared name', status: 'active' }
  let executions = 0
  const sources = { longTermGoalService: {
    listGoals: () => host.noGoals ? [] : [goal],
    getGoal: key => key === goal.id ? goal : null,
    setGoalStatus: (key, status) => {
      assert.equal(key, goal.id)
      executions++
      return Object.assign(goal, { status })
    }
  } }
  const client = new RustHarnessClient({
    workspace, dataDir: path.join(workspace, 'storage'), onEvent () {},
    onPermissionRequest: () => false,
    onHostRequest: async request => {
      const { requestKind, payload } = request
      if (requestKind === 'taskLink.deviceChat' && host.webChats) return host.webChats.deviceRequest(request)
      if (requestKind === 'taskLink.webChat' && site && host.webChats) return host.webChats.request(request)
      if (requestKind === 'taskLink.list') return desktopTaskRows(sources)
      if (requestKind === 'taskLink.command') return controlDesktopBot(sources, payload)
      throw new Error('Unexpected host callback: ' + requestKind)
    }
  })
  let providers = {
    providers: [{ id: 'local-'+id, name: 'Desktop demo', baseUrl: 'https://desktop.example.test/v1',
      apiKey: 'fixture-only-desktop-' + id, apiProtocol: 'openai-responses', activeModel: 'desktop-demo', models: ['desktop-demo'] }],
    activeProviderId: 'local-'+id, enabledProviderIds: ['local-'+id]
  }
  const connect = connectHandler(req => client.call('onlineGroups.connect', [req]), key => key, {
    load: () => structuredClone(providers), save: async cfg => { providers = cfg }
  })
  const host = { client, connect, executions: () => executions, vaultCheck: () => {
    const p = providers.providers.find(p => p.id.startsWith('wbk-'))
    return { imported: p?.apiKey === 'fixture-only-mobile' && p?.baseUrl === 'https://phone.example.test/v1',
      activePreserved: providers.activeProviderId === 'local-'+id }
  } }
  hosts.set(id, host)
  await client.call('onlineGroups.start', {
    dataDir: path.join(workspace, 'groups'), channelPort: 0, channelBind: '127.0.0.1',
    lanApiPort: 0, lanApiBind: '127.0.0.1', hostname: 'Test ' + id
  })
  const result = await connect({ op: 'accounts' }, () => true)
  assert.equal(result.origin, process.env.WORLDBASE_CONNECT_ORIGIN)
  assert.equal(result.accounts.length, reopen ? 1 : 0)
  if (!reopen && !result.pending) {
    await client.call('project.create', { name: 'Private project' })
    await client.call('project.create', { name: 'Shared project' })
  }
  return host
}

try {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, input, decision } = JSON.parse(line)
    try {
      if (site && input.op === 'review') {
        const admin = await site.getWorker('admin-client')
        const response = await admin.fetch('https://admin.local/', { method: 'POST', body: JSON.stringify(input.action) })
        const { ok, data } = await response.json()
        assert.ok(ok)
        write({ result: data })
        continue
      }
      const host = hosts.get(id) ?? await start(id)
      if (!site && input.op === 'restartDesktop') {
        await host.webChats.close()
        await host.client.callRunning('onlineGroups.stop', {})
        host.client.dispose()
        hosts.delete(id)
        const reopened = await start(id, true)
        const { webChatFixture } = await import('./web-chat-fixture.mjs')
        reopened.webChats = await webChatFixture(reopened.client, path.join(root, id, 'web-chats'), { empty: true })
        write({ result: true })
        continue
      }
      if (site && input.op === 'prepareEmptyDesktop') {
        assert.ok(!host.webChats && !host.testChat)
        const { webChatFixture } = await import('./web-chat-fixture.mjs')
        host.noGoals = true
        host.webChats = await webChatFixture(host.client, path.join(root, id, 'web-chats'), { empty: true })
        write({ result: true })
        continue
      }
      if (input.op === 'seedChats') {
        const { webChatFixture } = await import('./web-chat-fixture.mjs')
        host.webChats ??= await webChatFixture(host.client, path.join(root, id, 'web-chats'))
        write({ result: await host.webChats.seedChats() })
        continue
      }
      if (input.op === 'inspectWebChats') { write({ result: host.webChats.inspect() }); continue }
      if (['beginDesktopChat', 'finishDesktopChat', 'addDesktopChat'].includes(input.op)) {
        write({ result: await host.webChats[input.op](input.name) })
        continue
      }
      if (site && (input.op === 'startTestChat' || input.op === 'receivedSteer')) {
        const { accounts } = await host.connect({ op: 'accounts' }, () => true)
        assert.ok(accounts.some(account => account.spaceId === input.spaceId), 'Desktop not bound')
        if (input.op === 'startTestChat') {
          host.testChat ??= await startTestChat(host.client)
          const { webChatFixture } = await import('./web-chat-fixture.mjs')
          host.webChats ??= await webChatFixture(host.client, path.join(root, id, 'web-chats'))
          write({ result: { title: host.testChat.title } })
        } else {
          write({ result: { texts: host.testChat?.texts ?? [] } })
        }
        continue
      }
      if (site && input.op === 'restartPending') {
        await host.webChats?.close()
        await host.testChat?.stop()
        await host.client.callRunning('onlineGroups.stop', {})
        host.client.dispose()
        hosts.delete(id)
        const reopened = await start(id)
        write({ result: await reopened.connect({ op: 'accounts' }, () => true) })
        continue
      }
      if (input.op === 'vaultCheck') { write({ result: host.vaultCheck() }); continue }
      if (input.op === 'executions') { write({ result: host.executions() }); continue }
      const result = await host.connect(input, () => true, async options => {
        assert.equal(options.defaultId, 0)
        assert.ok(decision >= 0 && decision < options.buttons.length)
        return { response: decision, checkboxChecked: false }
      })
      write({ result })
    } catch (error) {
      write({ error: String(error?.message || 'fixture failed') })
    }
  }
} finally {
  for (const { client, testChat, webChats } of hosts.values()) {
    await webChats?.close()
    await testChat?.stop()
    if (client.isRunning()) await client.callRunning('onlineGroups.stop', {}).catch(() => {})
    client.dispose()
  }
  await site?.dispose()
  await fs.rm(root, { recursive: true, force: true })
}

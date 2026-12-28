// Stdio-only fixture used by apps/mobile/test/connect_ffi_test.dart. Exercise
// the real Electron RPC client and native approval boundary against ephemeral
// app-server processes. Never touch the user's workspace or cloud service.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { desktopTaskRows, controlDesktopBot } from '../electron/main-process/task-link.ts'
import { connectHandler } from '../electron/main-process/connect.ts'

assert.match(process.env.WORLDBASE_CONNECT_ORIGIN ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
process.env.WORLDBASE_RUST_HARNESS = fileURLToPath(new URL('../../../harness-rs/target/debug/worldbase-app-server', import.meta.url))
async function testSite () {
  assert.equal(process.env.WORLDBASE_CONNECT_ORIGIN, 'http://127.0.0.1:18791')
  const { startWorker, localMailbox } = await import('../../../../worldbase-admin/scripts/connect-fixture.mjs')
  const { mf } = await startWorker(18791, {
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
const hosts = new Map()
const write = line => process.stdout.write(JSON.stringify(line) + '\n')
async function start (id) {
  assert.match(id, /^[a-d]$/)
  const workspace = path.join(root, id)
  await fs.mkdir(workspace, { recursive: true })
  const goal = { id: 'test-bot', title: 'Shared name', status: 'active' }
  let executions = 0
  const sources = { longTermGoalService: {
    listGoals: () => [goal],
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
    onHostRequest: async ({ requestKind, payload }) => {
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
  assert.equal(result.accounts.length, 0)
  if (!result.pending) {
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
      if (site && input.op === 'restartPending') {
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
  for (const { client } of hosts.values()) {
    if (client.isRunning()) await client.callRunning('onlineGroups.stop', {}).catch(() => {})
    client.dispose()
  }
  await site?.dispose()
  await fs.rm(root, { recursive: true, force: true })
}

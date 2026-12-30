import test from 'node:test'
import assert from 'node:assert/strict'
import { connectHandler, isTrustedConnectFrame } from '../electron/main-process/connect.ts'
import { connectPageUrl, isConnectExternalUrl, regionForTimeZone } from '../src/shared/connect.ts'

const phone = { id: 'phone', accountId: 'guest', kind: 'mobile', online: true,
  safetyCode: '1234 5678 ABCD', name: 'Phone\n\u202e' }
const device = { id: 'mac', accountId: 'owner', kind: 'desktop', name: 'Mac', safetyCode: '1234 5678 ABCA' }
const pending = { ...phone, id: 'req', purpose: 'host', peerId: 'phone' }
const table = { account: { id: 'owner' }, spaceId: 'A', device, devices: [device, phone], requests: [pending],
  members: [device, phone].map(p => ({ ...p, peerId: p.id, groupId: 'room' })) }
const grant = { op: 'grant', peerId: phone.id, spaceId: 'A', safetyCode: phone.safetyCode,
  control: true, shareTeam: true, shareRooms: true, expiresAt: 9999999999 }
const yes = async () => ({ response: 1, checkboxChecked: false })
const ok = () => true

test('the main window alone can open the exact account routes; plans are hidden', () => {
  const mainFrame = {}
  const webContents = { mainFrame }
  const owner = { webContents, isDestroyed: () => false }
  const event = { sender: webContents, senderFrame: mainFrame }
  assert.equal(isTrustedConnectFrame(event, owner), true)
  assert.equal(isTrustedConnectFrame(event, null), false)
  assert.equal(isTrustedConnectFrame(event, { ...owner, isDestroyed: () => true }), false)
  assert.equal(isTrustedConnectFrame({ ...event, senderFrame: {} }, owner), false)
  assert.equal(isTrustedConnectFrame({ ...event, sender: {} }, owner), false)
  const oauth = 'https://connect.worldbase.world/oauth/authorize?state=' + 'A-_'.repeat(14) + 'b'
  assert.equal(isConnectExternalUrl(oauth), true)
  assert.equal(isConnectExternalUrl(connectPageUrl('home', 'zh-CN')), true)
  assert.equal(isConnectExternalUrl(connectPageUrl('home', 'en-US')), true)
  for (const url of [oauth.slice(0, -1), oauth + 'x', oauth + '#', oauth + '&code=1',
    oauth.replace('https:', 'http:'), oauth.replace('.world/', '.world.evil.test/'),
    oauth.replace('connect.', 'user@connect.'), oauth.replace('authorize', 'elsewhere'),
    'https://worldbase.world/some-path', connectPageUrl('plan', 'en-US'), connectPageUrl('plan', 'zh-CN')]) {
    assert.equal(isConnectExternalUrl(url), false)
  }
})

test('routing hints use the local time zone without prompting or sending it', () => {
  for (const [zone, region] of Object.entries({
    'America/Los_Angeles': 'wnam', 'America/New_York': 'enam', 'America/Argentina/Buenos_Aires': 'sam',
    'America/Sao_Paulo': 'sam', 'Europe/Paris': 'weur', 'Europe/Kyiv': 'eeur', 'Asia/Dubai': 'me',
    'Australia/Sydney': 'oc', 'Africa/Nairobi': 'afr', 'Asia/Shanghai': 'apac', 'UTC': 'apac', '': 'apac'
  })) assert.equal(regionForTimeZone(zone), region)
})

test('account rename trims the display name and passes only its expected previous value and space', async () => {
  const { invoke, calls } = fixture()
  const request = { op: 'renameAccount', spaceId: 'A', name: '月亮 🌙', previousName: '工作室' }
  await invoke({ ...request, name: '  月亮 🌙  ', accountId: 'other', device: 'ignore' }, ok, yes)
  await assert.rejects(invoke(request, () => false, yes), /Invalid/)
  for (const bad of [{ spaceId: '' }, { previousName: undefined }, { previousName: 'a\nb' },
    { name: null }, { name: '   ' }, { name: '🌙'.repeat(30) + 'a' }, { name: 'a\tb' }, { name: 'a\u202eb' }]) {
    await assert.rejects(invoke({ ...request, ...bad }, ok, yes), /Invalid/)
  }
  assert.deepEqual(calls, [request])
})

test('account preferences pass only the two supported values and their revision', async () => {
  const { invoke, calls } = fixture()
  const preferences = { theme: 'dark', chatFontSize: 24, revision: 1 }
  const request = { op: 'savePreferences', spaceId: 'A', preferences }
  await invoke({ op: 'preferences', spaceId: 'A', extra: 'discard' }, ok, yes)
  await invoke({ ...request, extra: 'discard' }, ok, yes)
  assert.deepEqual(calls, [{ op: 'preferences', spaceId: 'A' }, request])
  await assert.rejects(invoke(request, () => false, yes), /Invalid/)
  await assert.rejects(invoke({ op: 'preferences' }, ok, yes), /Invalid/)
  for (const bad of [{ theme: 'invalid' }, { revision: -1 }, { chatFontSize: 11 }, { chatFontSize: 25 },
    { chatFontSize: 16.5 }, { apiKey: 'must not pass' }, { updatedAt: 123 }, { fontFamily: 'local only' }]) {
    await assert.rejects(invoke({ ...request, preferences: { ...preferences, ...bad } }, ok, yes), /Invalid/)
  }
  assert.equal(calls.length, 2)
})

function fixture () {
  const calls = []
  const invoke = connectHandler(async request => {
    calls.push(request)
    if (request.op === 'directory') return table
    if (request.op === 'projects') return [{ project: 'known', title: 'Shared' }]
    return request
  }, (key, params) => key + (params ? JSON.stringify(params) : ''))
  return { invoke, calls }
}

test('untrusted frames, raw RPC and a changed identity never see a consent prompt', async () => {
  const { invoke, calls } = fixture()
  for (const req of [{ op: 'configureRelay' }, { op: 'task' }, { op: 'request' }, null, [],
    { ...grant, peerId: 'other' }, { ...grant, safetyCode: '1111 1111 1111' }, { ...grant, spaceId: 'other' },
    { ...grant, project: 'unknown' }, { ...grant, op: 'revoke' }]) {
    await assert.rejects(invoke(req, ok, yes), /Invalid/)
  }
  await assert.rejects(invoke(grant, () => false, yes), /Invalid/)
  assert.ok(calls.every(r => ['directory', 'projects'].includes(r.op)))
})

test('web control requires a matching live request and separate, default-deny native consent', async () => {
  const web = { id: 'web-1', safetyCode: phone.safetyCode, approved: false, expiresAt: Math.floor(Date.now() / 1000) + 90 }
  const request = { op: 'webControl', requestId: web.id, safetyCode: web.safetyCode, spaceId: 'A', approved: true }
  const invoke = connectHandler(async req => req.op === 'directory' ? { ...table, connected: true, webControls: [web] } : req, key => key)
  for (const bad of [{ ...request, requestId: 'other' }, { ...request, safetyCode: 'wrong' }, { ...request, approved: 'true' }]) {
    await assert.rejects(invoke(bad, ok, yes), /Invalid/)
  }
  await assert.rejects(invoke(request, ok, async opts => {
    assert.equal(opts.defaultId, 0)
    assert.equal(opts.cancelId, 0)
    assert.equal(opts.buttons[1], 'connect.allowControl')
    assert.equal(opts.detail, 'connect.controlFixed')
    return { response: 0 }
  }), /cancelled/)
  web.renewable = true
  await assert.rejects(invoke(request, ok, async opts => {
    assert.equal(opts.detail, 'connect.controlDetails')
    return { response: 0 }
  }), /cancelled/)
  assert.deepEqual(await invoke({ ...request, shell: 'not-an-action', key: 'ignored' }, ok, yes), { ...request, conversations: true })
  assert.deepEqual(await invoke({ ...request, conversations: true }, ok, async opts => {
    assert.deepEqual(opts.buttons, ['common.cancel', 'connect.allowConversations', 'connect.allowTasksOnly'])
    return { response: 2 }
  }), request)
  web.approved = true
  await assert.rejects(invoke(request, ok, yes), /Invalid/)
  const end = { ...request, approved: false }
  assert.deepEqual(await invoke(end, ok, () => assert.fail()), end)
})

test('phone conversations require an explicit native read or control choice', async () => {
  const { invoke } = fixture()
  const request = { ...grant, shareChats: true, project: 'known' }
  const read = await invoke(request, ok, async opts => {
    assert.equal(opts.defaultId, 0)
    assert.equal(opts.cancelId, 0)
    assert.deepEqual(opts.buttons, ['common.cancel', 'connect.phoneRead', 'connect.phoneSend'])
    assert.ok(opts.detail.includes('connect.phoneChatDetail'))
    assert.ok(opts.detail.includes('Shared'))
    return { response: 1 }
  })
  assert.equal(read.shareChats, true)
  assert.equal(read.control, false)
  assert.equal(read.shareTeam, false)
  assert.equal(read.project, 'known')
  const control = await invoke(request, ok, async () => ({ response: 2 }))
  assert.deepEqual(control, { ...read, control: true })
  await assert.rejects(invoke(request, ok, async () => ({ response: 0 })), /cancelled/)
  const legacy = await invoke({ ...grant, shareChats: 'true' }, ok, yes)
  assert.equal(legacy.shareChats, undefined)
})

test('the main process reconstructs authority exclusively from a native choice', async () => {
  const { invoke } = fixture()
  const result = await invoke(grant, ok, async opts => {
    assert.equal(opts.cancelId, 0)
    assert.equal(opts.defaultId, 0)
    assert.ok(opts.detail.includes('guest'))
    assert.ok(!opts.detail.includes('\u202e'))
    return yes()
  })
  assert.deepEqual(result, { op: 'grant', spaceId: 'A', peerId: phone.id, safetyCode: phone.safetyCode,
    project: null, control: false, shareTeam: false, shareRooms: false })
  const single = await invoke({ ...grant, project: 'known' }, ok, async opts => {
    assert.equal(opts.buttons.length, 3)
    assert.equal(opts.checkboxLabel, undefined)
    assert.ok(opts.detail.includes('Shared'))
    return { response: 2, checkboxChecked: true }
  })
  assert.deepEqual(single, { ...result, project: 'known', control: true })
  await assert.rejects(invoke({ ...grant, project: 'known' }, ok, async () => ({ response: 3 })), /cancelled/)
})

test('phone trust is native, scoped, and available only to the current account', async () => {
  const request = { ...grant, op: 'trustPhone', version: 'renderer-supplied' }
  const denied = () => assert.fail('must reject before showing any confirmation')
  await assert.rejects(fixture().invoke(request, ok, denied), /Invalid/)
  const same = { ...phone, accountId: device.accountId }
  const invoke = connectHandler(async req => {
    if (req.op === 'directory') return { ...table, devices: [device, same] }
    if (req.op === 'projects') return [{ project: 'known', title: 'Shared' }]
    return req
  }, key => key)
  await assert.rejects(invoke({ ...request, op: 'openTrustedSession' }, ok, denied), /Invalid/)
  await assert.rejects(invoke({ ...request, safetyCode: '0000 0000 0000' }, ok, denied), /Invalid/)
  await assert.rejects(invoke(request, ok, async () => ({ response: 0 })), /cancelled/)
  const result = await invoke(request, ok, async opts => {
    assert.equal(opts.message, 'connect.trustTitle')
    assert.ok(opts.detail.includes('connect.trustDetail') && opts.detail.includes(phone.safetyCode))
    assert.equal(opts.cancelId, 0)
    assert.equal(opts.defaultId, 0)
    assert.equal(opts.checkboxChecked, false)
    return yes()
  })
  assert.deepEqual(result, { op: 'trustPhone', spaceId: 'A', peerId: phone.id, safetyCode: phone.safetyCode,
    project: null, control: false, shareTeam: false, shareRooms: false })
  const project = await invoke({ ...request, project: 'known' }, ok, async opts => {
    assert.equal(opts.buttons.length, 3)
    assert.equal(opts.checkboxLabel, undefined)
    return { response: 2, checkboxChecked: true }
  })
  assert.deepEqual(project, { ...result, project: 'known', control: true })
  const full = await invoke(request, ok, async () => ({ response: 3, checkboxChecked: true }))
  assert.deepEqual(full, { ...result, control: true, shareTeam: true, shareRooms: true })
  same.online = false
  await assert.rejects(invoke(request, ok, denied), /Invalid/)
})

test('dismissal, overlapping prompts and a replaced window never commit', async () => {
  const { invoke, calls } = fixture()
  let active = true
  await assert.rejects(invoke(grant, () => active, async () => {
    await assert.rejects(invoke(grant, ok, yes), /Invalid/)
    active = false
    return yes()
  }), /cancelled/)
  for (const req of [{ op: 'logout', localOnly: true },
    { op: 'decide', approved: true, linkId: 'req', safetyCode: phone.safetyCode },
    { op: 'groups', action: ' delete ', args: ['room'] }, { op: 'groups', action: 'leave', args: ['room'] },
    { op: 'removeMember', groupId: 'room', peerId: 'phone' }]) {
    await assert.rejects(invoke({ ...req, spaceId: 'A' }, ok, async () => ({ response: 0 })), /cancelled/)
  }
  assert.ok(calls.every(r => r.op === 'directory'))
  const accepted = { op: 'decide', approved: true, linkId: 'req', spaceId: 'A', safetyCode: phone.safetyCode }
  assert.deepEqual(await invoke({ ...accepted, control: true }, ok, yes), accepted)
})


test('browser consent and sign-out are decided using fresh native context', async () => {
  const request = { op: 'decide', approved: true, spaceId: 'A', linkId: 'req', safetyCode: pending.safetyCode, browser: false }
  const prompts = []
  const decide = connectHandler(async item => item.op === 'directory'
    ? { ...table, requests: [{ ...pending, purpose: 'web', kind: 'browser', name: 'WorldBase Web' }] }
    : item, key => key)
  const show = async options => { prompts.push(options); return yes() }
  const result = await decide(request, ok, show)
  assert.equal(result.browser, true)
  assert.ok(prompts[0].detail.includes('connect.webDetail'))
  assert.equal(prompts[0].buttons[1], 'connect.web')
  assert.equal((await decide({ ...request, approved: false }, ok, show)).browser, true)
  assert.equal(prompts.length, 1)
  await assert.rejects(decide({ op: 'signOutWeb', spaceId: 'A' }, ok, async () => ({ response: 0 })), /cancelled/)
  const action = await decide({ op: 'signOutWeb', spaceId: 'A', accountId: 'another' }, ok, show)
  assert.deepEqual(action, { op: 'signOutWeb', spaceId: 'A' })
})


test('vault uses only a confirmed local provider, filters account copies and never returns a key', async () => {
  const endpoint = 'https://demo.example.test/v1'
  const local = { id: 'local', name: 'Demo', baseUrl: endpoint, apiKey: 'local-only-demo',
    apiProtocol: 'openai-chat', activeModel: 'demo', models: ['demo'], catalogSecretAccessKey: 'private' }
  let config = {
    activeProviderId: local.id, enabledProviderIds: [local.id],
    providers: [local, { ...local, id: 'wbk-guest-existing' },
      { ...local, id: 'plugin', apiProtocol: 'plugin:example' },
      { ...local, id: 'query', baseUrl: endpoint + '?key=hidden' }]
  }
  let saves = 0
  const calls = []
  const dialog = async opts => {
    assert.equal(opts.cancelId, 0)
    assert.equal(opts.defaultId, 0)
    assert.ok(opts.detail.includes(endpoint))
    assert.ok(opts.detail.includes('owner'))
    assert.equal(opts.detail.includes(local.apiKey), false)
    return yes()
  }
  const invoke = connectHandler(async req => {
    assert.equal(req.op === 'accounts' || req.op === 'vault', true)
    if (req.op === 'accounts') return { accounts: [{ spaceId: 'A', account: { id: 'owner', name: 'My account' } }] }
    calls.push(req)
    if (req.action === 'import') return { transfer: { ...local, id: 'wbk-owner-restored', apiKey: 'synthetic-restored' } }
    if (req.action === 'status') return { transfer: local }
    return { enabled: true, revision: 1 }
  }, k => k, { load: () => structuredClone(config), save: async cfg => { saves++; config = cfg } })
  const basic = { op: 'vault', spaceId: 'A' }
  const sources = await invoke({ ...basic, action: 'sources' }, ok, dialog)
  assert.deepEqual(sources.sources.map(p => p.id), ['local'])
  assert.doesNotMatch(JSON.stringify(sources), /apiKey|local-only-demo|private|hidden/)
  const put = { ...basic, action: 'put', revision: 0, recovery: 'test-local', expectedUrl: endpoint, sourceId: 'local' }
  for (const request of [
    { ...put, apiKey: 'x' }, { ...put, source: local }, { ...put, sourceId: 'plugin' },
    { ...put, sourceId: 'wbk-guest-existing' }, { ...put, expectedUrl: 'https://other.example.test' },
    { ...put, spaceId: 'B' }, { ...put, action: 'export' }, { ...put, action: 'clear', confirmation: 'wrong' }
  ]) await assert.rejects(invoke(request, ok, dialog), /Invalid/)
  await assert.rejects(invoke(put, ok, async () => ({ response: 0 })), /cancelled/)
  assert.equal(calls.length, 0)
  await invoke(put, ok, dialog)
  assert.equal(calls.at(-1).source.apiKey, local.apiKey)
  assert.equal(calls.at(-1).source.catalogSecretAccessKey, undefined)
  const restore = { ...basic, action: 'import', revision: 1, recovery: 'test-local', entryId: 'restored', expectedUrl: endpoint }
  await assert.rejects(invoke(restore, ok, async () => ({ response: 0 })), /cancelled/)
  assert.equal(saves, 0)
  assert.deepEqual(await invoke(restore, ok, dialog), { saved: true })
  const last = config.providers.at(-1)
  assert.equal(last.apiKey, 'synthetic-restored')
  assert.equal(last.catalogSecretAccessKey, undefined)
  assert.equal(config.activeProviderId, 'local')
  last.activeModel = 'preserved'
  await invoke(restore, ok, dialog)
  assert.equal(config.providers.at(-1).activeModel, 'preserved')
  assert.equal(config.providers.length, 5)
  config.providers.at(-1).baseUrl = 'https://elsewhere.example.test'
  await assert.rejects(invoke(restore, ok, dialog), /vaultDestinationChanged/)
  await assert.rejects(invoke({ ...basic, action: 'status' }, ok, dialog), /Invalid/)
  assert.equal(saves, 2)
})

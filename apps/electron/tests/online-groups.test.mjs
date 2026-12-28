import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { computed, createRenderer, isReactive, normalizeClass, ref } from 'vue'
import { createI18n } from 'vue-i18n'
import { createOnlineGroupChatState, mapOnlineMessages } from '../src/renderer/components/chat/panel/online-group-chat.ts'
import { applyOnlineGroupCatalogState, mergeAgentGroupCatalog, onlineGroupCatalog, onlineGroupConversationId } from '../src/renderer/components/chat/panel/online-group-catalog.ts'
import { createChatSidebarState } from '../src/renderer/components/chat/panel/sidebar-state.ts'
import {
  ONLINE_GROUP_EVERYONE_TOKENS,
  ONLINE_GROUP_MENTION_MAX,
  onlineGroupAgentNamings,
  onlineGroupMessageMentions,
  onlineGroupMemberCalled,
  resolveOnlineGroupMentions,
  sanitizeOnlineGroupMentions
} from '../src/shared/online-group-mentions.ts'
import { describeDiscoveryFailure } from '../src/renderer/components/chat/layout/online-group-discovery.ts'
import {
  ONLINE_GROUP_JOIN_POLICY_OPTIONS,
  onlineGroupJoinAction,
  onlineGroupJoinPolicyOption
} from '../src/renderer/components/chat/layout/online-group-join.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { DEFAULT_LOCALE, messages } from '../src/locales/index.ts'

// ---- What the window shows -------------------------------------------------------------------------
//
// `loadSetupComponent` runs a component's setup and watchers and renders
// nothing: its template is not compiled. That tells what the state is, not
// what is on the screen. `loadRendered` compiles the template as well, of the
// component and of the components it uses, and `renderedFixture` mounts it on
// a tree of plain objects standing in for the DOM. A test then reads off that
// tree what the window shows, and presses its buttons there.

const renderedMessages = createI18n({ legacy: false, locale: DEFAULT_LOCALE, fallbackLocale: DEFAULT_LOCALE, messages })
const renderedModules = new Map()
// While a module is evaluated it is handed the components it uses through this.
const RENDERED_COMPONENTS = Symbol.for('worldbase.tests.renderedComponents')
let renderedQueue = Promise.resolve()
let renderedScopes = 0

async function compileRendered (url) {
  const source = await readFile(url, 'utf8')
  const { descriptor } = parse(source, { filename: url.pathname })
  // The same id for the script and the template, as a bundler gives them: the scope of its styles.
  const id = `test-${renderedScopes++}`
  const script = compileScript(descriptor, { id })
  let sfc = script.content.replace(/^export default/m, 'const __sfc__ =')
  if (descriptor.template) {
    const template = compileTemplate({
      source: descriptor.template.content,
      filename: url.pathname,
      id,
      scoped: descriptor.styles.some(style => style.scoped),
      compilerOptions: { bindingMetadata: script.bindings }
    })
    if (template.errors.length > 0) throw template.errors[0]
    sfc += `\n${template.code.replace(/^export function render/m, 'function render')}\n__sfc__.render = render`
  }
  const used = []
  const { outputText } = ts.transpileModule(`${sfc}\nexport default __sfc__`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  })
  const code = outputText
    .replace(/import\s+['"][^'"]+['"];?/g, '')
    .replace(/import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?/g, (_match, bindings, specifier) => {
      if (specifier.endsWith('.vue')) {
        used.push([bindings.trim(), new URL(specifier, url)])
        return `const ${bindings.trim()} = globalThis[Symbol.for('worldbase.tests.renderedComponents')][${used.length - 1}]`
      }
      const resolved = specifier.startsWith('.')
        ? new URL(existsSync(new URL(specifier, url)) ? specifier : `${specifier}.ts`, url).href
        : import.meta.resolve(specifier)
      return `import ${bindings} from ${JSON.stringify(resolved)};`
    })
  const components = []
  for (const [, usedUrl] of used) components.push(await readRendered(usedUrl))
  return { code, components }
}

function readRendered (url) {
  // These host-tree tests cover roster text and actions, without a browser DOM.
  // Reka's focus scopes and modal lifecycle run in test:ui (real Electron).
  if (/\/ui\/(?:dialog\/Dialog(?:Frame|Surface)|popover\/FloatingSurface|native-select\/SelectControl|icon\/UiIconPicker|select\/Select(?:Content|Item|Trigger|Value)?)\.vue$/.test(url.pathname)) {
    return {
      inheritAttrs: false,
      props: ['open', 'escapeDismiss'],
      emits: ['close'],
      setup: (_props, { slots }) => () => slots.default?.()
    }
  }
  if (!renderedModules.has(url.href)) {
    renderedModules.set(url.href, (async () => {
      const { code, components } = await compileRendered(url)
      globalThis[RENDERED_COMPONENTS] = components
      try {
        return (await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)).default
      } finally {
        delete globalThis[RENDERED_COMPONENTS]
      }
    })())
  }
  return renderedModules.get(url.href)
}

/** One component tree at a time, so that no module is evaluated with another's components in hand. */
function loadRendered (url) {
  const job = renderedQueue.then(() => readRendered(url))
  renderedQueue = job.then(() => {}, () => {})
  return job
}

const shownDialog = () => loadRendered(new URL('../src/renderer/components/chat/layout/OnlineGroupsDialog.vue', import.meta.url))
const shownMembersPanel = () => loadRendered(new URL('../src/renderer/components/chat/layout/GroupMembersPanel.vue', import.meta.url))

function hostElement (tag) {
  return {
    tag, children: [], props: {}, parent: null,
    addEventListener () {},
    // `v-model` on a select reads its options.
    ...(tag === 'select' ? { options: [] } : {})
  }
}

function renderedFixture (t) {
  // Stands in for the body: everything mounted is under it, and so is what a dialog teleports there.
  const shown = hostElement('body')
  const mounted = []
  // Registered before the fixture's own cleanup: an open dialog polls until it is unmounted.
  t.after(() => {
    for (const { app, root } of mounted) {
      app.unmount()
      shown.children.splice(shown.children.indexOf(root), 1)
    }
  })
  const fixture = rendererFixture(t)
  const renderer = createRenderer({
    createElement: hostElement,
    createText: text => ({ text }),
    createComment: text => ({ text, comment: true }),
    setText: (node, text) => { node.text = text },
    setElementText: (el, text) => { el.children = text ? [{ text }] : [] },
    patchProp: (el, key, _prev, next) => { el.props[key] = key === 'class' ? normalizeClass(next) : next },
    insert: (child, parent, anchor = null) => {
      child.parent = parent
      const at = anchor ? parent.children.indexOf(anchor) : -1
      if (at === -1) parent.children.push(child)
      else parent.children.splice(at, 0, child)
    },
    remove: child => {
      const siblings = child.parent?.children
      if (siblings) siblings.splice(siblings.indexOf(child), 1)
    },
    parentNode: node => node.parent,
    nextSibling: node => {
      const siblings = node.parent?.children || []
      return siblings[siblings.indexOf(node) + 1] || null
    },
    querySelector: () => shown
  })
  return {
    ...fixture,
    shown,
    mount (component, props) {
      // Each in its own container, as one page holds several.
      const root = hostElement('app-root')
      shown.children.push(root)
      const app = renderer.createApp(component, props)
      app.use(renderedMessages)
      const vm = app.mount(root)
      mounted.push({ app, root })
      return { state: vm.$.setupState, props: vm.$.props }
    }
  }
}

/** Every element under `node`, outermost first, that `takes` accepts. Bare text and comments are not elements. */
function elements (node, takes) {
  if (Array.isArray(node)) return node.flatMap(child => elements(child, takes))
  if (!node.tag) return []
  return [...(takes(node) ? [node] : []), ...elements(node.children, takes)]
}
const hasClass = (node, name) => (node.props.class || '').split(/\s+/).includes(name)
const withClass = (node, name) => elements(node, element => hasClass(element, name))
const buttons = node => elements(node, element => element.tag === 'button')
/** What an element shows, as one string. */
function textOf (node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.comment) return ''
  return node.tag ? node.children.map(textOf).join('') : (node.text || '')
}

// What the window does with the online groups: the dialogs, the chat state,
// the list and the @-naming. The service behind them is in the Rust harness
// (harness-rs/crates/online-groups, crates/lan), with its own tests; nothing
// here starts a server or opens a port.
const OnlineGroupsDialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/OnlineGroupsDialog.vue', import.meta.url))
const OnlineGroupProfileDialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/OnlineGroupProfileDialog.vue', import.meta.url))
const OnlineGroupSettingsDialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/OnlineGroupSettingsDialog.vue', import.meta.url))
const GroupMembersPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/GroupMembersPanel.vue', import.meta.url))
const OnlineGroupCliAgentDialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/OnlineGroupCliAgentDialog.vue', import.meta.url))
const OnlineGroupAddAgentDialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/OnlineGroupAddAgentDialog.vue', import.meta.url))
const words = messages[DEFAULT_LOCALE].onlineGroups
function agent (id, name) {
  return {
    id,
    name,
    icon: '🤖',
    description: `${name} description`,
    systemPrompt: 'Help the group.',
    skillIds: [],
    memoryScopes: [],
    memoryWritePolicy: {
      allowUserTraits: true,
      allowAgentSkills: true,
      allowSteps: true,
      allowKnowledge: true
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
}

test('the shared chat timeline nests humans, owned agents, attachments, and current identities', () => {
  const group = {
    id: 'group-timeline',
    name: 'Timeline room',
    icon: '🧪',
    description: '',
    ownerPeerId: 'peer-a',
    ownerName: 'Mac A',
    accessRole: 'owner',
    joinPolicy: 'request',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:02:00.000Z',
    members: [
      {
        id: 'peer-a:human',
        peerId: 'peer-a',
        peerName: 'Mac A',
        kind: 'human',
        role: '',
        accessRole: 'owner',
        baseUrl: 'https://127.0.0.1:1',
        joinedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 'peer-b:human',
        peerId: 'peer-b',
        peerName: 'Mac B',
        kind: 'human',
        role: '',
        avatar: '🐼',
        background: 'forest',
        tags: ['设计'],
        accessRole: 'member',
        baseUrl: 'https://127.0.0.1:2',
        joinedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      },
      {
        id: 'peer-b:agent:analyst',
        peerId: 'peer-b',
        peerName: 'Mac B',
        kind: 'agent',
        role: '',
        accessRole: 'member',
        baseUrl: 'https://127.0.0.1:2',
        agentId: 'analyst',
        agentName: 'Analyst',
        agentIcon: '📊',
        joinedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ],
    messages: [
      {
        id: 'message-a',
        groupId: 'group-timeline',
        senderPeerId: 'peer-a',
        senderName: 'Mac A',
        senderRole: '',
        kind: 'human',
        content: 'Hello',
        attachments: [],
        createdAt: '2026-01-01T00:00:30.000Z'
      },
      {
        id: 'message-b',
        groupId: 'group-timeline',
        senderPeerId: 'peer-b',
        senderName: 'Analyst',
        senderRole: '',
        kind: 'agent',
        content: 'Result ready',
        attachments: [{
          id: 'file-1',
          name: 'report.txt',
          mimeType: 'text/plain',
          size: 6,
          sha256: 'a'.repeat(64),
          sourcePeerId: 'peer-b'
        }],
        createdAt: '2026-01-01T00:01:00.000Z'
      },
      {
        id: 'message-c',
        groupId: 'group-timeline',
        senderPeerId: 'peer-b',
        senderName: 'Old Mac B',
        senderRole: '',
        senderAvatar: '👤',
        kind: 'human',
        content: 'Identity changed',
        attachments: [],
        createdAt: '2026-01-01T00:01:15.000Z'
      }
    ],
    delegations: [{
      id: 'delegation-1',
      groupId: 'group-timeline',
      fromPeerId: 'peer-b',
      fromName: 'Mac B',
      toAgentMemberId: 'peer-a:agent:reviewer',
      toAgentName: 'Reviewer',
      toOwnerPeerId: 'peer-a',
      task: 'Review the result',
      status: 'pending_owner_approval',
      createdAt: '2026-01-01T00:01:30.000Z',
      updatedAt: '2026-01-01T00:01:30.000Z'
    }]
  }
  const state = {
    identity: {
      instanceId: 'peer-a',
      displayName: 'Mac A',
      role: '',
      discoveryEnabled: true,
      advertiseGroups: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    discovery: {
      running: true,
      enabled: true,
      local: null,
      peers: [],
      multicastAddress: '239.255.76.87',
      port: 19528
    },
    groups: [group],
    inbox: [],
    localAddresses: ['127.0.0.1'],
    serverPort: 19529
  }
  const mapped = mapOnlineMessages(group, state, key => key)
  assert.equal(mapped[0].role, 'user')
  assert.equal(mapped[1].role, 'assistant')
  assert.equal(mapped[1].speakerIcon, '📊')
  assert.equal(mapped[1].blocks.find(block => block.kind === 'online_group_attachment').attachment.name, 'report.txt')
  assert.equal(mapped[2].speakerName, 'Mac B')
  assert.equal(mapped[2].speakerIcon, '🐼')
  assert.equal(mapped.length, 4)
  assert.equal(mapped[3].speakerName, 'Reviewer')
  const delegationBlock = mapped[3].blocks.find(block => block.kind === 'online_group_delegation')
  assert.equal(mapped[3].speakerKind, 'agent', 'pending approval messages retain the Agent identity for icon badges')
  assert.ok(delegationBlock)
  assert.equal(delegationBlock.delegation.status, 'pending_owner_approval')
  assert.equal(delegationBlock.ownerName, 'Mac A')

  const completedGroup = {
    ...group,
    messages: [...group.messages, {
      id: 'message-d',
      groupId: 'group-timeline',
      senderPeerId: 'peer-a',
      senderName: 'Reviewer',
      senderRole: 'Reviewer',
      kind: 'agent',
      content: 'Review complete.',
      attachments: [],
      createdAt: '2026-01-01T00:02:00.000Z',
      delegationId: 'delegation-1'
    }],
    delegations: [{ ...group.delegations[0], status: 'completed', updatedAt: '2026-01-01T00:02:00.000Z' }]
  }
  const completed = mapOnlineMessages(completedGroup, state, key => key)
  assert.equal(completed.some(message => message.blocks?.some(block => block.kind === 'online_group_delegation')), false)
  assert.equal(completed.at(-1).speakerName, 'Reviewer')
  assert.equal(completed.at(-1).content, 'Review complete.')

  const localGroup = { ...group, id: 'local-group', online: undefined }
  const merged = mergeAgentGroupCatalog([localGroup], state)
  assert.deepEqual(merged.map(item => item.id), ['local-group', onlineGroupConversationId('group-timeline')])
  assert.equal(merged[1].online.members.filter(member => member.kind === 'agent').length, 1)
})

test('online history matches the first member and quoted message, including replies before their originals', () => {
  const group = rosterGroup()
  const agent = { ...ownAgentMember('first', '', 'worldbase-b'), role: 'Helper', agentIcon: '🐼' }
  group.members.push(
    { ...group.members[1], id: 'later-human', peerName: 'Later B' },
    ownAgentMember('elsewhere', 'Helper', 'worldbase-c'),
    agent,
    ownAgentMember('second', 'Helper', 'worldbase-b'),
    { ...agent, agentName: 'Later', agentIcon: '💻' }
  )
  const image = { name: 'chart.png', mimeType: 'image/png', id: 'chart' }
  const original = {
    id: 'original', senderPeerId: 'worldbase-b', senderName: 'Helper', kind: 'agent',
    content: '', attachments: [image], createdAt: '1'
  }
  group.messages = [
    {
      id: 'reply', senderPeerId: 'worldbase-self', senderName: 'Mac A', kind: 'human', content: 'OK',
      replyTo: original.id, attachments: [], createdAt: '2', reactions: [{ peerId: 'worldbase-b', active: true }],
      receipts: [{ peerId: 'worldbase-b' }, { peerId: 'unknown' }]
    },
    original,
    { ...original, content: 'Later message', createdAt: '3', replyTo: 'missing' }
  ]
  group.delegations = [{ id: 'task', toAgentMemberId: agent.id, toOwnerPeerId: agent.peerId, createdAt: '4' }]
  const [first, reply, later, task] = mapOnlineMessages(group, { identity: selfIdentity() }, key => key)
  assert.equal(first.online.senderMemberId, agent.id)
  assert.equal(first.speakerIcon, agent.agentIcon)
  assert.deepEqual(reply.online.reply, { messageId: 'original', author: 'Helper', text: 'chart.png', image })
  assert.equal(reply.online.reactions[0].name, 'Mac B')
  assert.deepEqual(reply.online.receipts.map(receipt => receipt.name), ['Mac B', 'unknown'])
  assert.equal(later.online.reply.text, 'onlineGroups.replyUnavailable')
  assert.equal(task.speakerIcon, agent.agentIcon)
  assert.equal(task.blocks[0].ownerName, 'Mac B')
})

// ---- Discovery that the OS blocks -------------------------------------------------

const REFUSED_SEND = 'send LAN discovery packet: No route to host (os error 65)'

function dialogState () {
  return {
    identity: {
      instanceId: 'worldbase-self', displayName: 'Mac A', role: '', avatar: '', background: 'aurora', tags: [],
      discoveryEnabled: true, advertiseGroups: true, createdAt: '', updatedAt: ''
    },
    discovery: {
      running: true, enabled: true, local: null,
      peers: [{
        instanceId: 'worldbase-peer', displayName: 'Mac B', role: '', avatar: '', background: 'ocean', tags: [],
        baseUrl: 'https://192.168.1.11:19529', appVersion: '1.7.6', hostname: 'mac-b', capabilities: [], groups: [],
        certificate: 'not read by the dialog', link: 'secure',
        address: '192.168.1.11', lastSeenAt: '2026-11-30T03:00:00.000Z', online: true
      }],
      multicastAddress: '239.255.76.87', port: 19528
    },
    groups: [{
      id: 'online_design', name: 'Design', icon: '🎨', description: '', ownerPeerId: 'worldbase-self', ownerName: 'Mac A',
      accessRole: 'owner', joinPolicy: 'request', createdAt: '', updatedAt: '', settingsUpdatedAt: '',
      members: [], messages: [], delegations: []
    }],
    inbox: [], localAddresses: ['192.168.1.10'], serverPort: 19529
  }
}

test('inviting selected peers crosses the Electron bridge as plain data', async t => {
  const fixture = rendererFixture(t)
  const invites = []
  // Electron's IPC structured-clones every argument, and that rejects the Proxy
  // a Vue reactive array is. Clone here too, so the boundary in this test is the real one.
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(dialogState()) },
    async inviteOnlineGroupPeers (...args) { invites.push(structuredClone(args)); return { invited: 1, errors: [] } },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  assert.equal(state.peers.length, 1)
  assert.equal(state.discoveryLive, true)
  assert.equal(state.discoveryStatusLabel, words.statusDiscovering)

  state.togglePeer('worldbase-peer')
  assert.equal(state.selectedPeerIds.length, 1)
  await state.inviteSelectedToGroup()

  assert.equal(state.error, '')
  assert.equal(invites.length, 1)
  assert.deepEqual(invites[0].slice(0, 2), ['online_design', ['worldbase-peer']])
  assert.equal(invites[0][2], undefined)
})

test('a blocked discovery is explained where the user looks and is not announced as started', async t => {
  const fixture = rendererFixture(t)
  const state = dialogState()
  Object.assign(state.identity, { discoveryEnabled: false })
  Object.assign(state.discovery, { running: false, enabled: false })
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(state) },
    async saveOnlineGroupIdentity (input) {
      Object.assign(state.identity, input)
      Object.assign(state.discovery, { running: true, enabled: true, error: REFUSED_SEND, errorKind: 'send-failed' })
      return structuredClone(state)
    },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state: view } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  assert.equal(view.discoveryFailure, '')
  assert.equal(view.discoveryStatusLabel, words.statusIdle)

  await view.startDiscovery()

  const advice = /mac/i.test(navigator.platform) ? words.localNetworkAdviceMac : words.localNetworkAdviceFirewall
  const expected = words.discoverySendFailed.replace('{advice}', advice)
  assert.equal(view.identity.discoveryEnabled, true)
  assert.equal(view.discoveryFailure, expected)
  // It is running, but it is not broadcasting; the status row must not say it is.
  assert.equal(view.discoveryLive, false)
  assert.equal(view.discoveryStatusLabel, words.statusFailing)
  // The identity was saved; saying discovery started would still be wrong.
  assert.equal(view.notice, '')
  assert.equal(view.error, expected)

  const source = await readFile(new URL('../src/renderer/components/chat/layout/OnlineGroupsDialog.vue', import.meta.url), 'utf8')
  // The status row and the empty peer list both explain the failure instead of
  // claiming discovery is broadcasting or blaming the other side.
  assert.match(source, /v-if="[^"]*discoveryFailure" class="online-status-error"/)
  assert.match(source, /:class="\{ live: discoveryLive \}"/)
  assert.match(source, /<strong>\{\{ discoveryStatusLabel \}\}<\/strong>/)
  assert.match(source, /\{\{ discoveryFailure \|\| \$t\('onlineGroups\.noPeersHint'\) \}\}/)
})

test('discovery failures are explained with advice for the platform', () => {
  const t = (key, args = {}) => key + (Object.keys(args).length ? ` ${JSON.stringify(args)}` : '')
  assert.equal(describeDiscoveryFailure(undefined, t, 'MacIntel'), '')
  assert.equal(describeDiscoveryFailure({ error: '', errorKind: 'send-failed' }, t, 'MacIntel'), '')

  assert.equal(
    describeDiscoveryFailure({ error: REFUSED_SEND, errorKind: 'send-failed' }, t, 'MacIntel'),
    'onlineGroups.discoverySendFailed {"advice":"onlineGroups.localNetworkAdviceMac"}'
  )
  assert.equal(
    describeDiscoveryFailure({ error: REFUSED_SEND, errorKind: 'send-failed' }, t, 'Win32'),
    'onlineGroups.discoverySendFailed {"advice":"onlineGroups.localNetworkAdviceFirewall"}'
  )
  assert.equal(
    describeDiscoveryFailure({ error: 'Bad file descriptor (os error 9)', errorKind: 'receive-failed' }, t, 'Linux x86_64'),
    'onlineGroups.discoveryReceiveFailed {"advice":"onlineGroups.localNetworkAdviceFirewall"}'
  )
  // Nothing is running, so there is no platform advice to give; the reason is the message.
  assert.equal(
    describeDiscoveryFailure({ error: 'Address already in use (os error 48)' }, t, 'MacIntel'),
    'onlineGroups.discoveryFailed {"error":"Address already in use (os error 48)"}'
  )
})

// ---- Who may join, who decides, and what the member list offers

function selfIdentity (instanceId = 'worldbase-self') {
  return {
    instanceId, displayName: 'Mac A', role: '', avatar: '', background: 'aurora', tags: [],
    discoveryEnabled: true, advertiseGroups: true, createdAt: '', updatedAt: ''
  }
}

/** A group this instance owns, with one admin and one plain member beside it. */
function rosterGroup (overrides = {}) {
  const human = (peerId, peerName, accessRole = 'member') => ({
    id: `human:${peerId}`, peerId, peerName, kind: 'human', role: '', accessRole, baseUrl: '', joinedAt: '', updatedAt: ''
  })
  return {
    id: 'online_design', name: 'Design', icon: '🎨', description: '',
    ownerPeerId: 'worldbase-self', ownerName: 'Mac A', accessRole: 'owner', joinPolicy: 'approval',
    createdAt: '', updatedAt: '', messages: [], delegations: [],
    members: [human('worldbase-self', 'Mac A', 'owner'), human('worldbase-b', 'Mac B', 'admin'), human('worldbase-c', 'Mac C')],
    ...overrides
  }
}

function incomingRequest (id, groupId, status = 'pending') {
  return {
    id, type: 'join-request', direction: 'incoming', groupId, groupName: 'Design', fromPeerId: 'worldbase-d', fromName: 'Mac D',
    fromRole: '', baseUrl: '', role: '', directJoin: true, status, createdAt: '', updatedAt: ''
  }
}

function cliProfile (kind, overrides = {}) {
  return {
    agentId: `local_cli_${kind}`, kind, name: kind, description: `${kind} CLI`, executablePath: `/bin/${kind}`, available: true,
    supportsResume: true, supportsStructuredEvents: true, supportsSessionDiscovery: false, ...overrides
  }
}

/** A person's own Agent as the group lists it. */
function ownAgentMember (agentId, agentName, peerId = 'worldbase-self') {
  return {
    id: `${peerId}:agent:${agentId}`, peerId, peerName: 'Mac A', kind: 'agent', role: '', accessRole: 'owner', baseUrl: '',
    agentId, agentName, joinedAt: '', updatedAt: ''
  }
}

/** The synthetic conversation definition the chat panel builds for an online group. */
function onlineConversation (group, selfPeerId = 'worldbase-self') {
  return {
    id: `online:${group.id}`, name: group.name, coordinatorAgentId: '', memberAgentIds: [], maxRounds: 0, maxParallelWorkers: 0,
    sharedMemoryScopes: [], visibility: 'summary_only', createdAt: '', updatedAt: '',
    online: {
      groupId: group.id, ownerPeerId: group.ownerPeerId, ownerName: group.ownerName, accessRole: group.accessRole,
      selfPeerId, members: [], delegations: [], updatedAt: ''
    }
  }
}

test('what the control beside a discovered group does follows that group’s own rule for joining', () => {
  const advertised = (id, joinPolicy) => ({ id, joinPolicy })
  assert.equal(onlineGroupJoinAction(advertised('g', 'open')), 'open')
  assert.equal(onlineGroupJoinAction(advertised('g', 'approval')), 'request')
  // A peer on an older version says `request`, which meant the same as approval; so does anything unrecognized.
  assert.equal(onlineGroupJoinAction(advertised('g', 'request')), 'request')
  assert.equal(onlineGroupJoinAction(advertised('g', 'some-future-policy')), 'request')
  assert.equal(onlineGroupJoinAction(advertised('g', 'invite-only')), 'invite-only')
  // Already in it, or already waiting: the rule no longer decides.
  assert.equal(onlineGroupJoinAction(advertised('g', 'invite-only'), ['g']), 'joined')
  assert.equal(onlineGroupJoinAction(advertised('g', 'open'), [], ['g']), 'pending')
  // Every stored value lands on an option to name it.
  assert.deepEqual(ONLINE_GROUP_JOIN_POLICY_OPTIONS.map(option => option.id), ['open', 'approval', 'invite-only'])
  assert.equal(onlineGroupJoinPolicyOption('request').id, 'approval')
  assert.equal(onlineGroupJoinPolicyOption(undefined).label, 'onlineGroups.joinPolicyApproval')
  assert.equal(onlineGroupJoinPolicyOption('invite-only').hint, 'onlineGroups.joinPolicyInviteOnlyHint')
})

test('the pencil on one’s own card saves the card as plain data, and only the owner appoints admins', async t => {
  const fixture = rendererFixture(t)
  const calls = { saved: [], roles: [] }
  const events = []
  fixture.window.electronAPI = {
    async saveOnlineGroupIdentity (input) { calls.saved.push(structuredClone(input)); return structuredClone(dialogState()) },
    async setOnlineGroupMemberAccessRole (...args) { calls.roles.push(structuredClone(args)); return structuredClone(dialogState()) }
  }
  const owner = { open: true, group: rosterGroup(), identity: { ...selfIdentity(), tags: ['设计'] } }
  const { state } = fixture.mount(OnlineGroupProfileDialog, {
    ...owner,
    onClose: () => events.push('close'),
    onChanged: () => events.push('changed')
  })
  assert.equal(state.isOwner, true)
  // It starts from what is saved, and nothing is to be saved until something changes.
  assert.equal(state.draft.displayName, 'Mac A')
  assert.deepEqual([...state.draft.tags], ['设计'])
  assert.equal(state.changed, false)
  // Everyone but the owner, admins first.
  assert.deepEqual(state.candidates.map(member => member.peerName), ['Mac B', 'Mac C'])

  // The editor's changes are folded into the draft in place. `v-model` on it would overwrite the reactive draft
  // with a plain object, and the card above would stop following the edits.
  state.patchDraft({ ...state.draft, displayName: 'Mac A.', tags: ['设计', '前端'] })
  assert.equal(isReactive(state.draft), true)
  assert.equal(state.draft.displayName, 'Mac A.')
  assert.equal(state.changed, true)
  const source = await readFile(new URL('../src/renderer/components/chat/layout/OnlineGroupProfileDialog.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /v-model="draft"/)
  assert.match(source, /@update:model-value="patchDraft"/)

  await state.save()
  // The draft is reactive, and the bridge structured-clones its arguments: only plain data gets across.
  assert.deepEqual(calls.saved, [{ displayName: 'Mac A.', avatar: '', background: 'aurora', tags: ['设计', '前端'] }])
  assert.deepEqual(events, ['changed', 'close'])

  const macC = state.candidates.find(member => member.peerId === 'worldbase-c')
  await state.toggleAdmin(macC)
  assert.deepEqual(calls.roles, [['online_design', 'worldbase-c', 'admin']])
  assert.equal(state.notice, words.adminSet.replace('{name}', 'Mac C'))
  await state.toggleAdmin({ ...macC, accessRole: 'admin' })
  assert.equal(calls.roles[1][2], 'member')
  assert.equal(state.notice, words.adminUnset.replace('{name}', 'Mac C'))
  assert.deepEqual(events, ['changed', 'close', 'changed', 'changed'])
})

test('someone who is not the owner sees who the admins are and appoints nobody', async t => {
  const fixture = rendererFixture(t)
  let roleCalls = 0
  fixture.window.electronAPI = {
    async setOnlineGroupMemberAccessRole () { roleCalls += 1 },
    async saveOnlineGroupIdentity () { return structuredClone(dialogState()) }
  }
  const { state } = fixture.mount(OnlineGroupProfileDialog, {
    open: true,
    group: rosterGroup({ accessRole: 'member' }),
    identity: selfIdentity('worldbase-c')
  })
  assert.equal(state.isOwner, false)
  assert.equal(state.isSelfAdmin, false)
  assert.deepEqual(state.admins.map(member => member.peerName), ['Mac B'])
  await state.toggleAdmin(state.humans[0])
  assert.equal(roleCalls, 0)
  assert.equal(state.notice, '')
})

test('the card dialog keeps what is being typed while the group is re-read, and starts over when reopened', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {}
  const group = rosterGroup()
  const identity = selfIdentity()
  const { state, props } = fixture.mount(OnlineGroupProfileDialog, { open: true, group, identity })
  state.draft.displayName = 'Still typing'
  // The catalog is read again every few seconds and hands over new objects for the same group.
  Object.assign(props, { group: structuredClone(group), identity: structuredClone(identity) })
  await flush()
  assert.equal(state.draft.displayName, 'Still typing')
  // Closed and opened again: from what is saved, not from what was last typed.
  props.open = false
  await flush()
  props.open = true
  await flush()
  assert.equal(state.draft.displayName, 'Mac A')
})

test('who may join is the owner’s to change, takes effect at once, and goes back when it cannot be saved', async t => {
  const fixture = rendererFixture(t)
  const updates = []
  let failNext = false
  const events = []
  fixture.window.electronAPI = {
    async updateOnlineGroup (...args) {
      updates.push(structuredClone(args))
      if (failNext) {
        failNext = false
        throw new Error('对方没有响应。')
      }
      return structuredClone(rosterGroup())
    }
  }
  // Saved before the policy could be chosen: it reads as "ask first".
  const { state } = fixture.mount(OnlineGroupSettingsDialog, {
    open: true,
    group: rosterGroup({ joinPolicy: 'request' }),
    identity: selfIdentity(),
    onSaved: () => events.push('saved'),
    onChanged: () => events.push('changed')
  })
  assert.equal(state.shownJoinPolicy, 'approval')
  assert.equal(state.canSetJoinPolicy, true)

  await state.chooseJoinPolicy('open')
  // Sent on its own: the name, icon and description above it are a separate save.
  assert.deepEqual(updates, [['online_design', { joinPolicy: 'open' }]])
  assert.equal(state.shownJoinPolicy, 'open')
  // The drawer stays open; the group is only read again.
  assert.deepEqual(events, ['changed'])

  failNext = true
  await state.chooseJoinPolicy('invite-only')
  assert.equal(state.shownJoinPolicy, 'open')
  assert.equal(state.joinPolicyError, '对方没有响应。')
  // Choosing what is already chosen sends nothing, and the reason the last change failed stays up.
  await state.chooseJoinPolicy('open')
  assert.equal(updates.length, 2)
  assert.equal(state.joinPolicyError, '对方没有响应。')
})

test('an admin edits what the group says about itself, but not who may join', async t => {
  const fixture = rendererFixture(t)
  let updates = 0
  fixture.window.electronAPI = {
    async updateOnlineGroup () { updates += 1; return structuredClone(rosterGroup()) }
  }
  const group = rosterGroup({ ownerPeerId: 'worldbase-b', ownerName: 'Mac B', accessRole: 'admin', joinPolicy: 'invite-only' })
  const { state, props } = fixture.mount(OnlineGroupSettingsDialog, { open: true, group, identity: selfIdentity() })
  assert.equal(state.canEdit, true)
  assert.equal(state.canSetJoinPolicy, false)
  await state.chooseJoinPolicy('open')
  assert.equal(updates, 0)
  assert.equal(state.shownJoinPolicy, 'invite-only')
  // What is shown is the group as it is now, even if the owner changes it while the drawer is open.
  Object.assign(props, { group: { ...group, joinPolicy: 'open' } })
  await flush()
  assert.equal(state.shownJoinPolicy, 'open')
})

test('the Discover tab offers what each group’s rule allows, and an open group opens the chat on the spot', async t => {
  const fixture = rendererFixture(t)
  const base = dialogState()
  base.discovery.peers[0].groups = [
    { id: 'g-open', name: 'Open', memberCount: 3, ownerName: 'Mac B', joinPolicy: 'open' },
    { id: 'g-partial', name: 'Partial', memberCount: 1, ownerName: 'Mac B', joinPolicy: 'open' },
    { id: 'g-ask', name: 'Ask', memberCount: 2, ownerName: 'Mac B', joinPolicy: 'request' },
    { id: 'g-ask-again', name: 'Ask again', memberCount: 2, ownerName: 'Mac B', joinPolicy: 'approval' },
    { id: 'g-invite', name: 'Invite', memberCount: 5, ownerName: 'Mac B', joinPolicy: 'invite-only' },
    { id: 'g-member', name: 'Member', memberCount: 4, ownerName: 'Mac B', joinPolicy: 'approval' }
  ]
  const foreign = (id, name) => ({
    ...structuredClone(base.groups[0]), id, name, ownerPeerId: 'worldbase-peer', ownerName: 'Mac B', accessRole: 'member'
  })
  base.groups.push(foreign('g-member', 'Member'))
  const outgoing = (id, groupId, extra = {}) => ({
    id, type: 'join-request', direction: 'outgoing', groupId, fromPeerId: 'worldbase-self', fromName: 'Mac A', fromRole: '',
    baseUrl: '', role: '', status: 'pending', createdAt: '', updatedAt: '', ...extra
  })
  // Already waiting for an answer on one of them.
  base.inbox.push(outgoing('req-ask', 'g-ask'))
  const joins = []
  const events = []
  const warnings = []
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async requestJoinOnlineGroup (...args) {
      joins.push(structuredClone(args))
      if (args[1] === 'g-open') return outgoing('req-open', 'g-open', { status: 'accepted', group: foreign('g-open', 'Open') })
      if (args[1] === 'g-partial') {
        return outgoing('req-partial', 'g-partial', {
          status: 'accepted',
          group: foreign('g-partial', 'Partial'),
          deliveryErrors: ['worldbase-peer: unreachable']
        })
      }
      return outgoing(`req:${args[1]}`, args[1], { directJoin: true })
    },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, {
    open: true,
    onClose: () => events.push('close'),
    onOpenGroup: (groupId, warning) => {
      events.push(`open:${groupId}`)
      if (warning) warnings.push(warning)
    }
  })
  await flush()
  const action = state.peerGroupActions
  assert.equal(action.get('g-open'), 'open')
  assert.equal(action.get('g-ask'), 'pending')
  assert.equal(action.get('g-ask-again'), 'request')
  assert.equal(action.get('g-invite'), 'invite-only')
  assert.equal(action.get('g-member'), 'joined')

  const peer = state.peers[0]
  await state.requestJoin(peer, 'g-open')
  assert.equal(joins[0][0], 'worldbase-peer')
  assert.equal(state.notice, words.joined.replace('{name}', 'Open'))
  // In without anyone approving it, so straight into the chat.
  assert.deepEqual(events, ['open:g-open', 'close'])

  // The join landed here, but one other member was not told. The chat still
  // opens, and the warning stays where the person will see it.
  await state.requestJoin(peer, 'g-partial')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Partial/)
  assert.match(warnings[0], /1/)
  assert.deepEqual(events.slice(-2), ['open:g-partial', 'close'])

  // A group that needs approval only records that the request was sent.
  await state.requestJoin(peer, 'g-ask-again')
  assert.equal(state.notice, words.joinRequested)
  assert.equal(events.length, 4)
})

test('approving a request says whether the person is in, or still has an invitation to accept', async t => {
  const fixture = rendererFixture(t)
  const base = dialogState()
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async decideOnlineGroupJoinRequest () { return structuredClone(base) },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  await state.decideJoinRequest(incomingRequest('req-now', 'online_design'), true)
  assert.equal(state.notice, words.joinApprovedDirect)
  // A requester on an older version gets an invitation instead.
  const { directJoin, ...legacyRequest } = incomingRequest('req-legacy', 'online_design')
  await state.decideJoinRequest(legacyRequest, true)
  assert.equal(state.notice, words.joinApproved)
  await state.decideJoinRequest(incomingRequest('req-no', 'online_design'), false)
  assert.equal(state.notice, words.joinRejected)
})

test('a new group is created with the way of joining chosen beside its name', async t => {
  const fixture = rendererFixture(t)
  const created = []
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(dialogState()) },
    async createOnlineGroup (input) { created.push(structuredClone(input)); return structuredClone(dialogState().groups[0]) },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  state.createForm.name = 'Later'
  state.createForm.joinPolicy = 'invite-only'
  assert.equal(state.createJoinPolicyHint, words.joinPolicyInviteOnlyHint)
  await state.createGroup()
  assert.deepEqual(created, [{ name: 'Later', icon: 'svg:globe', description: '', joinPolicy: 'invite-only' }])
  // The form is cleared like its other fields.
  assert.equal(state.createForm.joinPolicy, 'approval')
})

test('the member list marks admins, tags CLI Agents, and counts join requests among what waits for a decision', async t => {
  const fixture = rendererFixture(t)
  const group = rosterGroup()
  group.members.push({
    id: 'agent:codex', peerId: 'worldbase-b', peerName: 'Mac B', kind: 'agent', role: '助手', accessRole: 'member', baseUrl: '',
    agentId: 'local_cli_codex', agentName: 'Codex', agentIcon: '⌘', agentRuntime: 'local-cli', joinedAt: '', updatedAt: ''
  })
  const { state, props } = fixture.mount(GroupMembersPanel, {
    group: onlineConversation(group), agents: [], onlineGroup: group, onlineIdentity: selfIdentity(),
    pendingJoinRequests: [incomingRequest('req-in', 'online_design')], pendingAuthCount: 2
  })
  const byName = name => state.humanSections.map(section => section.human).find(member => member.peerName === name)
  assert.equal(state.memberBadge(byName('Mac A')), words.roleOwner)
  assert.equal(state.memberBadge(byName('Mac B')), words.roleAdmin)
  assert.equal(state.memberBadgeKind(byName('Mac B')), 'admin')
  assert.equal(state.memberBadge(byName('Mac C')), undefined)
  // The owner is looking: the request waits here too, next to the two tool approvals.
  assert.deepEqual(state.joinRequests.map(item => item.id), ['req-in'])
  assert.equal(state.approvalCount, 3)
  assert.equal(state.humanSections.find(section => section.human.peerId === 'worldbase-b').agents[0].agentRuntime, 'local-cli')

  // The admin opens the same list. The conversation definition carries who "self" is, as the catalog rebuilds it.
  Object.assign(props, { onlineIdentity: selfIdentity('worldbase-b'), group: onlineConversation(group, 'worldbase-b') })
  await flush()
  assert.equal(state.memberBadge(byName('Mac B')), words.adminYou)
  assert.equal(state.memberBadgeKind(byName('Mac B')), 'admin')
  assert.equal(state.memberBadge(byName('Mac A')), words.roleOwner)
})

test('LAN owners and admins can invite into this room without exposing the action to hosted or regular members', async t => {
  const rendered = renderedFixture(t)
  const decisions = []
  for (const [role, self, hosted, allowed] of [
    ['owner', 'worldbase-self', false, true],
    ['admin', 'worldbase-b', false, true],
    ['member', 'worldbase-c', false, false],
    ['owner', 'worldbase-self', true, false]
  ]) {
    const group = rosterGroup({ accessRole: role, hosted })
    rendered.mount(await shownMembersPanel(), {
      group: onlineConversation(group, self), agents: [], onlineGroup: group, onlineIdentity: selfIdentity(self),
      onInviteGroup: id => decisions.push(id)
    })
    await flush()
    const panel = withClass(rendered.shown, 'group-members-panel').at(-1)
    const actions = withClass(panel, 'group-invite-members')
    assert.equal(actions.length, allowed ? 1 : 0)
    actions[0]?.props.onClick()
  }
  assert.deepEqual(decisions, ['online_design', 'online_design'])
})

test('“添加 Agent” in the member list only opens the dialog for it, and not while something else is being done', async t => {
  const fixture = rendererFixture(t)
  const events = []
  const { state, props } = fixture.mount(GroupMembersPanel, {
    group: onlineConversation(rosterGroup()), agents: [], onlineGroup: rosterGroup(), onlineIdentity: selfIdentity(),
    onOpenAgentPicker: () => events.push('open')
  })
  state.openAgentPicker()
  assert.deepEqual(events, ['open'])
  // While something else is being done, a press does nothing.
  Object.assign(props, { busy: true })
  state.openAgentPicker()
  assert.deepEqual(events, ['open'])
})

test('the add-agent dialog offers what is not in the group yet, and a row stays as joined once its Agent is in', async t => {
  const fixture = rendererFixture(t)
  const group = rosterGroup()
  // One of this person's Agents is in the group already.
  group.members.push(ownAgentMember('agent_a', 'Writer'))
  const sent = []
  const events = []
  fixture.window.electronAPI = {
    async addOnlineGroupAgent (...args) {
      // Electron's IPC structured-clones every argument, and that rejects the Proxy
      // a Vue reactive value is. Clone here too, so the boundary in this test is the real one.
      sent.push(structuredClone(args))
      return {}
    }
  }
  const { state, props: live } = fixture.mount(OnlineGroupAddAgentDialog, {
    open: true,
    group,
    identity: selfIdentity(),
    agents: [agent('agent_a', 'Writer'), agent('agent_b', 'Reviewer'), agent('agent_c', 'Tester')],
    // Looked for, and none is installed.
    cliProfiles: [], cliChecked: true, cliInstalled: false,
    onClose: () => events.push('close'),
    onAdded: () => events.push('added')
  })
  await flush()
  // Each shelf with what it holds and what it says when it holds nothing.
  const shelves = () => state.sections.map(section => [section.kind, section.rows.map(row => row.name).join(','), section.notes.join('|')])
  assert.deepEqual(shelves(), [
    ['agent', 'Reviewer,Tester', ''],
    ['cli', '', words.noCliInstalled]
  ])

  // A WorldBase Agent joins on the press. The group is read again, and the row
  // keeps its place marked as joined — said at once, before the group has it.
  const reviewer = state.sections[0].rows[0]
  const tester = state.sections[0].rows[1]
  await state.add(reviewer)
  assert.deepEqual(sent, [['online_design', 'agent_b']])
  assert.deepEqual(events, ['added'])
  assert.equal(state.isJoined(reviewer), true)
  assert.equal(state.addingId, '')
  assert.equal(state.sections[0].rows.length, 2)
  // So it is not offered again meanwhile.
  await state.add(reviewer)
  assert.equal(sent.length, 1)

  // The group has it now: the note taken at the press is dropped, and the
  // group alone keeps the row joined.
  Object.assign(live, { group: { ...group, members: [...group.members, ownAgentMember('agent_b', 'Reviewer')] } })
  await flush()
  assert.equal(state.isJoined(reviewer), true)
  assert.equal(state.pendingJoined.size, 0)
  assert.equal(state.isJoined(tester), false)

  // Should it leave the group again while this is open, it is back on offer, in the same place.
  Object.assign(live, { group })
  await flush()
  assert.equal(state.isJoined(reviewer), false)

  // One add at a time: a press while another is on its way sends nothing.
  let settle
  fixture.window.electronAPI.addOnlineGroupAgent = (...args) => {
    sent.push(structuredClone(args))
    return new Promise(resolve => { settle = resolve })
  }
  const onItsWay = state.add(reviewer)
  await state.add(tester)
  assert.equal(sent.length, 2)
  assert.equal(state.addingId, 'agent_b')
  settle({})
  await onItsWay
  assert.equal(state.addingId, '')
  assert.equal(state.isJoined(reviewer), true)

  // When it cannot be added, the reason stays in the dialog and the row is still on offer.
  fixture.window.electronAPI.addOnlineGroupAgent = async (...args) => {
    sent.push(structuredClone(args))
    throw new Error('这个 Agent 已经在群里了。')
  }
  await state.add(tester)
  assert.equal(state.error, '这个 Agent 已经在群里了。')
  assert.equal(state.isJoined(tester), false)
  assert.equal(state.addingId, '')
  // Nothing closed, and the one that went through is the one reported.
  assert.deepEqual(events, ['added', 'added'])
  // Looking for something else is past it.
  state.query = 'rev'
  await flush()
  assert.equal(state.error, '')
  state.query = ''
  await flush()

  // Closed, and opened for a group that holds all three: nothing of WorldBase's
  // is on offer, and the shelf says so rather than that there are none.
  Object.assign(live, {
    open: false,
    group: { ...group, members: [...group.members, ownAgentMember('agent_b', 'Reviewer'), ownAgentMember('agent_c', 'Tester')] }
  })
  await flush()
  Object.assign(live, { open: true })
  await flush()
  assert.equal(state.error, '')
  assert.deepEqual(shelves(), [
    ['agent', '', words.addAgentAllIn],
    ['cli', '', words.noCliInstalled]
  ])

  // With no Agent at all, that is what it says.
  Object.assign(live, { agents: [] })
  await flush()
  assert.equal(shelves()[0][2], words.noLocalAgents)
})

test('the add-agent dialog hands a command-line platform to the note dialog, and stays out of its way until that closes', async t => {
  const fixture = rendererFixture(t)
  const group = rosterGroup()
  const sent = []
  const events = []
  fixture.window.electronAPI = {
    async addOnlineGroupAgent (...args) { sent.push(structuredClone(args)); return {} }
  }
  const { state, props: live } = fixture.mount(OnlineGroupAddAgentDialog, {
    open: true,
    group,
    identity: selfIdentity(),
    agents: [],
    cliProfiles: [cliProfile('codex', { name: 'Codex CLI', version: '1.2.3' })],
    cliChecked: true, cliInstalled: true,
    onClose: () => events.push('close'),
    onAdded: () => events.push('added')
  })
  await flush()
  const codex = state.sections.at(-1).rows[0]
  assert.equal(codex.kind, 'cli')
  assert.equal(codex.description, `${words.cliAgentPickHint} · 1.2.3`)

  // Not added here. The note dialog opens for it, holding the platform as it was offered.
  state.act(codex)
  assert.equal(state.noteOpen, true)
  assert.equal(state.noteProfile.agentId, 'local_cli_codex')
  assert.equal(state.noteProfile.version, '1.2.3')
  assert.deepEqual(sent, [])

  // While that is up, Escape is its to take, and nothing is added from here.
  await flush()
  assert.equal(fixture.window.listenerCount(), 0, 'this dialog is not listening for keys under the note')
  fixture.window.dispatchEvent({ type: 'keydown', key: 'Escape' })
  await state.add(codex)
  assert.deepEqual(events, [])

  // The note settles this instance, but the same platform can be added again.
  state.noteAdded()
  state.noteProfile = null
  await flush()
  assert.deepEqual(events, ['added'])
  assert.equal(state.noteOpen, false)
  assert.equal(state.isJoined(codex), false)
  state.act(codex)
  assert.equal(state.noteOpen, true)
  assert.deepEqual(sent, [])
  state.noteProfile = null
  await flush()

  // Back from the note, this dialog takes Escape again.
  fixture.window.dispatchEvent({ type: 'keydown', key: 'Escape' })
  assert.deepEqual(events, ['added', 'close'])

  // The note up, and this one closed under it — the conversation changed, say:
  // nothing of it stays.
  Object.assign(live, { open: false })
  await flush()
  Object.assign(live, { open: true })
  await flush()
  state.act(state.sections.at(-1).rows[0])
  assert.equal(state.noteOpen, true)
  Object.assign(live, { open: false })
  await flush()
  assert.equal(state.noteProfile, null)
})

test('the add-agent dialog says what it is still finding out, finds by name, and takes the arrow keys and Enter', async t => {
  const fixture = rendererFixture(t)
  const group = rosterGroup()
  const sent = []
  const events = []
  fixture.window.electronAPI = {
    async addOnlineGroupAgent (...args) { sent.push(structuredClone(args)); return {} }
  }
  const { state, props: live } = fixture.mount(OnlineGroupAddAgentDialog, {
    open: false,
    group,
    identity: selfIdentity(),
    agents: [],
    // The platforms are still being looked for.
    cliProfiles: [], cliChecked: false, cliInstalled: false,
    onClose: () => events.push('close'),
    onAdded: () => events.push('added')
  })
  const shelves = () => state.sections.map(section => [section.kind, section.rows.map(row => row.name).join(','), section.notes.join('|')])
  // While it is closed nothing is put on offer, whatever turns up.
  Object.assign(live, { agents: [agent('agent_b', 'Reviewer'), agent('agent_c', 'Tester')] })
  await flush()
  assert.equal(state.offered.length, 0)

  // Opened: WorldBase's own Agents, and below them that the platforms are still being looked for.
  Object.assign(live, { open: true })
  await flush()
  assert.deepEqual(shelves(), [
    ['agent', 'Reviewer,Tester', ''],
    ['cli', '', words.cliChecking]
  ])

  // A platform turns up: offered under the Agents, and the word about looking is gone.
  Object.assign(live, { cliInstalled: true, cliProfiles: [cliProfile('codex', { name: 'Codex CLI' })] })
  await flush()
  assert.deepEqual(shelves(), [
    ['agent', 'Reviewer,Tester', ''],
    ['cli', 'Codex CLI', '']
  ])

  // The arrow keys walk what is on offer, from the first row when nothing was chosen yet.
  let prevented = 0
  const press = extra => state.onSearchKeydown({ preventDefault () { prevented += 1 }, isComposing: false, ...extra })
  assert.equal(state.activeRow.id, 'agent_b')
  press({ key: 'ArrowDown' })
  assert.equal(state.activeRow.id, 'agent_c')
  press({ key: 'ArrowDown' })
  assert.equal(state.activeRow.id, 'local_cli_codex')
  // At the end of the list it stays.
  press({ key: 'ArrowDown' })
  assert.equal(state.activeRow.id, 'local_cli_codex')
  press({ key: 'ArrowUp' })
  assert.equal(state.activeRow.id, 'agent_c')

  // The keys that confirm an input method's candidate are none of these.
  press({ key: 'ArrowDown', isComposing: true })
  press({ key: 'Enter', isComposing: true })
  assert.equal(state.activeRow.id, 'agent_c')
  assert.deepEqual(sent, [])

  // Enter takes the highlighted row: a WorldBase Agent joins, and the highlight
  // steps on to the row under it rather than back to the top.
  press({ key: 'Enter' })
  await flush()
  assert.deepEqual(sent, [['online_design', 'agent_c']])
  assert.equal(state.activeRow.id, 'local_cli_codex')

  // The last row is a platform: Enter does not add it, it goes to the note dialog.
  press({ key: 'Enter' })
  assert.equal(state.noteOpen, true)
  assert.equal(sent.length, 1)
  state.noteProfile = null
  await flush()

  // Typing narrows the list by name or by description, and leaves out the shelf with nothing in it.
  state.query = '  rev '
  assert.deepEqual(shelves(), [['agent', 'Reviewer', '']])
  state.query = 'DESCRIPTION'
  assert.deepEqual(shelves(), [['agent', 'Reviewer,Tester', '']])
  // Nothing matching anywhere.
  state.query = 'nobody'
  assert.deepEqual(shelves(), [])
  assert.equal(state.noMatch, true)
  assert.equal(state.activeRow, null)
  press({ key: 'ArrowDown' })
  press({ key: 'Enter' })
  assert.equal(sent.length, 1)
  state.query = ''
  assert.equal(state.noMatch, false)

  // Escape closes.
  fixture.window.dispatchEvent({ type: 'keydown', key: 'Escape' })
  assert.deepEqual(events, ['added', 'close'])
  // But not the Escape that calls off an input method's composition.
  fixture.window.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true })
  assert.deepEqual(events, ['added', 'close'])
})

test('the group’s chat state hands join requests only to those who may decide them, and keeps installed CLI platforms available', async t => {
  const fixture = rendererFixture(t)
  const base = dialogState()
  const group = rosterGroup()
  group.members.push(ownAgentMember('local_cli_codex', 'Existing Codex'))
  base.groups = [group]
  base.inbox = [incomingRequest('req-in', 'online_design'), incomingRequest('req-elsewhere', 'online_other'), incomingRequest('req-done', 'online_design', 'approved')]
  let decided = 0
  const viewed = []
  let focused = true
  // The fixture's document has no `hasFocus`; the composable takes that as focused. Give it one to ask.
  fixture.document.hasFocus = () => focused
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async discoverLocalAgents () {
      return [cliProfile('codex'), cliProfile('claude', { available: false }), cliProfile('opencode')]
    },
    async decideOnlineGroupJoinRequest () { decided += 1; throw new Error('只有群主或管理员可以处理入群申请。') },
    async setOnlineGroupViewed (groupId) { viewed.push(groupId) },
    onOnlineGroupsChanged () { return () => {} }
  }
  const selectedGroupId = ref('online_design')
  const currentConversationId = ref('online:online_design')
  const panelVisible = ref(true)
  let chat
  fixture.mount({
    setup () {
      chat = createOnlineGroupChatState({
        t: (key, args) => (args ? `${key} ${JSON.stringify(args)}` : key),
        messages: ref([]), inputText: ref(''), pendingImages: ref([]), pendingFiles: ref([]), uploadFeedback: ref(''),
        currentConversationId, selectedGroupId,
        // Only while that group is the selected one, as the catalog has it.
        currentGroupDefinition: computed(() => (selectedGroupId.value === 'online_design' ? onlineConversation(group) : null)),
        // A CLI already registered as an Agent still uses the CLI configuration dialog.
        availableAgents: ref([{ id: 'local_cli_opencode', name: 'OpenCode' }]),
        availableAgentGroups: ref([]),
        panelVisible
      })
      return () => null
    }
  })
  await flush()
  await flush()
  assert.equal(chat.activeOnlineGroup.value.id, 'online_design')
  assert.equal(chat.isOnlineGroupOwner.value, true)
  assert.equal(chat.canManageJoin.value, true)
  // Only this group's, and only the ones still waiting.
  assert.deepEqual(chat.pendingJoinRequests.value.map(item => item.id), ['req-in'])
  assert.deepEqual(chat.addableCliProfiles.value.map(profile => profile.agentId), ['local_cli_codex', 'local_cli_opencode'])
  assert.equal(chat.localCliInstalled.value, true)

  // Which group is open is reported at once: that is the group whose "@-named" marks are dropped.
  assert.deepEqual(viewed, ['online_design'])

  // Another group opened, and then none.
  selectedGroupId.value = 'online:online_other'
  await flush()
  assert.equal(chat.activeOnlineGroupId.value, 'online_other')
  assert.equal(viewed.at(-1), 'online_other')
  selectedGroupId.value = ''
  await flush()
  assert.equal(viewed.at(-1), null)
  selectedGroupId.value = 'online_design'
  await flush()

  // A window that is not focused is not reading anything; back in focus, it is again.
  focused = false
  fixture.window.dispatchEvent({ type: 'blur' })
  await flush()
  assert.equal(viewed.at(-1), null)
  focused = true
  fixture.window.dispatchEvent({ type: 'focus' })
  await flush()
  assert.equal(viewed.at(-1), 'online_design')

  // So for a chat panel the app shell has hidden behind another page, with the group still open.
  panelVisible.value = false
  await flush()
  assert.equal(viewed.at(-1), null)
  panelVisible.value = true
  await flush()
  assert.equal(viewed.at(-1), 'online_design')

  // An admin decides join requests as the owner does. (A group carries this instance's own role.)
  base.identity.instanceId = 'worldbase-b'
  base.groups = [{ ...group, accessRole: 'admin' }]
  await chat.refreshActiveOnlineGroup()
  assert.equal(chat.isOnlineGroupOwner.value, false)
  assert.equal(chat.canManageJoin.value, true)
  assert.deepEqual(chat.pendingJoinRequests.value.map(item => item.id), ['req-in'])

  // A plain member is not asked to decide anything.
  base.identity.instanceId = 'worldbase-c'
  base.groups = [{ ...group, accessRole: 'member' }]
  await chat.refreshActiveOnlineGroup()
  assert.equal(chat.canManageJoin.value, false)
  assert.deepEqual(chat.pendingJoinRequests.value, [])

  // Should one try anyway, the reason comes back to whoever called, and nothing stays busy.
  await assert.rejects(chat.decideJoinRequest('req-in', true), /只有群主或管理员/)
  assert.equal(decided, 1)
  assert.equal(chat.busy.value, false)
})

// ---- A CLI platform's name and role note ---------------------------------------------------

test('a CLI platform joins under the name its owner gives it and with what it is here for, sent as plain data', async t => {
  const fixture = rendererFixture(t)
  const group = rosterGroup()
  group.members.push({
    id: 'worldbase-b:agent:agent_b', peerId: 'worldbase-b', peerName: 'Mac B', kind: 'agent', role: 'Analyst',
    accessRole: 'member', baseUrl: '', agentId: 'agent_b', agentName: 'Analyst', joinedAt: '', updatedAt: ''
  })
  const added = []
  const closed = []
  let refusal = ''
  fixture.window.electronAPI = {
    async addOnlineGroupAgent (...args) {
      // Electron's IPC structured-clones every argument, and that rejects the Proxy
      // a Vue reactive value is. Clone here too, so the boundary in this test is the real one.
      added.push(structuredClone(args))
      if (refusal) throw new Error(refusal)
      return {}
    }
  }
  const open = () => Object.assign(live, { open: false })
  const { state, props: live } = fixture.mount(OnlineGroupCliAgentDialog, {
    open: true,
    profile: cliProfile('codex', { name: 'Codex', version: '1.2.3' }),
    group,
    identity: selfIdentity(),
    onClose: () => closed.push('close'),
    onAdded: () => closed.push('added')
  })
  await flush()
  // The form says what the platform will be told before it joins: whose it is,
  // which group, and who else is in it.
  assert.equal(state.platformNote, `${words.cliAgentHint} · 1.2.3`)
  assert.ok(state.knowsHint.includes('3 位真人'), state.knowsHint)
  assert.ok(state.knowsHint.includes('1 个 Agent'), state.knowsHint)
  assert.equal(state.descriptionLength, 0)
  // Nothing is called empty before anything could be written in it.
  assert.equal(state.nameProblemText, '')
  assert.equal(state.descriptionProblemText, '')

  // Neither is optional. Adding was tried with nothing written: what is
  // missing is said, and nothing goes across.
  await state.submit()
  assert.deepEqual(added, [])
  assert.deepEqual(closed, [])
  assert.equal(state.nameProblemText, words.cliAgentNameRequired)
  assert.equal(state.descriptionProblemText, words.cliAgentRoleRequired)
  assert.equal(state.saving, false)

  // A name somebody in the group goes by already is said to be so as it is
  // typed: a person's or an Agent's, this person's own included, alike
  // whatever the case and the brackets. Brackets alone are no name.
  const said = (key, args) => renderedMessages.global.t(`onlineGroups.${key}`, args)
  for (const typed of ['mac b', 'Analyst', '【Mac A】']) {
    state.name = typed
    assert.equal(state.nameProblem, 'taken', typed)
    assert.equal(state.nameProblemText, said('cliAgentNameTaken', { name: typed }), typed)
  }
  state.name = '【！】'
  assert.equal(state.nameProblemText, words.cliAgentNameUnusable)
  state.name = '   '
  assert.equal(state.nameProblemText, words.cliAgentNameRequired)

  // A name that is free is shown for what it is used for. The `@` a person may
  // well write in front of it is not part of it.
  state.name = '@审稿员'
  assert.equal(state.wantedName, '审稿员')
  assert.equal(state.nameProblemText, '')
  assert.equal(state.mentionPreview, `群里这样点名它：@审稿员`)
  // Enter in the name field with the note still missing says so there, and
  // nothing goes across.
  let prevented = 0
  const press = extra => state.onFieldKeydown({
    key: 'Enter', shiftKey: false, isComposing: false, preventDefault () { prevented += 1 }, ...extra
  })
  press({})
  await flush()
  assert.equal(prevented, 1)
  assert.deepEqual(added, [])
  assert.equal(state.nameProblemText, '')
  assert.equal(state.descriptionProblemText, words.cliAgentRoleRequired)

  // The description and CLI options go across trimmed.
  state.description = '  负责整理纪要。\n只看排期。  '
  state.modelId = ' test-model '
  state.reasoningEffort = 'high'
  assert.equal(state.descriptionLength, '负责整理纪要。\n只看排期。'.length)
  // Enter adds. Shift+Enter, another key, and the Enter that confirms an input
  // method's candidate do not.
  press({ shiftKey: true })
  press({ isComposing: true })
  press({ key: 'a' })
  await flush()
  assert.equal(added.length, 0)
  assert.equal(prevented, 1)
  press({})
  await flush()
  assert.equal(prevented, 2)
  assert.deepEqual(added, [['online_design', 'local_cli_codex', undefined, '负责整理纪要。\n只看排期。', '审稿员', { modelId: 'test-model', reasoningEffort: 'high' }]])
  assert.deepEqual(closed, ['added', 'close'])

  // Opened for another platform, it starts blank.
  open()
  await flush()
  Object.assign(live, { open: true, profile: cliProfile('claude', { name: 'Claude Code' }) })
  await flush()
  assert.equal(state.name, '')
  assert.equal(state.description, '')
  assert.equal(state.modelId, '')
  assert.equal(state.reasoningEffort, '')
  assert.equal(state.error, '')
  assert.equal(state.nameProblemText, '')
  assert.equal(state.descriptionProblemText, '')
  assert.equal(state.platformNote, words.cliAgentHint)

  // The first platform is in the group now, under the name it was given. That
  // name is taken — for any other platform.
  group.members.push(ownAgentMember('local_cli_codex', '审稿员'))
  state.name = '审稿员'
  assert.equal(state.nameProblem, 'taken')
  // Adding the same platform creates another instance, so the name is still taken.
  Object.assign(live, { profile: cliProfile('codex', { name: 'Codex' }) })
  await flush()
  state.name = '审稿 员'
  assert.equal(state.nameProblem, 'taken')
  state.name = 'Analyst'
  assert.equal(state.nameProblem, 'taken')

  // When it cannot be added, the reason stays in the form with what was
  // written: the group may have changed since it was read.
  state.name = '小码'
  state.description = '再试一次'
  refusal = '这个名字群里已经有成员在用了，换一个才能点到它。'
  await state.submit()
  assert.equal(state.error, refusal)
  assert.equal(state.name, '小码')
  assert.equal(state.description, '再试一次')
  assert.equal(state.saving, false)
  assert.equal(closed.length, 2, 'a refused attempt closes nothing')

})

test('Agents that go by one name are named together, and each alone by its owner', () => {
  const row = (peerId, peerName, agentId, agentName) => ({
    id: `${peerId}:agent:${agentId}`, peerId, peerName, kind: 'agent', role: agentName, agentId, agentName
  })
  const members = [
    { id: 'human:a', peerId: 'a', peerName: 'Mac A', kind: 'human', role: '' },
    row('a', 'Mac A', 'cli_a', 'Codex CLI'),
    row('b', 'Mac B', 'cli_b', 'codex  cli'),
    row('a', 'Mac A', 'agent_x', 'Reviewer')
  ]
  // Compared the way an `@` compares, so the case and the spaces do not tell the two apart.
  assert.deepEqual(onlineGroupAgentNamings(members).map(naming => [naming.name, naming.shared, naming.alone]), [
    ['Codex CLI', true, 'Codex CLI（Mac A）'],
    ['codex  cli', true, 'codex  cli（Mac B）'],
    ['Reviewer', false, '']
  ])
  // A name the group goes by already: a person's or an Agent's. The row left
  // out is the one being named, and so does not count.
  assert.equal(onlineGroupMemberCalled(members, 'MAC  A')?.id, 'human:a')
  assert.equal(onlineGroupMemberCalled(members, '【codex cli】')?.id, 'a:agent:cli_a')
  assert.equal(onlineGroupMemberCalled(members, 'codex cli', 'a:agent:cli_a')?.id, 'b:agent:cli_b')
  assert.equal(onlineGroupMemberCalled(members, 'Scout'), undefined)
  // Nothing an `@` could match names nobody.
  assert.equal(onlineGroupMemberCalled(members, '【！】'), undefined)
  assert.equal(onlineGroupMemberCalled(members, '   '), undefined)
  // An Agent whose owner goes by no name is offered by the shared name only.
  const nameless = onlineGroupAgentNamings([row('', '', 'cli_a', 'Codex CLI'), row('b', 'Mac B', 'cli_b', 'Codex CLI')])
  assert.deepEqual(nameless.map(naming => naming.alone), ['', 'Codex CLI（Mac B）'])
})

// ---- @-naming people --------------------------------------------------------------

const people = (...entries) => entries.map(([peerId, peerName]) => ({ peerId, peerName }))

test('a message names the people its text @-names, and never the one who sent it', () => {
  const roster = people(['a', 'Mac A'], ['b', 'Mac B'], ['c', 'Mac B'], ['d', 'Li Lei'])
  // A name, several at once, and the full-width sign.
  assert.deepEqual(resolveOnlineGroupMentions('@Mac A 请看', roster, 'b'), ['a'])
  assert.deepEqual(resolveOnlineGroupMentions('＠Li Lei 和 @Mac A：这个谁改的？', roster, 'c'), ['a', 'd'])
  // A name two people share names both: the text cannot tell them apart.
  assert.deepEqual(resolveOnlineGroupMentions('@Mac B 你看一下', roster, 'a'), ['b', 'c'])
  // Whoever sent it is left out, however it reads.
  assert.deepEqual(resolveOnlineGroupMentions('@Mac A @Mac B 自己也看看', roster, 'a'), ['b', 'c'])
  // Everyone else at once.
  assert.deepEqual(resolveOnlineGroupMentions('@所有人 十点开会', roster, 'a'), ['b', 'c', 'd'])
  assert.deepEqual(resolveOnlineGroupMentions('@All people 10am', roster, 'a'), ['b', 'c', 'd'])
  // The words that hand a message to every Agent name no one, and neither does
  // an address, a longer name, or someone who is not in the group.
  assert.deepEqual(resolveOnlineGroupMentions('@所有agent 都来一下', roster, 'a'), [])
  assert.deepEqual(resolveOnlineGroupMentions('没有点名', roster, 'a'), [])
  assert.deepEqual(resolveOnlineGroupMentions('发到 me@example.com', roster, 'a'), [])
  assert.deepEqual(resolveOnlineGroupMentions('@Mac Abc 你好', roster, 'a'), [])
  assert.deepEqual(resolveOnlineGroupMentions('@Mac Z 你好', roster, 'a'), [])
})

test('a list sent along with a message is cut to people in the group, and the text counts as well', () => {
  const members = new Set(['a', 'b'])
  assert.deepEqual(sanitizeOnlineGroupMentions(undefined, members), [])
  assert.deepEqual(sanitizeOnlineGroupMentions('a', members), [])
  assert.deepEqual(sanitizeOnlineGroupMentions(['b', 'a', 'b', 'nobody', 7, null], members), ['b', 'a'])
  const many = Array.from({ length: 80 }, (_, index) => `p${index}`)
  assert.equal(sanitizeOnlineGroupMentions(many, new Set(many)).length, ONLINE_GROUP_MENTION_MAX)

  const self = { peerId: 'a', peerName: 'Mac A' }
  const roster = people(['a', 'Mac A'], ['b', 'Mac B'])
  // The list the sender worked out decides...
  assert.equal(onlineGroupMessageMentions({ kind: 'human', senderPeerId: 'b', content: '看这个', mentionPeerIds: ['a'] }, self), true)
  assert.equal(onlineGroupMessageMentions({ kind: 'human', senderPeerId: 'b', content: '看这个', mentionPeerIds: ['c'] }, self), false)
  // ...and so does the text, which is what everyone sees.
  assert.equal(onlineGroupMessageMentions({ kind: 'human', senderPeerId: 'b', content: '@Mac A 看这个', mentionPeerIds: [] }, self), true)
  // A sender on an older version sends no list at all.
  assert.equal(onlineGroupMessageMentions({ kind: 'human', senderPeerId: 'b', content: '@Mac B @Mac A 都看看' }, self, roster), true)
  assert.equal(onlineGroupMessageMentions({ kind: 'human', senderPeerId: 'b', content: '@Mac B 你看看' }, self, roster), false)
  // One's own messages never count, and neither do the system's.
  assert.equal(onlineGroupMessageMentions({ kind: 'human', senderPeerId: 'a', content: '@Mac A 自己' }, self, roster), false)
  assert.equal(onlineGroupMessageMentions({ kind: 'system', senderPeerId: 'b', content: '@Mac A', mentionPeerIds: ['a'] }, self, roster), false)
})

test('the chat list offers the people of an online group to @-name, and marks a group that @-named this person', () => {
  const group = rosterGroup()
  const agentRow = (peerId, peerName, agentId, agentName, role) => ({
    id: `${peerId}:agent:${agentId}`, peerId, peerName, kind: 'agent', role, accessRole: 'member', baseUrl: '',
    agentId, agentName, joinedAt: '', updatedAt: ''
  })
  group.members.push(agentRow('worldbase-b', 'Mac B', 'agent_b', 'Analyst', '分析'), agentRow('worldbase-self', 'Mac A', 'agent_default', 'Mac A', '助手'))
  // Two Agents, each on a different member's machine, that go by one name.
  group.members.push(
    agentRow('worldbase-b', 'Mac B', 'cli_b', 'Codex CLI', 'Codex CLI'),
    agentRow('worldbase-self', 'Mac A', 'cli_a', 'Codex CLI', 'Codex CLI')
  )
  const conversation = onlineConversation(group)
  conversation.online.members = group.members
  // Replaced as one value on every state read, as the catalog does, so the list is told.
  const mentioned = ref(new Set())
  const options = {
    // The group's own words, so the list is checked against what it shows.
    t: (key, args) => (key.startsWith('onlineGroups.') ? (words[key.slice('onlineGroups.'.length)] ?? key) : key),
    locale: ref('zh-CN'),
    conversations: ref([{ id: 'chat-1', title: 'Design', createdAt: '2026-11-30T03:00:00.000Z', updatedAt: '2026-11-30T03:00:00.000Z', groupId: onlineGroupConversationId(group.id) }]),
    providers: ref([]), providersConfig: ref({ providers: [], activeProviderId: '', enabledProviderIds: [] }),
    activeProviderId: ref(''), selectedModel: ref(''), availableAgents: ref([]), availableAgentGroups: ref([conversation]),
    longTermGoals: ref([]), selectedLongTermGoalId: ref(null), selectedAgentId: ref(''),
    selectedGroupId: ref(onlineGroupConversationId(group.id)), selectedChannelBindingId: ref(''), currentConversationId: ref('chat-1'),
    streamingConversationIds: new Set(), pendingAuthRequestsByConversation: new Map(), pendingAskUserRequestsByConversation: new Map(),
    pendingSudoPasswordRequestsByConversation: new Map(), conversationResults: new Map(),
    // Marks are kept under the group's own id, not the chat's.
    isGroupMentioned: id => {
      assert.equal(id, group.id, 'asked by the group id, not the chat id')
      return mentioned.value.has(id)
    }
  }
  const sidebar = createChatSidebarState(options)

  // People come first, each with what they are in the group; oneself is left
  // out; then everyone at once; then the Agents. An Agent going by the same
  // name as a person is still offered.
  //
  // A name two Agents go by is offered once, for both of them, and then once
  // more for each alone, with its owner after it.
  assert.deepEqual(sidebar.groupMentionHints.value.map(hint => [hint.token, hint.kind, hint.note, hint.agentId]), [
    ['@Mac B', 'human', words.roleAdmin, undefined],
    ['@Mac C', 'human', words.roleMember, undefined],
    [`@${words.mentionEveryone}`, 'human', words.mentionEveryoneNote, undefined],
    ['@Analyst', 'agent', words.agentBadge, 'worldbase-b:agent:agent_b'],
    ['@Mac A', 'agent', words.agentBadge, 'worldbase-self:agent:agent_default'],
    ['@Codex CLI', 'agent', words.mentionSharedNameNote, undefined],
    ['@Codex CLI（Mac B）', 'agent', words.agentBadge, 'worldbase-b:agent:cli_b'],
    ['@Codex CLI（Mac A）', 'agent', words.agentBadge, 'worldbase-self:agent:cli_a']
  ])
  assert.deepEqual(sidebar.groupMentionHints.value[2].aliases, [...ONLINE_GROUP_EVERYONE_TOKENS])
  // What is typed to name one of them alone is found by its owner as well as by its name.
  assert.deepEqual(sidebar.groupMentionHints.value[6].aliases, ['Codex CLI', 'Codex CLI', 'worldbase-b:agent:cli_b'])

  // Marked in the list while unopened. The group that is open is being read.
  mentioned.value = new Set([group.id])
  assert.equal(sidebar.groupSidebarItems.value[0].mentioned, false)
  options.currentConversationId.value = 'chat-other'
  assert.equal(sidebar.groupSidebarItems.value[0].mentioned, true)
  mentioned.value = new Set()
  assert.equal(sidebar.groupSidebarItems.value[0].mentioned, false)
})

test('the form a CLI platform joins from asks for its name first, and sends that name last', async () => {
  const [form, members] = await Promise.all([
    readFile(new URL('../src/renderer/components/chat/layout/OnlineGroupCliAgentDialog.vue', import.meta.url), 'utf8'),
    readFile(new URL('../src/renderer/components/chat/layout/GroupMembersPanel.vue', import.meta.url), 'utf8')
  ])
  // The name is what the group names the Agent by, and is not left to be the
  // platform's own.
  assert.match(form, /id="online-group-cli-agent-name"[\s\S]*?:maxlength="ONLINE_GROUP_AGENT_NAME_MAX"/)
  // It is the last argument, after the role note: a call that gives no name reads as it always did.
  assert.match(form, /addOnlineGroupAgent\(group\.id, profile\.agentId, undefined, description\.value\.trim\(\), wantedName\.value, options\)/)
  assert.match(form, /<CliAgentModelFields/)
  // Nothing goes across while the name or the note is missing.
  assert.match(form, /tried\.value = true\n  if \(!ready\.value\) \{/)
  // The member list says on hover which platform an Agent its owner named runs on.
  assert.match(members, /class="group-agent-platform"\s+:title="cliKindTitle\(agent\)"/)
})

test('every state read replaces the marked groups, so a mark cleared in the main process leaves the list', () => {
  const groups = [rosterGroup(), rosterGroup({ id: 'online_two' })]
  const availableAgentGroups = ref([])
  applyOnlineGroupCatalogState({ identity: selfIdentity(), groups, mentionGroupIds: [groups[0].id] }, availableAgentGroups)
  assert.deepEqual([...onlineGroupCatalog.mentionedGroupIds.value], ['online_design'])
  // The same group objects again: only the marks changed, and the list follows them.
  applyOnlineGroupCatalogState({ identity: selfIdentity(), groups, mentionGroupIds: [] }, availableAgentGroups)
  assert.equal(onlineGroupCatalog.mentionedGroupIds.value.size, 0)
  assert.equal(availableAgentGroups.value.length, 2)
})

test('the list shows a group that @-named this person, and the composer offers people in an online group', async () => {
  const read = name => readFile(new URL(`../src/renderer/components/chat/${name}`, import.meta.url), 'utf8')
  const [card, input, shell, panel, members, addAgent] = await Promise.all([
    read('layout/ConversationSidebarItemCard.vue'),
    read('layout/ChatInput.vue'),
    readFile(new URL('../src/App.vue', import.meta.url), 'utf8'),
    read('panel/ChatPanelContainer.vue'),
    read('layout/GroupMembersPanel.vue'),
    read('layout/OnlineGroupAddAgentDialog.vue')
  ])
  // The mark is not one of the states that exclude each other: it can come with any of them.
  assert.match(card, /v-if="groupIsMentioned"\s+class="conv-status mention"/)
  assert.match(card, /\$t\('onlineGroups\.mentionedYouTitle'\)/)
  assert.match(card, /\$t\('onlineGroups\.mentionedYou'\)/)
  assert.match(card, /\.conv-status\.mention \{[^}]*@apply\s+text-\(--app-danger-strong\)/)
  // The @ button and its list work in an online group too, where they name people.
  assert.match(input, /<template v-if="props\.isGroupConversation && props\.selectedGroupId">\s*<UiButton\s+variant="ghost"\s+size="icon-sm"\s+class="action-btn room-mention-btn"/)
  assert.doesNotMatch(input, /v-if="!props\.onlineGroupMode && props\.isGroupConversation/)
  assert.match(input, /v-if="hint\.note" :class="\['mention-option-note', hint\.kind\]"/)
  // The app shell says when it has the chat hidden: the open group is not being read then.
  assert.match(shell, /:visible="chatShellMode !== 'hidden'"/)
  // “添加 Agent” is a dialog, not a list folded into the member column, and
  // the member list passes on the press and nothing else.
  assert.match(members, /class="group-add-agent-toggle"[\s\S]*?@click="openAgentPicker"/)
  assert.match(members, /emit\('open-agent-picker'\)/)
  assert.doesNotMatch(members, /@add-agent=|@describe-cli-agent=|class="group-agent-picker"/)
  assert.match(panel, /@open-agent-picker="openAddAgentDialog"/)
  assert.match(panel, /<OnlineGroupAddAgentDialog\s+[^>]*:agents="availableAgents"/)
  assert.doesNotMatch(panel, /<OnlineGroupCliAgentDialog/)
  // In that dialog a WorldBase Agent joins on the press; a command-line
  // platform goes to the note dialog first, and is not added on that press.
  assert.match(addAgent, /@click="act\(row\)"/)
  assert.match(addAgent, /v-if="isJoined\(row\)" class="add-agent-joined"/)
  assert.match(addAgent, /v-if="props\.open && props\.group && !noteOpen"\s+class="add-agent-backdrop"/)
  assert.match(addAgent, /<OnlineGroupCliAgentDialog[\s\S]*?@added="noteAdded"/)
  assert.doesNotMatch(addAgent, /addOnlineGroupAgent\(group\.id, row\.id, undefined/)
  // Only the list scrolls: the search and the reason of a failed add stay in view.
  assert.match(addAgent, /\.add-agent-body \{[^}]*min-height:\s*0/)
  assert.match(addAgent, /\.add-agent-list \{[^}]*overflow-y:\s*auto/)
})

// ---- How well a device is known, and what trusting its new identity did

const SAFETY_CODE = '7F3A 91C2 05BD'
const OWN_SAFETY_CODE = '5C21 9E7A 30D4'

/** A device as discovery lists it: secure and known, unless told otherwise. */
function device (instanceId, displayName, extra = {}) {
  return {
    instanceId, displayName, role: '', avatar: '', background: 'ocean', tags: [],
    baseUrl: 'https://192.168.1.12:19529', appVersion: '1.7.6', hostname: 'mac', capabilities: [], groups: [],
    link: 'secure', safetyCode: SAFETY_CODE, address: '192.168.1.12', lastSeenAt: '2026-11-30T03:00:00.000Z', online: true,
    ...extra
  }
}

/** What the mark on a card says: its badge, if it carries one, and what it says of its code, the name it gives it and the code. Null where there is no mark. */
function markOf (node) {
  const [mark] = withClass(node, 'trust-mark')
  if (!mark) return null
  // On one line the name and the code stand apart, that the name may give way; on the other marks they are said together.
  const name = withClass(mark, 'trust-mark-label').map(textOf).join('')
  const digits = elements(mark, element => element.tag === 'code').map(textOf).join('')
  return {
    badge: withClass(mark, 'trust-mark-badge').map(textOf).join(''),
    code: [name, digits].filter(Boolean).join(' ')
  }
}

/** The badges a mark carries, one by one and in the order it carries them. */
const badgesOf = node => withClass(node, 'trust-mark-badge').map(textOf)

test('“信任新身份” says which of three things it did, and only a replacement checked at the address recorded for the device is a success', async t => {
  const fixture = rendererFixture(t)
  const base = dialogState()
  // Mac B has announced a certificate other than the one recorded for it, and is not talked to until that is settled.
  Object.assign(base.discovery.peers[0], { link: 'untrusted', safetyCode: '1111 2222 3333' })
  let outcome
  const trusted = []
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async trustOnlineGroupPeer (peerId) {
      trusted.push(peerId)
      const next = structuredClone(base)
      next.trustOutcome = outcome
      // Kept leaves the old certificate in place. Anything else takes the new one, which is then that of a device to judge again.
      if (outcome !== 'kept') Object.assign(next.discovery.peers[0], { link: 'secure', freshness: 'identityChanged', safetyCode: SAFETY_CODE })
      return next
    },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  const macB = 'Mac B'
  const noted = key => words[key].replace('{name}', macB)

  // Kept: the device still answers with the old certificate, so nothing was replaced and it is still not talked to.
  outcome = 'kept'
  await state.trustPeer(state.peers[0])
  assert.deepEqual(trusted, ['worldbase-peer'])
  assert.equal(state.notice, noted('peerTrustKept'))
  assert.equal(state.error, '')
  assert.equal(state.peers[0].link, 'untrusted')
  assert.equal(state.busy, false)

  // Replaced, and checked at the address this instance already knew for the device: the one clean success.
  outcome = 'replaced'
  await state.trustPeer(state.peers[0])
  assert.equal(state.notice, noted('peerTrusted'))
  assert.equal(state.error, '')
  assert.equal(state.peers[0].freshness, 'identityChanged')

  // Replaced at some other address, a member row's or the announcement's.
  // Whoever stands there cannot be told from an impostor, so it is a warning
  // that stays in the banner with the code to compare, not a notice that fades.
  outcome = 'replaced-elsewhere'
  await state.trustPeer(state.peers[0])
  const warning = noted('peerTrustElsewhere').replace('{code}', SAFETY_CODE)
  assert.equal(state.error, warning)
  assert.equal(state.notice, '')
  await state.loadState(true)
  assert.equal(state.error, warning)

  // A state that does not say what the call did is taken for the one to assume: a replacement.
  outcome = undefined
  await state.trustPeer(state.peers[0])
  assert.equal(state.notice, noted('peerTrusted'))
  assert.equal(state.error, '')

  // When the call fails, its reason is in the banner and no identity is spoken of as trusted.
  fixture.window.electronAPI.trustOnlineGroupPeer = async () => { throw new Error('不能重新信任本实例自己。') }
  await state.trustPeer(state.peers[0])
  assert.equal(state.error, '不能重新信任本实例自己。')
})

test('“认识了” is one call for that device, and the marker goes with the state that call returns', async t => {
  const fixture = rendererFixture(t)
  const base = dialogState()
  Object.assign(base.discovery.peers[0], { freshness: 'newDevice', safetyCode: SAFETY_CODE })
  const acknowledged = []
  const withoutMarker = () => {
    const next = structuredClone(base)
    delete next.discovery.peers[0].freshness
    return next
  }
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async acknowledgeOnlineGroupPeer (peerId) { acknowledged.push(peerId); return withoutMarker() },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  assert.equal(state.peers[0].freshness, 'newDevice')

  await state.acknowledgePeer(state.peers[0])
  assert.deepEqual(acknowledged, ['worldbase-peer'])
  // The state the call returned is the one shown: no marker, and the code still there to compare by.
  assert.equal(state.peers[0].freshness, undefined)
  assert.equal(state.peers[0].safetyCode, SAFETY_CODE)
  assert.equal(state.notice, words.peerAcknowledged.replace('{name}', 'Mac B'))
  assert.equal(state.error, '')
  assert.equal(state.busy, false)

  // When it cannot be done the reason is in the banner, and the marker stays.
  base.discovery.peers[0].freshness = 'identityChanged'
  fixture.window.electronAPI.acknowledgeOnlineGroupPeer = async () => { throw new Error('在线群组还没有启动。') }
  await state.loadState(true)
  await state.acknowledgePeer(state.peers[0])
  assert.equal(state.error, '在线群组还没有启动。')
  assert.equal(state.peers[0].freshness, 'identityChanged')
  fixture.window.electronAPI.acknowledgeOnlineGroupPeer = async peerId => { acknowledged.push(peerId); return withoutMarker() }
  await state.acknowledgePeer(state.peers[0])
  assert.equal(state.error, '')
  assert.equal(state.peers[0].freshness, undefined)

  // Like every action here, one at a time: a second press while the first is on its way sends nothing.
  base.discovery.peers[0].freshness = 'newDevice'
  await state.loadState(true)
  let settle
  fixture.window.electronAPI.acknowledgeOnlineGroupPeer = async peerId => {
    acknowledged.push(peerId)
    return new Promise(resolve => { settle = resolve })
  }
  const onItsWay = state.acknowledgePeer(state.peers[0])
  assert.equal(state.busy, true)
  await state.acknowledgePeer(state.peers[0])
  assert.deepEqual(acknowledged, ['worldbase-peer', 'worldbase-peer', 'worldbase-peer'])
  settle(withoutMarker())
  await onItsWay
  assert.equal(state.busy, false)
  assert.equal(state.peers[0].freshness, undefined)
})

test('what a failed action puts in the banner outlives the readings nobody asked for', async t => {
  const fixture = rendererFixture(t)
  let changed = () => {}
  let refusal = 'Mac B 没有响应。'
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(dialogState()) },
    async inviteOnlineGroupPeers () { return { invited: 0, errors: [refusal] } },
    onOnlineGroupsChanged (listener) { changed = listener; return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  state.togglePeer('worldbase-peer')
  await state.inviteSelectedToGroup()
  assert.equal(state.error, refusal)
  // That action reads the state again quietly as it ends. So does the poll every few seconds, and the change event at once.
  await state.loadState(true)
  assert.equal(state.error, refusal)
  changed({ action: 'sync' })
  await flush()
  assert.equal(state.error, refusal)

  // The next action clears the banner as it starts, and puts its own word there.
  refusal = 'Mac B 仍然没有响应。'
  state.togglePeer('worldbase-peer')
  await state.inviteSelectedToGroup()
  assert.equal(state.error, refusal)

  // So that one of those that ends well is not left hiding behind the last one that did not.
  fixture.window.electronAPI.inviteOnlineGroupPeers = async () => ({ invited: 1, errors: [] })
  state.togglePeer('worldbase-peer')
  await state.inviteSelectedToGroup()
  assert.equal(state.error, '')
  assert.equal(state.notice, words.inviteSent.replace('{count}', 1))

  // A reading that was asked for, as on opening the window, still clears it.
  refusal = 'Mac B 又没有响应。'
  fixture.window.electronAPI.inviteOnlineGroupPeers = async () => ({ invited: 0, errors: [refusal] })
  state.togglePeer('worldbase-peer')
  await state.inviteSelectedToGroup()
  assert.equal(state.error, refusal)
  await state.loadState()
  assert.equal(state.error, '')
})

test('the banner’s explanation of a failing discovery follows that failure, and only it', async t => {
  const fixture = rendererFixture(t)
  const base = dialogState()
  Object.assign(base.identity, { discoveryEnabled: false })
  Object.assign(base.discovery, { running: false, enabled: false })
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async saveOnlineGroupIdentity (input) {
      Object.assign(base.identity, input)
      return structuredClone(base)
    },
    async inviteOnlineGroupPeers () { return { invited: 0, errors: ['Mac B 没有响应。'] } },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  assert.equal(state.error, '')
  const advice = /mac/i.test(navigator.platform) ? words.localNetworkAdviceMac : words.localNetworkAdviceFirewall
  const sendFailed = words.discoverySendFailed.replace('{advice}', advice)
  const receiveFailed = words.discoveryReceiveFailed.replace('{advice}', advice)
  const failing = (error, errorKind) => Object.assign(base.discovery, { running: true, enabled: true, error, errorKind })
  const recovered = () => Object.assign(base.discovery, { error: undefined, errorKind: undefined })

  // Starting discovery is how the failure first comes to the banner.
  failing(REFUSED_SEND, 'send-failed')
  await state.startDiscovery()
  assert.equal(state.error, sendFailed)
  // Read again with the same failure: still said.
  await state.loadState(true)
  assert.equal(state.error, sendFailed)
  // Read with another reason, as the poll does: the banner says that one instead.
  failing('Bad file descriptor (os error 9)', 'receive-failed')
  await state.loadState(true)
  assert.equal(state.error, receiveFailed)

  // What an action put there while discovery is failing is not taken for the explanation, and stays.
  state.togglePeer('worldbase-peer')
  await state.inviteSelectedToGroup()
  assert.equal(state.error, 'Mac B 没有响应。')
  await state.loadState(true)
  assert.equal(state.error, 'Mac B 没有响应。')

  // Discovery works again: nothing is left to explain, so the banner goes. An action’s own reason does not.
  recovered()
  await state.loadState(true)
  assert.equal(state.error, 'Mac B 没有响应。')
  failing(REFUSED_SEND, 'send-failed')
  await state.startDiscovery()
  assert.equal(state.error, sendFailed)
  recovered()
  await state.loadState(true)
  assert.equal(state.error, '')
})

test('a device that becomes untrusted between two readings loses its tick, so it is not carried along with an invitation', async t => {
  const fixture = rendererFixture(t)
  const base = dialogState()
  base.discovery.peers.push(device('worldbase-c', 'Mac C', { address: '192.168.1.13' }))
  let current = structuredClone(base)
  const invited = []
  fixture.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(current) },
    async declineOnlineGroupInvitation () { return structuredClone(current) },
    async inviteOnlineGroupPeers (...args) { invited.push(structuredClone(args)); return { invited: 1, errors: [] } },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = fixture.mount(OnlineGroupsDialog, { open: true })
  await flush()
  state.togglePeer('worldbase-peer')
  state.togglePeer('worldbase-c')
  assert.deepEqual([...state.selectedPeerIds], ['worldbase-peer', 'worldbase-c'])

  // Mac C announces a certificate this instance has not recorded for it, as the next poll reads.
  current = structuredClone(base)
  Object.assign(current.discovery.peers[1], { link: 'untrusted', safetyCode: '2222 3333 4444' })
  await state.loadState(true)
  assert.deepEqual([...state.selectedPeerIds], ['worldbase-peer'])

  // So only the device that can be talked to is invited.
  await state.inviteSelectedToGroup()
  assert.deepEqual(invited[0].slice(0, 2), ['online_design', ['worldbase-peer']])

  // The same when it is the state an action returns that says so.
  current = structuredClone(base)
  await state.loadState(true)
  state.togglePeer('worldbase-c')
  assert.deepEqual([...state.selectedPeerIds], ['worldbase-c'])
  current = structuredClone(base)
  Object.assign(current.discovery.peers[1], { link: 'invalid' })
  await state.declineInvitation({ ...incomingRequest('req-1', 'online_design'), type: 'invitation' })
  assert.deepEqual([...state.selectedPeerIds], [])
})

test('a card says how well the device is known and the code to compare it by, and “认识了” is what takes the marker off', async t => {
  const rendered = renderedFixture(t)
  const base = dialogState()
  base.discovery.local = {
    instanceId: 'worldbase-self', displayName: 'Mac A', role: '', baseUrl: '', appVersion: '1.7.6', hostname: 'mac-a',
    capabilities: [], groups: [], safetyCode: OWN_SAFETY_CODE
  }
  base.discovery.peers = [
    device('worldbase-new', 'Mac N', { freshness: 'newDevice' }),
    device('worldbase-known', 'Mac K', { safetyCode: '1111 2222 3333' }),
    device('worldbase-changed', 'Mac C', { freshness: 'identityChanged', safetyCode: '4444 5555 6666' }),
    device('worldbase-untrusted', 'Mac U', { link: 'untrusted', safetyCode: '9999 8888 7777' }),
    device('worldbase-old', 'Mac O', { link: 'outdated', safetyCode: undefined })
  ]
  const acknowledged = []
  rendered.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async acknowledgeOnlineGroupPeer (peerId) {
      acknowledged.push(peerId)
      const next = structuredClone(base)
      delete next.discovery.peers.find(peer => peer.instanceId === peerId).freshness
      return next
    },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = rendered.mount(await shownDialog(), { open: true })
  await flush()

  const card = id => withClass(rendered.shown, 'online-peer-card')[base.discovery.peers.findIndex(peer => peer.instanceId === id)]
  const presses = id => buttons(card(id)).map(textOf)
  const badge = id => markOf(card(id))?.badge || ''

  // This machine's own code stands in the status row, to be read out to the other person, and says on hover what it is for.
  const [status] = withClass(rendered.shown, 'online-status-card')
  assert.deepEqual(markOf(status), { badge: '', code: `${words.localSafetyCodeLabel} ${OWN_SAFETY_CODE}` })
  assert.ok(hasClass(withClass(status, 'trust-mark')[0], 'own'))
  assert.equal(withClass(status, 'trust-mark-code')[0].props.title, words.localSafetyCodeHint)

  // A device seen for the first time: pointed out, not warned of, with its code and the one press that says it is known.
  assert.equal(badge('worldbase-new'), words.freshnessNewDevice)
  assert.equal(hasClass(withClass(card('worldbase-new'), 'trust-mark')[0], 'warning'), false)
  assert.equal(markOf(card('worldbase-new')).code, `${words.safetyCodeLabel} ${SAFETY_CODE}`)
  assert.equal(withClass(card('worldbase-new'), 'trust-mark-code')[0].props.title, words.safetyCodeHint)
  assert.ok(presses('worldbase-new').includes(words.acknowledgePeer), presses('worldbase-new').join(' | '))

  // A secure device the person knows carries no marker and still its code to compare by. Nothing to press about it.
  assert.equal(badge('worldbase-known'), '')
  assert.equal(markOf(card('worldbase-known')).code, `${words.safetyCodeLabel} 1111 2222 3333`)
  assert.equal(presses('worldbase-known').includes(words.acknowledgePeer), false)

  // One that changed its identity since is a warning, and says it is known with the same press.
  assert.equal(badge('worldbase-changed'), words.freshnessIdentityChanged)
  assert.ok(hasClass(withClass(card('worldbase-changed'), 'trust-mark')[0], 'warning'))
  assert.equal(markOf(card('worldbase-changed')).code, `${words.safetyCodeLabel} 4444 5555 6666`)
  assert.ok(presses('worldbase-changed').includes(words.acknowledgePeer))

  // One whose certificate is not taken yet shows its code too, beside the reason it is not talked to.
  // The press offered there is about the certificate, not about a marker.
  assert.equal(badge('worldbase-untrusted'), '')
  assert.equal(markOf(card('worldbase-untrusted')).code, `${words.safetyCodeLabel} 9999 8888 7777`)
  assert.equal(textOf(withClass(card('worldbase-untrusted'), 'online-peer-note')[0]), `${words.peerUntrusted}${words.trustPeer}`)
  assert.equal(presses('worldbase-untrusted').includes(words.acknowledgePeer), false)
  assert.equal(buttons(card('worldbase-untrusted'))[0].props.disabled, true)

  // One on a version too old for a private channel has no code to show.
  assert.equal(markOf(card('worldbase-old')), null)
  assert.equal(textOf(card('worldbase-old')).includes(words.safetyCodeLabel), false)

  // The press is one call for that device, and what it returns is what is shown: the marker is gone, the code stays.
  buttons(withClass(card('worldbase-new'), 'online-peer-trust')[0]).find(button => textOf(button) === words.acknowledgePeer).props.onClick()
  await flush()
  assert.deepEqual(acknowledged, ['worldbase-new'])
  assert.equal(badge('worldbase-new'), '')
  assert.equal(markOf(card('worldbase-new')).code, `${words.safetyCodeLabel} ${SAFETY_CODE}`)
  assert.equal(presses('worldbase-new').includes(words.acknowledgePeer), false)
  assert.equal(state.notice, words.peerAcknowledged.replace('{name}', 'Mac N'))
  // The marker on another device is that device's alone to clear.
  assert.equal(badge('worldbase-changed'), words.freshnessIdentityChanged)
})

test('what “信任新身份” did is on the screen as what it was: a note, or a warning that stays in the banner with the code', async t => {
  const rendered = renderedFixture(t)
  const base = dialogState()
  Object.assign(base.discovery.peers[0], { link: 'untrusted', safetyCode: '1111 2222 3333' })
  let outcome
  rendered.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    async trustOnlineGroupPeer () {
      const next = structuredClone(base)
      next.trustOutcome = outcome
      if (outcome !== 'kept') Object.assign(next.discovery.peers[0], { link: 'secure', freshness: 'identityChanged', safetyCode: SAFETY_CODE })
      return next
    },
    onOnlineGroupsChanged () { return () => {} }
  }
  const { state } = rendered.mount(await shownDialog(), { open: true })
  await flush()
  const macB = 'Mac B'
  const banner = () => withClass(rendered.shown, 'online-banner').map(textOf)
  const pressTrust = async () => {
    buttons(withClass(rendered.shown, 'online-peer-card')[0]).find(button => textOf(button) === words.trustPeer).props.onClick()
    await flush()
  }

  // No own code to show while the channel has no certificate for this machine.
  assert.equal(withClass(rendered.shown, 'online-status-code').length, 0)

  // Kept: still not talked to, and the note says nothing was replaced. It must not read as a success.
  outcome = 'kept'
  await pressTrust()
  assert.deepEqual(banner(), [words.peerTrustKept.replace('{name}', macB)])
  assert.ok(hasClass(withClass(rendered.shown, 'online-banner')[0], 'notice'))
  assert.equal(withClass(rendered.shown, 'trust-mark-badge').length, 0)
  assert.ok(buttons(withClass(rendered.shown, 'online-peer-card')[0]).some(button => textOf(button) === words.trustPeer))

  // Replaced, checked at the address recorded for the device: the one clean success. It now carries the marker of a changed identity.
  outcome = 'replaced'
  await pressTrust()
  assert.deepEqual(banner(), [words.peerTrusted.replace('{name}', macB)])
  assert.ok(hasClass(withClass(rendered.shown, 'online-banner')[0], 'notice'))
  assert.equal(textOf(withClass(rendered.shown, 'trust-mark-badge')[0]), words.freshnessIdentityChanged)

  // Replaced at some other address: a warning in the banner, with the code to
  // compare before believing the device.
  base.discovery.peers[0].link = 'untrusted'
  await state.loadState(true)
  outcome = 'replaced-elsewhere'
  await pressTrust()
  const warning = words.peerTrustElsewhere.replace('{name}', macB).replace('{code}', SAFETY_CODE)
  assert.deepEqual(banner(), [`${warning}✕`])
  assert.ok(hasClass(withClass(rendered.shown, 'online-banner')[0], 'error'))
  assert.equal(withClass(rendered.shown, 'online-banner notice').length, 0)

  // It goes when the person dismisses it, not when a notice would have faded: the readings nobody asked for leave it there.
  await state.loadState(true)
  await flush()
  assert.deepEqual(banner(), [`${warning}✕`])
  buttons(withClass(rendered.shown, 'online-banner')[0])[0].props.onClick()
  await flush()
  assert.deepEqual(banner(), [])
  // And no older note about that device comes back in its place.
  assert.equal(state.notice, '')
})

test('an invitation or a request to join shows how well the sender’s device is known, and offers nothing to press about it', async t => {
  const rendered = renderedFixture(t)
  const base = dialogState()
  const invitation = (id, fromName, extra = {}) => ({
    id, type: 'invitation', direction: 'incoming', groupId: 'online_design', groupName: 'Design', groupIcon: '',
    fromPeerId: 'worldbase-d', fromName, fromRole: '', baseUrl: '', status: 'pending',
    groupDescription: '', createdAt: '', updatedAt: '', ...extra
  })
  base.inbox = [
    invitation('inv-new', 'Mac N', { fromFreshness: 'newDevice', fromSafetyCode: SAFETY_CODE }),
    invitation('inv-plain', 'Mac P'),
    { ...incomingRequest('req-changed', 'online_design'), fromFreshness: 'identityChanged', fromSafetyCode: '4444 5555 6666' },
    { ...incomingRequest('req-code', 'online_design'), fromName: 'Mac E', fromSafetyCode: SAFETY_CODE }
  ]
  rendered.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    onOnlineGroupsChanged () { return () => {} }
  }
  rendered.mount(await shownDialog(), { open: true })
  await flush()
  buttons(withClass(rendered.shown, 'online-tabs')[0])[2].props.onClick()
  await flush()

  const cards = withClass(rendered.shown, 'online-inbox-card')
  assert.equal(cards.length, 4)
  const code = text => `${words.safetyCodeLabel} ${text}`
  assert.deepEqual(cards.map(markOf), [
    { badge: words.freshnessNewDevice, code: code(SAFETY_CODE) },
    null,
    { badge: words.freshnessIdentityChanged, code: code('4444 5555 6666') },
    { badge: '', code: code(SAFETY_CODE) }
  ])
  // The code is the one at delivery, and the hover says so. A changed identity is a warning here too.
  assert.equal(withClass(cards[0], 'trust-mark-code')[0].props.title, words.inboxSafetyCodeHint)
  assert.ok(hasClass(withClass(cards[2], 'trust-mark')[0], 'warning'))
  // The mark is to decide by, not to act on: the only presses are the decision.
  assert.deepEqual(cards.map(item => buttons(item).map(textOf)), [
    [words.decline, words.accept], [words.decline, words.accept], [words.reject, words.approve], [words.reject, words.approve]
  ])
  assert.equal(textOf(rendered.shown).includes(words.acknowledgePeer), false)

  // The same on the request's row in the member column, which is narrow: one line there, and no press about it.
  const group = rosterGroup()
  rendered.mount(await shownMembersPanel(), {
    group: onlineConversation(group), agents: [], onlineGroup: group, onlineIdentity: selfIdentity(),
    pendingJoinRequests: [base.inbox[2], base.inbox[3]]
  })
  await flush()
  const rows = withClass(rendered.shown, 'group-join-item')
  assert.deepEqual(rows.map(markOf), [
    { badge: words.freshnessIdentityChanged, code: code('4444 5555 6666') },
    { badge: '', code: code(SAFETY_CODE) }
  ])
  assert.deepEqual(rows.map(row => buttons(row).map(textOf)), [[words.reject, words.approve], [words.reject, words.approve]])
  // One line that does not wrap, and what is cut short is whole on hover.
  const [mark] = withClass(rows[0], 'trust-mark')
  assert.ok(hasClass(mark, 'inline'))
  assert.equal(mark.props.title, `${words.freshnessIdentityChanged} · ${code('4444 5555 6666')}\n${words.inboxSafetyCodeHint}`)

  // In English a marker as long as “Identity changed” and the name of the code
  // do not fit that line together, so there the code goes without its name. The
  // hover says it in full, and a row without a marker keeps the name.
  const english = messages['en-US'].onlineGroups
  renderedMessages.global.locale.value = 'en-US'
  t.after(() => { renderedMessages.global.locale.value = DEFAULT_LOCALE })
  rendered.mount(await shownMembersPanel(), {
    group: onlineConversation(group), agents: [], onlineGroup: group, onlineIdentity: selfIdentity(),
    pendingJoinRequests: [base.inbox[2], base.inbox[3]]
  })
  await flush()
  const panels = withClass(rendered.shown, 'group-members-panel')
  const englishRows = withClass(panels[panels.length - 1], 'group-join-item')
  assert.deepEqual(englishRows.map(markOf), [
    { badge: english.freshnessIdentityChanged, code: '4444 5555 6666' },
    { badge: '', code: `${english.safetyCodeLabel} ${SAFETY_CODE}` }
  ])
  const [englishMark] = withClass(englishRows[0], 'trust-mark')
  assert.equal(englishMark.props.title, `${english.freshnessIdentityChanged} · ${english.safetyCodeLabel} 4444 5555 6666\n${english.inboxSafetyCodeHint}`)
})

test('a request that a member passed on says whose word its code is: by whom on its card, and with a badge and the hover on the member row', async t => {
  const rendered = renderedFixture(t)
  const base = dialogState()
  const group = rosterGroup()
  // An Agent's row is listed before its owner's and carries the same peer id: the owner is the one to be named.
  group.members.unshift({ ...ownAgentMember('local_cli_codex', 'Codex'), peerId: 'worldbase-b', peerName: 'Somebody Else', accessRole: 'admin' })
  base.groups = [group]
  const forwarded = (id, extra = {}) => ({ ...incomingRequest(id, 'online_design'), forwardedBy: 'worldbase-b', ...extra })
  const requests = [
    // Straight from the requester: the code is one this device saw itself, and nobody is spoken of.
    { ...incomingRequest('req-straight', 'online_design'), fromFreshness: 'newDevice', fromSafetyCode: SAFETY_CODE },
    forwarded('req-passed-on', { fromFreshness: 'newDevice', fromSafetyCode: SAFETY_CODE }),
    // A requester this device knows carries no marker: being passed on is then the one badge.
    forwarded('req-known', { fromSafetyCode: SAFETY_CODE }),
    // The member has left the group since: their instance id, as it is.
    forwarded('req-gone', { fromFreshness: 'identityChanged', fromSafetyCode: '4444 5555 6666', forwardedBy: 'worldbase-gone' }),
    // From a member on an older version, which sends no code with what it passes on.
    forwarded('req-no-code')
  ]
  base.inbox = [
    // Invitations are never passed on, so their card says nothing of it, whatever the item carries.
    { ...forwarded('inv-stray'), type: 'invitation', fromSafetyCode: SAFETY_CODE },
    ...requests
  ]
  rendered.window.electronAPI = {
    async getOnlineGroupState () { return structuredClone(base) },
    onOnlineGroupsChanged () { return () => {} }
  }
  rendered.mount(await shownDialog(), { open: true })
  await flush()
  buttons(withClass(rendered.shown, 'online-tabs')[0])[2].props.onClick()
  await flush()

  const saidBy = (catalog, name) => catalog.relayedBy.replace('{name}', name)
  const hintFor = (catalog, name) => catalog.relayedSafetyCodeHint.replace('{name}', name)
  const code = text => `${words.safetyCodeLabel} ${text}`
  const [invitation, straight, passedOn, known, gone, noCode] = withClass(rendered.shown, 'online-inbox-card')
  const relayedText = card => withClass(card, 'trust-mark-relayed').map(textOf)
  const hover = card => withClass(card, 'trust-mark')[0].props.title

  // An invitation is as before, whoever is on the item.
  assert.deepEqual(markOf(invitation), { badge: '', code: code(SAFETY_CODE) })
  assert.deepEqual(relayedText(invitation), [])
  assert.equal(withClass(invitation, 'trust-mark-code')[0].props.title, words.inboxSafetyCodeHint)

  // Straight from the requester: no word of anyone, and the hover still says the code is the requester's, as it was on arrival.
  assert.deepEqual(markOf(straight), { badge: words.freshnessNewDevice, code: code(SAFETY_CODE) })
  assert.deepEqual(relayedText(straight), [])
  assert.equal(withClass(straight, 'trust-mark-code')[0].props.title, words.inboxSafetyCodeHint)
  assert.equal(hover(straight), undefined)

  // Passed on by Mac B, as the group lists them and not by the Agent row with the same peer id: said after the code, and the hover says what that means.
  assert.deepEqual(markOf(passedOn), { badge: words.freshnessNewDevice, code: code(SAFETY_CODE) })
  assert.deepEqual(relayedText(passedOn), [saidBy(words, 'Mac B')])
  assert.equal(hover(passedOn), hintFor(words, 'Mac B'))
  assert.equal(withClass(passedOn, 'trust-mark-code')[0].props.title, hintFor(words, 'Mac B'))

  assert.deepEqual(markOf(known), { badge: '', code: code(SAFETY_CODE) })
  assert.deepEqual(relayedText(known), [saidBy(words, 'Mac B')])
  assert.equal(hover(known), hintFor(words, 'Mac B'))

  // The member is gone from the group: their instance id, and it is still said.
  assert.ok(hasClass(withClass(gone, 'trust-mark')[0], 'warning'))
  assert.deepEqual(markOf(gone), { badge: words.freshnessIdentityChanged, code: code('4444 5555 6666') })
  assert.deepEqual(relayedText(gone), [saidBy(words, 'worldbase-gone')])
  assert.equal(hover(gone), hintFor(words, 'worldbase-gone'))

  // No code came with it: the mark is there all the same, to say who passed it on.
  assert.deepEqual(markOf(noCode), { badge: '', code: '' })
  assert.deepEqual(relayedText(noCode), [saidBy(words, 'Mac B')])
  assert.equal(hover(noCode), hintFor(words, 'Mac B'))

  // The same requests on the member row, which is narrow: a badge where the card says by whom, and the name on the hover only.
  const panel = { group: onlineConversation(group), agents: [], onlineGroup: group, onlineIdentity: selfIdentity() }
  rendered.mount(await shownMembersPanel(), { ...panel, pendingJoinRequests: requests })
  await flush()
  const rows = withClass(rendered.shown, 'group-join-item')
  const marks = rows.map(row => withClass(row, 'trust-mark')[0])
  // “转述” after the marker, and the code after both, named as before.
  assert.deepEqual(marks.map(badgesOf), [
    [words.freshnessNewDevice],
    [words.freshnessNewDevice, words.relayedBadge],
    [words.relayedBadge],
    [words.freshnessIdentityChanged, words.relayedBadge],
    [words.relayedBadge]
  ])
  assert.deepEqual(marks.map(mark => markOf(mark).code), [code(SAFETY_CODE), code(SAFETY_CODE), code(SAFETY_CODE), code('4444 5555 6666'), ''])
  // The whole of it is on the hover, saying who passed it on where the row says only that someone did.
  const line = (...parts) => parts.filter(Boolean).join(' · ')
  assert.deepEqual(marks.map(mark => mark.props.title), [
    `${line(words.freshnessNewDevice, code(SAFETY_CODE))}\n${words.inboxSafetyCodeHint}`,
    `${line(words.freshnessNewDevice, code(SAFETY_CODE), saidBy(words, 'Mac B'))}\n${hintFor(words, 'Mac B')}`,
    `${line(code(SAFETY_CODE), saidBy(words, 'Mac B'))}\n${hintFor(words, 'Mac B')}`,
    `${line(words.freshnessIdentityChanged, code('4444 5555 6666'), saidBy(words, 'worldbase-gone'))}\n${hintFor(words, 'worldbase-gone')}`,
    `${saidBy(words, 'Mac B')}\n${hintFor(words, 'Mac B')}`
  ])
  // Not a word of who on the row itself, and still nothing to press about the mark but the decision.
  assert.equal(rows.some(row => /Mac B|worldbase-gone|worldbase-b/.test(textOf(row))), false)
  assert.deepEqual(rows.map(row => withClass(row, 'trust-mark').length), [1, 1, 1, 1, 1])
  assert.deepEqual(rows.map(row => buttons(row).map(textOf)), requests.map(() => [words.reject, words.approve]))
  assert.equal(textOf(rendered.shown).includes(words.acknowledgePeer), false)

  // In English too, in the same order, and the code still goes without its name on that line.
  const english = messages['en-US'].onlineGroups
  renderedMessages.global.locale.value = 'en-US'
  t.after(() => { renderedMessages.global.locale.value = DEFAULT_LOCALE })
  rendered.mount(await shownMembersPanel(), { ...panel, pendingJoinRequests: [requests[0], requests[1], requests[4]] })
  await flush()
  const panels = withClass(rendered.shown, 'group-members-panel')
  const englishMarks = withClass(panels[panels.length - 1], 'group-join-item').map(row => withClass(row, 'trust-mark')[0])
  assert.deepEqual(englishMarks.map(badgesOf), [
    [english.freshnessNewDevice],
    [english.freshnessNewDevice, english.relayedBadge],
    [english.relayedBadge]
  ])
  assert.deepEqual(englishMarks.map(mark => markOf(mark).code), [SAFETY_CODE, SAFETY_CODE, ''])
  assert.deepEqual(englishMarks.map(mark => mark.props.title), [
    `${line(english.freshnessNewDevice, `${english.safetyCodeLabel} ${SAFETY_CODE}`)}\n${english.inboxSafetyCodeHint}`,
    `${line(english.freshnessNewDevice, `${english.safetyCodeLabel} ${SAFETY_CODE}`, saidBy(english, 'Mac B'))}\n${hintFor(english, 'Mac B')}`,
    `${saidBy(english, 'Mac B')}\n${hintFor(english, 'Mac B')}`
  ])
})

test('the code can be compared a digit at a time and copied, the address line read, and the focus ring is not cut off by the card', async () => {
  const read = name => readFile(new URL(`../src/renderer/components/chat/layout/${name}`, import.meta.url), 'utf8')
  const [dialog, mark, members] = await Promise.all([
    read('OnlineGroupsDialog.vue'), read('OnlineGroupTrustMark.vue'), read('GroupMembersPanel.vue')
  ])
  // The address line was fainter than the rest of the card's text.
  assert.match(dialog, /\.online-peer-meta \{[^}]*@apply[^;]*\btext-muted-foreground/)
  // The card clips whatever sticks out of it, so a ring drawn outside the select button would not be seen.
  assert.match(dialog, /\.online-peer-card \{[^}]*overflow:\s*hidden/)
  assert.match(dialog, /\.online-peer-select:focus-visible \{[^}]*outline:\s*2px solid var\(--ui-focus\)[^}]*outline-offset:\s*-2px/)
  // The code is in a monospace face, a step clearer than the address line, on one line, and selectable.
  assert.match(mark, /\.trust-mark-code \{[^}]*@apply\s+whitespace-nowrap;[^}]*user-select:\s*text/)
  assert.match(mark, /\.trust-mark code \{[^}]*@apply\s+text-\(--app-text-soft\)[^}]*font-family:\s*ui-monospace/)
  // In a narrow column the line never wraps. Flex boxes share out a shortage in
  // proportion to size, so the order of what gives way is made by what stands
  // inside what: only the words shrink, never the code, and inside the words
  // only what follows the marker, the name of the code first, one run of text
  // cut short from its end. The marker is cut last, and the code, outside the
  // words, never.
  assert.match(mark, /\.trust-mark\.inline \{[^}]*flex-wrap:\s*nowrap[^}]*overflow:\s*hidden/)
  assert.match(mark, /\.trust-mark\.inline \.trust-mark-words \{[^}]*flex:\s*0 1 auto[^}]*min-width:\s*0[^}]*overflow:\s*hidden/)
  assert.match(mark, /\.trust-mark\.inline \.trust-mark-tail \{[^}]*flex:\s*0 1 auto[^}]*min-width:\s*0[^}]*@apply\s+text-ellipsis/)
  // What follows the marker stands in a box of its own, so that it gives way before the marker does: inside it the name of the code first, then the badge of a request passed on.
  assert.match(mark, /\.trust-mark\.inline \.trust-mark-relay \{[^}]*flex:\s*0 1 auto[^}]*min-width:\s*0[^}]*overflow:\s*hidden/)
  assert.match(mark, /class="trust-mark-words">[\s\S]*?class="trust-mark-badge">\{\{ line\.marker \}\}[\s\S]*?class="trust-mark-relay">[\s\S]*?class="trust-mark-badge relayed">\{\{ line\.relayed \}\}[\s\S]*?class="trust-mark-tail">/)
  assert.match(mark, /\.trust-mark-badge \{[^}]*flex:\s*none/)
  assert.match(mark, /\.trust-mark\.inline \.trust-mark-code \{[^}]*flex:\s*none/)
  // A badge does not shrink along with what comes after it. It is held at its
  // size, and `max-width` is what cuts it, once its box is narrower than that:
  // so it gives way only when everything after it has given all it has, as in
  // English where no name follows the marker, and then from its end with an
  // ellipsis: “转述” before the marker, as the name of the code before “转述”.
  assert.match(mark, /\.trust-mark\.inline \.trust-mark-badge \{[^}]*flex:\s*none[^}]*max-width:\s*100%[^}]*overflow:\s*hidden[^}]*@apply\s+text-ellipsis/)
  // Being passed on is a note and takes none of the warning colour a changed identity beside it has.
  assert.match(mark, /\.trust-mark\.warning \.trust-mark-badge:not\(\.relayed\) \{[^}]*var\(--app-warning\)/)
  assert.doesNotMatch(mark, /\.trust-mark\.warning \.trust-mark-badge \{/)
  // On a card, who passed it on is said after the code: one run of text, cut short from its end when long, and so on the line below at most.
  assert.match(mark, /\.trust-mark-relayed \{[^}]*overflow:\s*hidden[^}]*@apply\s+whitespace-nowrap\s+text-ellipsis/)
  assert.match(mark, /class="trust-mark-relayed">\{\{ line\.relayedBy \}\}/)
  // The one-line mark is its own shape: the code is beside what gives way, not inside it.
  assert.match(mark, /class="trust-mark inline"[\s\S]*?class="trust-mark-words">[\s\S]*?class="trust-mark-label"[\s\S]*?<code v-if="props\.safetyCode" class="trust-mark-code">/)
  // The member column is such a column: one line there, and no press about the mark.
  assert.match(members, /<OnlineGroupTrustMark\s[\s\S]*?\bat-delivery\s[^>]*\binline\s*\//)
  assert.doesNotMatch(members, /acknowledgePeer/)
  // Who passed it on is looked up in the group's own rows on that row, by the one rule the card goes by too: a person's row only, since an Agent's row carries its owner's peer id too. The rule is written once, next to the card's.
  assert.match(members, /import \{ forwarderLabel \} from '\.\/online-group-trust'/)
  assert.match(members, /:relayed-by="forwarderLabel\(item\.forwardedBy, onlineGroup\?\.members\)"/)
  assert.doesNotMatch(members, /member\.kind === 'human' && member\.peerId === /)
  // On a card the marker and its code are one row under the address, with the one press at the end of it.
  assert.match(dialog, /class="online-peer-trust">\s*<OnlineGroupTrustMark :freshness="peer\.freshness" :safety-code="peer\.safetyCode" \/>\s*<UiButton variant="ghost" size="sm" v-if="peer\.freshness" class="online-link" type="button" :disabled="busy" @click="acknowledgePeer\(peer\)"/)
  // In the inbox the mark is there to decide by.
  const inbox = dialog.slice(dialog.indexOf('class="online-inbox"'), dialog.indexOf('</Teleport>'))
  assert.match(inbox, /:freshness="item\.fromFreshness"\s+:safety-code="item\.fromSafetyCode"\s+at-delivery/)
  assert.doesNotMatch(inbox, /acknowledgePeer/)
  // Only a request to join can have been passed on, so only its card speaks of it: with no marker and no code too. An invitation's card passes nothing of the kind.
  const invitations = inbox.slice(inbox.indexOf('v-for="item in pendingInvitations"'), inbox.indexOf('v-for="item in pendingJoinRequests"'))
  assert.doesNotMatch(invitations, /forwardedBy|relayed-by/)
  const requests = inbox.slice(inbox.indexOf('v-for="item in pendingJoinRequests"'), inbox.indexOf('v-for="item in outgoingJoinRequests"'))
  assert.match(requests, /v-if="item\.fromFreshness \|\| item\.fromSafetyCode \|\| item\.forwardedBy"\s+:freshness="item\.fromFreshness"\s+:safety-code="item\.fromSafetyCode"\s+:relayed-by="forwarderName\(item\)"\s+at-delivery/)
})

test('offline peers never lock the composer, late completions preserve later drafts, and receipts belong to their messages', async t => {
  const fixture=rendererFixture(t)
  const base=dialogState();const group=rosterGroup();base.groups=[group]
  const calls=[];const reads=[]
  fixture.document.hasFocus=()=>true
  fixture.window.electronAPI={
    getOnlineGroupState:async()=>structuredClone(base), discoverLocalAgents:async()=>[],setOnlineGroupViewed:async()=>{},onOnlineGroupsChanged:()=>()=>{},
    markOnlineGroupMessagesRead:async(g,ids)=>{reads.push([g,ids]);return {ok:true}},
    sendOnlineGroupMessage:(groupId,text,files,options)=>new Promise((resolve,reject)=>calls.push({groupId,text,files,options,resolve,reject}))
  }
  const inputText=ref('first'),pendingImages=ref([]),pendingFiles=ref([]),timeline=ref([]),uploadFeedback=ref('')
  const selected=ref('online_design'),conversation=ref('online:online_design'),visible=ref(true)
  let chat
  fixture.mount({setup(){chat=createOnlineGroupChatState({t:key=>key,messages:timeline,inputText,pendingImages,pendingFiles,uploadFeedback,
    selectedGroupId:selected,currentConversationId:conversation,currentGroupDefinition:computed(()=>onlineConversation(group)),
    availableAgents:ref([]),availableAgentGroups:ref([]),panelVisible:visible});return()=>null}})
  await flush();await flush()
  assert.equal(await chat.sendOnlineGroupMessage(),true)
  await flush()
  assert.equal(inputText.value,'');assert.equal(chat.sending.value,false);assert.equal(calls.length,1)
  assert.equal(timeline.value.length,1);assert.equal(timeline.value[0].online.receipts.length,2)
  inputText.value='second';pendingImages.value=[{mimeType:'image/png',base64:'data:image/png;base64,aGVsbG8='}]
  await chat.sendOnlineGroupMessage();await flush()
  assert.equal(calls.length,2);assert.equal(calls[1].files[0].dataBase64,'aGVsbG8=')
  assert.equal(timeline.value.length,2)
  inputText.value='third draft';pendingFiles.value=[{id:'keep',name:'keep.txt',filePath:'',fileType:'text',fileSizeLabel:'1 B',promptContent:'keep'}]
  const id=calls[0].options.messageId
  const first=JSON.parse(JSON.stringify(timeline.value.find(message=>message.online.messageId===id)))
  group.messages.push({id,groupId:group.id,senderPeerId:base.identity.instanceId,senderName:'Mac A',senderRole:'',kind:'human',content:'first',attachments:[],createdAt:new Date().toISOString(),
    receipts:[{peerId:'worldbase-b',status:'read',updatedAt:''},{peerId:'worldbase-c',status:'failed',error:'offline',updatedAt:''}]})
  calls[0].resolve({group:structuredClone(group),deliveryErrors:['worldbase-c: offline'],messageId:id})
  calls[1].reject(new Error('network unavailable'));await flush();await flush()
  assert.equal(inputText.value,'third draft');assert.equal(pendingFiles.value[0].id,'keep');assert.equal(uploadFeedback.value,'')
  assert.equal(timeline.value.length,2);assert.equal(timeline.value.find(m=>m.online.messageId===id).online.receipts[0].status,'read')
  assert.equal(timeline.value.find(m=>m.online.messageId===id).blocks.find(block=>block.kind==='content').id,first.blocks.find(block=>block.kind==='content').id,'receipt updates preserve the mounted content block')
  assert.match(timeline.value.find(m=>m.online.messageId===calls[1].options.messageId).online.error,/network unavailable/)
  chat.replyToOnlineMessage(first);assert.equal(chat.onlineReply.value.messageId,id)
  inputText.value='reply body';pendingFiles.value=[]
  await chat.sendOnlineGroupMessage();await flush()
  const replyCall=calls[2]
  assert.equal(replyCall.options.replyTo,id)
  assert.equal(timeline.value.find(m=>m.online.messageId===replyCall.options.messageId).online.reply.text,'first')
  group.messages.push({id:replyCall.options.messageId,groupId:group.id,senderPeerId:base.identity.instanceId,senderName:'Mac A',senderRole:'',kind:'human',content:'reply body',attachments:[],createdAt:new Date().toISOString(),replyTo:id,receipts:[]})
  replyCall.resolve({group:structuredClone(group),deliveryErrors:[],messageId:replyCall.options.messageId})
  await flush();await flush();await chat.refreshActiveOnlineGroup()
  assert.equal(timeline.value.find(m=>m.online.messageId===replyCall.options.messageId).online.reply.messageId,id)
  assert.equal(timeline.value.find(m=>m.online.messageId===replyCall.options.messageId).online.reply.text,'first')
  visible.value=false;await chat.markOnlineMessagesRead(['x']);assert.equal(reads.length,0)
  visible.value=true;await chat.markOnlineMessagesRead(['x']);assert.equal(reads.length,1)
})

test('a legacy harness row replaces the optimistic bubble even before its slow send finishes', async t=>{
  const fixture=rendererFixture(t);const base=dialogState();const group=rosterGroup();base.groups=[group]
  let finish;const timeline=ref([]),input=ref('legacy send');let chat
  fixture.window.electronAPI={getOnlineGroupState:async()=>structuredClone(base),discoverLocalAgents:async()=>[],setOnlineGroupViewed:async()=>{},onOnlineGroupsChanged:()=>()=>{},
    sendOnlineGroupMessage:()=>new Promise(resolve=>{finish=resolve})}
  fixture.mount({setup(){chat=createOnlineGroupChatState({t:key=>key,messages:timeline,inputText:input,pendingImages:ref([]),pendingFiles:ref([]),uploadFeedback:ref(''),
    currentConversationId:ref('online:online_design'),selectedGroupId:ref('online_design'),currentGroupDefinition:computed(()=>onlineConversation(group)),availableAgents:ref([]),availableAgentGroups:ref([])});return()=>null}})
  await flush();await flush();await chat.sendOnlineGroupMessage();await flush()
  const localId=timeline.value[0].online.messageId
  group.messages.push({id:'legacy-server-id',groupId:group.id,senderPeerId:'worldbase-self',senderName:'Mac A',senderRole:'',kind:'human',content:'legacy send',attachments:[],createdAt:new Date().toISOString()})
  input.value='do not clear me';await chat.refreshActiveOnlineGroup()
  assert.equal(timeline.value.length,1);assert.notEqual(timeline.value[0].online.messageId,localId)
  assert.equal(timeline.value[0].online.messageId,'legacy-server-id')
  finish({group:structuredClone(group),deliveryErrors:['worldbase-c: offline']});await flush();await flush()
  assert.equal(timeline.value.length,1);assert.equal(input.value,'do not clear me')
  assert.equal(timeline.value[0].online.receipts.find(r=>r.peerId==='worldbase-b').status,'delivered')
  assert.equal(timeline.value[0].online.receipts.find(r=>r.peerId==='worldbase-c').status,'failed')
})

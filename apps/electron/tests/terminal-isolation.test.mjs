import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'

// Stub `../windows.js` imported by terminal-manager.ts so the real
// TerminalManager + node-pty run directly under plain Node without Electron.
const WINDOWS_STUB_URL = 'data:text/javascript,' + encodeURIComponent(
  'export const broadcasts = [];\n' +
  'export function broadcastToAppWindows (channel, payload) { broadcasts.push({ channel, payload }) }\n'
)

const TERMINAL_WINDOWS_HOOK_URL = 'data:text/javascript,' + encodeURIComponent(
  `export async function resolve (specifier, context, nextResolve) {\n` +
  `  if (specifier === '../windows.js' && context.parentURL?.includes('terminal-manager.ts')) {\n` +
  `    return { url: ${JSON.stringify(WINDOWS_STUB_URL)}, shortCircuit: true }\n` +
  `  }\n` +
  `  return nextResolve(specifier, context)\n` +
  `}\n`
)

register(TERMINAL_WINDOWS_HOOK_URL)

const { TerminalManager } = await import('../electron/main-process/terminal/terminal-manager.ts')
const { handleTerminalAutomationRequest } = await import('../electron/main-process/terminal/terminal-automation.ts')

async function waitForOutput (readFn, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    last = readFn()
    if (predicate(last)) return last
    await new Promise(resolve => { setTimeout(resolve, 60) })
  }
  return last
}

async function withIsolatedShell (fn) {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-term-isolation-'))
  const zdotdir = path.join(tmpRoot, 'zdot')
  const dirA = path.join(tmpRoot, 'conv-a-dir')
  const dirB = path.join(tmpRoot, 'conv-b-dir')
  await Promise.all([
    fs.mkdir(zdotdir, { recursive: true }),
    fs.mkdir(dirA, { recursive: true }),
    fs.mkdir(dirB, { recursive: true })
  ])

  const prevShell = process.env.SHELL
  const prevZdotdir = process.env.ZDOTDIR
  process.env.SHELL = '/bin/sh'
  process.env.ZDOTDIR = zdotdir

  const manager = new TerminalManager()
  try {
    await fn({ manager, dirA, dirB })
  } finally {
    manager.disposeAll()
    if (prevShell === undefined) delete process.env.SHELL
    else process.env.SHELL = prevShell
    if (prevZdotdir === undefined) delete process.env.ZDOTDIR
    else process.env.ZDOTDIR = prevZdotdir
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
}

test('concurrent two-conversation terminal automation stays strictly isolated across focus switches', async () => {
  await withIsolatedShell(async ({ manager, dirA, dirB }) => {
    const sessionA = manager.ensureSessionForConversation('conv-A', { cwd: dirA }).session
    const sessionB = manager.ensureSessionForConversation('conv-B', { cwd: dirB }).session

    // Simulate the user clicking back and forth between conversations in the UI;
    // conv-A's and conv-B's active mappings must remain independent.
    manager.setActive(sessionB.id, 'conv-B')
    manager.setActive(sessionA.id, 'conv-A')
    // Mismatched conversationId must never steal another conversation's PTY.
    manager.setActive(sessionA.id, 'conv-B')
    assert.equal(manager.getActiveSessionForConversation('conv-A')?.id, sessionA.id)
    assert.equal(manager.getActiveSessionForConversation('conv-B')?.id, sessionB.id)

    const [writeA, writeB] = await Promise.all([
      handleTerminalAutomationRequest(manager, {
        conversationId: 'conv-A',
        payload: { action: 'write', text: 'printf "ALPHA_MARK_%s\\n" "$(basename "$PWD")"', execute: true, waitMs: 600 }
      }),
      handleTerminalAutomationRequest(manager, {
        conversationId: 'conv-B',
        payload: { action: 'write', text: 'printf "BETA_MARK_%s\\n" "$(basename "$PWD")"', execute: true, waitMs: 600 }
      })
    ])

    assert.equal(writeA.sessionId, sessionA.id)
    assert.equal(writeB.sessionId, sessionB.id)

    const textA = await waitForOutput(
      () => manager.readTerminalForConversation('conv-A').text,
      text => text.includes('ALPHA_MARK_conv-a-dir')
    )
    const textB = await waitForOutput(
      () => manager.readTerminalForConversation('conv-B').text,
      text => text.includes('BETA_MARK_conv-b-dir')
    )

    assert.match(textA, /ALPHA_MARK_conv-a-dir/)
    assert.doesNotMatch(textA, /BETA_MARK_conv-b-dir/)
    assert.match(textB, /BETA_MARK_conv-b-dir/)
    assert.doesNotMatch(textB, /ALPHA_MARK_conv-a-dir/)

    const readA = await handleTerminalAutomationRequest(manager, {
      conversationId: 'conv-A',
      payload: { action: 'read', lines: 20 }
    })
    const readB = await handleTerminalAutomationRequest(manager, {
      conversationId: 'conv-B',
      payload: { action: 'read', lines: 20 }
    })
    assert.equal(readA.sessionId, sessionA.id)
    assert.equal(readB.sessionId, sessionB.id)
    assert.match(readA.text, /ALPHA_MARK_conv-a-dir/)
    assert.doesNotMatch(readA.text, /BETA_MARK_conv-b-dir/)
    assert.match(readB.text, /BETA_MARK_conv-b-dir/)
    assert.doesNotMatch(readB.text, /ALPHA_MARK_conv-a-dir/)
  })
})

test('terminal automation refuses missing conversationId and never falls back to another conversation PTY', async () => {
  await withIsolatedShell(async ({ manager, dirA }) => {
    const sessionA = manager.ensureSessionForConversation('conv-A', { cwd: dirA }).session
    manager.setActive(sessionA.id, 'conv-A')

    // Missing / blank conversationId must fail explicitly instead of hitting activeSessionId.
    await assert.rejects(
      handleTerminalAutomationRequest(manager, {
        conversationId: undefined,
        payload: { action: 'read' }
      }),
      /No conversation-scoped terminal is available/
    )
    await assert.rejects(
      handleTerminalAutomationRequest(manager, {
        conversationId: '   ',
        payload: { action: 'write', text: 'echo leaked' }
      }),
      /No conversation-scoped terminal is available/
    )

    // Conversation without its own terminal must fail instead of falling back to conv-A.
    await assert.rejects(
      handleTerminalAutomationRequest(manager, {
        conversationId: 'conv-without-terminal',
        payload: { action: 'read' }
      }),
      /No active terminal session for this conversation/
    )
    await assert.rejects(
      handleTerminalAutomationRequest(manager, {
        conversationId: 'conv-without-terminal',
        payload: { action: 'write', text: 'echo should-not-leak' }
      }),
      /No active terminal session for this conversation/
    )
  })
})

test('background ensureSessionForConversation, attach scrollback replay, promotion, and killConversationSessions', async () => {
  await withIsolatedShell(async ({ manager, dirA, dirB }) => {
    const sessionOther = manager.ensureSessionForConversation('conv-keep', { cwd: dirB }).session

    const first = manager.ensureSessionForConversation('conv-bg', { cwd: dirA })
    assert.equal(first.created, true)
    assert.equal(first.session.conversationId, 'conv-bg')

    // Same cwd reuses the active PTY.
    const reused = manager.ensureSessionForConversation('conv-bg', { cwd: dirA })
    assert.equal(reused.created, false)
    assert.equal(reused.session.id, first.session.id)

    await handleTerminalAutomationRequest(manager, {
      conversationId: 'conv-bg',
      payload: { action: 'write', text: 'echo BG_REPLAY_TOKEN_123', execute: true, waitMs: 500 }
    })
    await waitForOutput(
      () => manager.readTerminalForConversation('conv-bg').text,
      text => text.includes('BG_REPLAY_TOKEN_123')
    )

    // Attaching from a later-mounted xterm tab returns the live session + raw scrollback.
    const attached = manager.attachSession(first.session.id)
    assert.ok(attached)
    assert.equal(attached.info.id, first.session.id)
    assert.equal(attached.info.conversationId, 'conv-bg')
    assert.match(attached.rawScrollback, /BG_REPLAY_TOKEN_123/)

    // A second cwd for the same conversation spawns a second PTY; killing it
    // promotes the remaining live PTY of THAT conversation only.
    const second = manager.ensureSessionForConversation('conv-bg', { cwd: dirB })
    assert.equal(second.created, true)
    assert.notEqual(second.session.id, first.session.id)
    assert.equal(manager.getActiveSessionForConversation('conv-bg')?.id, second.session.id)

    // Re-requesting dirA reuses the first session and reactivates it.
    const backToFirst = manager.ensureSessionForConversation('conv-bg', { cwd: dirA })
    assert.equal(backToFirst.created, false)
    assert.equal(backToFirst.session.id, first.session.id)

    // Killing the active first session promotes the still-live second session.
    manager.kill(first.session.id)
    assert.equal(manager.getActiveSessionForConversation('conv-bg')?.id, second.session.id)

    // Deleting conv-bg disposes all of conv-bg's sessions while keeping conv-keep intact.
    manager.killConversationSessions('conv-bg')
    assert.equal(manager.getActiveSessionForConversation('conv-bg'), null)
    assert.equal(manager.getSession(second.session.id), null)
    assert.equal(manager.getActiveSessionForConversation('conv-keep')?.id, sessionOther.id)
  })
})

test('manual shells remain private even when their UI conversation is active', async () => {
  await withIsolatedShell(async ({ manager, dirA }) => {
    const manual = manager.createSession({ cwd: dirA, conversationId: 'conv', automated: true })
    manager.setActive(manual.id, 'conv')
    assert.throws(() => manager.readTerminalForConversation('conv'), /No active terminal/)
    await assert.rejects(manager.writeTerminalForConversation('conv', { text: 'echo failed' }), /No active terminal/)
    assert.throws(() => manager.ensureSessionForConversation('conv', { cwd: '.' }), /absolute paths/)
    const ai = manager.ensureSessionForConversation('conv', { cwd: dirA }).session
    assert.notEqual(manual.id, ai.id)
    manager.setActive(manual.id, 'conv')
    assert.equal(manager.getActiveSessionForConversation('conv').id, ai.id)
    manager.kill(ai.id)
    assert.equal(manager.getActiveSessionForConversation('conv'), null)
    assert.ok(manager.getSession(manual.id))
  })
})

test('a full access terminal is bound to exactly one host run and closes on downgrade', async () => {
  await withIsolatedShell(async ({ manager, dirA }) => {
    const controller = new AbortController()
    const { signal } = controller
    const terminal = manager.ensureSessionForConversation('chat', { cwd: dirA }, signal)
    assert.equal(manager.ensureSessionForConversation('chat', { cwd: dirA }, signal).created, false)
    assert.throws(() => manager.bindAutomation('chat', dirA), /access mode/)
    assert.throws(() => manager.bindAutomation('chat', dirA, undefined, new AbortController().signal), /access mode/)
    manager.bindAutomation('chat', dirA, undefined, signal)
    const result = await manager.writeTerminalForConversation('chat', { text: 'pwd', execute: true, waitMs: 300 })
    assert.ok(result.output.text.includes(dirA))
    controller.abort()
    assert.equal(manager.getSession(terminal.session.id), null)
    assert.throws(() => manager.ensureSessionForConversation('chat', { cwd: dirA }, signal), /aborted/)
  })
})

test('workspace-free terminals use private scratch space and stop revokes only the bound shell', async () => {
  await withIsolatedShell(async ({ manager, dirA }) => {
    const one = manager.ensureSessionForConversation('one').session
    const two = manager.ensureSessionForConversation('two').session
    assert.notEqual(one.cwd, two.cwd)
    assert.notEqual(one.cwd, os.homedir())
    assert.equal(manager.ensureSessionForConversation('one').session.id, one.id)
    assert.throws(() => manager.bindAutomation('one', dirA), /current workspace/)
    const controller = new AbortController()
    manager.bindAutomation('one', undefined, controller.signal)
    controller.abort()
    assert.equal(manager.getActiveSessionForConversation('one'), null)
    assert.equal(manager.getActiveSessionForConversation('two').id, two.id)
  })
})

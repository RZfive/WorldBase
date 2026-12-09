import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import {
  assertFolderWorkspaceRoot,
  expandFolderWorkspacePath
} from '../src/main/folder-workspace/folder-workspace-fs.ts'
import { toolOpenWorkspaceTab } from '../src/main/ai-host/agent/tools/tool-open-workspace-tab.ts'
import { ElectronToolRegistry } from '../src/main/ai-harness/electron-tool-registry.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'

function createFakeMainWindow () {
  const sent = []
  return {
    sent,
    window: {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => {},
      focus: () => {},
      webContents: {
        send: (channel, payload) => {
          sent.push({ channel, payload })
        }
      }
    }
  }
}

test('expandFolderWorkspacePath and assertFolderWorkspaceRoot expand tilde and reject invalid paths', async () => {
  assert.equal(expandFolderWorkspacePath('~'), os.homedir())
  assert.equal(expandFolderWorkspacePath('~/projects/demo'), path.join(os.homedir(), 'projects/demo'))
  assert.equal(expandFolderWorkspacePath('/tmp/abs'), '/tmp/abs')

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-folder-root-'))
  const filePath = path.join(tmpDir, 'not-a-dir.txt')
  await fs.writeFile(filePath, 'hello', 'utf8')
  try {
    const resolved = await assertFolderWorkspaceRoot(tmpDir)
    assert.equal(resolved, path.resolve(tmpDir))

    const resolvedHome = await assertFolderWorkspaceRoot('~')
    assert.equal(resolvedHome, path.resolve(os.homedir()))

    await assert.rejects(assertFolderWorkspaceRoot(''), /empty/)
    await assert.rejects(assertFolderWorkspaceRoot(path.join(tmpDir, 'does-not-exist')))
    await assert.rejects(assertFolderWorkspaceRoot(filePath), /not a folder/)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('open_workspace_tab(folder) rejects invalid root_path before opening or updating run state', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-open-folder-bad-'))
  const filePath = path.join(tmpDir, 'plain.txt')
  await fs.writeFile(filePath, 'x', 'utf8')
  try {
    const fake = createFakeMainWindow()
    const propagated = []
    const tool = toolOpenWorkspaceTab({
      getMainWindow: () => fake.window,
      conversationId: 'conv-folder-bad',
      setRunWorkspaceRoot: async (root) => {
        propagated.push(root)
        return true
      }
    })

    await assert.rejects(
      tool.handler({ kind: 'folder', root_path: path.join(tmpDir, 'missing-dir') }),
      /invalid folder root_path/
    )
    await assert.rejects(
      tool.handler({ kind: 'folder', root_path: filePath }),
      /invalid folder root_path/
    )
    assert.equal(fake.sent.length, 0)
    assert.equal(propagated.length, 0)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('open_workspace_tab(folder) propagates valid root_path and updates run state via ElectronToolRegistry', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-open-folder-ok-'))
  try {
    const fake = createFakeMainWindow()
    const rpcUpdates = []
    const ensuredTerminals = []

    const registry = new ElectronToolRegistry({
      services: {
        projectFS: { async readFile () { return '' }, async writeFile () {}, async listProjects () { return [] } },
        runtimeManager: { getStatus () { return { status: 'stopped' } } },
        builderService: {},
        apiClient: {},
        dataAccess: {},
        asyncTaskManager: { startTask () { return { task_id: 't1' } }, getTask () { return null } },
        getMainWindow: () => fake.window,
        updateRunWorkspaceRoot: async (target, rootPath) => {
          rpcUpdates.push({ target, rootPath })
          return true
        },
        ensureTerminalSession: (conversationId, cwd) => {
          ensuredTerminals.push({ conversationId, cwd })
          return { id: 'term-session-1', cwd: cwd || os.homedir() }
        }
      },
      getNativeToolDefinitions: () => []
    })

    const registrations = registry.createRegistrations({
      sessionId: 'sess-mid-run',
      conversationId: 'conv-mid-run',
      workspaceRoot: null
    })
    const openTab = registrations.find(r => r.definition.name === 'open_workspace_tab')
    assert.ok(openTab)

    const folderResult = await openTab.handler({ kind: 'folder', root_path: tmpDir })
    const resolved = path.resolve(tmpDir)
    assert.equal(folderResult.success, true)
    assert.equal(folderResult.workspaceRootActive, true)
    assert.equal(folderResult.requested.rootPath, resolved)
    assert.deepEqual(rpcUpdates, [{
      target: { sessionId: 'sess-mid-run', conversationId: 'conv-mid-run' },
      rootPath: resolved
    }])
    assert.equal(fake.sent[0].channel, 'workspace:openTab')
    assert.equal(fake.sent[0].payload.kind, 'folder')
    assert.equal(fake.sent[0].payload.payload.rootPath, resolved)
    assert.equal(fake.sent[0].payload.conversationId, 'conv-mid-run')

    // Opening a terminal tab in the same run inherits the updated workspaceRoot as cwd
    // and pre-creates a conversation-scoped PTY with sessionId passed to the renderer.
    const termResult = await openTab.handler({ kind: 'terminal' })
    assert.equal(termResult.success, true)
    assert.equal(termResult.sessionId, 'term-session-1')
    assert.equal(termResult.cwd, resolved)
    assert.deepEqual(ensuredTerminals, [{ conversationId: 'conv-mid-run', cwd: resolved }])
    assert.equal(fake.sent[1].payload.kind, 'terminal')
    assert.equal(fake.sent[1].payload.payload.sessionId, 'term-session-1')
    assert.equal(fake.sent[1].payload.payload.conversationId, 'conv-mid-run')
    assert.equal(fake.sent[1].payload.payload.cwd, resolved)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('RustHarnessClient.setRunWorkspaceRoot sends chat.setWorkspaceRoot with mapped streamId and conversationId', async () => {
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-set-workspace-root-test'),
    onEvent: () => {}
  })
  const calls = []
  client.callRunning = async (method, params) => {
    calls.push({ method, params })
    return { ok: true, updated: 1, workspaceRoot: params.workspaceRoot }
  }
  client.sessionToStream.set('sess-1', 'stream-1')
  client.sessionToConversation.set('sess-1', 'conv-1')

  const updated = await client.setRunWorkspaceRoot({ sessionId: 'sess-1' }, '/tmp/my-repo')
  assert.equal(updated, true)
  assert.deepEqual(calls, [{
    method: 'chat.setWorkspaceRoot',
    params: {
      streamId: 'stream-1',
      conversationId: 'conv-1',
      workspaceRoot: '/tmp/my-repo'
    }
  }])

  // Missing both streamId and conversationId is a clean false without sending an RPC.
  const skipped = await client.setRunWorkspaceRoot({ sessionId: 'unknown-session' }, '/tmp/my-repo')
  assert.equal(skipped, false)
  assert.equal(calls.length, 1)

  // If the harness reports 0 updated runs, returns false.
  client.callRunning = async () => ({ ok: true, updated: 0 })
  const zero = await client.setRunWorkspaceRoot({ conversationId: 'conv-idle' }, '/tmp/my-repo')
  assert.equal(zero, false)
})

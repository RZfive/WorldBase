import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { registerProjectOpenIpc } from '../electron/main-process/project-open.ts'

function fixture (platform = 'darwin', files = []) {
  const handlers = {}
  const calls = []
  const icons = []
  const rendererUrl = 'file:///WorldBase/dist/index.html'
  const sender = { mainFrame: { url: rendererUrl } }
  const event = { sender, senderFrame: sender.mainFrame }
  const host = {
    rendererUrl,
    getMainWindow: () => ({ webContents: sender, isDestroyed: () => false }),
    openPath: async folder => { calls.push(['file-manager', folder]); return '' },
    getFileIcon: async file => {
      icons.push(file)
      if (file.endsWith('Terminal.app')) throw new Error('No icon')
      return { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,abc' }
    }
  }
  registerProjectOpenIpc({ handle: (name, fn) => { handlers[name] = fn } }, host, {
    platform, home: '/Users/example', env: { LOCALAPPDATA: 'C:\\Local' },
    installed: async file => files.includes(file),
    launch: async (...args) => { calls.push(args) }
  })
  return {
    calls, icons, host, event,
    list: (source = event) => handlers['projects:listOpenTargets'](source),
    open: (folder, target, source = event) => handlers['projects:openDirectory'](source, folder, target)
  }
}

const code = '/Applications/Visual Studio Code.app'
const terminal = '/System/Applications/Utilities/Terminal.app'

test('only installed applications are listed, in menu order with cached native icons and a fallback', async () => {
  const { list, icons } = fixture('darwin', [
    terminal, '/Users/example/Applications/Cursor.app', '/Applications/IntelliJ IDEA CE.app', code
  ])
  const icon = 'data:image/png;base64,abc'
  assert.deepEqual(await list(), [{ id: 'file-manager', icon }, { id: 'vscode', icon }, { id: 'cursor', icon }, { id: 'idea', icon }, { id: 'terminal' }])
  await list()
  assert.equal(icons.filter(file => file === code).length, 1)
  assert.deepEqual(await fixture().list(), [{ id: 'file-manager', icon }])
})

test('Finder receives a directory and macOS applications receive one literal path argument', async t => {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), '项目 ; & (demo) ')))
  t.after(() => fs.rmdir(folder))
  const { calls, open, host } = fixture('darwin', [code, terminal])
  await open(folder, 'file-manager')
  await open(folder, 'vscode')
  await open(folder, 'terminal')
  assert.deepEqual(calls, [
    ['file-manager', folder],
    ['/usr/bin/open', ['-a', code, folder]],
    ['/usr/bin/open', ['-a', terminal, folder]]
  ])
  host.openPath = async () => 'Open failed'
  await assert.rejects(open(folder, 'file-manager'), /Open failed/)
})

test('invalid targets, files, app bundles and untrusted frames cannot trigger a launch', async t => {
  const folder = await fs.realpath(os.tmpdir())
  const bundle = path.join(await fs.mkdtemp(path.join(folder, 'open-project-')), 'Example.app')
  await fs.mkdir(bundle)
  t.after(async () => { await fs.rmdir(bundle); await fs.rmdir(path.dirname(bundle)) })
  const { calls, list, open, event } = fixture('darwin', [code])
  for (const invalid of ['__proto__', '/bin/sh', 'cursor', null]) await assert.rejects(open(folder, invalid))
  for (const invalid of [null, '.', 'file:///tmp', '//server/project', fileURLToPath(import.meta.url), bundle]) {
    await assert.rejects(open(invalid, 'file-manager'))
  }
  for (const source of [{ ...event, sender: {} }, { ...event, senderFrame: { ...event.senderFrame } }]) {
    await assert.rejects(list(source))
    await assert.rejects(open(folder, 'vscode', source))
  }
  event.senderFrame.url = 'https://example.org'
  await assert.rejects(open(folder, 'file-manager'))
  assert.deepEqual(calls, [])
})

test('Windows and Linux terminals inherit the project directory without running a command string', async () => {
  const folder = await fs.realpath(os.tmpdir())
  const wt = 'C:\\Local\\Microsoft\\WindowsApps\\wt.exe'
  const windows = fixture('win32', [wt])
  await windows.open(folder, 'terminal')
  assert.deepEqual(windows.calls, [[wt, ['-d', '.'], folder]])
  const linux = fixture('linux', ['/usr/bin/gnome-terminal', '/usr/local/bin/zed'])
  await linux.open(folder, 'terminal')
  await linux.open(folder, 'zed')
  assert.deepEqual(linux.calls, [['/usr/bin/gnome-terminal', [], folder], ['/usr/local/bin/zed', [folder]]])
})

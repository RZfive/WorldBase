import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { cliResources, registerCliInstallIpc } from '../electron/main-process/cli-install.ts'

const posixTest = process.platform === 'win32' ? test.skip : test

async function fixture (t, platform = process.platform === 'win32' ? 'win32' : 'darwin') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase cli 安装 '))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const resources = path.join(root, 'resources')
  const executable = platform === 'win32' ? 'worldbase.exe' : 'worldbase'
  const source = path.join(resources, 'harness', executable)
  const bin = path.join(home, '.worldbase/bin')
  const target = path.join(bin, executable)
  const receipt = path.join(home, '.worldbase/cli-install.json')
  const rc = path.join(home, '.zshrc')
  await fs.mkdir(home)
  await fs.mkdir(path.dirname(source), { recursive: true })
  await fs.writeFile(source, 'version one')
  const registry = {
    value: '%USERPROFILE%\\my apps;;%USERPROFILE%\\bin;',
    writes: 0,
    reads: 0,
    async read () { this.reads++; return this.value },
    async write (before, after) {
      assert.equal(before, this.value)
      this.value = after
      this.writes++
    }
  }
  const env = { PATH: '', USERPROFILE: home, WORLDBASE_HOT_RESOURCES: root, WORLDBASE_RUST_HARNESS: root }
  const rendererUrl = 'file:///WorldBase/dist/index.html'
  const sender = { mainFrame: { url: rendererUrl } }
  const event = { sender, senderFrame: sender.mainFrame }
  function start (resourcePath = resources) {
    const handlers = {}
    registerCliInstallIpc({ handle: (name, fn) => { handlers[name] = fn } }, {
      resources: resourcePath, rendererUrl,
      getMainWindow: () => ({ webContents: sender, isDestroyed: () => false })
    }, { platform, home, env, windowsPath: registry })
    return {
      status: (from = event) => handlers['settings:getCliInstallStatus'](from),
      change: (enabled, from = event) => handlers['settings:setCliInstalled'](from, enabled)
    }
  }
  return { home, env, bin, target, source, receipt, rc, registry, event, start, ...start() }
}

test('a fresh desktop does not install anything, missing resources are explicit', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.status(), { installed: false, managed: false, available: true, pathReady: false, path: f.target })
  await fs.unlink(f.source)
  assert.equal((await f.change(true)).available, false)
  assert.deepEqual(await fs.readdir(f.home), [])
})

test('the packaged binary runs in a fresh shell, and uninstall leaves terminal data intact', {
  skip: !process.env.WORLDBASE_CLI || process.platform === 'win32'
}, async t => {
  const f = await fixture(t, process.platform)
  const binary = path.resolve(process.env.WORLDBASE_CLI)
  await fs.copyFile(binary, f.source)
  f.env.SHELL = '/bin/sh'
  const status = await f.change(true)
  assert.equal(status.managed, true)
  const run = promisify(execFile)
  const env = { HOME: f.home, PATH: '/usr/bin:/bin', WORLDBASE_HOME: path.join(f.home, 'data'), NO_COLOR: '1' }
  const options = { env, cwd: f.home, timeout: 20000 }
  const { stdout } = await run('/bin/sh', ['-c', '. "$HOME/.profile"; command -v worldbase && worldbase --version'], options)
  assert.equal(stdout.split('\n')[0], f.target)
  assert.equal(stdout.split('\n')[1], (await run(binary, ['--version'], options)).stdout.trim())
  await run(f.target, ['exec', '--provider', 'mock', 'hello'], options)
  assert.equal((await f.change(false)).installed, false)
  assert.equal(JSON.parse((await run(binary, ['sessions', '--json'], options)).stdout).length, 1)
})

posixTest('concurrent installs are idempotent, shell PATH appends once, uninstall preserves later edits', async t => {
  const f = await fixture(t)
  const initial = '# existing contents\r\nexport EXAMPLE="abc"'
  await fs.writeFile(f.rc, initial)
  for (const s of await Promise.all([f.change(true), f.change(true), f.status()])) {
    assert.deepEqual(s, { installed: true, managed: true, pathReady: true, available: true, path: f.target })
  }
  assert.equal(await fs.readFile(f.target, 'utf8'), 'version one')
  assert.equal((await fs.stat(f.target)).mode & 0o777, 0o755)
  assert.equal((await fs.readFile(f.rc, 'utf8')).split('# >>> WorldBase CLI ').length, 2)
  const { stdout } = await promisify(execFile)('/bin/sh', ['-c', '. "$HOME/.zshrc"; . "$HOME/.zshrc"; printf %s "$PATH"'], {
    env: { HOME: f.home, PATH: '/one:/two' }
  })
  assert.equal(stdout, '/one:/two:' + f.bin)
  const later = '# user added this later\n'
  await fs.appendFile(f.rc, later)
  await fs.writeFile(path.join(f.bin, 'other-tool'), 'keep')
  assert.equal((await f.change(false)).installed, false)
  assert.equal(await fs.readFile(f.rc, 'utf8'), initial + later)
  assert.equal(await fs.readFile(path.join(f.bin, 'other-tool'), 'utf8'), 'keep')
  await assert.rejects(fs.stat(f.receipt), { code: 'ENOENT' })
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' })
})

posixTest('sync updates an owned copy after the resource location changes and survives missing resources', async t => {
  const f = await fixture(t)
  await f.change(true)
  const old = await fs.readFile(f.rc, 'utf8')
  await fs.unlink(f.source)
  assert.equal((await f.start().status()).managed, true)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'version one')
  const mounted = path.join(f.home, 'new mount')
  await fs.mkdir(path.join(mounted, 'harness'), { recursive: true })
  await fs.writeFile(path.join(mounted, 'harness/worldbase'), 'new version')
  const restarted = f.start(mounted)
  assert.equal((await restarted.status()).managed, true)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'new version')
  assert.equal(await fs.readFile(f.rc, 'utf8'), old)
  await restarted.change(false)
  await assert.rejects(fs.stat(f.rc), { code: 'ENOENT' })
})

posixTest('manual commands on PATH and dangling links are never replaced or uninstalled', async t => {
  const f = await fixture(t)
  const other = path.join(f.home, 'worldbase')
  await fs.writeFile(other, 'manual', { mode: 0o755 })
  f.env.PATH = f.home
  assert.equal((await f.change(true)).conflict, other)
  assert.equal((await f.change(false)).managed, false)
  assert.equal(await fs.readFile(other, 'utf8'), 'manual')
  await fs.mkdir(f.bin, { recursive: true })
  await fs.symlink('missing', f.target)
  assert.equal((await f.change(true)).conflict, f.target)
  await f.change(false)
  assert.equal(await fs.readlink(f.target), 'missing')
  await assert.rejects(fs.stat(f.rc), { code: 'ENOENT' })
})

test('a replaced or edited executable loses ownership, including when content matches', async t => {
  for (const edit of [true, false]) {
    const f = await fixture(t)
    await f.change(true)
    if (edit) await fs.writeFile(f.target, 'manual edit')
    else {
      await fs.copyFile(f.source, f.target + '.other')
      await fs.rename(f.target + '.other', f.target)
    }
    await fs.writeFile(f.source, 'update')
    const restarted = f.start()
    for (const state of [await restarted.status(), await restarted.change(true), await restarted.change(false)]) {
      assert.equal(state.managed, false)
      assert.equal(state.conflict, f.target)
    }
    assert.equal(await fs.readFile(f.target, 'utf8'), edit ? 'manual edit' : 'version one')
  }
})

posixTest('a pre-existing PATH is untouched and a later shadowing command does not block removal', async t => {
  const f = await fixture(t)
  f.env.PATH = f.bin + '/'
  assert.equal((await f.change(true)).pathReady, true)
  await assert.rejects(fs.stat(f.rc), { code: 'ENOENT' })
  const other = path.join(f.home, 'worldbase')
  await fs.writeFile(other, 'other', { mode: 0o755 })
  f.env.PATH = f.home + ':' + f.bin
  const s = await f.status()
  assert.equal(s.managed, true)
  assert.equal(s.conflict, other)
  assert.equal(s.pathReady, false)
  await f.change(false)
  assert.equal(await fs.readFile(other, 'utf8'), 'other')
})

posixTest('bash login and interactive files and fish config are scoped to the selected shell', async t => {
  const f = await fixture(t, 'linux')
  const login = path.join(f.home, '.bash_profile')
  const rc = path.join(f.home, '.bashrc')
  await fs.writeFile(login, '')
  assert.equal((await f.change(true)).pathReady, true)
  for (const file of [login, rc]) assert.match(await fs.readFile(file, 'utf8'), /WorldBase CLI/)
  await assert.rejects(fs.stat(path.join(f.home, '.profile')), { code: 'ENOENT' })
  await f.change(false)
  assert.equal(await fs.readFile(login, 'utf8'), '')
  await assert.rejects(fs.stat(rc), { code: 'ENOENT' })
  f.env.SHELL = '/usr/bin/fish'
  const fish = path.join(f.home, '.config/fish/config.fish')
  assert.equal((await f.change(true)).pathReady, true)
  const edited = (await fs.readFile(fish, 'utf8')).replace('set -gx PATH', 'set -x PATH')
  await fs.writeFile(fish, edited)
  assert.equal((await f.status()).pathReady, false)
  await f.change(false)
  assert.equal(await fs.readFile(fish, 'utf8'), edited)
})

posixTest('symlinked profiles remain untouched and symlinked install directories are rejected', async t => {
  const f = await fixture(t)
  const outside = path.join(f.home, 'existing')
  await fs.writeFile(outside, 'unrelated')
  await fs.symlink(outside, f.rc)
  const s = await f.change(true)
  assert.equal(s.managed, true)
  assert.equal(s.pathReady, false)
  assert.match(s.error, /PATH/)
  await f.change(false)
  assert.equal(await fs.readFile(outside, 'utf8'), 'unrelated')
  await fs.rmdir(f.bin)
  await fs.symlink(f.home, f.bin)
  assert.ok((await f.change(true)).error)
  await assert.rejects(fs.stat(path.join(f.home, 'worldbase')), { code: 'ENOENT' })
})

test('Windows updates only the user PATH and preserves intervening changes and pre-existing registrations', async t => {
  const f = await fixture(t, 'win32')
  const initial = f.registry.value
  assert.equal((await f.change(true)).pathReady, true)
  assert.equal(f.registry.value, initial + ';' + f.bin)
  await f.change(true)
  assert.equal(f.registry.writes, 1)
  f.registry.value += ';NEW'
  await f.change(false)
  assert.equal(f.registry.value, initial + ';NEW')
  f.registry.value = '"%USERPROFILE%\\.WorldBase\\BIN\\"'
  assert.equal((await f.change(true)).pathReady, true)
  await f.change(false)
  assert.equal(f.registry.writes, 2)
})

test('Windows detects a manual .cmd from the user PATH before attempting an install', async t => {
  const f = await fixture(t, 'win32')
  const other = path.join(f.home, 'worldbase.cmd')
  await fs.writeFile(other, 'manual')
  f.registry.value = '%USERPROFILE%'
  assert.equal((await f.change(true)).conflict, other)
  assert.equal(f.registry.writes, 0)
})

test('foreign frames, other windows, changed URLs and non-booleans cannot invoke the installer', async t => {
  const f = await fixture(t)
  await assert.rejects(f.status({ ...f.event, senderFrame: { ...f.event.senderFrame } }), /main window/)
  await assert.rejects(f.change(true, { ...f.event, sender: { ...f.event.sender } }), /main window/)
  await assert.rejects(f.change(f.home), /boolean/)
  f.event.senderFrame.url = 'https://example.org'
  await assert.rejects(f.change(true), /main window/)
  assert.deepEqual(await fs.readdir(f.home), [])
})

test('only an actually running hot payload can replace the packaged resource root', () => {
  const hot = path.resolve('hot')
  const root = path.join(hot, 'v2')
  const packaged = path.resolve('resources')
  assert.equal(cliResources(path.join(root, 'app.asar/dist-electron/electron'), packaged, hot), root)
  assert.equal(cliResources(path.join(root, 'other/dist-electron/electron'), packaged, hot), packaged)
  assert.equal(cliResources(path.join(packaged, 'app.asar/dist-electron/electron'), packaged, hot), packaged)
})

test('a failed Windows PATH write leaves the CLI usable by absolute path and removable', async t => {
  const f = await fixture(t, 'win32')
  const before = f.registry.value
  f.registry.write = async () => { throw new Error('Access denied') }
  const state = await f.change(true)
  assert.equal(state.managed, true)
  assert.equal(state.pathReady, false)
  assert.match(state.error, /PATH/)
  assert.equal(await fs.readFile(state.path, 'utf8'), 'version one')
  assert.equal((await f.change(false)).installed, false)
  assert.equal(f.registry.value, before)
})

posixTest('an overridden or symlinked source and a malformed receipt never authorize a write', async t => {
  const f = await fixture(t)
  const other = path.join(f.home, 'other')
  await fs.writeFile(other, 'untrusted')
  await fs.unlink(f.source)
  await fs.symlink(other, f.source)
  f.env.WORLDBASE_RUST_HARNESS = other
  assert.equal((await f.change(true)).available, false)
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' })
  await fs.mkdir(f.bin, { recursive: true })
  await fs.writeFile(f.target, 'manual')
  await fs.writeFile(f.receipt, '{}')
  assert.ok((await f.start().change(false)).error)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'manual')
})

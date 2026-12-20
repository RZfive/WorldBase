import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflow = parse(await readFile(new URL('../../../.github/workflows/reusable-build.yml', import.meta.url), 'utf8'))
const steps = workflow.jobs['build-mac-arm'].steps
const select = steps.find(step => step.id === 'mac')

test('only complete macOS credentials select signing, and both modes produce the same DMG name',
  { skip: process.platform === 'win32' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'worldbase-mac-mode-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const names = ['MAC_CSC_LINK', 'MAC_CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']
    for (const name of names) {
      assert.equal(workflow.on.workflow_call.secrets[name].required, false)
      assert.equal(select.env[name], '${{ secrets.' + name + ' }}')
    }
    const full = (1 << names.length) - 1
    for (let mask = 0; mask <= full; mask++) {
      const env = {
        GITHUB_REF_NAME: 'v1.2.3', GITHUB_OUTPUT: join(dir, String(mask)), GITHUB_STEP_SUMMARY: join(dir, 'summary')
      }
      names.forEach((name, i) => { env[name] = mask & (1 << i) ? 'fake-credential' : '' })
      const output = execFileSync('bash', ['-e', '-c', select.run], { cwd: dir, env, encoding: 'utf8' })
      assert.doesNotMatch(output, /fake-credential/)
      const mode = mask === full ? 'signed' : 'unsigned'
      assert.equal(await readFile(env.GITHUB_OUTPUT, 'utf8'), `mode=${mode}\ndmg=WorldBase-1.2.3-arm64.dmg\n`)
    }
  })

test('unsigned builds skip certificate import and notarization, and still upload the verified image', () => {
  const plain = steps.find(step => step.run?.includes('electron:build:mac:arm64 '))
  assert.equal(plain.if, "steps.mac.outputs.mode == 'unsigned'")
  assert.equal(plain.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
  assert.ok(!plain.env.CSC_LINK)
  for (const command of ['electron:build:mac:arm64:signed', 'notarize-macos-dmg.sh']) {
    assert.equal(steps.find(step => step.run?.includes(command)).if, "steps.mac.outputs.mode == 'signed'")
  }
  const verify = steps.find(step => step.run?.includes('verify-macos-dmg.sh'))
  const upload = steps.find(step => step.with?.name === 'mac-arm-build')
  assert.equal(verify.if, undefined)
  assert.equal(verify.env.MODE, '${{ steps.mac.outputs.mode }}')
  assert.equal(upload.if, undefined)
  assert.ok(upload.with.path.includes('apps/electron/release/${{ steps.mac.outputs.dmg }}\n'))
})

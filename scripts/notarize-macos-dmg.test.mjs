import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./notarize-macos-dmg.sh', import.meta.url))

async function run(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'worldbase-notary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dmg = join(dir, 'WorldBase test.dmg')
  const log = join(dir, 'calls')
  await writeFile(dmg, 'fixture')
  await writeFile(log, '')
  await writeFile(join(dir, 'codesign'), `#!/bin/bash
case "$1" in
  --verify) echo verify >> "$LOG"; exit "$VERIFY_EXIT" ;;
  --display|-d*) echo 'Authority=Developer ID Application: Example (ABCDE12345)
TeamIdentifier=ABCDE12345' >&2 ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 })
  await writeFile(join(dir, 'xcrun'), `#!/bin/bash
echo "$1 $2" >> "$LOG"
case "$1 $2" in
  'notarytool submit')
    [[ "$3" == "$DMG" && " $* " == *" --apple-id $APPLE_ID "* &&
       " $* " == *" --password $APPLE_APP_SPECIFIC_PASSWORD "* && " $* " == *" --team-id $APPLE_TEAM_ID "* ]] || exit 97
    [[ " $* " == *" --wait "* && " $* " == *" --output-format json "* ]] || exit 98
    printf '{"id":"11111111-2222-3333-4444-555555555555","status":"%s"}\\n' "$STATUS" ;;
  'notarytool log'|'stapler staple') exit 0 ;;
  'stapler validate') exit "$VALIDATE_EXIT" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 })

  const { status, stdout, stderr, error } = spawnSync('bash', [script, dmg], {
    cwd: dir, encoding: 'utf8',
    env: {
      PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      LOG: log, DMG: dmg, STATUS: 'Accepted', VERIFY_EXIT: '0', VALIDATE_EXIT: '0',
      APPLE_ID: 'test@example.invalid', APPLE_APP_SPECIFIC_PASSWORD: 'fake-test-password',
      APPLE_TEAM_ID: 'ABCDE12345', ...overrides
    }
  })
  assert.ifError(error)
  assert.doesNotMatch(stdout + stderr, /fake-test-password/)
  return { status, stderr, calls: (await readFile(log, 'utf8')).split('\n').filter(Boolean) }
}

test('missing Apple credentials stop submission', async t => {
  for (const key of ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
    const { status, calls } = await run(t, { [key]: '' })
    assert.notEqual(status, 0, key)
    assert.ok(!calls.includes('notarytool submit'), key)
  }
})

test('a broken DMG signature or mismatched Apple team stops submission', async t => {
  for (const overrides of [{ VERIFY_EXIT: '1' }, { APPLE_TEAM_ID: 'OTHER12345' }]) {
    const { status, calls } = await run(t, overrides)
    assert.notEqual(status, 0)
    assert.deepEqual(calls, ['verify'])
  }
})

test('Invalid prevents stapling even when notarytool exits successfully', async t => {
  const { status, calls } = await run(t, { STATUS: 'Invalid' })
  assert.notEqual(status, 0)
  assert.ok(calls.includes('notarytool submit'))
  assert.ok(!calls.some(call => call.startsWith('stapler ')))
})

test('an accepted DMG is stapled and validated', async t => {
  const { status, stderr, calls } = await run(t)
  assert.equal(status, 0, stderr)
  assert.deepEqual(calls, ['verify', 'notarytool submit', 'stapler staple', 'stapler validate'])
})

test('failure to validate the stapled ticket fails the release', async t => {
  const { status, calls } = await run(t, { VALIDATE_EXIT: '1' })
  assert.notEqual(status, 0)
  assert.ok(calls.includes('stapler validate'))
})

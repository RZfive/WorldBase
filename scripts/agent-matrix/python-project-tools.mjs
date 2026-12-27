// Only used in isolated Python exercises with synthetic or public inputs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export function enablePython (args, env) {
  const index = args.indexOf('--allowed-tools')
  assert.ok(index > 0)
  assert.equal(args[0], '-p')
  const info = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', 'import sys; print(sys.base_prefix)'],
    { encoding: 'utf8', env: { LANG: 'en_US.UTF-8' }, timeout: 10000 })
  assert.equal(info.status, 0)
  const prefix = info.stdout.trim()
  assert.match(prefix, /^\/(?:Applications\/Xcode\.app\/Contents\/Developer|Library\/Developer\/CommandLineTools)\/Library\/Frameworks\/Python3\.framework\/Versions\/3\.\d+$/)
  args[index + 1] += ',coding_verify,coding_diagnose'
  args[1] += '\n(allow file-read* (subpath ' + JSON.stringify(prefix) + '))'
  env.PATH = join(prefix, 'bin') + ':' + env.PATH
  env.PYTHONNOUSERSITE = '1'
  env.PYTHONDONTWRITEBYTECODE = '1'
}

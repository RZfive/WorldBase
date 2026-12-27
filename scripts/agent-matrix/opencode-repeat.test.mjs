import assert from 'node:assert/strict'
import test from 'node:test'
import { config, check, standard } from './opencode-repeat.mjs'
import { remaining } from './run-opencode-repeat.mjs'
import { allClients } from './reliability.mjs'
import { auditHard } from './hard-report.mjs'
import { audit as depth } from './depth-report.mjs'

test('each continuation covers only the remaining tasks without joining conflicting packs', () => {
  const plan = config()
  for (const group of ['standard', 'challenge', 'depth']) {
    const ids = plan[group].ids
    for (const n of [0, 1, 7, ids.length - 1, ids.length]) {
      assert.deepEqual(remaining(group, n).flat(), ids.slice(n))
    }
    assert.throws(() => remaining(group, ids.length + 1))
  }
  assert.deepEqual(remaining('standard', 0).map(group => group.length), [16, 26, 24, 12, 8, 14])
})

test('ordinary scoring, conditions and complete task order match the original three protocols', () => {
  const only = rows => rows.filter(r => r.agent === 'opencode')
  const hundred = only(allClients('c30', 100).rows)
  const sample = standard.map(id => hundred.find(r => r.task === id))
  for (const [group, rows] of [['standard', sample], ['challenge', only(auditHard('c39'))], ['depth', only(depth('c39'))]]) {
    check(group, rows)
    check(group, rows.slice(0, 5), true)
    assert.throws(() => check(group, rows.slice(0, -1)))
    assert.throws(() => check(group, [...rows, rows[0]]))
    assert.throws(() => check(group, rows.slice(1), true))
    assert.throws(() => check(group, [{ ...rows[0], agent: 'pi' }, ...rows.slice(1)]))
  }
})

test('an interrupted supplementary OpenCode start remains unmetered and cannot be restarted or dropped', async () => {
  const { folder, digest, audit } = await import('./opencode-repeat.mjs')
  const { readFileSync } = await import('node:fs')
  const base = new URL('../../' + folder, import.meta.url)
  const bytes = readFileSync(new URL('interrupted-challenge-prefix.jsonl', base))
  assert.equal(digest(bytes), '3a05ceec4388d0174e32860c2ff9c67d380737ee194011defde732de92d5cefe')
  const prefix = bytes.toString().trim().split('\n').map(JSON.parse)
  check('challenge', prefix, true)
  assert.throws(() => check('challenge', prefix))
  const [first] = prefix[0].attempts
  assert.equal(first.failure, 'http_402')
  assert.deepEqual(first.steps.map(step => step.http), [200, 200, 200, 402])
  for (const key of ['input', 'output', 'cached']) assert.equal(first[key], null)
  assert.deepEqual(remaining('challenge', prefix.length).flat(), config().challenge.ids.slice(1))
  const { records } = JSON.parse(readFileSync(new URL('manifest.json', base)))
  if (Object.hasOwn(records, 'challenge')) {
    assert.deepEqual(audit('challenge').slice(0, prefix.length), prefix)
  }
})

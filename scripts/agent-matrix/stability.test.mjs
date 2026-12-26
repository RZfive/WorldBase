import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { audit as checkRepo } from './extended.mjs'
import { audit as repo, config, csv as repoCsv, outcomes, table as repoTable } from './repository-stability.mjs'
import { audit as hard, csv as hardCsv, table as hardTable } from './stability.mjs'

test('a retry within a run is separate from repeating the same task in a new run', () => {
  const original = checkRepo('c46', 'paired')
  const rounds = [original, structuredClone(original), structuredClone(original)]
  assert.equal(config('c46').afterRound, 1)
  const [wb, pi] = outcomes(rounds)
  assert.equal(wb.all.size, 15)
  assert.equal(pi.all.final, pi.perRound[0].final * 3)
  assert.equal(wb.all.first, wb.perRound[0].first * 3)
  assert.equal(wb.all.repairs, wb.perRound[0].repairs * 3)
  assert.throws(() => outcomes(rounds.slice(0, 2)))
  rounds[2].pop()
  assert.throws(() => outcomes(rounds))
})

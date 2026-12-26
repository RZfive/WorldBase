// Launched only as the -e script of a fresh Seatbelt-confined Node child.
// The VM separates the two modules. It is NOT the OS security boundary.
const { createContext, SourceTextModule } = require('node:vm')
const { readFileSync, writeSync } = require('node:fs')

// The six pinned suites use only synchronous tests, strict identity and
// deep comparisons of arrays, objects and primitives. xtest is enabled.
// No external matcher, module loader or host function enters the context.
const harness = `
const entries = []
const hooks = []
let assertions = 0
const beforeEach = fn => hooks.push(fn)
const describe = (name, fn) => {
  const length = hooks.length
  fn()
  hooks.length = length
}
const test = (name, fn) => entries.push([[...hooks], fn])
const xtest = test
const same = (a, b, depth = 0) => {
  if (Object.is(a, b)) return true
  if (depth > 32 || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b) || (Array.isArray(a) && a.length !== b.length)) return false
  const keys = Object.keys(b)
  return Object.keys(a).length === keys.length && keys.every(k => Object.hasOwn(a, k) && same(a[k], b[k], depth + 1))
}
const check = value => {
  if (!value) throw new Error()
  ++assertions
}
const expect = actual => ({
  toEqual: expected => check(same(actual, expected)),
  toBe: expected => check(Object.is(actual, expected)),
  not: { toBe: expected => check(!Object.is(actual, expected)) }
})
export function run(expected) {
  if (entries.length !== expected) return false
  for (const [setup, body] of entries) {
    const before = assertions
    for (const fn of setup) fn()
    body()
    if (assertions !== before + 1) return false
  }
  return assertions === expected
}
`

async function main () {
  const { submission, spec, name, count } = JSON.parse(readFileSync(0))
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  const tests = new SourceTextModule(harness + '\n' + spec, { context })
  writeSync(1, 'R')
  const candidate = new SourceTextModule(submission, { context })
  if (candidate.dependencySpecifiers.length) throw new Error()
  await tests.link((specifier, parent) => {
    if (parent !== tests || specifier !== './' + name) throw new Error()
    return candidate
  })
  await tests.evaluate({ timeout: 2000 })
  if (tests.namespace.run(count) !== true) throw new Error()
  writeSync(1, 'P')
}

main().catch(() => { process.exitCode = 1 })

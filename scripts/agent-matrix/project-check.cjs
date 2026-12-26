// Installed in each scratch project. Only the public examples are here.
// Node's VM is not a sandbox. The CLI also runs in an OS-level sandbox.
const { readFileSync } = require('node:fs')
const { createContext, SourceTextModule } = require('node:vm')
const { name, examples } = JSON.parse(readFileSync('package.json'))
const setup = `
const entries = []
const describe = (_, fn) => fn()
const test = (name, fn) => entries.push([name, fn])
const xtest = test
const n = v => JSON.stringify(v)?.slice(0, 120) ?? String(v)
const expect = actual => ({
  toBe(expected) {
    if (!Object.is(actual, expected)) throw new Error('Expected ' + n(expected) + ', received ' + n(actual))
  },
  toEqual(expected) {
    // These suites compare strings, numbers and arrays of numbers.
    if (Array.isArray(expected)) {
      if (!Array.isArray(actual)) throw new Error('Expected an array')
      expect(actual.length).toBe(expected.length)
      expected.forEach((value, i) => expect(actual[i]).toBe(value))
    } else this.toBe(expected)
  },
  toThrow(expected) {
    try { actual() } catch (error) {
      if (!(error instanceof Error)) throw new Error('Expected an Error object')
      return expect(error.message).toBe(expected.message)
    }
    throw new Error('Expected an exception')
  }
})
export function run() {
  if (entries.length !== ${examples}) throw new Error('Incomplete suite')
  for (const [name, fn] of entries) {
    try { fn() } catch (error) {
      error.message = name + ' / ' + error.message
      throw error
    }
  }
}
`

async function main () {
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  const load = (file, prefix = '') => new SourceTextModule(prefix + readFileSync(file, 'utf8'), { context, identifier: file })
  const solution = load(name + '.js')
  if (solution.dependencySpecifiers.length) throw new Error('Use a standalone ES module')
  const suite = load('examples.spec.js', setup)
  await suite.link((id, ref) => {
    if (ref !== suite || id !== './' + name) throw new Error('Unexpected dependency')
    return solution
  })
  const runner = new SourceTextModule("import { run } from './examples'; run()", { context })
  await runner.link((id, ref) => {
    if (ref !== runner || id !== './examples') throw new Error('Unexpected entrypoint')
    return suite
  })
  await runner.evaluate({ timeout: 2000 })
  console.log('Examples passed: ' + examples)
}

main().catch(error => {
  console.error(String(error.stack || error).slice(0, 2400))
  process.exitCode = 1
})

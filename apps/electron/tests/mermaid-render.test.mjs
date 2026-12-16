import assert from 'node:assert/strict'
import test from 'node:test'
import mermaid from 'mermaid'
import { getCachedMermaid, preloadMermaid, renderMermaid } from '../src/renderer/components/chat/mermaid.ts'

const diagram = id => ({ svg: `<svg id="${id}"><path /></svg>` })

test('preloading does no layout, repeated diagrams share work, and only theme changes reinitialize Mermaid', async t => {
  const initialize = t.mock.method(mermaid, 'initialize', () => {})
  const render = t.mock.method(mermaid, 'render', async id => diagram(id))
  preloadMermaid()
  preloadMermaid()
  await t.waitFor(() => mermaid.startOnLoad === false)
  assert.equal(render.mock.callCount(), 0)

  const [first, preview, next, dark, last] = await Promise.all([
    renderMermaid('  graph TD; A-->B\n', 'light'),
    renderMermaid('graph TD; A-->B', 'light'),
    renderMermaid('graph TD; A-->C', 'light'),
    renderMermaid('graph TD; A-->B', 'dark'),
    renderMermaid('graph TD; A-->D', 'light')
  ])
  assert.equal(first, preview)
  assert.equal(getCachedMermaid('graph TD; A-->B', 'light'), first)
  assert.equal(getCachedMermaid('graph TD; A-->B', 'dark'), dark)
  assert.equal(new Set([first.id, next.id, dark.id, last.id]).size, 4)
  assert.equal(render.mock.callCount(), 4)
  const configs = initialize.mock.calls.map(call => call.arguments[0])
  assert.deepEqual(configs.map(config => config.themeVariables.darkMode), [false, true, false])
  assert.ok(configs.every(config => config.securityLevel === 'strict' && config.suppressErrorRendering))
})

test('stale queued rows do not block visible diagrams or cancel a shared preview', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const seen = []
  t.mock.method(mermaid, 'render', async (id, code) => {
    seen.push(code)
    if (code === 'first') {
      started.resolve()
      await release.promise
    }
    return diagram(id)
  })
  const row = new AbortController()
  const first = renderMermaid('first', 'light')
  const stale = assert.rejects(renderMermaid('offscreen', 'light', row.signal), { name: 'AbortError' })
  const inline = renderMermaid('shared', 'light', row.signal)
  const preview = renderMermaid('shared', 'light')
  await started.promise
  row.abort()
  assert.deepEqual(seen, ['first'])
  release.resolve()
  await Promise.all([first, stale, inline, preview])
  assert.deepEqual(seen, ['first', 'shared'])
  assert.equal(getCachedMermaid('offscreen', 'light'), null)
  assert.equal(await inline, await preview)
})

test('a failed layout does not poison the queue or cache', async t => {
  let first = true
  t.mock.method(mermaid, 'render', async id => {
    if (first) {
      first = false
      throw new Error('layout failed')
    }
    return diagram(id)
  })
  await assert.rejects(renderMermaid('retry', 'dark'), /layout failed/)
  assert.equal(getCachedMermaid('retry', 'dark'), null)
  const result = await renderMermaid('retry', 'dark')
  assert.equal(getCachedMermaid('retry', 'dark'), result)
})

test('revisiting a diagram keeps its synchronous cache entry through eviction', async t => {
  t.mock.method(mermaid, 'render', async id => diagram(id))
  for (let i = 0; i < 60; i++) await renderMermaid(`row-${i}`, 'dark')
  const revisited = getCachedMermaid('row-0', 'dark')
  assert.ok(revisited)
  await renderMermaid('row-60', 'dark')
  assert.equal(getCachedMermaid('row-1', 'dark'), null)
  assert.equal(getCachedMermaid('row-0', 'dark'), revisited)
})

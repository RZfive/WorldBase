import assert from 'node:assert/strict'
import test from 'node:test'
import { createPluginRegistry } from './index.ts'
import type { RendererPlugin } from './index.ts'

test('registers independent renderer contributions and resolves Agent profiles by exact mode', () => {
  const selectTool = { id: 'select', validate: (input: unknown) => ({ ok: typeof input === 'string' }) }
  const drawing: RendererPlugin<string> = {
    manifest: { id: 'drawing', apiVersion: 1 },
    renderer: '/drawing',
    agent: { profiles: { 'drawing-project': { systemPrompt: 'Drawing instructions' } }, tools: [selectTool] }
  }
  const story: RendererPlugin<string> = {
    manifest: { id: 'story', apiVersion: 1 },
    renderer: '/story',
    agent: { profiles: { 'story-project': { systemPrompt: 'Story instructions' } } }
  }
  const registry = createPluginRegistry([drawing, story])

  assert.deepEqual(registry.list(), [drawing, story])
  assert.equal(registry.get('drawing')?.renderer, '/drawing')
  assert.equal(registry.get('drawing')?.agent?.tools?.[0], selectTool)
  assert.equal(registry.get('story')?.agent?.tools, undefined)
  assert.equal(registry.getAgentProfile('drawing-project')?.systemPrompt, 'Drawing instructions')
  assert.equal(registry.getAgentProfile('story-project')?.systemPrompt, 'Story instructions')
  assert.equal(registry.getAgentProfile('unknown-project'), undefined)
  assert.equal(registry.getAgentProfile('__proto__'), undefined)
})

test('rejects duplicate plugin IDs and Agent modes', () => {
  const drawing = {
    manifest: { id: 'drawing', apiVersion: 1 as const },
    agent: { profiles: { project: { systemPrompt: 'Drawing instructions' } } }
  }
  const story = { ...drawing, manifest: { id: 'story', apiVersion: 1 as const } }

  assert.throws(() => createPluginRegistry([drawing, drawing]), /Duplicate plugin ID: drawing/)
  assert.throws(() => createPluginRegistry([drawing, story]), /Duplicate plugin Agent mode: project/)
})

test('rejects Agent modes reserved by Quick Ask and blank modes', () => {
  for (const mode of ['quick', 'detailed', '', ' project ']) {
    const plugin = {
      manifest: { id: 'drawing', apiVersion: 1 as const },
      agent: { profiles: { [mode]: { systemPrompt: 'Drawing instructions' } } }
    }
    assert.throws(() => createPluginRegistry([plugin]), /Invalid plugin Agent mode/)
  }
})

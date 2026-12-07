import assert from 'node:assert/strict'
import test from 'node:test'
import { createNode } from './document.ts'
import { expandCanvasSelection, toggleCanvasSelection } from './selection.ts'

const nodes = ['note', 'audio', 'image', 'video'].map((kind, index) => {
  const node = createNode(kind as 'note' | 'audio' | 'image' | 'video', kind, { x: index * 100, y: 0 })
  return { ...node, id: kind, groupId: index < 2 ? 'group' : undefined }
})

test('selection expands a group once and drops deleted or invalid IDs', () => {
  assert.deepEqual(expandCanvasSelection(nodes, ['audio', 'gone', 'audio', 'video']), ['note', 'audio', 'video'])
  assert.deepEqual(expandCanvasSelection(nodes, ['image']), ['image'])
})

test('shift-click toggles the entire group and preserves other selected nodes', () => {
  assert.deepEqual(toggleCanvasSelection(nodes, ['image'], 'audio'), ['note', 'audio', 'image'])
  assert.deepEqual(toggleCanvasSelection(nodes, ['note', 'audio', 'image'], 'note'), ['image'])
})

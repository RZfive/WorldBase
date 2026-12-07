import test from 'node:test'
import assert from 'node:assert/strict'
import type { CanvasEdge, CanvasNode, CanvasProject } from './document.ts'
import {
  addEdge,
  adjacentNodes,
  duplicateNode,
  removeEdge,
  removeNode,
  validateEdge,
  validateEdges,
} from './graph.ts'

function node (id: string, x = 0, y = 0): CanvasNode {
  return {
    id,
    kind: 'note',
    title: id.toUpperCase(),
    x,
    y,
    width: 200,
    height: 120,
  }
}

function project (): CanvasProject {
  return {
    id: 'project',
    title: 'Graph',
    nodes: [node('a'), node('b', 300), node('c', 600), node('d', 900)],
    edges: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
  }
}

function edge (id: string, from: string, to: string, role = 'input'): CanvasEdge {
  return { id, from, to, role }
}

test('validateEdge enforces endpoints, self-loops, ids, and exact relation uniqueness', () => {
  const base = project()
  const existing = [edge('existing', 'a', 'b', 'input')]

  assert.equal(validateEdge(edge('new', 'b', 'c', 'continuity'), base.nodes, existing), null)
  assert.match(
    validateEdge(edge('missing-source', 'missing', 'b'), base.nodes, existing) ?? '',
    /Source node/,
  )
  assert.match(
    validateEdge(edge('missing-target', 'a', 'missing'), base.nodes, existing) ?? '',
    /Target node/,
  )
  assert.match(
    validateEdge(edge('self', 'a', 'a'), base.nodes, existing) ?? '',
    /Self-loop/,
  )
  assert.match(
    validateEdge(edge('existing', 'b', 'c'), base.nodes, existing) ?? '',
    /Edge id/,
  )
  assert.match(
    validateEdge(edge('duplicate', 'a', 'b', 'input'), base.nodes, existing) ?? '',
    /Duplicate edge/,
  )
  assert.equal(
    validateEdge(edge('different-role', 'a', 'b', 'composition'), base.nodes, existing),
    null,
  )
  assert.match(
    validateEdge({ ...edge('blank', 'a', 'b'), role: '  ' }, base.nodes, existing) ?? '',
    /non-empty/,
  )
})

test('validateEdges returns accepted edges and detailed issues', () => {
  const base = project()
  const candidates = [
    edge('valid', 'a', 'b', 'input'),
    edge('dangling', 'a', 'missing', 'input'),
    edge('same-relation', 'a', 'b', 'input'),
    edge('valid', 'a', 'c', 'continuity'),
    { ...edge('blank', 'a', 'c'), role: ' ' },
  ]

  const result = validateEdges(candidates, base.nodes)

  assert.deepEqual(result.edges, [edge('valid', 'a', 'b', 'input')])
  assert.equal(result.issues.length, 4)
  assert.equal(result.issues[0].edgeId, 'dangling')
  assert.match(result.issues[0].message, /Target node/)
  assert.equal(result.issues[1].edgeId, 'same-relation')
  assert.match(result.issues[1].message, /Duplicate edge/)
  assert.equal(result.issues[2].edgeId, 'valid')
  assert.match(result.issues[2].message, /Edge id/)
})

test('addEdge generates ids, trims fields, and never mutates or aliases input', () => {
  const base = project()
  const originalJson = JSON.stringify(base)

  const next = addEdge(base, {
    from: '  a  ',
    to: '  b  ',
    role: '  input  ',
  })

  assert.notStrictEqual(next, base)
  assert.equal(next.edges.length, 1)
  assert.ok(next.edges[0].id.startsWith('edge-'))
  assert.equal(next.edges[0].from, 'a')
  assert.equal(next.edges[0].to, 'b')
  assert.equal(next.edges[0].role, 'input')
  assert.equal(JSON.stringify(base), originalJson)

  next.nodes[0].title = 'Changed copy'
  assert.equal(base.nodes[0].title, 'A')

  const explicit = addEdge(base, {
    id: '  custom-edge  ',
    from: 'a',
    to: 'c',
    role: 'composition',
  })
  assert.equal(explicit.edges[0].id, 'custom-edge')
})

test('addEdge rejects invalid edges without changing the input', () => {
  const base = project()
  const originalJson = JSON.stringify(base)

  assert.throws(
    () => addEdge(base, { from: 'a', to: 'a', role: 'input' }),
    /Self-loop/,
  )
  assert.throws(
    () => addEdge(base, { from: 'a', to: 'missing', role: 'input' }),
    /Target node/,
  )
  assert.throws(
    () => addEdge(base, { from: 'a', to: 'b', role: ' ' }),
    TypeError,
  )
  assert.equal(JSON.stringify(base), originalJson)
})

test('adjacentNodes supports incoming, outgoing, and deduplicated both directions', () => {
  const base = project()
  base.edges = [
    edge('ab-input', 'a', 'b', 'input'),
    edge('ab-composition', 'a', 'b', 'composition'),
    edge('ac', 'a', 'c', 'continuity'),
    edge('da', 'd', 'a', 'input'),
    edge('dangling', 'a', 'missing', 'input'),
    edge('self', 'b', 'b', 'input'),
  ]

  assert.deepEqual(adjacentNodes(base, 'a', 'in').map(item => item.id), ['d'])
  assert.deepEqual(adjacentNodes(base, 'a', 'out').map(item => item.id), ['b', 'c'])
  assert.deepEqual(adjacentNodes(base, 'a').map(item => item.id), ['b', 'c', 'd'])
  assert.deepEqual(adjacentNodes(base, 'b', 'incoming').map(item => item.id), ['a'])
  assert.deepEqual(adjacentNodes(base, 'b', 'outgoing'), [])
  assert.deepEqual(adjacentNodes(base, 'missing'), [])
})

test('removeEdge removes only the requested edge and preserves input', () => {
  const base = project()
  base.edges = [edge('ab', 'a', 'b'), edge('bc', 'b', 'c')]
  const originalJson = JSON.stringify(base)

  const next = removeEdge(base, 'ab')

  assert.deepEqual(next.edges.map(item => item.id), ['bc'])
  assert.equal(JSON.stringify(base), originalJson)
  assert.notStrictEqual(next.edges, base.edges)
})

test('removeNode cascades incident edges and preserves input', () => {
  const base = project()
  base.nodes.push(node('e', 1_200))
  base.edges = [
    edge('ab', 'a', 'b'),
    edge('bc', 'b', 'c'),
    edge('da', 'd', 'a'),
    edge('de', 'd', 'e'),
  ]
  const originalJson = JSON.stringify(base)

  const next = removeNode(base, 'a')

  assert.deepEqual(next.nodes.map(item => item.id), ['b', 'c', 'd', 'e'])
  assert.deepEqual(next.edges.map(item => item.id), ['bc', 'de'])
  assert.equal(JSON.stringify(base), originalJson)
})

test('duplicateNode assigns a new id and offset without aliasing or copying edges', () => {
  const base = project()
  base.edges = [edge('ab', 'a', 'b')]
  const originalJson = JSON.stringify(base)

  const next = duplicateNode(base, 'a', { x: 30, y: 40 })
  const copy = next.nodes[1]

  assert.equal(next.nodes.length, 5)
  assert.notEqual(copy.id, 'a')
  assert.equal(copy.title, 'A')
  assert.equal(copy.x, 30)
  assert.equal(copy.y, 40)
  assert.deepEqual(next.edges, base.edges)
  assert.notStrictEqual(next.edges, base.edges)
  assert.equal(JSON.stringify(base), originalJson)

  copy.title = 'Copy changed'
  assert.equal(base.nodes[0].title, 'A')
})

import assert from 'node:assert/strict'
import test from 'node:test'

import './register-ts-hooks.mjs'
import { subagentIdentities, subagentIdentity } from '../src/renderer/components/subagents/identity.ts'

const TASK_IDS = ['task-alpha', 'task-beta', 'task-gamma', 'task-delta', 'task-epsilon', 'task-zeta']

test('subagent identities are deterministic, unique within a batch and localized', () => {
  const zh = subagentIdentities(TASK_IDS, 'zh-CN')
  assert.equal(zh.size, TASK_IDS.length)
  assert.deepEqual([...zh.entries()], [...subagentIdentities(TASK_IDS, 'zh')])
  assert.deepEqual([...subagentIdentities(TASK_IDS, 'zh-CN').keys()].sort(), [...TASK_IDS].sort())

  const zhValues = [...zh.values()]
  assert.equal(new Set(zhValues.map(identity => identity.name)).size, TASK_IDS.length)
  assert.equal(new Set(zhValues.map(identity => identity.avatar)).size, TASK_IDS.length)
  for (const identity of zhValues) {
    assert.match(identity.name, /^[\u4e00-\u9fff]+$/)
    assert.match(identity.avatar, /^[a-z]+$/, 'avatars are SVG face ids, not emoji glyphs')
    assert.ok(!/\p{Extended_Pictographic}/u.test(identity.avatar))
    assert.ok(identity.hue >= 0 && identity.hue < 360)
  }
  const many = subagentIdentities(Array.from({ length: 32 }, (_, index) => 'task-' + index), 'zh-CN')
  assert.equal(new Set([...many.values()].map(identity => identity.avatar)).size, 32, 'all 32 faces are distinct')

  const en = subagentIdentities(TASK_IDS, 'en-US')
  const enValues = [...en.values()]
  assert.equal(new Set(enValues.map(identity => identity.name)).size, TASK_IDS.length)
  for (const [index, identity] of enValues.entries()) {
    assert.match(identity.name, /^[A-Za-z]+$/)
    assert.equal(identity.avatar, zhValues[index].avatar, 'the face does not change with language')
    assert.equal(identity.hue, zhValues[index].hue)
  }

  // Repeated task ids do not consume extra names; an isolated lookup matches
  // the batch identity for a name without a collision.
  assert.equal(subagentIdentities([...TASK_IDS, TASK_IDS[0]], 'zh-CN').get(TASK_IDS[0]).name, zh.get(TASK_IDS[0]).name)
  const single = subagentIdentity('task-alone', 'zh-CN')
  assert.deepEqual(single, subagentIdentity('task-alone', 'zh-CN'))
})

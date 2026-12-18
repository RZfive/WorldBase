import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addPluginTask,
  buildPluginTasksPrompt,
  extractPluginTaskRefs,
  getPluginTask,
  NEW_PLUGIN_ID,
  PLUGIN_TASK_TAG_PATTERN,
  prunePluginTasks,
  removePluginTask
} from '../src/renderer/components/chat/panel/plugin-task-state.ts'

test('addPluginTask registers the entry and returns a parseable [[plugin:]] tag', () => {
  const tag = addPluginTask({ id: 'demo-chat', name: 'Demo Chat' })

  assert.equal(tag, '[[plugin:demo-chat|Demo Chat]]')
  const match = [...tag.matchAll(PLUGIN_TASK_TAG_PATTERN)]
  assert.equal(match.length, 1)
  assert.equal(match[0][1], 'demo-chat')
  assert.equal(match[0][2], 'Demo Chat')

  assert.deepEqual(getPluginTask('demo-chat'), { id: 'demo-chat', name: 'Demo Chat' })
  removePluginTask('demo-chat')
  assert.equal(getPluginTask('demo-chat'), undefined)
})

test('addPluginTask overwrites the stored name for an existing id', () => {
  addPluginTask({ id: 'demo-chat', name: 'Old Name' })
  const tag = addPluginTask({ id: 'demo-chat', name: 'New Name' })

  assert.equal(tag, '[[plugin:demo-chat|New Name]]')
  assert.equal(getPluginTask('demo-chat').name, 'New Name')
  removePluginTask('demo-chat')
})

test('addPluginTask keeps tag syntax intact when the name contains brackets or newlines', () => {
  const tag = addPluginTask({ id: 'demo-chat', name: 'Bad] Name\nNext' })
  assert.equal(tag, '[[plugin:demo-chat|Bad  Name Next]]')
  const match = [...tag.matchAll(new RegExp(PLUGIN_TASK_TAG_PATTERN))]
  assert.equal(match.length, 1)
  assert.equal(match[0][1], 'demo-chat')
  assert.equal(match[0][2], 'Bad  Name Next')

  const fallback = addPluginTask({ id: 'demo-chat', name: ']\n]' })
  assert.equal(fallback, '[[plugin:demo-chat|demo-chat]]')
  removePluginTask('demo-chat')
})

test('PLUGIN_TASK_TAG_PATTERN enforces plugin id rules and optional label', () => {
  const pattern = new RegExp(PLUGIN_TASK_TAG_PATTERN.source)
  assert.match('[[plugin:new-plugin|生成新插件]]', pattern)
  assert.match('[[plugin:demo-chat]]', pattern)
  assert.doesNotMatch('[[plugin:Demo-Chat|Upper]]', pattern)
  assert.doesNotMatch('[[plugin:a|too short]]', pattern)
  assert.doesNotMatch('[[plugin:-bad|leading dash]]', pattern)
})

test('extractPluginTaskRefs replaces tags, dedupes ids and collapses extra newlines', () => {
  const tagA = addPluginTask({ id: 'demo-chat', name: 'Demo Chat' })
  const tagB = addPluginTask({ id: 'other-plugin', name: 'Other' })

  const { pluginIds, normalizedText } = extractPluginTaskRefs(`请看看 ${tagA}\n\n\n${tagB} 和 ${tagA} 怎么改`)
  assert.deepEqual(pluginIds, ['demo-chat', 'other-plugin'])
  assert.ok(normalizedText.includes('请看看 插件「Demo Chat」'))
  assert.ok(normalizedText.includes('插件「Other」'))
  assert.ok(!normalizedText.includes('[[plugin:'))
  assert.ok(!normalizedText.includes('\n\n\n'))
  assert.ok(normalizedText.includes('怎么改'))
  removePluginTask('demo-chat')
  removePluginTask('other-plugin')
})

test('extractPluginTaskRefs falls back to the stored name or a generic label for empty labels', () => {
  addPluginTask({ id: 'demo-chat', name: 'Demo Chat' })
  assert.equal(extractPluginTaskRefs('前缀 [[plugin:demo-chat|]] 后缀').normalizedText, '前缀 插件「Demo Chat」 后缀')
  assert.equal(extractPluginTaskRefs('前缀 [[plugin:unknown-id|]] 后缀').normalizedText, '前缀 插件「插件」 后缀')
  removePluginTask('demo-chat')
})

test('extractPluginTaskRefs matches the new-plugin placeholder', () => {
  const { pluginIds, normalizedText } = extractPluginTaskRefs(`[[plugin:${NEW_PLUGIN_ID}|生成新插件]]\n请帮我做一个插件`)
  assert.deepEqual(pluginIds, [NEW_PLUGIN_ID])
  assert.ok(normalizedText.includes('插件「生成新插件」'))
  assert.ok(normalizedText.includes('请帮我做一个插件'))
})

test('buildPluginTasksPrompt expands update entries with the manage_plugins instructions', () => {
  addPluginTask({ id: 'demo-chat', name: 'Demo Chat' })
  const prompt = buildPluginTasksPrompt(['demo-chat', 'missing-plugin'])
  const blocks = prompt.split('\n\n')
  assert.equal(blocks.length, 2)

  assert.ok(blocks[0].startsWith('【插件任务：Demo Chat（id: demo-chat）】'))
  assert.ok(blocks[0].includes('manage_plugins'))
  assert.ok(blocks[0].includes('plugin:demo-chat'))
  assert.ok(blocks[0].endsWith('【插件任务结束】'))

  assert.ok(blocks[1].startsWith('【插件任务：missing-plugin（id: missing-plugin）】'))
  assert.ok(blocks[1].endsWith('【插件任务结束】'))
  removePluginTask('demo-chat')
})

test('buildPluginTasksPrompt uses the create-new-plugin block for the new-plugin placeholder', () => {
  addPluginTask({ id: NEW_PLUGIN_ID, name: '生成新插件' })
  const prompt = buildPluginTasksPrompt([NEW_PLUGIN_ID])
  assert.ok(prompt.startsWith('【插件任务：生成新插件（id: new-plugin）】'))
  assert.ok(prompt.includes('生成一个新插件'))
  assert.ok(prompt.includes('自行起一个合适的插件 id'))
  assert.ok(prompt.includes('manage_plugins'))
  assert.ok(prompt.endsWith('【插件任务结束】'))
  assert.ok(!prompt.includes('用户在本对话中要新建/修改这个插件'))
  removePluginTask(NEW_PLUGIN_ID)
})

test('prunePluginTasks drops only entries missing from the keep set', () => {
  addPluginTask({ id: 'keep-plugin', name: 'Keep' })
  addPluginTask({ id: 'drop-plugin', name: 'Drop' })

  prunePluginTasks(['keep-plugin'])
  assert.ok(getPluginTask('keep-plugin'))
  assert.equal(getPluginTask('drop-plugin'), undefined)
  removePluginTask('keep-plugin')
})

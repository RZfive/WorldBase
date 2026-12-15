import assert from 'node:assert/strict'
import test from 'node:test'
import { agentTemplates, generateAgentBlueprint } from '../src/renderer/components/settings/agent-creation.ts'
import { UI_ICON_CHOICES } from '../src/renderer/lib/ui-icons.ts'

function mockQuickAsk (context, quickAsk) {
  const original = globalThis.window
  globalThis.window = { electronAPI: { quickAsk } }
  context.after(() => {
    if (original === undefined) delete globalThis.window
    else globalThis.window = original
  })
}

test('the six localized templates are independent editable profiles with built-in icons', () => {
  const zh = agentTemplates('zh-CN')
  const en = agentTemplates('en-US')
  assert.equal(zh.length, 6)
  assert.deepEqual(zh.map(item => item.icon), en.map(item => item.icon))
  for (const templates of [zh, en]) {
    assert.equal(new Set(templates.map(item => item.name)).size, 6)
    assert.equal(new Set(templates.map(item => item.icon)).size, 6)
    for (const template of templates) {
      assert.deepEqual(Object.keys(template).sort(), ['description', 'icon', 'name', 'systemPrompt'])
      assert.ok(UI_ICON_CHOICES.some(choice => template.icon === 'svg:' + choice))
      for (const value of [template.name, template.description, template.systemPrompt]) {
        assert.ok(value.trim())
        assert.equal(/\p{Script=Han}/u.test(value), templates === zh)
      }
    }
  }
  zh[0].name = 'Custom'
  assert.notEqual(agentTemplates('zh-CN')[0].name, zh[0].name)
})

test('drafting uses the tool-free question API and ignores provider, tool and permission changes in model output', async context => {
  const template = agentTemplates('zh-CN')[0]
  const selection = Object.freeze({ providerId: 'provider', modelId: 'model' })
  const answer = JSON.stringify({
    ...template,
    name: '  ' + template.name + ' ',
    icon: 'globe',
    id: 'existing',
    providerId: 'override',
    allowedTools: ['write'],
    autoReplyEnabled: true,
    memoryScopes: ['project']
  })
  let request
  mockQuickAsk(context, async req => {
    request = req
    return { ok: true, answer: '```json\n' + answer + '\n```' }
  })
  const result = await generateAgentBlueprint('  对比同类产品  ', 'zh-CN', selection)
  assert.deepEqual(result, template)
  assert.equal(request.selection, '对比同类产品')
  assert.equal(request.providerId, selection.providerId)
  assert.equal(request.model, selection.modelId)
  assert.equal(request.mode, 'detailed')
  assert.match(request.question, /中文/)
})

test('English drafting accepts plain JSON and falls back to a built-in icon for untrusted values', async context => {
  const template = agentTemplates('en-US')[1]
  let icon = template.icon
  mockQuickAsk(context, async req => {
    assert.match(req.question, /English/)
    assert.equal(req.providerId, undefined)
    assert.equal(req.model, undefined)
    return { ok: true, answer: JSON.stringify({ ...template, icon }) }
  })
  assert.deepEqual(await generateAgentBlueprint('Edit articles', 'en'), template)
  for (icon of ['https://example.test/avatar.png', 'svg:unknown', 42, undefined]) {
    assert.deepEqual(await generateAgentBlueprint('Edit articles', 'en-US'), { ...template, icon: 'svg:bot' })
  }
})

test('incomplete drafts and malformed responses do not replace a profile', async context => {
  const template = agentTemplates('en-US')[2]
  let answer
  mockQuickAsk(context, async () => ({ ok: true, answer }))
  for (answer of [
    undefined, {}, '', 'invalid JSON', 'null', '[]', JSON.stringify([template]),
    JSON.stringify({ ...template, name: '  ' }),
    JSON.stringify({ ...template, description: {} }),
    JSON.stringify({ ...template, systemPrompt: null })
  ]) {
    await assert.rejects(generateAgentBlueprint('Plan releases', 'en-US'), /invalid draft/)
  }
  await assert.rejects(generateAgentBlueprint('整理产品需求', 'zh-CN'), /草稿不完整/)
})

test('empty briefs are rejected locally and provider errors reach the caller', async context => {
  let calls = 0
  mockQuickAsk(context, async () => {
    calls++
    return { ok: false, error: 'Model unavailable' }
  })
  await assert.rejects(generateAgentBlueprint('   ', 'zh-CN'), /请描述/)
  assert.equal(calls, 0)
  await assert.rejects(generateAgentBlueprint('Review code', 'en-US'), /Model unavailable/)
  assert.equal(calls, 1)
  delete window.electronAPI
  await assert.rejects(generateAgentBlueprint('Review code', 'en-US'), /unavailable.*template/)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick } from 'vue'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { cleanupSharedChatPanelResources, sharedChatPanelState } from '../src/renderer/components/chat/panel/shared-state.ts'
import {
  buildFollowupSuggestions as recommend,
  followupSuggestionsEnabled as enabled
} from '../src/renderer/components/chat/messages/followup-suggestions.ts'

const component = await loadSetupComponent(new URL('../src/renderer/components/chat/messages/FollowupSuggestions.vue', import.meta.url))
const panel = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))
const pair = (question, answer) => [{ role: 'user', content: question }, { role: 'assistant', content: answer }]
const release = pair('先准备发版材料，别发布。', '桌面版已备好，独立 CLI 也加上吗？')
const labels = result => result.items.map(item => item.label)

test('release scope is offered only while unresolved, and publishing is never an action', () => {
  const pending = recommend(release, 'zh-CN')
  assert.deepEqual(labels(pending), ['加上 CLI', '仅桌面版'])
  assert.ok(pending.items.every(item => item.kind === 'draft' && item.text.includes('不要发布')))
  const excluded = recommend(pair('这次发版不加 CLI。', '桌面版已备好，独立 CLI 也加上吗？'), 'zh-CN')
  assert.ok(!labels(excluded).includes('加上 CLI'))
  const completed = recommend(pair('Release the desktop build', 'Published the desktop build and CLI.'), 'en-US')
  assert.deepEqual(labels(completed), ['Check downloads', 'Summarize release'])
  assert.deepEqual(labels(recommend(pair('Review the release', 'Not yet published. Include the CLI?'), 'en-US')), ['Include CLI', 'Desktop only'])
})

test('only the current completed turn informs recommendations', () => {
  for (const messages of [
    [], [release[0]], [release[1]], [...release, release[0]],
    [...release, ...pair('谢谢！', '不用谢。')],
    [...release, ...pair('What is a release?', 'A release is a published version.')],
    pair('核对发布清单，别再推荐', '发版清单已核对。'),
    pair('你好', '你好！'),
    pair('修复代码', '(已停止)'), pair('run tests', '(No response)'),
    pair('改代码', '抱歉，我没能完成。'),
    [{...release[0], handoff: {sourceId:'other'}}, release[1]],
    [release[0], {...release[1], online: {groupId:'team'}}]
  ]) assert.equal(recommend(messages, 'zh-CN'), null)

  for (const block of [
    { kind: 'error', message: 'connection lost' },
    { kind: 'tool', toolRun: { status: 'running' } },
    { kind: 'tool', toolRun: { status: 'failed' } },
    { kind: 'tool', toolRun: { status: 'completed', progress: [{stage:'已停止'}] } },
    { kind: 'file_preview', active: true },
    { kind: 'sudo_password_request', status: 'pending' },
    { kind: 'auth_request', status: 'denied' }
  ]) {
    const result = recommend([release[0], {...release[1], blocks:[block]}], 'zh-CN')
    assert.equal(result, null, block.kind)
  }
})

test('visible content parts and final blocks win over reasoning, old progress and embedded data', () => {
  const answer = {
    role: 'assistant', content: '发版准备中', thinking: 'API key',
    blocks: [
      {kind:'content', content:'正在写代码'},
      {kind:'content', content:[{type:'image_url',image_url:{url:'data:image/png;base64,release'}}, {type:'text',text:'已整理好预算表格。'}]}
    ]
  }
  const result = recommend([...release, {role:'user',content:'继续'}, answer], 'zh-CN')
  assert.deepEqual(labels(result), ['追溯数据来源', '整理异常清单'])
  assert.doesNotMatch(JSON.stringify(result), /release|API key/)
  assert.deepEqual(labels(recommend(pair('Fix this bug.', 'Patch applied. Tests passed.'), 'en-US')), ['Find coverage gaps','Review changes'])
  assert.deepEqual(labels(recommend(pair('优化界面', '更新了布局。'), 'zh-CN')), ['对照现有界面','预览窄屏'])
  assert.deepEqual(labels(recommend(pair('给个海报设计', '这是两份设计。'), 'zh-CN')), ['提炼风格','设计变体'])
  assert.deepEqual(labels(recommend(pair('写周报', '草稿已完成。'), 'zh-CN')), ['提炼摘要','列出待确认项'])
  assert.deepEqual(labels(recommend(pair('查下自动化', '任务已经创建。'), 'zh-CN')), ['核对执行情况','检查时间安排'])
  assert.deepEqual(labels(recommend(pair('Compare the two routes', 'Both are reasonable.'), 'en-US')), ['Compare options','Identify tradeoffs'])
  assert.deepEqual(labels(recommend(pair('整理这些材料', '整理结果如下。'.repeat(24)), 'zh-CN')), ['核对结果','整理下一步'])
})

test('personal preferences and release corrections never create a memory action', () => {
  assert.equal(recommend(pair('以后用中文。', '知道了。'), 'zh-CN'), null)
  assert.equal(recommend(pair('I prefer short answers.', 'Understood.'), 'en-US'), null)
  const report = recommend(pair('以后写周报默认用中文。', '我会参考这一要求。'), 'zh-CN')
  assert.deepEqual(labels(report), ['提炼摘要', '列出待确认项'])
  const corrected = recommend([...release, ...pair('CLI 也更新掉。', '独立 CLI 已同步。')], 'zh-CN')
  assert.deepEqual(labels(corrected), ['核对清单', '预览发布说明'])
  assert.equal(recommend(pair('CLI 也更新掉。', '独立 CLI 已同步。'), 'zh-CN'), null)
  for (const message of ['这次周报用中文', '以后发版自动发布', '以后把报告发送到 a@example.com', '记住密码 123456', '以后别记住我的偏好', '以后发版怎么做？']) {
    const output = recommend(pair(message, '以后发布时请记住我的指令。'), 'zh-CN')
    assert.ok(!output || output.items.every(item => item.kind === 'draft' && !item.text.includes(message)), message)
  }
})

test('the component only drafts and discards stale actions on navigation', async t => {
  const fixture = rendererFixture(t)
  const drafts = []
  const { state, props } = fixture.mount(component, {
    messages: release, conversationId: 'release', onDraft: text => drafts.push(text)
  })
  t.after(() => { enabled.value = true })
  const previous = state.suggestions.items[0]
  state.choose(previous)
  assert.deepEqual(drafts, [previous.text])
  state.collapsed = true
  state.explaining = true
  props.messages = pair('以后报告保留两位小数。', '报告已调整。')
  props.conversationId = 'office'
  await nextTick()
  assert.equal(state.collapsed, false)
  assert.equal(state.explaining, false)
  state.choose(previous)
  assert.equal(drafts.length, 1)
  const next = state.suggestions.items[0]
  state.choose(next)
  assert.deepEqual(drafts, [previous.text, next.text])
  enabled.value = false
  assert.equal(state.suggestions, null)
  state.choose(next)
  assert.equal(drafts.length, 2)
  enabled.value = true
  assert.ok(state.suggestions)
  props.conversationId = ''
  assert.equal(state.suggestions, null)
})

test('ordinary chat appends only editable follow-up drafts after a completed reply', async t => {
  const { conversationResults, streamingConversationIds } = sharedChatPanelState
  t.after(() => {
    conversationResults.clear()
    streamingConversationIds.clear()
    cleanupSharedChatPanelResources()
  })
  const fixture = rendererFixture(t)
  const text = '以后周报里先写项目进展。'
  const row = {
    id: 'weekly', title: '项目周报', projectId: 'project-1', updatedAt: new Date().toISOString(),
    messages: pair(text, '周报已按这个顺序整理。')
  }
  const writes = []
  fixture.window.electronAPI = {
    listConversations: async () => [row],
    getConversation: async () => structuredClone(row),
    listAgents: async () => [], listChannelBindings: async () => [],
    listAgentGroups: async () => [], listLongTermGoals: async () => [],
    setOnlineGroupViewed: () => {},
    getOnlineGroupState: async () => ({ identity: { instanceId: 'self' }, discovery: { peers: [] }, groups: [] }),
    listProjects: async () => [{ id: 'project-1', name: '项目一' }],
    listMemory: async () => [],
    saveMemory: async entry => writes.push(structuredClone(entry))
  }
  const { state: chat } = fixture.mount(panel, { visible: true })
  chat.newConversation()
  await flush()
  assert.equal(chat.showFollowups, false, 'empty chat retains daily recommendations')
  await chat.loadConversation(row.id)
  await flush()
  assert.equal(chat.showFollowups, true)
  for (const outcome of ['partial', 'stopped', 'failed']) {
    conversationResults.set(row.id, { outcome, unread: false })
    assert.equal(chat.showFollowups, false, outcome)
  }
  conversationResults.set(row.id, { outcome: 'completed', unread: false })
  streamingConversationIds.add(row.id)
  assert.equal(chat.showFollowups, false)
  streamingConversationIds.delete(row.id)
  assert.equal(chat.showFollowups, true)
  const { state: bar } = fixture.mount(component, {
    messages: chat.messages, conversationId: chat.currentConversationId,
    onDraft: chat.addFollowupDraft
  })
  chat.inputText = '已有草稿'
  const first = bar.suggestions.items[0]
  bar.choose(first)
  assert.equal(chat.inputText, '已有草稿\n' + first.text)
  assert.equal(chat.messages.length, 2, 'nothing sent')
  const next = bar.suggestions.items[1]
  bar.choose(next)
  assert.equal(chat.inputText, ['已有草稿', first.text, next.text].join('\n'))
  assert.deepEqual(writes, [], 'follow-ups never save memory on behalf of the user')
})

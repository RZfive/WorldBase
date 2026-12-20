import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyCapabilityRequestToGoal,
  capabilityRequestFingerprint,
  normalizeBotCapabilityRequest,
  parseBotCapabilityRequest
} from '../src/main/long-term-goals/bot-capability-requests.ts'

const context = {
  id: 'req-1',
  goalId: 'goal-1',
  source: 'run',
  sourceRunId: 'run-1',
  sourceTurnId: null,
  now: '2026-12-19T00:00:00.000Z'
}

const KIND_CASES = [
  {
    kind: 'browser_use',
    payload: { enabled: true },
    title: '浏览器使用',
    expected: { enabled: true }
  },
  {
    kind: 'computer_use',
    payload: { enabled: false },
    title: '桌面控制',
    expected: { enabled: false }
  },
  {
    kind: 'bind_project',
    payload: { projectId: 'proj-1', title: '项目一' },
    title: '绑定项目',
    expected: { projectId: 'proj-1', title: '项目一' }
  },
  {
    kind: 'enable_mcp_server',
    payload: { serverId: 'mcp-1', name: 'MCP 一' },
    title: '启用 MCP 服务',
    expected: { serverId: 'mcp-1', name: 'MCP 一' }
  },
  {
    kind: 'enable_skill',
    payload: { skillId: 'skill-1', name: '技能一' },
    title: '启用技能',
    expected: { skillId: 'skill-1', name: '技能一' }
  },
  {
    kind: 'enable_local_agent',
    payload: { agentId: 'agent-1', name: '本地 CLI 一' },
    title: '启用本地 CLI',
    expected: { agentId: 'agent-1', name: '本地 CLI 一' }
  },
  {
    kind: 'set_model',
    payload: { providerId: 'p1', modelId: 'm1', reasoningEffort: 'high', temperature: 0 },
    title: '切换模型',
    expected: { providerId: 'p1', modelId: 'm1', reasoningEffort: 'high', temperature: 0 }
  },
  {
    kind: 'auth_mode',
    payload: { authMode: 'review' },
    title: '审批模式',
    expected: { authMode: 'review' }
  },
  {
    kind: 'completion_policy',
    payload: { completionPolicy: 'until_verified', successCriteria: ' 全部测试通过 ' },
    title: '完成策略',
    expected: { completionPolicy: 'until_verified', successCriteria: '全部测试通过' }
  },
  {
    kind: 'workspace_write',
    payload: {},
    title: '工作区写入',
    expected: { enabled: true }
  },
  {
    kind: 'extra_folder',
    payload: { path: '/tmp/bot-extra', mode: 'read-write' },
    title: '绑定额外文件夹',
    expected: { path: '/tmp/bot-extra', mode: 'read-write' }
  },
  {
    kind: 'other',
    payload: { details: ' 自定义请求 ' },
    summary: '需要用户确认',
    title: '其他',
    expected: { details: '自定义请求' }
  }
]

test('parseBotCapabilityRequest normalizes settings with default titles and context fields', () => {
  for (const entry of KIND_CASES) {
    const request = parseBotCapabilityRequest({
      kind: entry.kind,
      payload: entry.payload,
      ...(entry.summary ? { summary: entry.summary } : {})
    }, context)
    assert.equal(request.id, 'req-1')
    assert.equal(request.goalId, 'goal-1')
    assert.equal(request.source, 'run')
    assert.equal(request.sourceRunId, 'run-1')
    assert.equal(request.sourceTurnId, null)
    assert.equal(request.kind, entry.kind)
    assert.equal(request.title, entry.title)
    assert.equal(request.summary, entry.summary ?? entry.title)
    assert.equal(request.reason, '')
    assert.deepEqual(request.payload, entry.expected)
    assert.equal(request.status, 'pending')
    assert.equal(request.createdAt, '2026-12-19T00:00:00.000Z')
    assert.equal('resolvedAt' in request, false)
    // parse 输出可以直接被 normalize 往返。
    assert.deepEqual(normalizeBotCapabilityRequest(request), request)
  }
})

test('parseBotCapabilityRequest defaults optional context fields and createdAt', () => {
  const before = Date.now()
  const request = parseBotCapabilityRequest(
    { kind: 'browser_use', payload: {} },
    { id: 'req-2', goalId: 'goal-2', source: 'conversation' }
  )
  assert.equal(request.sourceRunId, null)
  assert.equal(request.sourceTurnId, null)
  assert.ok(typeof request.createdAt === 'string' && request.createdAt.length > 0)
  assert.ok(Date.parse(request.createdAt) >= before - 1000)
  assert.equal(request.payload.enabled, true)
})

test('parseBotCapabilityRequest drops unknown payload keys', () => {
  const bind = parseBotCapabilityRequest({ kind: 'bind_project', payload: { projectId: 'p1', evil: true } }, context)
  assert.deepEqual(bind.payload, { projectId: 'p1' })
  const browser = parseBotCapabilityRequest({ kind: 'browser_use', payload: { enabled: false, extra: 'x' } }, context)
  assert.deepEqual(browser.payload, { enabled: false })
  const other = parseBotCapabilityRequest({ kind: 'other', summary: 's', payload: { details: 'd', hidden: 1 } }, context)
  assert.deepEqual(other.payload, { details: 'd' })
})

test('parseBotCapabilityRequest treats enabled as enabled !== false', () => {
  assert.deepEqual(parseBotCapabilityRequest({ kind: 'browser_use', payload: {} }, context).payload, { enabled: true })
  assert.deepEqual(parseBotCapabilityRequest({ kind: 'browser_use', payload: { enabled: false } }, context).payload, { enabled: false })
  assert.deepEqual(parseBotCapabilityRequest({ kind: 'computer_use', payload: { enabled: true } }, context).payload, { enabled: true })
  assert.deepEqual(parseBotCapabilityRequest({ kind: 'workspace_write', payload: undefined }, context).payload, { enabled: true })
  assert.deepEqual(parseBotCapabilityRequest({ kind: 'workspace_write', payload: { enabled: false } }, context).payload, { enabled: false })
})

test('parseBotCapabilityRequest summary defaults to title and other requires explicit summary', () => {
  const request = parseBotCapabilityRequest({ kind: 'enable_skill', payload: { skillId: 's1' } }, context)
  assert.equal(request.summary, '启用技能')
  const custom = parseBotCapabilityRequest({ kind: 'enable_skill', summary: '  我的摘要  ', payload: { skillId: 's1' } }, context)
  assert.equal(custom.summary, '我的摘要')
  assert.throws(() => parseBotCapabilityRequest({ kind: 'other', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'other', summary: '   ', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'other', summary: 42, payload: {} }, context))
})

test('parseBotCapabilityRequest trims and clips title/summary/reason', () => {
  const request = parseBotCapabilityRequest({
    kind: 'browser_use',
    title: '  ' + 'a'.repeat(300) + '  ',
    summary: '  ' + 'b'.repeat(1200) + '  ',
    reason: '  ' + 'c'.repeat(1200) + '  ',
    payload: {}
  }, context)
  assert.equal(request.title.length, 200)
  assert.equal(request.title, 'a'.repeat(200))
  assert.equal(request.summary.length, 1000)
  assert.equal(request.summary, 'b'.repeat(1000))
  assert.equal(request.reason.length, 1000)
  assert.equal(request.reason, 'c'.repeat(1000))
  const blankTitle = parseBotCapabilityRequest({ kind: 'browser_use', title: '   ', reason: 123, payload: {} }, context)
  assert.equal(blankTitle.title, '浏览器使用')
  assert.equal(blankTitle.reason, '')
})

test('parseBotCapabilityRequest rejects invalid kinds and arguments', () => {
  assert.throws(() => parseBotCapabilityRequest({ kind: 'unknown_kind', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 1, payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest(null, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'browser_use', payload: [] }, context))
})

test('parseBotCapabilityRequest rejects missing required payload fields', () => {
  assert.throws(() => parseBotCapabilityRequest({ kind: 'bind_project', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'bind_project', payload: { projectId: '   ' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'bind_project', payload: { projectId: 7 } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'enable_mcp_server', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'enable_mcp_server', payload: { serverId: '' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'enable_skill', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'enable_skill', payload: { skillId: '' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'enable_local_agent', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'enable_local_agent', payload: { agentId: '' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'auth_mode', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'completion_policy', payload: {} }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'set_model', payload: {} }, context))
})

test('set_model keeps only valid fields, drops invalid ones, and preserves temperature 0', () => {
  const partial = parseBotCapabilityRequest({
    kind: 'set_model',
    payload: {
      providerId: '  ',
      modelId: 'model-x',
      reasoningEffort: 'bogus',
      temperature: 0,
      extra: 'ignored'
    }
  }, context)
  assert.deepEqual(partial.payload, { modelId: 'model-x', temperature: 0 })

  const both = parseBotCapabilityRequest({
    kind: 'set_model',
    payload: { providerId: ' p1 ', modelId: 'm1', reasoningEffort: 'medium', temperature: 9 }
  }, context)
  assert.deepEqual(both.payload, { providerId: 'p1', modelId: 'm1', reasoningEffort: 'medium', temperature: 2 })

  const effortOnly = parseBotCapabilityRequest({
    kind: 'set_model',
    payload: { reasoningEffort: 'xhigh', temperature: 'hot' }
  }, context)
  assert.deepEqual(effortOnly.payload, { reasoningEffort: 'xhigh' })

  assert.throws(() => parseBotCapabilityRequest({
    kind: 'set_model',
    payload: { providerId: '', modelId: '  ', reasoningEffort: 'nope', temperature: Number.NaN }
  }, context))
  assert.throws(() => parseBotCapabilityRequest({
    kind: 'set_model',
    payload: { temperature: '0.5' }
  }, context))
})

test('auth_mode validates raw value before normalizing and rejects invalid modes', () => {
  for (const value of ['strict', 'review', 'auto']) {
    const request = parseBotCapabilityRequest({ kind: 'auth_mode', payload: { authMode: value } }, context)
    assert.deepEqual(request.payload, { authMode: value })
  }
  // normalizeAuthMode 会把非法值默默变成 strict，这里必须先拒绝。
  for (const value of ['invalid', 'AUTO', '', null, undefined, 1, 'review ']) {
    assert.throws(() => parseBotCapabilityRequest({ kind: 'auth_mode', payload: { authMode: value } }, context))
  }
})

test('completion_policy validates values, clips successCriteria, and requires one valid field', () => {
  const both = parseBotCapabilityRequest({
    kind: 'completion_policy',
    payload: { completionPolicy: 'until_verified', successCriteria: '  ' + 'x'.repeat(2100) + '  ' }
  }, context)
  assert.equal(both.payload.completionPolicy, 'until_verified')
  assert.equal(both.payload.successCriteria.length, 2000)

  const onlyPolicy = parseBotCapabilityRequest({
    kind: 'completion_policy',
    payload: { completionPolicy: 'continuous', successCriteria: '   ' }
  }, context)
  assert.deepEqual(onlyPolicy.payload, { completionPolicy: 'continuous' })

  const onlyCriteria = parseBotCapabilityRequest({
    kind: 'completion_policy',
    payload: { successCriteria: ' build green ', extra: true }
  }, context)
  assert.deepEqual(onlyCriteria.payload, { successCriteria: 'build green' })

  assert.throws(() => parseBotCapabilityRequest({
    kind: 'completion_policy',
    payload: { completionPolicy: 'sometimes' }
  }, context))
  assert.throws(() => parseBotCapabilityRequest({
    kind: 'completion_policy',
    payload: { successCriteria: 123 }
  }, context))
  assert.throws(() => parseBotCapabilityRequest({
    kind: 'completion_policy',
    payload: { successCriteria: '   ' }
  }, context))
})

test('extra_folder validates absolute path, defaults mode to read, and rejects invalid modes', () => {
  const byDefault = parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: ' /tmp/folder ' } }, context)
  assert.deepEqual(byDefault.payload, { path: '/tmp/folder', mode: 'read' })

  const rw = parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: '/tmp/folder', mode: 'read-write' } }, context)
  assert.deepEqual(rw.payload, { path: '/tmp/folder', mode: 'read-write' })

  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: './relative' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: 'relative/path' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: '   ' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: 42 } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: '/' + 'a'.repeat(1000) } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: '/tmp/folder', mode: 'write' } }, context))
  assert.throws(() => parseBotCapabilityRequest({ kind: 'extra_folder', payload: { path: '/tmp/folder', mode: null } }, context))
})

test('other details are trimmed, clipped, and only kept when non-empty', () => {
  const withDetails = parseBotCapabilityRequest({
    kind: 'other',
    summary: '请批准',
    payload: { details: '  ' + 'd'.repeat(2100) + '  ' }
  }, context)
  assert.equal(withDetails.payload.details.length, 2000)
  const noDetails = parseBotCapabilityRequest({ kind: 'other', summary: '请批准', payload: { details: '   ' } }, context)
  assert.deepEqual(noDetails.payload, {})
  const missing = parseBotCapabilityRequest({ kind: 'other', summary: '请批准' }, context)
  assert.deepEqual(missing.payload, {})
})

test('normalizeBotCapabilityRequest accepts valid persisted values and tolerates optional fields', () => {
  const minimal = {
    id: 'req-9',
    goalId: 'goal-9',
    source: 'conversation',
    kind: 'browser_use',
    title: ' 标题 ',
    summary: ' 摘要 ',
    payload: { enabled: false, extra: true },
    status: 'approved',
    createdAt: '2026-12-18T00:00:00.000Z'
  }
  const normalized = normalizeBotCapabilityRequest(minimal)
  assert.deepEqual(normalized, {
    id: 'req-9',
    goalId: 'goal-9',
    source: 'conversation',
    sourceRunId: null,
    sourceTurnId: null,
    kind: 'browser_use',
    title: '标题',
    summary: '摘要',
    reason: '',
    payload: { enabled: false },
    status: 'approved',
    createdAt: '2026-12-18T00:00:00.000Z'
  })

  const withResolution = normalizeBotCapabilityRequest({
    ...minimal,
    reason: ' 因为 ',
    sourceRunId: 'run-2',
    sourceTurnId: 'turn-2',
    resolvedAt: null
  })
  assert.equal(withResolution.reason, '因为')
  assert.equal(withResolution.sourceRunId, 'run-2')
  assert.equal(withResolution.sourceTurnId, 'turn-2')
  assert.equal(withResolution.resolvedAt, null)

  const resolved = normalizeBotCapabilityRequest({
    ...minimal,
    status: 'rejected',
    resolvedAt: '2026-12-18T01:00:00.000Z'
  })
  assert.equal(resolved.status, 'rejected')
  assert.equal(resolved.resolvedAt, '2026-12-18T01:00:00.000Z')
})

test('normalizeBotCapabilityRequest returns null for invalid persisted values without throwing', () => {
  const valid = {
    id: 'req-1',
    goalId: 'goal-1',
    source: 'run',
    kind: 'bind_project',
    title: '绑定项目',
    summary: '绑定项目',
    reason: '',
    payload: { projectId: 'p1' },
    status: 'pending',
    createdAt: '2026-12-19T00:00:00.000Z'
  }
  const invalidCases = [
    null,
    undefined,
    'string',
    [],
    { ...valid, id: '' },
    { ...valid, id: 1 },
    { ...valid, goalId: '  ' },
    { ...valid, source: 'other' },
    { ...valid, source: undefined },
    { ...valid, kind: 'nope' },
    { ...valid, status: 'done' },
    { ...valid, status: undefined },
    { ...valid, title: '' },
    { ...valid, title: 5 },
    { ...valid, summary: '' },
    { ...valid, summary: null },
    { ...valid, reason: 5 },
    { ...valid, createdAt: '' },
    { ...valid, createdAt: 10 },
    { ...valid, sourceRunId: 5 },
    { ...valid, sourceTurnId: {} },
    { ...valid, resolvedAt: 5 },
    { ...valid, payload: { title: 'missing project id' } },
    { ...valid, kind: 'extra_folder', payload: { path: 'relative' } },
    { ...valid, kind: 'extra_folder', payload: { path: '/tmp/x', mode: 'bad' } },
    { ...valid, kind: 'auth_mode', payload: { authMode: 'nope' } },
    { ...valid, kind: 'set_model', payload: { reasoningEffort: 'nope' } },
    { ...valid, kind: 'completion_policy', payload: {} },
    { ...valid, kind: 'other', summary: '   ', payload: {} },
    { ...valid, payload: 'not-an-object' }
  ]
  for (const value of invalidCases) {
    assert.equal(normalizeBotCapabilityRequest(value), null, JSON.stringify(value))
  }
})

test('capabilityRequestFingerprint is stable across payload key order and changes with kind or payload', () => {
  const left = capabilityRequestFingerprint({
    kind: 'bind_project',
    payload: { projectId: 'p1', title: 't', nested: { b: 2, a: 1 }, list: [{ y: 1, x: 2 }] }
  })
  const right = capabilityRequestFingerprint({
    kind: 'bind_project',
    payload: { list: [{ x: 2, y: 1 }], nested: { a: 1, b: 2 }, title: 't', projectId: 'p1' }
  })
  assert.equal(left, right)
  assert.match(left, /^[0-9a-f]{64}$/)

  const otherKind = capabilityRequestFingerprint({
    kind: 'enable_skill',
    payload: { projectId: 'p1', title: 't', nested: { b: 2, a: 1 }, list: [{ y: 1, x: 2 }] }
  })
  assert.notEqual(left, otherKind)

  const otherPayload = capabilityRequestFingerprint({
    kind: 'bind_project',
    payload: { projectId: 'p2', title: 't', nested: { b: 2, a: 1 }, list: [{ y: 1, x: 2 }] }
  })
  assert.notEqual(left, otherPayload)

  const otherListOrder = capabilityRequestFingerprint({
    kind: 'bind_project',
    payload: { projectId: 'p1', title: 't', nested: { b: 2, a: 1 }, list: [{ x: 1, y: 2 }, { x: 2, y: 1 }] }
  })
  assert.notEqual(left, otherListOrder)
})

function deepFreeze (value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function makeGoal (overrides = {}) {
  return {
    id: 'goal-1',
    title: '目标',
    objective: '完成目标',
    status: 'active',
    schedule: { kind: 'daily', timeOfDay: '09:00' },
    selectedSkillIds: ['skill-1'],
    selectedMcpServerIds: ['mcp-1'],
    targetProjectIds: ['proj-1'],
    selectedLocalAgentIds: ['agent-1'],
    browserUseEnabled: false,
    computerUseEnabled: false,
    localAgentWriteEnabled: false,
    extraWorkspaceFolders: [
      { path: '/existing/a', mode: 'read' },
      { path: '/existing/b', mode: 'read-write' }
    ],
    authMode: 'strict',
    providerId: 'old-provider',
    modelId: 'old-model',
    reasoningEffort: 'low',
    temperature: 0.4,
    completionPolicy: 'continuous',
    successCriteria: 'old criteria',
    notificationPolicy: 'normal',
    nextTasks: [],
    upcomingSchedule: [],
    openInterventions: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides
  }
}

const ALLOWED_PATCH_KEYS = {
  browser_use: ['browserUseEnabled'],
  computer_use: ['computerUseEnabled'],
  bind_project: ['targetProjectIds'],
  enable_mcp_server: ['selectedMcpServerIds'],
  enable_skill: ['selectedSkillIds'],
  enable_local_agent: ['selectedLocalAgentIds'],
  set_model: ['providerId', 'modelId', 'reasoningEffort', 'temperature'],
  auth_mode: ['authMode'],
  completion_policy: ['completionPolicy', 'successCriteria'],
  workspace_write: ['localAgentWriteEnabled'],
  extra_folder: ['extraWorkspaceFolders'],
  trigger: [],
  keep_app_open: ['keepAppOpen'],
  memory_scopes: ['memoryShareScopes'],
  acceptance_check: ['acceptanceChecks'],
  other: []
}

const APPLY_CASES = [
  ['browser_use', { enabled: true }, { browserUseEnabled: true }],
  ['browser_use', { enabled: false }, { browserUseEnabled: false }],
  ['computer_use', { enabled: true }, { computerUseEnabled: true }],
  ['computer_use', { enabled: false }, { computerUseEnabled: false }],
  ['bind_project', { projectId: 'proj-2' }, { targetProjectIds: ['proj-1', 'proj-2'] }],
  ['bind_project', { projectId: 'proj-1' }, { targetProjectIds: ['proj-1'] }],
  ['enable_mcp_server', { serverId: 'mcp-2' }, { selectedMcpServerIds: ['mcp-1', 'mcp-2'] }],
  ['enable_skill', { skillId: 'skill-2' }, { selectedSkillIds: ['skill-1', 'skill-2'] }],
  ['enable_local_agent', { agentId: 'agent-2' }, { selectedLocalAgentIds: ['agent-1', 'agent-2'] }],
  ['set_model', { providerId: 'p2', modelId: 'm2', reasoningEffort: 'high', temperature: 0 },
    { providerId: 'p2', modelId: 'm2', reasoningEffort: 'high', temperature: 0 }],
  ['set_model', { temperature: 0 }, { temperature: 0 }],
  ['set_model', { reasoningEffort: 'xhigh' }, { reasoningEffort: 'xhigh' }],
  ['auth_mode', { authMode: 'review' }, { authMode: 'review' }],
  ['completion_policy', { completionPolicy: 'until_verified', successCriteria: 'all green' },
    { completionPolicy: 'until_verified', successCriteria: 'all green' }],
  ['completion_policy', { completionPolicy: 'continuous' }, { completionPolicy: 'continuous' }],
  ['completion_policy', { successCriteria: 'done' }, { successCriteria: 'done' }],
  ['workspace_write', { enabled: true }, { localAgentWriteEnabled: true }],
  ['workspace_write', { enabled: false }, { localAgentWriteEnabled: false }],
  ['extra_folder', { path: '/existing/a', mode: 'read-write' }, {
    extraWorkspaceFolders: [
      { path: '/existing/a', mode: 'read-write' },
      { path: '/existing/b', mode: 'read-write' }
    ]
  }],
  ['extra_folder', { path: '/new/c', mode: 'read' }, {
    extraWorkspaceFolders: [
      { path: '/existing/a', mode: 'read' },
      { path: '/existing/b', mode: 'read-write' },
      { path: '/new/c', mode: 'read' }
    ]
  }],
  ['trigger', { kind: 'file_changed', path: 'reports' }, {}],
  ['keep_app_open', { enabled: false }, { keepAppOpen: false }],
  ['memory_scopes', { scopes: ['agent', 'agent', 'project'] }, { memoryShareScopes: ['agent', 'project'] }],
  ['acceptance_check', { kind: 'file_exists', path: 'result.md', id: 'model', command: 'untrusted' },
    { acceptanceChecks: [{ id: 'check_0', kind: 'file_exists', path: 'result.md' }] }],
  ['other', { details: 'whatever' }, {}]
]

test('applyCapabilityRequestToGoal maps each kind to exactly its whitelisted patch', () => {
  for (const [kind, payload, expected] of APPLY_CASES) {
    const goal = deepFreeze(makeGoal())
    const request = deepFreeze({ kind, payload })
    const goalSnapshot = JSON.stringify(goal)
    const requestSnapshot = JSON.stringify(request)
    const patch = applyCapabilityRequestToGoal(goal, request)
    assert.deepEqual(patch, expected, `${kind} ${JSON.stringify(payload)}`)
    const allowed = ALLOWED_PATCH_KEYS[kind]
    for (const key of Object.keys(patch)) {
      assert.ok(allowed.includes(key), `${kind} outputs non-whitelisted key ${key}`)
    }
    if (kind !== 'auth_mode') assert.equal('authMode' in patch, false)
    assert.equal(JSON.stringify(goal), goalSnapshot)
    assert.equal(JSON.stringify(request), requestSnapshot)
  }
})

test('applyCapabilityRequestToGoal dedupes appended arrays while preserving order', () => {
  const goal = deepFreeze(makeGoal({
    targetProjectIds: ['p1', 'p2', 'p1'],
    selectedMcpServerIds: ['m1'],
    selectedSkillIds: ['s2', 's1'],
    selectedLocalAgentIds: []
  }))
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'bind_project', payload: { projectId: 'p2' } }),
    { targetProjectIds: ['p1', 'p2'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'bind_project', payload: { projectId: 'p3' } }),
    { targetProjectIds: ['p1', 'p2', 'p3'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'enable_mcp_server', payload: { serverId: 'm1' } }),
    { selectedMcpServerIds: ['m1'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'enable_mcp_server', payload: { serverId: 'm2' } }),
    { selectedMcpServerIds: ['m1', 'm2'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'enable_skill', payload: { skillId: 's3' } }),
    { selectedSkillIds: ['s2', 's1', 's3'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'enable_local_agent', payload: { agentId: 'a1' } }),
    { selectedLocalAgentIds: ['a1'] }
  )
})

test('applyCapabilityRequestToGoal unchanged goal returns empty arrays only when absent', () => {
  const goal = deepFreeze(makeGoal({
    targetProjectIds: undefined,
    selectedMcpServerIds: undefined,
    selectedSkillIds: undefined,
    selectedLocalAgentIds: undefined,
    extraWorkspaceFolders: undefined
  }))
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'bind_project', payload: { projectId: 'p1' } }),
    { targetProjectIds: ['p1'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'enable_mcp_server', payload: { serverId: 'm1' } }),
    { selectedMcpServerIds: ['m1'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'enable_skill', payload: { skillId: 's1' } }),
    { selectedSkillIds: ['s1'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'enable_local_agent', payload: { agentId: 'a1' } }),
    { selectedLocalAgentIds: ['a1'] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'extra_folder', payload: { path: '/tmp/new', mode: 'read' } }),
    { extraWorkspaceFolders: [{ path: '/tmp/new', mode: 'read' }] }
  )
})

test('applyCapabilityRequestToGoal extra_folder replaces same path mode in place and appends new paths', () => {
  const goal = deepFreeze(makeGoal({
    extraWorkspaceFolders: [
      { path: '/a', mode: 'read' },
      { path: '/b', mode: 'read-write' }
    ]
  }))
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'extra_folder', payload: { path: '/b', mode: 'read' } }),
    { extraWorkspaceFolders: [{ path: '/a', mode: 'read' }, { path: '/b', mode: 'read' }] }
  )
  assert.deepEqual(
    applyCapabilityRequestToGoal(goal, { kind: 'extra_folder', payload: { path: '/c', mode: 'read-write' } }),
    {
      extraWorkspaceFolders: [
        { path: '/a', mode: 'read' },
        { path: '/b', mode: 'read-write' },
        { path: '/c', mode: 'read-write' }
      ]
    }
  )
})

test('applyCapabilityRequestToGoal rejects unnormalized or invalid payloads and kinds', () => {
  const goal = deepFreeze(makeGoal())
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'bind_project', payload: {} }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'bind_project', payload: { projectId: '' } }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'enable_mcp_server', payload: {} }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'enable_skill', payload: { skillId: '  ' } }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'enable_local_agent', payload: {} }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'set_model', payload: {} }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'set_model', payload: { reasoningEffort: 'nope' } }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'auth_mode', payload: { authMode: 'invalid' } }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'completion_policy', payload: {} }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'extra_folder', payload: { path: 'relative' } }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'extra_folder', payload: { path: '/x', mode: 'write' } }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, { kind: 'unknown_kind', payload: {} }))
  assert.throws(() => applyCapabilityRequestToGoal(goal, null))
})

test('applyCapabilityRequestToGoal accepts parse output end-to-end', () => {
  const goal = deepFreeze(makeGoal())
  for (const entry of KIND_CASES) {
    const request = parseBotCapabilityRequest({
      kind: entry.kind,
      payload: entry.payload,
      ...(entry.summary ? { summary: entry.summary } : {})
    }, context)
    const patch = applyCapabilityRequestToGoal(goal, request)
    const allowed = ALLOWED_PATCH_KEYS[entry.kind]
    for (const key of Object.keys(patch)) {
      assert.ok(allowed.includes(key), `${entry.kind} outputs non-whitelisted key ${key}`)
    }
    if (entry.kind !== 'auth_mode') assert.equal('authMode' in patch, false)
  }
})

test('conversation-only proposal fields cannot install commands, grant extra permissions or supply trigger secrets', () => {
  for (const [kind, payload] of [
    ['acceptance_check', { kind: 'command', command: 'pwd' }],
    ['acceptance_check', { kind: 'http', url: 'file:///etc/hosts' }],
    ['memory_scopes', { scopes: ['agent', 'all'] }],
    ['keep_app_open', { enabled: 'true' }],
    ['trigger', { kind: 'file_changed', path: '../secret' }]
  ]) {
    assert.throws(() => parseBotCapabilityRequest({ kind, payload }, context))
  }
  const request = parseBotCapabilityRequest({
    kind: 'trigger', payload: { kind: 'webhook', token: 'secret', goalId: 'foreign', authMode: 'auto' }
  }, context)
  assert.deepEqual(request.payload, { kind: 'webhook', title: 'Webhook 触发', enabled: true, cooldownMinutes: 5 })
  assert.deepEqual(normalizeBotCapabilityRequest(request), request)
})

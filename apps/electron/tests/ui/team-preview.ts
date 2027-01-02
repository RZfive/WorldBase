import { reactive, ref } from 'vue'
import { examples, invitation, invitationPreview } from './team-invitation-preview.js'
import type { ChatMessage, ToolRun } from '../../src/renderer/components/chat/types'
import { applySubagentUpdate } from '../../src/renderer/components/chat/subagent-progress'
import type { SubagentAction, SubagentAssignment, SubagentProgress } from '../../src/shared/subagents.js'
import type { TeamAPI, TeamArtifact, TeamInboxItem, TeamRecord, TeamRun } from '../../src/shared/team.js'

// A compact index for the multi-session preview. Only the selected run
// builds a transcript, just like opening one item in the real inbox.
export function fleetPreview (requested: string | null) {
  const rows = Array.from({ length: 64 }, (_, i): TeamInboxItem => {
    const n = i + 1
    const bot = i % 2 === 1
    const project = (bot ? '验收助手 ' : '移动端项目 ') + String(n).padStart(2, '0')
    const waiting = n > 4
    const large = i % 4 < 2
    const members = large ? 42 : 10
    return {
      project, conversationId: (bot ? 'bot:' : '') + 'sample-' + n, rootId: 'fleet-' + n,
      label: waiting ? project + ' · 独立检查 ' + members + ' 个客户端的同步结果，汇总差异和失败原因。'
        : project + (large ? ' · 按模块分组完成上线前回归，保留每项验证依据。' : ' · 升级触发、记忆、工作区与界面，按组验收。'),
      status: 'live', members, running: waiting ? 0 : large ? 8 : 4,
      queued: waiting ? members : large ? 8 : 2, attention: waiting || !large ? 0 : 2,
      updatedAt: Date.now() - n * 4300, pending: !waiting && large, staged: 0, backgroundReport: false, lastOrder: 1
    }
  })
  const current = rows.find(r => r.conversationId === requested) ?? rows[0]
  current.rootId = 'preview-root'
  return { current, rows }
}

/** Offline development fixture. Uses production components and recording
 * reducers without a provider, project directory or process. */
export function teamPreview (state: string, fleet?: ReturnType<typeof fleetPreview>) {
  const rootId = 'preview-root'
  const conversationId = fleet?.current.conversationId ?? (state === 'bot' ? 'bot:atlas' : state === 'bot-qa' ? 'bot:qa' : 'c1')
  const bot = conversationId.startsWith('bot:')
  const queued = !!fleet && !fleet.current.running
  const large = state === 'large' || state === 'bot-qa' || !!fleet && !queued && fleet.current.members === 42
  const stress = state === 'stress'
  const flat = state === 'flat'
  const signals = state === 'signals' || state === 'handoffs'
  const claude = state === 'claude'
  let quiet = claude && new URLSearchParams(window.location.search).has('quiet') ? 2 : 0
  const unresolved = state === 'unverified-batches'
  const batches = state === 'batches' || state === 'many-batches' || unresolved
  const invite = state === 'invite'
  const sizes: number[] = queued ? Array(fleet.current.members).fill(0) : flat ? Array(512).fill(0) : large ? [6,6,6,6,6,6] : stress ? [0,2,71,1,0,14,4,0,7,18,0,1] : []
  const scale = sizes.length > 0
  const parallel = state === 'parallel' || scale || bot || claude || batches || signals
  const approved = state === 'approved'
  const lost = state === 'interrupted'
  const recovered = state === 'reconnected'
  const end = state === 'complete' || approved || recovered || invite || unresolved
  const waiting = ref(!end && !lost && !parallel)
  const records: TeamRecord[] = []
  const listeners = new Set<Parameters<TeamAPI['onChanged']>[0]>()
  const start = Date.now() - (quiet ? 26 * 60_000 : parallel ? 25700 : 74000)
  let tool = reactive<ToolRun>({ id: 'batch', name: 'spawn_subagents', status: 'running', progress: [], startedAt: start })
  const cards: ToolRun[] = []
  const run: TeamRun = {
    rootId, label: flat ? '独立检查 512 个客户端的同步结果，每次最多执行 8 项。汇总失败的编号和原因。' : scale ? '对 Bot 工作区做一次上线前回归。按模块自己拆分，每个失败项都留复现步骤，并发最多 8 个。' : parallel ? '按放羊的方式，把 Bot 的触发、记忆、工作区和界面一起升级。你负责分组和总验收，先别提交。'
      : lost ? '检查事件投递和额外目录的只读权限' : approved ? '再次核验重启后的交接与记忆隔离' : '按放羊的方式升级 Bot，先别提交。',
    createdAt: start, updatedAt: Date.now(), lastOrder: 0,
    status: lost ? 'interrupted' : !end ? 'live' : approved ? 'completed' : 'partial',
    backgroundReport: recovered, contactCount: end ? 1 : undefined, maxParallel: scale ? 8 : 4, mode: 'team', retained: end, sessionId: end || lost ? undefined : 'preview-stream'
  }
  if (claude) run.label = invitation
  if (invite) Object.assign(run, { label: '给我演示一下控制本地 agent 去并发执行任务', status: 'completed', contactCount: 0, retained: false })
  if (fleet) {
    run.label = fleet.current.label
    run.sharedMaxParallel = 24
  }
  const workers = new Map<string, SubagentProgress>()
  const artifacts: TeamArtifact[] = []
  let nonce = 0
  function push (entry: Partial<TeamRecord>) {
    const order = ++run.lastOrder
    const at = Math.min(Date.now(), start + order * (flat ? 15 : stress ? 58 : large ? 180 : 1300))
    records.push({ order, at, seq: order, callId: tool.id, ...entry })
    // A reloaded chat has only an early autosave. Later frames and the
    // final summary must be read from the journal, not the saved message.
    if (entry.task && (!recovered || order <= 7)) applySubagentUpdate(tool, entry.task, order, at)
    for (const listener of listeners) listener({ conversationId, rootId })
  }
  function update (task: SubagentProgress, patch: Partial<SubagentProgress>) {
    delete task.step
    delete task.instruction
    Object.assign(task, patch)
    task.elapsedMs += task.status === 'queued' ? 0 : 1800
    push({ task: structuredClone(task) })
  }
  function assign (description: string, acceptance: string, parent?: SubagentProgress,
    executor: SubagentAssignment['executor'] = 'worldbase', previous?: SubagentProgress) {
    const taskId = (parent ? parent.taskId + ':subagent:2:' : rootId + ':subagent:1:') + (++nonce).toString(16).padStart(32, '0')
    const task: SubagentProgress = {
      taskId, description, parentTaskId: parent?.taskId, index: previous?.index ?? nonce, status: 'queued',
      elapsedMs: 0, toolCount: 0, inputTokens: 0, outputTokens: 0, totalCost: 0,
      prompt: '只处理「' + description + '」。请给出原始输入、实际结果和验证依据。不要提交。', model: executor,
      assignment: { id: previous?.taskId ?? taskId, attempt: previous ? 2 : 1, executor, scope: description, acceptance,
        materials: executor === 'codex' ? ['src/bot.ts'] : executor === 'opencode' ? ['examples/extra-root.json'] : undefined }
    }
    workers.set(taskId, task)
    push({ task: structuredClone(task) })
    return task
  }
  function review (task: SubagentProgress, decision: 'accept' | 'retry' | 'unverified', evidence: string) {
    task.assignment!.review = { decision, evidence, reviewer: task.parentTaskId ?? rootId }
    push({ task: structuredClone(task) })
  }
  function finish (task: SubagentProgress, result: string) {
    update(task, { status: 'completed', result, tool: undefined, phase: undefined })
    review(task, 'accept', result)
  }
  let files: SubagentProgress | undefined
  let second: SubagentProgress | undefined
  if (signals) {
    run.label = '分三组检查充值记录、总览和页面交互。'
    const tasks = ['后端 · 充值记录', '前端 · 总览页', 'UI 测试 · 页面交互'].map(name => assign(name, '核对充值金额和余额'))
    for (const task of tasks) update(task, { status: 'running' })
    update(tasks[1], { status: 'handoff', result: '已交回总览页的检查记录。' })
    if (state === 'signals') {
      update(tasks[2], { status: 'failed', error: '页面加载超时。' })
    } else {
      for (const task of [tasks[0], tasks[2]]) update(task, { status: 'handoff', result: '已交回检查记录。' })
      tool.status = 'completed'
    }
  } else if (batches) {
    run.label = '分批审查本次改动，按风险和修复情况分别验收。'
    const rounds = state === 'many-batches' ? [8, 8, 5, 2] : [8, 8, 2]
    const scopes = ['接口兼容', '权限校验', '异常处理', '缓存一致性', '数据库迁移', '并发更新', '测试覆盖', '回滚方案']
    for (const [round, size] of rounds.entries()) {
      tool = reactive<ToolRun>({ id: 'batch-' + round, name: 'spawn_subagents', status: 'running', progress: [], startedAt: start + round * 8000 })
      cards.push(tool)
      const latest = round === rounds.length - 1
      for (const label of scopes.slice(0, size)) {
        const item = assign(label, '标明证据及未覆盖项', undefined, 'claude')
        update(item, { status: 'running' })
        if (unresolved) {
          update(item, { status: 'handoff', result: '缺少验证记录。' })
          review(item, 'unverified', '请补充复测依据。')
        } else if (!latest) finish(item, '核对完毕。')
      }
      if (!latest || unresolved) tool.status = 'completed'
    }
    if (unresolved) push({ action: 'finished', detail: run.status })
  } else if (invite) {
    for (const [description, result] of examples) {
      const task = assign(description, '核对结果为 ' + result)
      update(task, { status: 'running' })
      finish(task, result)
    }
    tool.status = 'completed'
    push({ action: 'finished', detail: run.status })
  } else if (claude) {
    const jobs = examples
    const tasks = jobs.map(([description, result]) => assign(description, '只做计算，核对结果为 ' + result, undefined, 'claude'))
    for (const task of tasks) {
      update(task, { phase: 'preparing' })
      push({ owner: task.taskId, action: 'autoGranted', detail: 'Claude Code · 本轮自动授权 · 无附带文件' })
      update(task, { status: 'running', phase: undefined, toolCount: 1, tool: 'local_agent',
        step: { callId: task.taskId, name: 'local_agent', state: 'started', summary: 'Claude Code' } })
    }
    push({ owner: tasks[2].taskId, action: 'workerProgress', detail: '正在生成报告 · 已收到 126 个字符', callId: '', seq: -1 })
    push({ owner: tasks[3].taskId, action: 'workerProgress', detail: '等待模型响应', callId: '', seq: -1 })
    Object.assign(window, { __advanceWorker: () => {
      if (quiet) quiet = 1
      push({ owner: tasks[2].taskId, action: 'workerProgress', detail: '正在生成报告 · 已收到 256 个字符',
        callId: '', seq: -1, at: Date.now() })
    } })
    for (const i of [0, 1]) {
      update(tasks[i], { status: 'completed', result: jobs[i][1], tool: undefined,
        step: { callId: tasks[i].taskId, name: 'local_agent', state: 'succeeded', exitCode: 0 } })
    }
    review(tasks[0], 'accept', '100 × 101 ÷ 2 = 5050，与回报一致。')
  } else if (scale) {
    const scopes = ['触发与交接','记忆与权限','工作区与验收','会话与消息','本地执行','桌面端回归','移动端同步','草稿与版本','文件导入','轻应用接入','通知策略','结果追溯']
    const checks = ['冷启动恢复','同时打开多个会话','离线后重连','撤销访问权限','跨项目切换','中断后再执行','长文件名显示','异常状态追溯']
    // Mix direct assignments, uneven teams and an oversized branch. These
    // shapes exercise wrapping and pagination, never the production planner.
    const leaves: SubagentProgress[] = []
    for (const [i, size] of sizes.entries()) {
      const lead = assign(flat || queued ? '客户端 ' + (i + 1) + ' · ' + checks[i % checks.length] : scopes[i], '留存可重复的操作步骤和结果')
      if (!size) { leaves.push(lead); continue }
      update(lead, { status: 'running', phase: 'waitingChildren' })
      for (let j = 0; j < size; j++) {
        const target = checks[j % checks.length] + (size > checks.length ? ' · 样例 ' + (j+1) : '')
        const local = large && (i === 0 || i === 4) && (j === 0 || j === 2)
        leaves.push(assign(scopes[i] + ' · ' + target, '核对' + target + '前后任务编号一致', lead, local ? 'claude' : 'worldbase'))
      }
    }
    let slots = 8
    for (const [i, leaf] of leaves.entries()) {
      if (queued) break
      const local = leaf.assignment?.executor === 'claude'
      if (local) {
        update(leaf, { phase: 'reviewingApproval' })
        push({ owner: leaf.taskId, action: 'reviewGranted', detail: 'Claude Code · 只核对已提供的样例' })
      }
      if (i === 10 || i === leaves.length - 1) {
        update(leaf, { status: 'running' })
        update(leaf, { status: 'failed', error: '断线重试后多收到 1 条回执，已记录复现步骤。' })
      } else if (i % 6 === 1 || i % 6 === 3) {
        update(leaf, { status: 'running' })
        finish(leaf, '重试前后编号一致，仅收到一次回执。')
      } else if (i % 6 === 2) {
        update(leaf, { status: 'running', phase: undefined })
        update(leaf, { status: 'completed', result: '回归记录和操作日志已交回，等待复核。' })
      } else if (slots && (i % 6 === 0 || i > leaves.length / 2)) {
        slots--
        update(leaf, { status: 'running', phase: undefined, tool: local ? 'local_agent' : 'run_workspace_command',
          toolSummary: local ? 'Claude Code' : 'pnpm test case-' + i, toolCount: 1 })
      }
    }
  } else {
    const triggers = assign('触发与交接', '重启前后都只投递一次')
    const memory = assign('记忆与权限', '两名用户之间不能互相读取记忆')
    const workspace = assign('工作区与验收', '补齐额外目录的只读样例')
    const ui = assign('界面与授权卡', '窄侧栏下可以查看完整文件名')
    for (const lead of [triggers, memory, workspace]) update(lead, { status: 'running', phase: 'waitingChildren' })
    const first = assign('检查重启后的事件投递', '投递计数等于 1', triggers, 'codex')
    const handoff = assign('接收本机 Bot 的交接回执', '核对任务编号一致', triggers)
    const storage = assign('验证记忆隔离', '跨用户读取返回空结果', memory)
    const permission = assign('复核权限拒绝路径', '拒绝后不再请求', memory, 'claude')
    files = assign('测试额外文件夹授权', '用样例核验只读访问', workspace, 'opencode')
    const receipt = assign('生成逐项验收记录', '列明每个缺口', workspace)
    update(first, { phase: 'awaitingApproval' })
    push({ owner: first.taskId, action: 'granted', detail: 'codex · src/bot.ts' })
    update(first, { status: 'running', phase: undefined, toolCount: 1, tool: 'local_agent',
      step: { callId: 'test-1', name: 'local_agent', state: 'started', summary: 'src/bot.ts' } })
    update(handoff, { status: 'running', tool: 'read_document', toolCount: 1, toolSummary: 'handoff.md' })
    update(storage, { status: 'running', tool: 'run_workspace_command', toolCount: 1, toolSummary: 'pnpm test memory' })
    update(ui, { status: 'running', tool: 'read_document', toolCount: 1, toolSummary: 'BotSettings.vue' })
    update(receipt, { status: 'completed', result: '已列出逐项验收清单。' })
    second = first
    if (!parallel) {
      update(first, { tool: undefined, step: { callId: 'test-1', name: 'local_agent', state: 'failed', exitCode: 1 } })
      update(first, { status: 'failed', error: '第一次重启后收到 2 条投递，预期 1 条。' })
      finish(handoff, '交接成功，任务编号与回执一致。')
      review(first, 'retry', '复现了同一事件投递两次。仅修正去重条件，并补测连续重启。')
      second = assign(first.description, first.assignment!.acceptance, triggers, 'codex', first)
      push({ owner: second.taskId, action: 'granted', detail: 'codex · src/bot.ts' })
      update(second, { status: 'running', tool: 'local_agent', toolCount: 1 })
      push({ owner: second.taskId, action: 'reviewPart', detail: '第 2/3 段 · src/bot.ts', callId: '', seq: -1 })
      update(storage, { status: 'running', tool: 'run_workspace_command', toolCount: 1, toolSummary: 'pnpm test memory' })
      finish(permission, '拒绝后未再次请求，同一会话权限已撤销。')
      review(receipt, 'accept', '已记录 5 条核验项，额外目录缺样例。')
      update(files, { phase: 'awaitingApproval' })
      push({ owner: files.taskId, action: 'requested', detail: 'opencode · examples/extra-root.json' })
      finish(ui, '窄侧栏显示文件名，已检查中文和英文。')
      if (end) {
        finish(second, '两次重启后均只投递一次，已生成独立草稿。')
        finish(triggers, '核对交接回执与重启记录，重复投递已解决。')
        finish(storage, '跨用户访问被拒。')
        finish(memory, '隔离测试通过。')
        if (approved) {
          push({ owner: files.taskId, action: 'granted', detail: 'opencode · examples/extra-root.json' })
          update(files, { status: 'running', phase: undefined, toolCount: 1, tool: 'local_agent',
            step: { callId: 'sample', name: 'local_agent', state: 'started', summary: 'examples/extra-root.json' } })
          update(files, { tool: undefined, step: { callId: 'sample', name: 'local_agent', state: 'succeeded', exitCode: 0 } })
          finish(files, '只读样例含目录声明，未附带写入许可。')
          finish(workspace, '已对照声明核验只读范围。')
          run.report = '四组均已通过。重复投递已修复，授权样例核对完成。独立草稿等待你对照和采用，未提交。'
        } else {
          push({ owner: files.taskId, action: 'denied', detail: '样例文件未授权' })
          update(files, { status: 'handoff', phase: undefined, result: '指定样例未授权。' })
          review(files, 'unverified', '未获得样例访问许可。')
          update(workspace, { status: 'handoff', phase: undefined, result: '额外目录缺实测。' })
          review(workspace, 'unverified', '样例检查缺少依据，不计入通过。')
          run.report = '四组中三组通过。重复投递已修复，指定样例未验证，未提交。'
        }
        tool.status = 'completed'
        push({ action: 'finished', detail: run.status })
        artifacts.push({ taskId: second.taskId, file: 'src/bot.ts', baseline: '1420eb265afe', version: '972d25fc2d1f', status: 'staged' })
      }
      if (lost) {
        tool.status = 'failed'
        push({ action: 'interrupted', detail: 'interrupted' })
      }
    }
  }
  const seen = new Map<string, number>()
  const teams: TeamAPI = {
    inbox: async () => fleet?.rows ?? [
      { rootId, conversationId, project: bot ? large ? '验收助手' : 'Atlas · 升级助手' : lost ? 'Queue Bot' : approved ? 'Atlas Bot' : 'WorldBase',
        status: run.status, label: run.label, attention: scale ? 2 : waiting.value ? 1 : 0, quiet, running: scale ? 8 : claude ? 2 - quiet : parallel ? 4 : waiting.value ? 2 : 0,
        members: workers.size - (parallel ? 0 : 1), queued: scale ? [...workers.values()].filter(t => t.status === 'queued').length : parallel && !claude ? 2 : 0,
        staged: artifacts.filter(a => run.retained && a.status === 'staged').length, updatedAt: run.updatedAt,
        lastOrder: run.lastOrder, pending: scale || !parallel && (waiting.value || seen.get(rootId) !== run.lastOrder) &&
          (!approved || artifacts.some(a => run.retained && a.status === 'staged')), backgroundReport: !!run.backgroundReport },
      ...conversationId === 'bot:atlas' ? [] : [{
        conversationId: 'bot:atlas', rootId: 'demo-atlas', project: 'Atlas · 升级助手', label: '跟进升级，分组验收',
        updatedAt: start - 17_000, status: 'live' as const, running: 4, attention: 0, members: 10, queued: 2, staged: 0,
        lastOrder: 18, backgroundReport: false, pending: false
      }],
      ...conversationId === 'bot:qa' ? [] : [{
        conversationId: 'bot:qa', rootId: 'demo-qa', project: '验收助手', label: '核查所有模块的回归结果',
        updatedAt: start - 30_000, status: 'live' as const, running: 8, attention: 2, members: 42, queued: 8, staged: 0,
        lastOrder: 108, backgroundReport: false, pending: true
      }],
      ...!bot ? [] : [{
        conversationId: 'c1', rootId: 'demo-chat', project: 'WorldBase', label: '分组跟进 Bot 升级',
        updatedAt: start - 35_000, status: 'live' as const, running: 4, attention: 0, members: 10, queued: 2, staged: 0,
        lastOrder: 18, backgroundReport: false, pending: false
      }],
      ...lost ? [] : [{ rootId: 'demo-interrupted', conversationId: 'c2', project: 'Queue Bot', label: '检查事件投递和额外目录的只读权限',
        updatedAt: start - 86_400_000, status: 'interrupted' as const, running: 0, attention: 0, staged: 0,
        lastOrder: 14, backgroundReport: false, pending: !seen.has('demo-interrupted') }],
      ...approved ? [] : [{ rootId: 'demo-approved', conversationId: 'c3', project: 'Atlas Bot', label: '再次核验重启后的交接与记忆隔离',
        updatedAt: start - 259_200_000, status: 'completed' as const, running: 0, attention: 0, staged: 1,
        lastOrder: 51, backgroundReport: false, pending: !seen.has('demo-approved') }]
    ],
    acknowledge: async req => { seen.set(req.rootId, req.lastOrder); return true },
    installed: async () => (['codex','claude','opencode'] as const).map(kind => ({ kind, name: kind, agentId: kind })),
    active: async () => end || lost ? [] : [{ rootId, conversationId, label: run.label, attention: queued ? 0 : scale ? 2 : parallel ? 0 : 1, quiet, running: queued ? 0 : scale ? 8 : parallel && !claude ? 4 : 2 - quiet }],
    attach: async () => null,
    list: async () => [{ ...run }],
    read: async req => ({ run: { ...run }, records: records.filter(r => r.order > (req.after ?? 0)), artifacts: structuredClone(artifacts),
      retainedTasks: end && run.retained && second ? [{ taskId: second.taskId, busy: false }] : [], more: false }),
    onChanged: fn => { listeners.add(fn); return () => { listeners.delete(fn) } },
    preview: async () => ({ before: 'if (active) deliver(event)\n', after: 'if (active && !seen(event)) deliver(event)\n', status: artifacts[0].status }),
    apply: async () => { if (!second || !artifacts.length) return false; artifacts[0].status = 'applied'; push({ action: 'adopted', owner: second.taskId }); return true },
    ask: async req => {
      push({ action: 'followup', owner: req.taskId, detail: req.question })
      push({ action: 'answered', owner: req.taskId, detail: '演示记录 · v1 投递两次，v2 复测仅投递一次。' + (approved ? '指定样例已核对。' : '指定样例未授权，仍需核对。') })
      return 'answered'
    },
    stopQuestion: async () => false,
    release: async () => { run.retained = false; run.contactCount = 0
      for (const item of artifacts) if (item.status !== 'applied') item.status = 'missing'
      for (const listener of listeners) listener({ conversationId, rootId })
      return true }
  }
  const messages: ChatMessage[] = []
  const trial = invite ? invitationPreview(teams, messages, root => {
    for (const listener of listeners) listener({ conversationId, rootId: root })
  }) : undefined
  Object.assign(window, { electronAPI: {
    ...window.electronAPI, teams,
    ...(bot ? {
      getComputerUsePermissions: async () => ({ granted: false }),
      discoverLocalAgents: async () => [{ agentId: 'local_cli_codex', name: 'Codex', available: true }],
      listProjects: async () => [], getMcpServers: async () => [], listSkills: async () => [],
      getBotWorkspaceInfo: async () => ({ goalId: conversationId.slice(4), rootPath: 'Atlas', entries: [], totalEntries: 0, truncated: false })
    } : {}),
    getAIExecutionPreferences: async () => ({ subagents: { mode: 'auto', maxParallel: bot || scale ? 12 : 4, sharedMaxParallel: fleet ? 24 : undefined } }),
    getLocalCliModels: async () => ({ models: [{ id: 'example', label: 'Example' }] }),
    controlSubagent: async (sid: string, id: string, action: SubagentAction) => {
      if (trial) return sid === 'preview-stream' && action.type === 'stop' && trial.stop(id)
      const task = workers.get(id)
      if (!task || sid !== run.sessionId) return false
      if (action.type === 'stop') {
        for (const worker of workers.values()) if ((worker.taskId === id || worker.parentTaskId === id) && ['running', 'queued'].includes(worker.status)) {
          if (worker === files) waiting.value = false
          update(worker, { status: 'cancelled', phase: undefined, tool: undefined })
        }
      } else update(task, { instruction: action.text })
      return true
    }
  } })
  messages.push(
    { id: 'q', role: 'user', content: run.label },
    { id: 'a', role: 'assistant', speakerName: 'WorldBase', content: '', blocks: [
      { id: 'p', kind: 'content', content: claude ? '已按自动授权将 4 项独立计算交给 Claude Code。2 项执行中，1 项已交回，另 1 项已通过验收。' : queued ? '本机 24 个执行名额已满。这批检查已排队，名额释放后会继续。' : flat ? '512 项检查彼此独立，由我直接验收。右侧可以按编号定位，也能筛选失败项。' : scale ? (large ? '6 位组长在等 36 位执行者的回报。同时执行 8 项，2 项需要排查，点右侧的警示图标可直接定位。' : '已按模块拆分，工作区回归有 71 个样例。右侧可以只看执行中或待处理的成员，也能展开一组逐项跟进。') : parallel ? '四组都已接单。现在 4 位在执行，2 位排队。组长等回报时会让出执行名额。' : end || lost ? '四组分别验收，我来核对各组交付。' : '已分四组。触发组发现重复投递，已退回修复。' },
      ...(cards.length ? cards : [tool]).map(toolRun => ({ id: batches ? 't-' + toolRun.id : 't', kind: 'tool' as const, toolRun })),
      ...recovered || !run.report ? [] : [{ id: 'r', kind: 'content' as const, content: run.report }]
    ] }
  )
  if (signals) messages[1].blocks![0] = { id: 'p', kind: 'content', content: '三项检查已分别派发。' }
  if (batches) messages[1].blocks![0] = { id: 'p', kind: 'content', content: unresolved
    ? '三批审查均缺少复测依据。可以按批次继续核对。' : '前几批已通过验收。最新一批正在复核接口兼容和权限校验。' }
  if (trial) {
    messages[1].blocks![0] = { id: 'p', kind: 'content',
      content: 'WorldBase 已完成四项计算。发送下方消息，观察 Claude Code 如何加入办公室。可切换审批方式对比效果。演示使用模拟事件，不调用真实模型。' }
  }
  return { messages: trial?.transcript ?? messages, waiting, lost, end, trial }
}

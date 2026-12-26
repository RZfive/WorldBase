import { reactive } from 'vue'
import type { ChatMessage, ToolRun } from '../../src/renderer/components/chat/types'
import { applySubagentUpdate } from '../../src/renderer/components/chat/subagent-progress'
import type { SubagentAction, SubagentProgress } from '../../src/shared/subagents.js'

/** An isolated preview. Show the real reducer and controls without starting a model. */
export function subagentPreview (delegationOnly = false): ChatMessage[] {
  const run = reactive<ToolRun>({ id: 'batch', name: 'spawn_subagents', status: 'running', progress: [], startedAt: Date.now() - 37000 })
  const answer = reactive<ChatMessage>({
    id: 'answer', role: 'assistant', modelLabel: 'Opus 4.8', content: '',
    blocks: [{ id: 'tasks', kind: 'tool', toolRun: run }]
  })
  if (!delegationOnly) answer.blocks!.unshift({
    id: 'intro', kind: 'content', content: '我会把性能分析、组件改造和回归验证分开进行，最后汇总测试结果。'
  })
  const tasks: SubagentProgress[] = []
  let seq = 0
  function emit (task: SubagentProgress, changes: Partial<SubagentProgress>) {
    Object.assign(task, changes)
    applySubagentUpdate(run, { ...task }, ++seq)
  }
  function add (description: string, status: SubagentProgress['status'], extra: Partial<SubagentProgress> = {}) {
    const task = {
      taskId: 'child-' + tasks.length, index: tasks.length, description,
      prompt: '请完成「' + description + '」，并汇报结果。',
      status, elapsedMs: 36500,
      toolCount: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, model: 'Opus 4.8', ...extra
    }
    tasks.push(task)
    applySubagentUpdate(run, { ...task }, ++seq)
    return task
  }
  // Seed a few recorded steps so the detail view exercises the process bars.
  const first = add('定位长列表滚动时的渲染瓶颈', 'queued', {
    elapsedMs: 0,
    prompt: '请分析设置页大表格在滚动时卡顿的原因，重点检查行高测量和虚拟滚动的实现，并给出可落地的优化建议。'
  })
  // Only paired call receipts carry a completion verdict and a duration.
  // The remaining workers below also exercise old, start-only transcripts.
  function completedCall (name: string, summary: string, start: number, end: number) {
    const toolCount = first.toolCount + 1
    const step = { callId: 'analysis-' + toolCount, name, summary }
    emit(first, { status: 'running', tool: name, toolSummary: summary, toolCount, elapsedMs: start, step: { ...step, state: 'started' } })
    emit(first, { tool: undefined, toolSummary: undefined, elapsedMs: end, step: { ...step, state: 'succeeded' } })
  }
  completedCall('read_workspace_file', 'src/components/SettingsTable.vue:40', 1800, 3500)
  completedCall('grep_workspace', 'visibleRows · src', 5200, 7350)
  completedCall('read_workspace_file', 'src/lib/virtual.ts:18', 7800, 8950)
  completedCall('run_workspace_command', 'pnpm test -- settings-table', 11200, 17400)
  emit(first, {
    status: 'completed', tool: undefined, toolSummary: undefined, toolCount: 4, step: undefined,
    elapsedMs: 18200, inputTokens: 3150, outputTokens: 436,
    result: '主要开销来自 **重复测量行高**。建议按行 ID 缓存测量值，仅在列宽或内容变化时失效。\n\n- 保留可视区域上下各 8 行缓冲。\n- 用 `ResizeObserver` 批量更新行高。'
  })
  const second = add('实现虚拟滚动与键盘导航', 'queued', {
    elapsedMs: 0,
    prompt: '为设置页大表格实现虚拟滚动，保留方向键和 Home/End 的键盘导航，并确保焦点在滚动后不会丢失。'
  })
  emit(second, { status: 'running', tool: 'read_workspace_file', toolSummary: 'src/components/SettingsTable.vue:40', toolCount: 1, elapsedMs: 1200 })
  emit(second, { status: 'running', tool: 'grep_workspace', toolSummary: 'visibleRows · src', toolCount: 2, elapsedMs: 4600 })
  emit(second, { status: 'running', tool: 'edit_workspace_file', toolSummary: 'src/components/SettingsTable.vue', toolCount: 3, elapsedMs: 9200, inputTokens: 1520, outputTokens: 278 })
  add('核对方向键与焦点切换', 'running', {
    parentTaskId: 'child-1', tool: 'bash', toolSummary: 'pnpm test -- keyboard-navigation', toolCount: 1, elapsedMs: 11500,
    prompt: '核对虚拟滚动后的方向键、Home/End 与 Tab 焦点切换，确认窄窗口下仍然可用。'
  })
  const fourth = add('对比改动前后的首屏性能', 'queued', {
    elapsedMs: 0,
    prompt: '对比改动前后的首屏渲染耗时和滚动帧率，整理一份简短的数据对比。'
  })
  emit(fourth, { status: 'running', tool: 'grep_workspace', toolSummary: 'renderTime · src', toolCount: 1, elapsedMs: 3000 })
  emit(fourth, { status: 'running', tool: 'run_workspace_command', toolSummary: 'pnpm test -- first-render', toolCount: 2, elapsedMs: 9000 })
  function update (index: number, changes: Partial<SubagentProgress>) {
    applySubagentUpdate(run, Object.assign(tasks[index], changes), ++seq)
  }
  Object.assign(window, {
    __subagentPreview: {
      attention () {
        update(2, { status: 'reviewing' })
        update(3, { status: 'failed', error: '测试服务未启动，无法获取首屏渲染时间。' })
        add('补充窄窗口布局回归测试', 'queued')
      },
      handoff () { update(2, { status: 'handoff', tool: undefined }) },
      more () {
        for (let i = 1; i <= 4; ++i) add('验证数据 ' + i, 'queued')
        for (let i = 1; i <= 3; ++i) add('清理测试文件 ' + i, 'completed')
      },
      complete () {
        for (const i of [0, 2, 1, 3]) update(i, { status: 'completed', tool: undefined })
        run.status = 'completed'
        run.endedAt = Date.now()
        answer.content = '设置页已改用虚拟滚动，键盘导航和焦点切换已通过回归测试。'
        answer.blocks!.push({ id: 'summary', kind: 'content', content: answer.content })
      }
    },
    electronAPI: {
      ...window.electronAPI,
      async controlSubagent (sessionId: string, id: string, action: SubagentAction) {
        const task = tasks.find(item => item.taskId === id)
        if (sessionId !== 'preview-stream' || !task) return false
        if (action.type === 'stop') applySubagentUpdate(run, { ...task, status: 'cancelled' }, ++seq)
        else window.setTimeout(() => applySubagentUpdate(run, { ...task, instruction: action.text }, ++seq), 400)
        return true
      }
    }
  })
  return [
    { id: 'question', role: 'user', content: '优化设置页的大表格，验证键盘导航和滚动性能。' },
    answer
  ]
}

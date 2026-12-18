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
  function add (description: string, status: SubagentProgress['status'], extra: Partial<SubagentProgress> = {}) {
    const task = {
      taskId: 'child-' + tasks.length, index: tasks.length, description, status, elapsedMs: 36500,
      toolCount: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, model: 'Opus 4.8', ...extra
    }
    tasks.push(task)
    applySubagentUpdate(run, task, ++seq)
  }
  add('定位长列表滚动时的渲染瓶颈', 'completed', {
    toolCount: 5, inputTokens: 3150, outputTokens: 436, elapsedMs: 18200,
    result: '主要开销来自 **重复测量行高**。建议按行 ID 缓存测量值，仅在列宽或内容变化时失效。\n\n- 保留可视区域上下各 8 行缓冲。\n- 用 `ResizeObserver` 批量更新行高。'
  })
  add('实现虚拟滚动与键盘导航', 'running', { tool: 'edit_workspace_file', toolCount: 3, inputTokens: 1520, outputTokens: 278 })
  add('核对方向键与焦点切换', 'running', { parentTaskId: 'child-1', tool: 'bash', toolCount: 1, elapsedMs: 11500 })
  add('对比改动前后的首屏性能', 'running', { toolCount: 2, elapsedMs: 25000 })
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

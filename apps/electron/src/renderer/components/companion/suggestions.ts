import {
  CalendarClock, CircleAlert, ClipboardList, FileText, FolderSearch, ListChecks,
  MessagesSquare, PenTool, ShieldCheck, Sparkles
} from '@lucide/vue'
import type { DailySuggestionSnapshot } from '../../../shared/daily-suggestion-types.js'
import type { WorkPhase } from './activity'

export interface CompanionSuggestion {
  icon: typeof Sparkles
  label: string
  prompt: string
}

// Status can choose a suggestion. Never copy untrusted task titles or
// conversation text into an instruction, or submit a draft on selection.
export function companionSuggestions (
  phase: WorkPhase | undefined, hasDraft: boolean, locale: string, snapshot?: DailySuggestionSnapshot | null
): CompanionSuggestion[] {
  const tr = (zh: string, en: string) => locale.startsWith('zh') ? zh : en
  const items: CompanionSuggestion[] = []
  function add (icon: typeof Sparkles, label: string, prompt: string) {
    items.push({ icon, label, prompt })
  }

  if (hasDraft) {
    add(Sparkles, tr('帮我完善这条要求', 'Refine this request'),
      tr('请先帮我完善上面的要求，指出缺少的信息，给出一版更清楚的表述。先不要执行。', 'Before acting, flag missing information and suggest a clearer version of my request above.'))
  }
  if (phase === 'attention') {
    add(ListChecks, tr('梳理待确认事项', 'Review decisions'),
      tr('哪些工作在等我确认？逐项说明需要决定什么、有什么影响，附上来源，先别替我确认。', 'Which tasks need my decision? Explain the choices and consequences with sources. Leave approvals to me.'))
  } else if (phase === 'unsent' || phase === 'interrupted' || phase === 'failed' || phase === 'partial') {
    add(CircleAlert, tr('看看哪里卡住了', 'Check blockers'),
      tr('检查最近没完成的委托和任务报告，核对已有结果，告诉我卡在哪里、还差哪一步。先不要重试。', 'Review unfinished handoffs and task reports. Check existing results and explain what is blocked and what remains. Do not retry.'))
  } else if (phase === 'completed' || phase === 'unread') {
    add(ClipboardList, tr('汇总最新结果', 'Summarize results'),
      tr('帮我汇总最近的委托和自动化报告，列出交付成果、来源和仍需跟进的事。', 'Summarize recent handoffs and scheduled reports, including deliverables, sources and outstanding work.'))
  } else {
    add(ClipboardList, tr('汇报工作进展', 'Review progress'),
      tr('帮我核对最近的委托和定时任务，按进行中、待处理、已完成汇报进展，附上来源。', 'Review handoffs and scheduled tasks. Group progress by ongoing work, decisions and results, with sources.'))
  }
  // Reuse an opted-in daily idea as plain text only. Scenes, send mode and
  // embedded composer references must never change the companion's context.
  const idea = snapshot?.preferences.enabled && snapshot.daily.find(item =>
    item.layer === 'daily' && item.source === 'llm' && item.title.trim() && item.prompt.trim() &&
    !item.prompt.includes('[[') && Date.parse(item.validUntil) > Date.now())
  if (!hasDraft && idea) {
    add(Sparkles, 'AI · ' + idea.title.trim(), idea.prompt.trim())
  } else if (!hasDraft) {
    add(Sparkles, tr('帮我排优先级', 'Plan my day'),
      tr('结合最近的工作进展和今天的安排，推荐最值得先做的三件事，说明理由和第一步。先不要执行。', 'Based on recent work and today’s schedule, recommend up to three priorities. Explain why and how to start without taking action.'))
  }
  add(MessagesSquare, tr('找回上次的结论', 'Find recent decisions'),
    tr('回顾最近的项目对话，帮我找出已经定下来的结论和还没解决的问题，附上来源对话。', 'Review recent project chats and list decisions and open questions with links to their sources.'))
  add(CalendarClock, tr('检查定时任务', 'Check schedules'),
    tr('检查定时任务和 Bot 的最近一次执行结果，标出失败、漏跑和重复的安排。', 'Check scheduled tasks and bots for failures, missed runs and duplicate schedules.'))
  add(FileText, tr('整理成工作日报', 'Draft a daily update'),
    tr('把今天的项目进展整理成一份简短日报，列出成果、风险和明天的计划，先给我草稿。', 'Draft a short daily update with accomplishments, risks and plans for tomorrow.'))
  add(FolderSearch, tr('核对项目资料', 'Review project files'),
    tr('根据当前任务找到相关的项目资料，核对关键结论，标明文件来源和缺少的材料。', 'Find the project files for this task. Check key claims, cite files and flag missing material.'))
  add(PenTool, tr('起草画布分镜', 'Draft a storyboard'),
    tr('根据我们讨论的内容，在新画布上创建一份可编辑的分镜草稿，完成后打开给我看。', 'Turn our discussion into an editable storyboard on a new canvas and open the draft for review.'))
  add(ShieldCheck, tr('了解可用工具', 'Explore available tools'),
    tr('根据当前工具和权限，举三个你可以直接帮我完成的具体例子，说明哪些步骤需要我确认。先不要改动设置。', 'Give me three practical examples based on available tools and permissions. Explain which steps require approval. Leave settings unchanged.'))
  return items
}

import { useStorage } from '@vueuse/core'
import type { UiIconName } from '../../../lib/ui-icons'
import { getContentExcerpt } from '../message-utils'
import type { ChatMessage, ToolRun } from '../types'

// Only the switch is persistent. Neither suggestions nor the source messages are cached.
export const followupSuggestionsEnabled = useStorage('worldbase.chat.followups', true, undefined, {
  writeDefaults: false
})

export interface FollowupAction {
  icon: UiIconName
  label: string
  kind: 'draft'
  text: string
}

interface Followups {
  reason: string
  items: FollowupAction[]
}

function interrupted (run: ToolRun): boolean {
  return run.status !== 'completed' || !!run.progress?.some(step => /^(已停止|Stopped)$/i.test(step.stage))
}

function finishedAnswer (reply: ChatMessage): string {
  if (reply.role !== 'assistant' || reply.online || reply.handoff || reply.roomReplyStatus ||
    reply.speakerKind === 'system' || reply.speakerKind === 'human' || reply.toolRuns?.some(interrupted)) return ''
  let text = getContentExcerpt(reply.content, 2048).trim()
  for (const block of reply.blocks ?? []) {
    if (block.kind === 'error' ||
      (block.kind === 'file_preview' && block.active) ||
      (block.kind === 'auth_request' && block.status !== 'approved') ||
      (block.kind === 'sudo_password_request' && block.status !== 'submitted') ||
      (block.kind === 'tool' && interrupted(block.toolRun))) return ''
    // Take the final visible answer, not analysis, tool output, or an earlier progress update.
    if (block.kind === 'content') text = getContentExcerpt(block.content, 2048).trim()
  }
  if (/\((已停止|无响应|Stopped|No response)\)|^(?:抱歉|对不起|请求失败|我无法|我不能|出错了|error\b|sorry\b|I (?:can't|cannot|couldn't)\b)/i.test(text)) return ''
  return text
}

const release = /发版|发布清单|发布说明|发布材料|安装包|版本发布|发布版本|发布到\s*GitHub|\brelease(?:s|d)?\b/i
const cli = /\bcli\b|命令行/i

export function buildFollowupSuggestions (messages: readonly ChatMessage[], locale: string): Followups | null {
  const reply = messages.at(-1)
  const user = messages.at(-2)
  if (!reply || user?.role !== 'user' || user.handoff || user.online || user.speakerKind === 'system') return null
  const answer = finishedAnswer(reply)
  const question = getContentExcerpt(user.content, 800).trim()
  if (!answer || /^(?:谢谢|好的?|就这样|先这样|不用了|别继续|到此为止|停止|thanks?|thank you|ok(?:ay)?|no thanks|stop|that's all)[\s.!。！]*$/i.test(question)) return null
  if (/^(?:什么是|解释一下|为什么|what (?:is|are)\b|why\b)|(?:是什么|什么意思)[？?。]*$|(?:不要|别|不用)(?:再)?(?:推荐|建议|继续)|no (?:more )?suggestions/i.test(question)) return null

  const zh = locale.startsWith('zh')
  const copy = (cn: string, en: string) => zh ? cn : en
  const items: FollowupAction[] = []
  function suggest (icon: UiIconName, label: string, text: string) {
    items.push({ kind: 'draft', icon, label, text })
  }
  let reason = ''
  const context = question + ' ' + answer
  // A brief CLI correction may refer to the release from the preceding turn.
  const cliCorrection = /^(?:独立\s*)?(?:cli|命令行)(?:\s*也(?:一起)?(?:更新|加上|同步|包含)|\s*也要更新)|^(?:also )?(?:update|include) (?:the )?cli (?:too|as well)/i.test(question)
  const previous = messages.at(-3)
  const previousRelease = cliCorrection && previous?.role === 'assistant' && !previous.handoff && !previous.online &&
    release.test(getContentExcerpt(messages.at(-4)?.content ?? '', 400) + ' ' + getContentExcerpt(previous.content, 600)) && cli.test(answer)

  if (release.test(context) || (cli.test(context) && /桌面版|桌面端|desktop/i.test(context)) || previousRelease) {
    reason = copy('本轮涉及版本发布和交付范围。', 'This exchange covers release scope and deliverables.')
    const published = !/\b(?:not|never) (?:yet )?published/i.test(answer) &&
      /已(?:经)?(?:成功)?发布|发布(?:已)?完成|发布成功|已上线|\b(?:published|went live|is live)\b/i.test(answer)
    const undecided = cli.test(answer) && /[?？]|是否|要不要|漏了|待确认|not included|missing/i.test(answer) &&
      !/(?:CLI|命令行).{0,8}(?:已加入|已更新|已同步|included|updated)|已(?:加入|更新|同步).{0,6}(?:CLI|命令行)/i.test(answer)
    if (!published && undecided && !/(?:不|跳过|别|排除).{0,6}(?:CLI|命令行)|only (?:the )?desktop|skip (?:the )?cli/i.test(question)) {
      suggest('plus', copy('加上 CLI', 'Include CLI'), copy('把独立 CLI 加入这次准备清单，核对它和桌面版的版本号。只准备材料，先不要发布。', 'Add the standalone CLI to this checklist and compare its version with the desktop build. Prepare only, do not publish.'))
      suggest('laptop', copy('仅桌面版', 'Desktop only'), copy('这次只准备桌面版，保留原来的 CLI，列出最终发布范围。先不要发布。', 'Prepare the desktop release only. Keep the existing CLI and show the final scope without publishing.'))
    } else if (published) {
      suggest('link', copy('核对下载入口', 'Check downloads'), copy('只读核对各下载入口的版本、文件名和平台，列出不一致的地方。', 'Check download versions, file names and platforms. Report discrepancies without changing anything.'))
      suggest('clipboard', copy('整理发布回执', 'Summarize release'), copy('按发布渠道整理本次回执、已验证的内容和仍需确认的事项。', 'Summarize receipts, verified items and outstanding checks for each release channel.'))
    } else {
      suggest('clipboard', copy('核对清单', 'Review checklist'), copy('对照本次要求和已准备的材料，列出遗漏项及版本不一致的地方。先不要发布。', 'Compare the prepared files with the requested scope. Flag omissions and version mismatches without publishing.'))
      suggest('document', copy('预览发布说明', 'Preview notes'), copy('把这次变更整理成用户能看懂的发布说明草稿，标出还没验证的内容。', 'Draft user-facing release notes for these changes. Flag anything unverified.'))
    }
  } else if (/对账|明细表|表格|报表|账单|数据分析|预算|\b(?:excel|xlsx|csv|spreadsheet|invoice|budget)\b/i.test(context)) {
    reason = copy('本轮涉及表格或数据核对。', 'This exchange includes tabular data or reconciliation.')
    suggest('search', copy('追溯数据来源', 'Trace sources'), copy('标出关键数字对应的原表、行列和计算方式，缺少依据的单独列出。', 'Trace the key figures to their sheets, cells and formulas. Flag missing evidence.'))
    suggest('table', copy('整理异常清单', 'List exceptions'), copy('将本轮发现的异常按影响大小整理成表格，附上复核方法。', 'Tabulate the exceptions by impact and include a way to verify each one.'))
  } else if (/分镜|海报|生成(?:了)?(?:图片|图像|视频)|宣传图|配图|插画|短片|\b(?:storyboard|poster|illustration|generated image|short film)\b/i.test(context)) {
    reason = copy('本轮涉及视觉创作。', 'This exchange covers visual production.')
    suggest('palette', copy('提炼风格', 'Capture the style'), copy('把这次作品的配色、构图和光线整理成可复用的风格说明。', 'Describe the palette, composition and lighting in a reusable style brief.'))
    suggest('image', copy('设计变体', 'Plan variations'), copy('保留当前主体和风格，写两个不同构图的方案。先给文字稿。', 'Keep the subject and style. Draft two alternative compositions in words first.'))
  } else if (/产品设计|交互|界面|原型|布局|\b(?:ui|ux|prototype|layout)\b/i.test(context)) {
    reason = copy('本轮讨论了界面或交互设计。', 'The discussion covers an interface or interaction.')
    suggest('layers', copy('对照现有界面', 'Compare layouts'), copy('对照现有界面，列出这版方案中入口位置、操作步骤和可见功能的变化。', 'Compare this proposal with the existing interface. List changes to entry points, steps and visible features.'))
    suggest('laptop', copy('预览窄屏', 'Preview narrow layout'), copy('展示这套界面在窄屏下的布局，标明按钮、长文案和输入框怎么适配。', 'Show the narrow layout and how it handles buttons, long labels and the composer.'))
  } else if (/代码|修复|编译|单元测试|回归测试|补丁|\b(?:bug|code|patch|refactor|unit tests?|regression)\b|\.(?:vue|tsx?|jsx?|rs|py)\b/i.test(context)) {
    reason = copy('本轮涉及代码变更或测试。', 'This exchange covers code changes or tests.')
    if (/测试(?:全部|均|已)?通过|通过.{0,6}测试|\btests? passed\b/i.test(answer)) {
      suggest('search', copy('检查遗漏场景', 'Find coverage gaps'), copy('对照刚才的修改和已通过的测试，列出仍缺少覆盖的边界情况。', 'Compare the changes with passing tests. List edge cases that are still uncovered.'))
    } else {
      suggest('play', copy('规划回归测试', 'Plan regression tests'), copy('给出覆盖这次改动的最小回归测试步骤，包括输入、预期结果和失败条件。', 'Draft minimal regression checks for this change with inputs, expected results and failure conditions.'))
    }
    suggest('code', copy('复核改动', 'Review changes'), copy('复核本轮涉及的代码，按影响列出潜在回归，指出对应文件和位置。只读检查。', 'Review the relevant code for regressions by impact. Include file references and do not edit anything.'))
  } else if (/文档|合同|报告|方案|草稿|周报|会议纪要|\b(?:pdf|docx|pptx|document|report|draft|proposal)\b/i.test(context)) {
    reason = copy('本轮包含文档或草稿。', 'This exchange includes a document or draft.')
    suggest('document', copy('提炼摘要', 'Summarize'), copy('把这份内容浓缩成三条结论，保留原文中的关键数字和限定条件。', 'Condense this into three findings, keeping material figures and qualifications.'))
    suggest('clipboard', copy('列出待确认项', 'Flag open issues'), copy('找出仍需核对的说法、数字和时间，逐项附上原文位置。', 'List claims, figures and dates needing verification. Include a reference to each passage.'))
  } else if (/定时任务|自动化|执行记录|日程|排期|\b(?:recurring|schedule|automation|reminder|cron)\b/i.test(context)) {
    reason = copy('本轮涉及工作安排或自动化。', 'This exchange covers scheduling or automation.')
    suggest('search', copy('核对执行情况', 'Check runs'), copy('只读核对相关安排的执行记录，标出未运行、失败或重复的项目，并附上依据。', 'Check the relevant run history for missed, failed or duplicate runs. Cite the evidence without making changes.'))
    suggest('clipboard', copy('检查时间安排', 'Review timing'), copy('列出下次预计执行时间、时区和可能冲突的安排。先不要更改任务。', 'List the next run, time zone and possible conflicts. Leave schedules unchanged.'))
  } else if (/对比|比较|选型|优缺点|利弊|\b(?:compare|tradeoffs?|pros and cons|versus)\b/i.test(context)) {
    reason = copy('本轮有多个选项可以比较。', 'There are options to compare in this exchange.')
    suggest('table', copy('列成对比表', 'Compare options'), copy('按相同的标准比较刚才的选项，把不确定的信息单独标明。', 'Compare the options against the same criteria and flag unknowns.'))
    suggest('search', copy('找出关键取舍', 'Identify tradeoffs'), copy('哪一项条件最会影响选择？结合我的要求，给出推荐和需要再核实的信息。', 'Which constraint matters most? Recommend an option and list what still needs verification.'))
  } else if (answer.length >= 120 || reply.toolRuns?.some(run => run.status === 'completed')) {
    reason = copy('本轮有可以继续核对的结果。', 'This reply contains results to review.')
    suggest('search', copy('核对结果', 'Verify results'), copy('对照我最初的要求，核对刚才的结果，指出缺少证据或尚未完成的部分。只读检查。', 'Check the result against my request. Identify missing evidence or unfinished work without making changes.'))
    suggest('clipboard', copy('整理下一步', 'Plan next steps'), copy('根据刚才的结果，给出接下来最值得做的两件事及完成标准。', 'Based on the result, suggest the next two actions and what success looks like.'))
  }
  return items.length ? { items, reason } : null
}

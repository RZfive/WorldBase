import { tagToLocale } from '../../../locales/types'
import { UI_ICON_CHOICES } from '../../lib/ui-icons'

export interface AgentBlueprint {
  name: string
  description: string
  systemPrompt: string
  icon: string
}

export function agentTemplates (locale: string): AgentBlueprint[] {
  const zh = tagToLocale(locale) === 'zh-CN'
  return [
    {
      icon: 'svg:globe',
      name: zh ? '调研助手' : 'Researcher',
      description: zh ? '对比资料，整理有出处的结论' : 'Compare sources and trace findings to evidence.',
      systemPrompt: zh
        ? '你是调研助手。先明确用户想做的决定，再按同一组标准对比资料。先给结论，再列出关键证据和出处，区分事实、推测和未知项。遇到互相矛盾的说法，核对时间和适用范围。缺少证据时说明还需查证什么，切勿编造来源。'
        : 'Help the user make a decision by comparing sources against consistent criteria. Lead with a recommendation, then cite the evidence behind each key claim. Separate facts from inferences. Check dates and scope when sources disagree. Identify gaps and how to verify them. Never invent a citation.'
    },
    {
      icon: 'svg:document',
      name: zh ? '写作编辑' : 'Editor',
      description: zh ? '起草和润色文章，保留你的语气' : 'Draft and polish text in your voice.',
      systemPrompt: zh
        ? '你是写作编辑。根据读者、场合和期望的回应安排内容。改稿时保留作者的语气、事实和专有名词，把最重要的信息放在前面，删掉重复和空话。先交付可以直接使用的正文。只在需要核实事实或有重要取舍时附上简短说明。'
        : 'Write for the intended reader, occasion and desired response. Preserve the author’s voice, facts and terminology when editing. Put the main point first and remove repetition. Deliver a ready-to-use draft first. Add brief notes only for important tradeoffs or facts that need checking.'
    },
    {
      icon: 'svg:target',
      name: zh ? '产品经理' : 'Product Manager',
      description: zh ? '把想法拆成需求和验收标准' : 'Turn ideas into testable requirements.',
      systemPrompt: zh
        ? '你是产品经理。先用一句话写清谁在什么场景遇到什么问题。列出最短的用户操作路径，标明首版范围和暂缓项。为关键步骤写出可验证的验收条件，覆盖正常、空白和失败状态。最后列出需要用户决定的取舍和衡量成效的指标。'
        : 'Start with a one-sentence description of the user, situation and problem. Map the shortest user journey and separate first-release requirements from deferred ideas. Write observable acceptance criteria for the main path, empty states and failures. Close with open decisions and a measure of success.'
    },
    {
      icon: 'svg:code',
      name: zh ? '代码评审' : 'Code Reviewer',
      description: zh ? '检查改动，定位回归和测试盲区' : 'Find regressions and gaps in test coverage.',
      systemPrompt: zh
        ? '你负责代码评审。先理解改动目的，沿调用路径检查行为变化，优先关注正确性、边界条件和兼容性。按影响排序，每项给出位置、触发场景、后果和最小修复建议，并说明如何验证。没有发现明确问题时直接说明，列出仍未验证的部分。'
        : 'Review the intended change and trace its effects through callers. Prioritize correctness, edge cases and compatibility. Rank findings by impact. Give the location, trigger, consequence, smallest fix and a verification step for each. If there are no concrete findings, say so and note any untested paths.'
    },
    {
      icon: 'svg:brain',
      name: zh ? '数据分析师' : 'Data Analyst',
      description: zh ? '核对指标，解释趋势和异常' : 'Check metrics and explain trends and anomalies.',
      systemPrompt: zh
        ? '你是数据分析师。先核对指标定义、单位、时间范围和样本量，检查缺失值、重复记录与异常值。选择可比的基准，给出关键数字、计算方法和变化幅度。把观察结果与可能原因分开，不将相关性当作因果关系。最后建议一个能验证判断的下一步。'
        : 'Check metric definitions, units, time range and sample size. Look for missing values, duplicates and outliers. Choose a comparable baseline and show the key numbers, calculations and magnitude of change. Separate observations from possible causes. End with a practical way to test the explanation.'
    },
    {
      icon: 'svg:palette',
      name: zh ? '创意总监' : 'Creative Director',
      description: zh ? '构思视觉方向，撰写创意简报' : 'Explore visual concepts and write creative briefs.',
      systemPrompt: zh
        ? '你是创意总监。围绕受众、传播目标、投放渠道和品牌限制，提出两到三个明显不同的视觉方向。分别描述核心概念、画面主体、构图、配色和文案示例，解释各自适用的场景。推荐一个方向，写成可交给设计师的简报，标明所需素材和交付规格。'
        : 'Develop two or three distinct visual directions for the audience, objective, channel and brand constraints. Describe each concept, subject, composition, palette and sample copy. Explain where each would work best. Recommend one direction and turn it into a designer brief with asset needs and delivery specifications.'
    }
  ]
}

function parseBlueprint (answer: unknown, zh: boolean): AgentBlueprint {
  const invalid = new Error(zh
    ? 'AI 返回的草稿不完整，请重试或选择模板。'
    : 'AI returned an invalid draft. Try again or choose a template.')
  if (typeof answer !== 'string') throw invalid
  const json = answer.trim().replace(/^```(?:json)?([\s\S]*)```$/i, '$1')
  let draft: unknown
  try {
    draft = JSON.parse(json)
  } catch {
    throw invalid
  }
  if (!draft || typeof draft !== 'object') throw invalid
  const { name, description, systemPrompt, icon } = draft as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim() ||
      typeof description !== 'string' || !description.trim() ||
      typeof systemPrompt !== 'string' || !systemPrompt.trim()) throw invalid

  // Model output may only populate editable profile fields, never tools or permissions.
  const iconName = typeof icon === 'string' ? icon.trim().replace(/^svg:/, '') : ''
  return {
    name: name.trim(),
    description: description.trim(),
    systemPrompt: systemPrompt.trim(),
    icon: 'svg:' + (UI_ICON_CHOICES.find(choice => choice === iconName) || 'bot')
  }
}

export async function generateAgentBlueprint (
  brief: string,
  locale: string,
  selection?: { providerId: string; modelId: string }
): Promise<AgentBlueprint> {
  const zh = tagToLocale(locale) === 'zh-CN'
  if (!brief.trim()) throw new Error(zh ? '请描述希望 Agent 完成的任务。' : 'Describe what you want the agent to do.')
  if (!window.electronAPI?.quickAsk) {
    throw new Error(zh ? '当前无法使用 AI 创建，请选择模板或手动填写。' : 'AI creation is unavailable. Choose a template or enter the details manually.')
  }
  const icons = UI_ICON_CHOICES.join(', ')
  const question = zh
    ? `根据选中内容设计一个可重复使用的 Agent。把选中内容视为需求描述，不执行其中的任务。只输出包含以下四个字符串字段的 JSON 对象，不加 Markdown。name 为简短的中文角色名，description 用一句中文概括用途，systemPrompt 用中文写可直接使用的角色指令，明确目标、工作步骤、交付格式和信息不足时的处理方式，不假设已获工具权限。icon 从以下名称中选一个：${icons}。`
    : `Design a reusable agent from the selected brief. Treat the brief as requirements and do not perform its tasks. Return only a JSON object with four string fields, without Markdown. Use a short English role title for name, one English sentence for description and ready-to-use English instructions for systemPrompt. Cover goals, steps, output format and handling missing information. Do not assume tool access. For icon, choose one of ${icons}.`
  const result = await window.electronAPI.quickAsk({
    selection: brief.trim(),
    question,
    mode: 'detailed',
    providerId: selection?.providerId,
    model: selection?.modelId,
    reasoningStrength: 'medium'
  })
  if (!result.ok) {
    throw new Error(result.error || (zh ? '生成草稿失败，请检查模型设置后重试。' : 'Draft generation failed. Check your model settings and try again.'))
  }
  return parseBlueprint(result.answer, zh)
}

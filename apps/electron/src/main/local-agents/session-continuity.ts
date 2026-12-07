const NEW_TASK_PATTERN = /新任务|另一个问题|另外一个问题|换个话题|切换话题|另起一个|从头开始|重新开始|先不管(?:之前|上面|刚才)|与.{0,8}(?:无关|没关系)|独立任务|另一个项目|\b(?:new task|new topic|separate task|start fresh|start from scratch|switch topics|unrelated task)\b/i

export function isExplicitNewLocalAgentTask (task: string): boolean {
  return NEW_TASK_PATTERN.test(task)
}

export function localAgentSessionContinuityInstructions (previousTask?: string): string[] {
  return [
    '同一群里的相关任务优先续接已有 CLI 会话，整合当前消息来补充或调整目标，不要重复已完成步骤；只有明确开启新任务时才重置会话。',
    ...(previousTask ? [`## 上一轮相关任务\n${previousTask}\n当前消息是在此基础上补充或调整目标；继承已完成成果，冲突时以当前消息为准。`] : [])
  ]
}

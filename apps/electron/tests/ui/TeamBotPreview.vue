<script setup lang="ts">
import { computed, inject, onMounted, reactive, ref } from 'vue'
import LongTermGoalPanel from '../../src/renderer/components/chat/layout/LongTermGoalPanel.vue'
import { subagentWorkspaceKey, type TeamTab } from '../../src/renderer/components/workspace/subagent-workspace'
import type { LongTermGoalDefinition, LongTermGoalSnapshot } from '../../src/shared/long-term-goal-types'

const props = defineProps<{ id: string; initial: string | null; sample?: import('../../src/shared/team').TeamInboxItem }>()
const { archive } = inject(subagentWorkspaceKey)!
const panel = ref<InstanceType<typeof LongTermGoalPanel>>()
const run = computed(() => archive.runs.value[0])
const summary = computed(() => archive.inbox.value.find(entry => entry.conversationId === props.id))
const stamp = new Date().toISOString()
const large = props.id === 'bot:qa' || props.sample?.members === 42
const goal = reactive<LongTermGoalDefinition>({
  id: props.id.slice(4), title: large ? '验收助手' : 'Atlas · 升级助手',
  objective: large ? '核查所有模块的回归结果' : '负责 Bot 协作升级，汇总每一组的验收证据。',
  status: 'active', lastRunStatus: 'running', teamEnabled: true, teamMaxParallel: large ? 8 : 4,
  automationMode: 'on_demand', notificationPolicy: 'minimal', schedule: { kind: 'interval', everyMinutes: 60 },
  nextTasks: [], openInterventions: [], upcomingSchedule: [], selectedSkillIds: [], selectedMcpServerIds: [],
  targetProjectIds: [], selectedLocalAgentIds: ['local_cli_codex'], createdAt: stamp, updatedAt: stamp,
  currentPhase: '分组验收', todayFocus: large ? '跨平台回归与异常复现' : '触发可靠性与记忆隔离'
})
if (props.sample) {
  goal.title = props.sample.project ?? goal.title
  goal.objective = props.sample.label
  if (!props.sample.running) {
    goal.teamMaxParallel = 8
    goal.todayFocus = '客户端同步回归'
    goal.currentPhase = '排队等待'
  }
}
const snapshot: LongTermGoalSnapshot = {
  goals: [goal], reviews: [], runs: [], activities: [], memories: [], changeSets: [],
  conversations: [
    { id: 'answer', goalId: goal.id, role: 'assistant', createdAt: stamp,
      content: props.sample && !props.sample.running ? '本机 24 个执行名额已满，任务已排队。' : large ? '各组已开始回归。我会先复核重复回执，再汇总缺口。' : '触发组在排查重启后的重复投递，记忆组正在验证用户隔离。工作区组已交回一份验收记录，我会逐项核对。' },
    { id: 'request', goalId: goal.id, role: 'user', createdAt: stamp, content: props.sample ? props.sample.label : large
      ? '按模块安排回归，并发上限设为 8。失败项请给我复现步骤。'
      : '帮我跟进这次 Bot 升级。各组自行分工，最后把验收记录汇总给我。' }
  ]
}
function open (root?: string, page?: TeamTab) { panel.value?.showTeam(root, page) }
function draft (text: string) { panel.value?.teamDraft(text) }
defineExpose({ open, draft })
onMounted(() => {
  if (props.initial !== 'chat') open('preview-root', props.initial === 'office' || props.initial === 'timeline' || props.initial === 'deliveries' ? props.initial : 'roster')
})
</script>

<template>
  <LongTermGoalPanel ref="panel" :goal="goal" :snapshot="snapshot" :team-run="run" :team-summary="summary"
    :save-settings="async (_, patch) => { Object.assign(goal, patch) }">
    <template #inbox><slot name="inbox" /></template>
  </LongTermGoalPanel>
</template>


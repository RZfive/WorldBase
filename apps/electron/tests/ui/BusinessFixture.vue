<script setup lang="ts">
import { onMounted, ref, nextTick } from "vue";
import { getMessageReplyText } from "../../src/renderer/components/chat/message-utils";
import ContentBlock from '../../src/renderer/components/chat/blocks/ContentBlock.vue';
import TooltipProvider from '../../src/renderer/components/ui/tooltip/TooltipProvider.vue';
import MermaidPreviewDialog from '../../src/renderer/components/chat/media/MermaidPreviewDialog.vue';
import BrowserWebView from '../../src/renderer/components/app/BrowserWebView.vue';
const markdownPreview = ref<{code:string}|null>(null);
const markdownStreaming = ref(false);
const streamLoading = ref(true);
const streamMessages = ref<ChatMessage[]>([{role:'assistant',id:'stream-regression',content:'',blocks:[
  {id:'stream-thinking',kind:'thinking',text:'思考过程已经结束',startedAt:1000,endedAt:2000},
  {id:'stream-answer',kind:'content',content:''}
]}]);
function updateStreamAnswer(text:string, loading=true) {
  const answer=streamMessages.value.at(-1)!;
  answer.content=text;
  const block=answer.blocks![1];
  if(block.kind==='content') block.content=text;
  streamLoading.value=loading;
}
const markdownSample = [
  '# 把想法，整理成清晰的下一步',
  '一套适合长时间阅读的消息排版。正文保持克制，让 **重点**、结构与内容本身说话。',
  '## 从问题到行动',
  '| 你想做的事 | 可以一起完成的工作 | 状态 |\n| :--- | :--- | :---: |\n| 想法落地成生意 | 商业模式、盈利结构与单位经济模型 | 进行中 |\n| 判断值不值得做 | 市场规模、竞争格局与进入壁垒 | 待验证 |\n| 找到差异化位置 | 定位图、蓝海行动框架与增长路径 | 已整理 |',
  '> 先找到真正的问题，再决定使用什么工具。\n> 好的方案应当能够被验证。',
  '### 实现片段',
  '使用 `Phoenix.Channel` 组织实时消息，让连接与业务逻辑保持清晰。',
  '```elixir\ndef handle_in("message", payload, socket) do\n  broadcast!(socket, "message", payload)\n  {:noreply, socket}\nend\n```',
  '- [x] 明确用户与场景\n- [ ] 验证核心假设\n  - 观察使用过程\n  - 收集真实反馈',
  '### 路径预览',
  '```mermaid\nflowchart LR\n A[一个想法] --> B{判断阶段}\n B --> C[验证需求<br>与市场]\n B --> D[观察留存]\n B --> E[规划增长]\n```',
  '数学表达仍然支持：$E = mc^2$。查看 [项目文档](https://example.com/docs)。',
  '说明支持脚注[^note]。\n\n[^note]: 内容应当保持可追溯。',
  '```python\nprint("Hello")\n```',
  '```ts\nconst answer: number = 42\n```',
  '```text\n' + 'long_line_'.repeat(80) + '\n```',
  '<img src="javascript:alert(1)" onerror="alert(1)">'
].join('\n\n');

const browserNavEvents={back:0,forward:0,reload:0,close:0};
const browserInteractive = ref(true);
async function prepareBrowserNavigation() {
  await nextTick();await nextTick();
  const webview=document.querySelector('.browser-view-webview')!;
  const urls=['https://example.test/first','https://example.test/second'];let cursor=1;
  const navigated=()=>webview.dispatchEvent(new Event('did-navigate'));
  Object.assign(webview,{
    getURL:()=>urls[cursor],canGoBack:()=>cursor>0,canGoForward:()=>cursor<urls.length-1,
    goBack:()=>{browserNavEvents.back++;cursor--;navigated()},
    goForward:()=>{browserNavEvents.forward++;cursor++;navigated()},
    reload:()=>{browserNavEvents.reload++}
  });
  navigated();
}
import AISettings from "../../src/renderer/components/settings/AISettings.vue";
import ExecutionPanel from "../../src/renderer/components/settings/ExecutionPanel.vue";
import ConfirmDialog from "../../src/renderer/components/launchpad/ConfirmDialog.vue";
import EmptyStateSuggestions from "../../src/renderer/components/chat/messages/EmptyStateSuggestions.vue";
import QuestionOutline from "../../src/renderer/components/chat/messages/QuestionOutline.vue";
import { DEFAULT_DAILY_SUGGESTION_PREFERENCES, type DailySuggestionSnapshot } from "../../src/shared/daily-suggestion-types";
import { buildExploreSuggestions } from "../../src/main/suggestions/static-suggestions";
const suggestions = ref(false);
const suggestionEvents: string[] = [];
const week = buildExploreSuggestions(new Date('2026-12-17T09:00:00'));
const delivery = { generatedAt: '2026-12-17T01:00:00Z', validUntil: '2026-12-18T01:00:00Z', sendMode: 'fill' } as const;
const snapshot: DailySuggestionSnapshot = {
  preferences: { ...structuredClone(DEFAULT_DAILY_SUGGESTION_PREFERENCES), enabled: true },
  daily: [{
    ...delivery, id: 'daily-idea', layer: 'daily', type: 'new-idea', source: 'llm', fresh: true,
    title: '把用户反馈变成一张需求地图', description: '按场景整理最近的反馈，找出最值得先解决的三个问题。',
    prompt: '请把近期的用户反馈按使用场景分类，标出高频问题，并说明先解决哪三个问题。'
  }],
  knowledge: [{
    ...delivery, id: 'knowledge-random', layer: 'knowledge', type: 'knowledge', source: 'static',
    knowledge: { source: 'random', discipline: 'math', seedId: 'math-birthday-paradox' },
    title: 'chatUi.suggestions.knowledgeSeeds.math-birthday-paradox.title',
    description: 'chatUi.suggestions.knowledgeSeeds.math-birthday-paradox.description',
    prompt: 'chatUi.suggestions.knowledgeSeeds.math-birthday-paradox.prompt'
  }],
  explore: [...week.items.slice(0, 16), {
    ...delivery, id: 'explore-notes', layer: 'explore', type: 'weekly-theme', featureTag: 'document-workspace', source: 'llm',
    title: '从会议记录里提取待办', description: '把讨论结论、负责人和截止时间整理成清单。',
    prompt: '请根据会议记录整理待办清单，标注负责人和截止日期。'
  }],
  knowledgePool: {builtin: 36,generated:12,unseen:38,cards:0,cardsUnseen:0,lastReplenishAt:delivery.generatedAt,lastReplenishError:null,replenishing:false},
  weekTheme: week.theme, generating: false, providerMissing: false,
  lastGeneration: { date: '2026-12-17', at: delivery.generatedAt, status: 'ok', manualRefreshCount: 0 }
};
import ConversationSidebar from '../../src/renderer/components/chat/layout/ConversationSidebar.vue';
import type { ConversationActivity } from '../../src/renderer/components/chat/layout/conversation-activity';
import WorkspaceFoldersDialog from '../../src/renderer/components/chat/layout/WorkspaceFoldersDialog.vue';
import { useConversationProjectGroupNames } from '../../src/renderer/components/chat/layout/useConversationSidebarGrouping';
import ConversationSidebarItemCard from '../../src/renderer/components/chat/layout/ConversationSidebarItemCard.vue';
import ConversationTitleMenu from '../../src/renderer/components/chat/layout/ConversationTitleMenu.vue';
import ConversationMemoryMenu from '../../src/renderer/components/chat/layout/ConversationMemoryMenu.vue';
import { createThreadMemory } from '../../src/renderer/components/chat/panel/thread-memory';
import ChatHeader from '../../src/renderer/components/chat/layout/ChatHeader.vue';
import GroupMembersPanel from '../../src/renderer/components/chat/layout/GroupMembersPanel.vue';
import LocalGroupSettingsDialog from '../../src/renderer/components/chat/layout/LocalGroupSettingsDialog.vue';
import OnlineGroupAddAgentDialog from '../../src/renderer/components/chat/layout/OnlineGroupAddAgentDialog.vue';
import type { LocalAgentProfile } from '../../src/shared/local-agent-types';
import type { AgentDefinition, AgentGroupDefinition } from '../../src/shared/agent-workspace-types';
import { confirmSteering, finishSteering } from '../../src/renderer/components/chat/panel/steering-queue'
import MessageList from '../../src/renderer/components/chat/messages/MessageList.vue';
import type { ChatMessage, ChatMessageBlock } from '../../src/renderer/components/chat/types';
import ChatInput from '../../src/renderer/components/chat/layout/ChatInput.vue';
import LongTermGoalPanel from '../../src/renderer/components/chat/layout/LongTermGoalPanel.vue';
import type { BotCreationOptions, LongTermGoalDefinition } from '../../src/shared/long-term-goal-types';
import PluginWorkbench from '../../src/renderer/plugins/PluginWorkbench.vue';
import { creativeCanvasManifest } from '@worldbase/creative-canvas/manifest';
import ScheduledTasksPanel from '../../src/renderer/components/settings/ScheduledTasksPanel.vue';
import OnlineGroupsDialog from '../../src/renderer/components/chat/layout/OnlineGroupsDialog.vue';
import GroupEntries from './GroupEntries.vue';
import Input from '../../src/renderer/components/ui/input/Input.vue';
import UiIconText from '../../src/renderer/components/ui/icon/UiIconText.vue';
import UiIcon from '../../src/renderer/components/ui/icon/UiIcon.vue';
import UiButton from '../../src/renderer/components/ui/button/Button.vue';
import ProjectAppearanceDialog from '../../src/renderer/components/launchpad/ProjectAppearanceDialog.vue';
import UiIconPicker from '../../src/renderer/components/ui/icon/UiIconPicker.vue';
import OnlineGroupSettingsDialog from '../../src/renderer/components/chat/layout/OnlineGroupSettingsDialog.vue';
import type { OnlineGroup, OnlineGroupIdentity } from '../../src/shared/online-group-types';
import type { AIExecutionAuthMode, ReasoningChoice, ReasoningStrength } from '../../src/renderer/components/chat/panel/types';
import MultiSelectDropdown from '../../src/renderer/components/settings/MultiSelectDropdown.vue';
import TitleBar from '../../src/renderer/components/app/TitleBar.vue';
import DockBar from '../../src/renderer/components/app/DockBar.vue';
import WorkspacePanel from '../../src/renderer/components/workspace/WorkspacePanel.vue';
import { EMOJI_ICON_NAMES, UI_ICON_CHOICES } from '../../src/renderer/lib/ui-icons';
const headerGroup: AgentGroupDefinition = {id:'header-group',name:'群聊',coordinatorAgentId:'',memberAgentIds:[],maxRounds:0,maxParallelWorkers:0,sharedMemoryScopes:[],visibility:'summary_only',createdAt:'',updatedAt:''};
const localSettingsGroup = ref<AgentGroupDefinition>({ ...headerGroup, name: '本地开发群' });
const localSettingsOpen = ref(true);
const settingsGroup: OnlineGroup = {id:'ui-policy',name:'群聊设置',description:'',ownerPeerId:'ui-self',ownerName:'我',accessRole:'owner',joinPolicy:'open',createdAt:'',updatedAt:'',members:[],messages:[],delegations:[]};
const memberSettingsGroup: OnlineGroup = { ...settingsGroup, ownerPeerId: 'peer-ui', accessRole: 'member' };
const settingsIdentity: OnlineGroupIdentity = {instanceId:'ui-self',displayName:'我',role:'',discoveryEnabled:false,advertiseGroups:true,createdAt:'',updatedAt:''};
const cliFixtureProfile: LocalAgentProfile = { agentId: 'local_cli_codex', kind: 'codex', name: 'Codex CLI', description: '', executablePath: '', available: true, supportsResume: true, supportsStructuredEvents: true, supportsSessionDiscovery: true };
const registeredCliAgent = { id: cliFixtureProfile.agentId, name: 'Registered Codex', providerId: 'local-cli' } as AgentDefinition;
const selectedTools = ref<string[]>([]);
const toolOptions = Array.from({ length: 91 }, (_, index) => ({
  value: `tool-${index}`,
  label: index === 1 ? 'long_tool_identifier_'.repeat(7) : `Tool ${index + 1}`,
  description: `Analyze project data and return a comparison of the results. ${'unbroken_metadata_'.repeat(7)}`,
}));
const rosterOnlinePeers=ref(['peer-ui']);
const rosterGroup: OnlineGroup = {...settingsGroup,members:[
 {id:'self',peerId:'ui-self',peerName:'我的设计工作室',kind:'human',role:'',avatar:'svg:paw',background:'aurora',tags:['产品设计'],accessRole:'owner',baseUrl:'',joinedAt:'',updatedAt:''},
 {id:'self-agent',peerId:'ui-self',peerName:'我的设计工作室',kind:'agent',role:'',agentId:'design-assistant',agentName:'设计助手',agentDescription:'整理设计反馈，提炼下一步建议。',accessRole:'owner',baseUrl:'',joinedAt:'',updatedAt:''},
 {id:'remote',peerId:'peer-ui',peerName:'marin',kind:'human',role:'',avatar:'svg:cat',background:'rose',tags:['研发'],accessRole:'member',baseUrl:'',joinedAt:'',updatedAt:''},
 {id:'offline-human',peerId:'peer-offline',peerName:'离线成员',kind:'human',role:'',avatar:'svg:cat',background:'rose',tags:['协作'],accessRole:'member',baseUrl:'',joinedAt:'',updatedAt:''},
 {id:'offline-agent',peerId:'peer-offline',peerName:'离线成员',kind:'agent',role:'',agentName:'离线助手',accessRole:'member',baseUrl:'',joinedAt:'',updatedAt:''},
 {id:'cli',peerId:'peer-ui',peerName:'marin',kind:'agent',role:'Claude Code',agentName:'Claude Code CLI',agentRuntime:'local-cli',agentDescription:'负责开发与调试',agentIcon:'svg:code',accessRole:'member',baseUrl:'',joinedAt:'',updatedAt:''}
]};
const memberEditCount=ref(0);
const iconPickerOpen = ref(false);
const savedProjectIcon = ref('');
const pickerIcon = ref('🤖');
const windowEvents = ref({close:0,minimize:0,maximize:0,underlay:0});
const windowMaximized = ref(false);
const longIslandTitle = ref(false);
const groupingMode = ref<'time'|'project'|'folders'>('time');
const workspaceOpen = ref(false);
const drawerOpen = ref(false);
const studioWorkspaceOpen = ref(false);
const studioWorkspaceWidth = ref(360);
const tuningConversation = ref({ id: 'tune', title: '整理 1.7.2 版本发布说明', isStreaming: false });
const tuningPinned = ref(false);
const draftMemoryId = ref<string | null>(null);
const fixtureMemory = createThreadMemory({
  id: draftMemoryId, navigation: ref(0), eligible: ref(true), streaming: ref(false),
  reserve: async () => { draftMemoryId.value = 'fixture'; return true },
  request: (id, mode) => window.electronAPI!.conversationMemory(id, mode),
  review: id => window.electronAPI!.conversationMemoryReview(id)
});
const titleAction = ref('');
const tuningProviders = [
  { id: 'lite', name: '火山agent', models: ['glm-5.3', 'kimi-k3', 'GLM-5.3-Flash', 'deepseek-v4.1-flash-1214'] },
  { id: 'relay', name: '二狗子', models: ['gpt-6.3-astra', 'gpt-6.2-sol'] },
  { id: 'large', name: 'OpenCode', models: Array.from({length: 120}, (_, i) => 'model-' + i) }
];
const tuningSelection = ref({ providerId: 'lite', model: tuningProviders[0].models[3] });
const tuningLevel = ref<ReasoningStrength>('max');
const tuningPersistent = ref(false);
function changeTuningLevel(level: ReasoningChoice) {
  tuningPersistent.value = level === 'persistent';
  if (level !== 'persistent') tuningLevel.value = level;
}
const tuningTemperature = ref<number | null>(null);
const botProviders = [
  { id: 'lite', name: 'Lite', models: ['deepseek-v4.1-flash-1214'], activeModel: 'deepseek-v4.1-flash-1214',
    modelCapabilities: { 'deepseek-v4.1-flash-1214': { reasoningEfforts: ['low', 'medium', 'high', 'max'] } } },
  { id: 'relay', name: 'Relay', models: ['gpt-6.2-sol'], activeModel: 'gpt-6.2-sol',
    modelCapabilities: { 'gpt-6.2-sol': { reasoningEfforts: ['low', 'high', 'max'] } } }
];
const existingBot = ref<LongTermGoalDefinition>({
  id: 'fixture-bot', title: '每日进展', objective: '整理每日进展', status: 'active',
  schedule: { kind: 'daily', timeOfDay: '18:00' }, notificationPolicy: 'minimal',
  providerId: 'relay', modelId: 'gpt-6.2-sol', reasoningEffort: 'high', temperature: 0.45, authMode: 'auto',
  nextTasks: [], upcomingSchedule: [], openInterventions: [], selectedSkillIds: [], selectedMcpServerIds: [], targetProjectIds: [],
  createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z'
});
const botCreation = ref<{ text?: string; options?: BotCreationOptions }>();
const botMessage = ref<{ id: string; text: string }>();
async function saveFixtureBot(goal: LongTermGoalDefinition, patch: Partial<LongTermGoalDefinition>) {
  if (goal.id !== existingBot.value.id) throw new Error('Unexpected Bot');
  existingBot.value = { ...existingBot.value, ...patch };
}
const openedProject = ref('');
const uploadBusy = ref(false);
const composerLoading = ref(false);
const composerGroup = ref<'local' | 'online'>();
const composerAuth = ref<AIExecutionAuthMode>('review');
const computerAccessRequested = ref(false);
const composerSkillPicker = ref(false);
const composerSkills = ref(new Set<string>());
const attachmentNames = ref<string[]>([]);
const composerImages=ref<Array<{mimeType:string;base64:string}>>([]);
const composerFiles=ref<Array<{id:string;name:string;filePath:string;fileType:string;fileSizeLabel:string;promptContent:string}>>([]);

const polishPage = ref('');
const outlineJump=ref(-1);
const longOutlineQuestions=Array.from({length:40},(_,index)=>({key:`q-${index}`,messageIndex:index,excerpt:`问题 ${index+1}`}));
const modalOpen = ref(false);
const draft = ref('');
const search = ref('');
const events = ref({pin:0,delete:0,send:0,stop:0});
const sidebarItem = {id:'ui-conversation',title:'你好',subtitle:'',searchText:'',icon:'',isActive:true,isStreaming:false,pendingAuthCount:0,unreadCount:0};
const sidebarProject = { id: 'ui-project', name: 'Sidebar project' };
const sidebarTitles = ['首页改版需求确认', '更新项目依赖', '整理本周会议纪要', '设计产品演示稿', '检查工作区权限', '导出数据看板', '比较两版配色', '安装开发工具', '同步项目进度', '优化移动端排版'];
const sidebarStart = Date.now();
const sidebarActivity: Partial<ConversationActivity>[] = [
  { isStreaming:true, pendingAuthCount:2, pending:{ask:2} },
  { isStreaming:true, pendingAuthCount:1, pending:{auth:1} },
  { unreadCount:1, outcome:'completed' },
  { isStreaming:true },
  { isStreaming:true, pendingAuthCount:1, pending:{reviewing:1} },
  { outcome:'failed', unreadCount:1 },
  { outcome:'stopped' },
  { isStreaming:true, pendingAuthCount:1, pending:{password:1} }
];
const sidebarItems = ref(Array.from({ length: 60 }, (_, index) => ({
  ...sidebarItem, ...sidebarActivity[index],
  id: `ui-conversation-${index}`,
  title: sidebarTitles[index] || `Conversation ${index + 1}`,
  createdAt: new Date(sidebarStart - index).toISOString(),
  isActive: index === 0,
  projectId: index === 0 ? sidebarProject.id : undefined,
  workspaceRootPath: index === 1 ? '/tmp/frontend' : undefined,
})));
const { projectGroupNames, setProjectGroupName, workspaceFolders, setWorkspaceFolders, rememberProjectGroups } = useConversationProjectGroupNames(ref([sidebarProject]));
rememberProjectGroups(sidebarItems.value);
const workspaceDraft = ref<{ groupId: string; name: string; rootPath: string }>();
function saveWorkspaceDraft(name: string, folders: string[]) {
  if (!workspaceDraft.value) return;
  setProjectGroupName(workspaceDraft.value.groupId, name);
  setWorkspaceFolders(workspaceDraft.value.rootPath, folders);
  workspaceDraft.value = undefined;
}
const outlineQuestions = Array.from({ length: 8 }, (_, index) => ({
  key: `outline-${index}`,
  messageIndex: index,
  excerpt: `问题 ${index + 1}`,
}));
const groupReply=ref<{author:string;text:string}|null>(null);
const messageGroupMode=ref(true);
const visibleReadIds=ref<string[]>([]);
const groupComposer=ref<InstanceType<typeof ChatInput>|null>(null);
const groupMessageList=ref<InstanceType<typeof MessageList>|null>(null);
const reportText = '## 调查结果\n\n| 内容 | 状态 |\n| --- | --- |\n| 报告 | 完成 |';
const reportToolBlock = (id: string): ChatMessageBlock => ({
  id, kind: 'tool', toolRun: { id, name: 'write_project_file', status: 'completed', progress: [] },
});
const reportMessages = ref<ChatMessage[]>([{
  id: 'report-message', role: 'assistant', content: reportText,
  blocks: [reportToolBlock('collect-inputs'), { id: 'report-text', kind: 'content', content: reportText }],
}]);
const reportLoading = ref(true);
const openedReportFile = ref('');
function toolActivity () {
  const start = Date.now() - 13000
  const blocks: ChatMessageBlock[] = []
  const calls = [
    ['patch_project_file', 'app/globals.css · 1 patches'],
    ['select_work_mode', ''],
    ['read_workspace_file', 'app/components/disk-controls.tsx:19'],
    ['run_shell_command', 'pnpm run build --filter dashboard --reporter append-only'],
    ['read_project_file', 'app/layout.tsx:1'],
    ['manage_todo_list', '']
  ]
  calls.forEach(([name, summary], index) => {
    if (index) blocks.push({ id: 'gap-' + index, kind: 'content', content: '\n\n' })
    const id = 'call-' + index
    const startedAt = start + index * 2000
    blocks.push({ id, kind: 'tool', toolRun: {
      id, name, summary, startedAt, endedAt: index === 3 ? undefined : startedAt + 1050,
      status: index === 3 ? 'running' : 'completed', progress: []
    } })
  })
  reportMessages.value = [{ id: 'activity-message', role: 'assistant', content: '', blocks }]
  reportLoading.value = true
}
function failToolActivity () {
  const message = reportMessages.value[0]
  const command = message.blocks?.find(block => block.id === 'call-3')
  if (command?.kind !== 'tool') throw new Error('Missing tool fixture')
  command.toolRun.status = 'failed'
  command.toolRun.endedAt = Date.now()
  command.toolRun.progress.push({ stage: 'error', detail: 'Build failed\nCannot find module @app/dashboard' })
}
function commandActivity () {
  const intro = '我会先确认构建入口，再运行构建并检查输出。'
  const command = {
    text: 'pnpm --filter dashboard run build --reporter append-only --config app/build.config.ts\nnode scripts/check-output.js',
    id: 'command-9ad1f880-3a97-433d-89f9-b320aa4049fb', cwd: '/workspace/dashboard'
  }
  const start = Date.now() - 6000
  const blocks: ChatMessageBlock[] = [
    { id: 'intro', kind: 'content', content: intro },
    { id: 'read', kind: 'tool', toolRun: {
      id: 'read', name: 'read_workspace_file', summary: 'app/build.config.ts', status: 'completed', progress: [],
      stats: { kind: 'lines', start: 1, end: 48 }, startedAt: start, endedAt: start + 28
    } },
    { id: 'search', kind: 'tool', toolRun: {
      id: 'search', name: 'grep_workspace', summary: 'entryPoint · app', status: 'completed', progress: [],
      stats: { kind: 'matches', count: 3 }, startedAt: start + 30, endedAt: start + 158
    } },
    { id: 'run', kind: 'tool', toolRun: {
      id: 'run', name: 'run_shell_command', status: 'completed', progress: [], command: { ...command, state: 'running' },
      startedAt: start + 200, endedAt: start + 3300
    } },
    { id: 'poll', kind: 'tool', toolRun: {
      id: 'poll', name: 'get_command_status', status: 'completed', progress: [],
      summary: command.id, command: { ...command, state: 'completed', exitCode: 0, stdout: '✓ Build complete\n18 files', stderr: 'Warning: <layout />' },
      startedAt: start + 5960, endedAt: start + 5996
    } }
  ]
  reportMessages.value = [{ id: 'command-activity', role: 'assistant', content: intro, blocks }]
  reportLoading.value = false
}
function mixedToolActivity () {
  const blocks: ChatMessageBlock[] = []
  const note = '补丁插错了位置，我重写这个文件。'
  const answer = '## 任务小结\n\n已更新打印页面和样式。'
  let time = Date.now() - 930000
  function calls (name: string, count: number, failures = 0) {
    for (let i = 0; i < count; i++) {
      const id = 'mixed-call-' + blocks.length
      blocks.push({ id, kind: 'tool', toolRun: {
        id, name, status: i < failures ? 'failed' : 'completed', startedAt: time, endedAt: time + 10000,
        progress: i < failures ? [{ stage: 'error', detail: 'Build failed' }] : [],
      } })
      time += 10000
    }
  }
  function preview (name: string, added: number) {
    blocks.push({ id: 'file-' + blocks.length, kind: 'file_preview', filePath: '/src/app/print/' + name,
      lineCount: 120, added, removed: 1, active: false })
  }
  calls('read_project_file', 13)
  blocks.push({ id: 'todo', kind: 'todo', items: [] })
  calls('run_shell_command', 11, 2)
  calls('write_project_file', 2)
  preview('print.css', 12)
  blocks.push({ id: 'thought', kind: 'thinking', text: '检查页面。', startedAt: time - 1000, endedAt: time })
  preview('page.tsx', 7)
  calls('write_project_file', 1)
  preview('page.tsx', 3)
  calls('run_shell_command', 8, 1)
  blocks.push({ id: 'note', kind: 'content', content: note })
  calls('write_project_file', 1)
  preview('print.css', 16)
  calls('run_shell_command', 32, 11)
  calls('web_search', 20)
  calls('manage_todo_list', 5)
  blocks.push({ id: 'answer', kind: 'content', content: answer })
  reportMessages.value = [{ id: 'mixed-activity', role: 'assistant', content: note + '\n\n' + answer, blocks }]
  reportLoading.value = false
}
const groupMessages=ref<ChatMessage[]>([
 ...Array.from({length:8},(_,index)=>({role:'assistant',speakerKind:'agent' as const,id:`history-${index}`,content:'历史 Agent 消息，用于验证滚动定位。'.repeat(8)})),
 {role:'assistant',id:'online:remote',speakerKind:'human',speakerName:'远端成员',content:'真人消息气泡',online:{groupId:'ui-group',messageId:'remote',senderPeerId:'peer-ui',selfPeerId:'ui-self',reactions:[{peerId:'peer-ui',name:'远端成员',emoji:'👍',active:true}],receipts:[]},blocks:[{id:'remote-content',kind:'content',content:'真人消息气泡'},{id:'remote-image',kind:'online_group_attachment',groupId:'ui-group',attachment:{id:'image-ui',name:'preview.svg',mimeType:'image/svg+xml',size:100,sha256:'',sourcePeerId:'peer-ui'}}]},
 {role:'assistant',id:'online:agent',speakerKind:'agent',speakerName:'Agent',content:'Agent 分析结果',online:{groupId:'ui-group',messageId:'agent',senderPeerId:'peer-ui',receipts:[]}},
 {role:'user',id:'online:self',speakerKind:'human',speakerName:'我',content:'我的消息',online:{groupId:'ui-group',messageId:'self',senderPeerId:'ui-self',reply:{messageId:'remote',author:'远端成员',text:'真人消息气泡',image:{id:'image-ui',name:'preview.svg',mimeType:'image/svg+xml',size:100,sha256:'',sourcePeerId:'peer-ui'}},receipts:[{peerId:'peer-ui',name:'远端成员',status:'read'},{peerId:'offline-peer',name:'离线成员',status:'failed',error:'network unavailable'}]}}
]);
function fixtureReact({message,emoji,active}: {message: ChatMessage; emoji: string; active: boolean}) {
  const online = groupMessages.value.find(row => row.id === message.id)?.online
  if (!online) return
  const rows = (online.reactions || []).filter(r => r.peerId !== 'ui-self' || r.emoji !== emoji)
  online.reactions = active ? [...rows, {peerId:'ui-self',name:'我',emoji,active:true}] : rows
}
const category = ref("general");
const settingsLink = ref("");
const execution = ref(false);
const confirm = ref(false);
async function sendPopMessage() {
  // Online groups reconcile by replacing the timeline, not pushing into it.
  groupMessages.value=[...groupMessages.value,{role:'user',id:`pop-${groupMessages.value.length}`,content:draft.value,speakerKind:'human'}];
  draft.value='';groupReply.value=null;
  await nextTick();groupMessageList.value?.scrollToBottom();
}
onMounted(() => {
  Object.assign(window, {
    __businessTest: {
      updateStreamAnswer,
      confirmClarification: (text: string) => confirmSteering('live-chat', text),
      finishClarifications: () => finishSteering('live-chat'),
      setChatHistory: (messages: ChatMessage[]) => {
        streamMessages.value = [...messages, streamMessages.value.at(-1)!]
      },
      setOfflineMemberOnline:(online:boolean)=>{rosterOnlinePeers.value=online?['peer-ui','peer-offline']:['peer-ui']},
      markdownStreaming:(value:boolean)=>{markdownStreaming.value=value},
      prepareBrowserNavigation,
      browserNavEvents:()=>browserNavEvents,
      setBrowserInteractive: (active: boolean) => { browserInteractive.value = active },
      outlineJump:()=>outlineJump.value,
      polish: (page: string) => {polishPage.value=page;modalOpen.value=page==='online';iconPickerOpen.value=page==='icon-picker'},
      savedProjectIcon: () => savedProjectIcon.value,
      pickerIcon: () => pickerIcon.value,
      windowEvents: () => ({...windowEvents.value}),
      longIslandTitle: (value: boolean) => {longIslandTitle.value=value},
      workspace: () => workspaceOpen.value,
      drawer: (value: boolean) => {drawerOpen.value=value},
      uploadBusy: (value: boolean) => {uploadBusy.value=value},
      attachmentNames: () => [...attachmentNames.value],
      composerAttachments:(mode:string)=>{
        composerImages.value=mode==='none'?[]:[{mimeType:'image/svg+xml',base64:'data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#5262b3"/></svg>')}];
        composerFiles.value=mode==='mixed'?[{id:'ui-doc',name:'notes.md',filePath:'',fileType:'text',fileSizeLabel:'1 KB',promptContent:'notes'}]:[];
      },
      events: () => ({...events.value}),
      computerAccessRequested: () => computerAccessRequested.value,
      setComposerGroup: (group?: 'local' | 'online') => { composerGroup.value = group },
      loading: (value: boolean) => { composerLoading.value = value },
      addReportTool: () => { reportMessages.value[0].blocks?.push(reportToolBlock('write-report')); },
      finishReport: () => {
        const message = reportMessages.value[0];
        const summary = '## 任务小结\n\n已生成报告。';
        message.blocks?.push(
          { id: 'report-file', kind: 'file_preview', filePath: '/tmp/report.md', lineCount: 6, added: 6, removed: 0, active: false },
          { id: 'report-summary', kind: 'content', content: summary },
        );
        message.content = `${reportText}\n\n${summary}`;
        reportLoading.value = false;
      },
      openedReportFile: () => openedReportFile.value,
      toolActivity, failToolActivity, commandActivity, mixedToolActivity,
      toolTrace (blocks: ChatMessageBlock[], turnDurationMs?: number, loading = false) {
        reportMessages.value = [{ id: 'trace-activity', role: 'assistant', modelLabel: 'GPT-5.4', content: '', blocks, turnDurationMs }]
        reportLoading.value = loading
      },
      longTextMessages:()=>{
        groupMessages.value.push(...(['assistant','user'] as const).map((role,index)=>({role,id:`long-text-${index}`,content:'https://github.com/RZfive/WorldBase/pull/115 小窗口中的多行消息测试。'.repeat(4),speakerKind:'human' as const,speakerName:'测试成员',
          online:{groupId:'ui-group',messageId:`long-text-${index}`,senderPeerId:role==='user'?'ui-self':'peer-text',receipts:[]}})));
      },
      imageOnlyMessages:()=>{
        const attachment=groupMessages.value.find(message=>message.id==='online:remote')!.blocks!.find(block=>block.kind==='online_group_attachment')!;
        groupMessages.value.push(...(['assistant','user'] as const).map((role,index)=>({role,id:`image-only-${index}`,content:'',speakerKind:'human' as const,speakerName:'图片发送者',
          online:{groupId:'ui-group',messageId:`image-only-${index}`,senderPeerId:role==='user'?'ui-self':'peer-image',receipts:[]},
          blocks:[{...attachment,id:`image-only-block-${index}`}]})));
      },
      groupImagePreview:(url?:string)=>{
        const block=groupMessages.value.find(message=>message.id==='online:remote')?.blocks?.find(block=>block.kind==='online_group_attachment');
        if(block?.kind==='online_group_attachment') block.previewUrl=url;
      },
      appendHumanSequence:()=>{
        groupMessages.value.push(...['peer-a','peer-a','peer-b'].map((peer,index)=>({
          role:'assistant',id:`sequence-${index}`,speakerKind:'human' as const,speakerName:'同名成员',content:`连续消息 ${index}`,
          online:{groupId:'ui-group',messageId:`sequence-${index}`,senderPeerId:peer,receipts:[]}
        })))
      },
      popSend:async(text:string)=>{draft.value=text;await nextTick();await sendPopMessage()},
      cancelPop:()=>window.dispatchEvent(new WheelEvent('wheel',{deltaY:-100})),
      replaceGroupSnapshot:()=>{groupMessages.value=[...groupMessages.value,{role:'assistant',id:`snapshot-${groupMessages.value.length}`,speakerKind:'human',speakerName:'远端成员',content:'快照新增消息'}]},
      appendIncomingHuman:()=>{groupMessages.value.splice(groupMessages.value.length-1,0,{role:'assistant',id:`incoming-${groupMessages.value.length}`,speakerKind:'human',speakerName:'远端成员',content:'按时间排序插入的新消息也从左下展开'})},
      memberEdits:()=>memberEditCount.value,
      groupBottom:()=>groupMessageList.value?.scrollToBottom(),
      appendGroupMessage:(sent=false)=>{
        groupMessages.value.push({role:sent?'user':'assistant',id:`appended-${groupMessages.value.length}`,content:sent?'新发出的消息':'后台新消息',speakerKind:sent?'human':'agent'});
        if(sent) void nextTick(()=>groupMessageList.value?.scrollToBottom());
      },
      reconcileGroupMessages:()=>{groupMessages.value=JSON.parse(JSON.stringify(groupMessages.value))},
      groupReply:()=>groupReply.value,
      messageGroupMode:(value:boolean)=>{messageGroupMode.value=value},
      readIds:()=>visibleReadIds.value,
      setDraft: (value: string) => { draft.value = value },
      draft: () => draft.value,
      openedSettingsLink: () => settingsLink.value,
      openedProject: () => openedProject.value,
      titleAction: () => titleAction.value,
      temperature: () => tuningTemperature.value,
      bot: () => ({ goal: existingBot.value, creation: botCreation.value, message: botMessage.value }),
      suggestions: () => { suggestions.value = true },
      suggestionSnapshot: () => structuredClone(snapshot),
      suggestionEvents: () => suggestionEvents,
      category: (value: string) => {
        execution.value = false;
        category.value = value;
      },
      execution: () => {
        execution.value = true;
      },
      confirm: () => {
        confirm.value = true;
      },
    },
  });
});
</script>
<template>
  <div v-if="polishPage==='streaming'" class="streaming-fixture" style="height:100vh; display:flex; flex-direction:column"><MessageList :messages="streamMessages" :is-loading="streamLoading" :file-preview="{active:false,filePath:'',lineCount:0,added:0,removed:0}" :readonly="true" @open-file-path="openedReportFile = $event" /></div>
  <div v-if="polishPage==='markdown'" class="markdown-fixture">
    <!-- This standalone block normally inherits its tooltip provider from MessageList. -->
    <TooltipProvider>
      <ContentBlock :block="{id:'markdown-showcase',kind:'content',content:markdownSample}" role="assistant"
        :message-index="0" :block-index="0" :is-streaming-block="markdownStreaming" :message-text="markdownSample"
        @open-mermaid-preview="code=>markdownPreview={code}" />
    </TooltipProvider>
    <MermaidPreviewDialog :diagram="markdownPreview" @close="markdownPreview=null" />
  </div>
  <div v-else-if="polishPage==='outline'" class="polish-outline">
    <div class="polish-outline-copy">这段靠近大纲的正文仍可选择和复制。</div>
    <QuestionOutline :questions="outlineQuestions" @jump="payload=>outlineJump=payload.messageIndex" />
  </div>
  <div v-else-if="polishPage==='outline-long'" style="position:relative;height:100%"><QuestionOutline :questions="longOutlineQuestions" @jump="payload=>outlineJump=payload.messageIndex" /></div>
  <BrowserWebView v-else-if="polishPage==='browser-navigation'" app-id="browser-test" url="https://example.test/second" title="Test page" :interactive="browserInteractive" closable @close="browserNavEvents.close++" />
  <div v-else-if="polishPage==='group-header'" class="group-header-fixture">
    <div class="header-underlay">{{ '透明渐变模糊 · ABCDEFGH · '.repeat(300) }}</div>
    <ChatHeader class="fixture-chat-header" context-label="群聊" context-detail="" :available-channel-bindings="[]" selected-channel-binding-id="" :workspace-visible="false" />
    <GroupMembersPanel class="fixture-members" :group="headerGroup" :agents="[]" :online-group="rosterGroup" :online-identity="settingsIdentity" :online-user-ids="rosterOnlinePeers" @edit-identity="memberEditCount++" />
  </div>
  <div v-else-if="polishPage==='group-layering'" class="group-header-fixture">
    <ChatHeader class="fixture-chat-header" context-label="群聊" context-detail="" :available-channel-bindings="[]" selected-channel-binding-id="" :workspace-visible="false" />
    <GroupMembersPanel class="fixture-members" :group="headerGroup" :agents="[]" :online-group="rosterGroup" :online-identity="settingsIdentity" />
    <div class="fixture-settings-slot"><OnlineGroupSettingsDialog :open="true" :group="settingsGroup" :identity="settingsIdentity" /></div>
  </div>
  <div v-else-if="polishPage==='group-messages'" class="group-messages-fixture chat-main">
    <MessageList ref="groupMessageList" :messages="groupMessages" :is-loading="false" :file-preview="{active:false,filePath:'',lineCount:0,added:0,removed:0}" :group-mode="messageGroupMode" :readonly="true" @mention-author="message=>groupComposer?.insertMention('@'+message.speakerName)" @react-message="fixtureReact" @reply-message="message=>{groupReply={author:message.speakerName||'',text:getMessageReplyText(message)}}" @read-online-messages="ids=>visibleReadIds=ids" />
    <div class="fixture-bottom-dock"><ChatInput ref="groupComposer" :online-group-mode="true" @send="sendPopMessage" v-model="draft" :reply-preview="groupReply" @cancel-reply="groupReply=null" :is-loading="false" :pending-images="composerImages" :pending-files="composerFiles" :is-uploading-files="false" upload-feedback="" :workspace-visible="false" auth-mode="strict" /></div>
  </div>
  <div v-else-if="polishPage === 'report-output'" class="group-messages-fixture chat-main">
    <MessageList :messages="reportMessages" :is-loading="reportLoading" :file-preview="{active:false,filePath:'',lineCount:0,added:0,removed:0}" @open-file-path="openedReportFile = $event" />
  </div>
  <OnlineGroupSettingsDialog v-else-if="polishPage === 'group-policy'" :open="true" :group="settingsGroup" :identity="settingsIdentity" />
  <OnlineGroupSettingsDialog v-else-if="polishPage === 'group-policy-member'" :open="true" :group="memberSettingsGroup" :identity="settingsIdentity" />
  <div v-else-if="polishPage === 'local-worker-invite'" class="group-header-fixture">
    <div class="fixture-settings-slot">
      <LocalGroupSettingsDialog :open="localSettingsOpen" :group="localSettingsGroup" :workers="localSettingsGroup.localWorkers"
        auth-mode="strict" @close="localSettingsOpen = false" @changed="localSettingsGroup = $event" />
    </div>
  </div>
  <OnlineGroupAddAgentDialog v-else-if="polishPage === 'online-worker-invite'" :open="true" :group="settingsGroup"
    :identity="settingsIdentity" :agents="[registeredCliAgent]" :cli-profiles="[cliFixtureProfile]" cli-checked cli-installed />
  <div v-else-if="polishPage === 'tool-options'" style="width:220px;margin:24px">
    <MultiSelectDropdown v-model="selectedTools" label="允许使用的工具" :options="toolOptions" />
  </div>
  <LongTermGoalPanel v-else-if="polishPage === 'bot-create' || polishPage === 'bot-chat'"
    :goal="polishPage === 'bot-chat' ? existingBot : null" :snapshot="null" :auto-open-create="polishPage === 'bot-create'"
    :providers="botProviders" active-provider-id="lite" selected-model="deepseek-v4.1-flash-1214"
    :save-settings="saveFixtureBot" @save-goal="saveFixtureBot"
    @create="(text, options) => { botCreation = { text, options } }"
    @send-message="(id, text) => { botMessage = { id, text } }" />
  <div v-else-if="polishPage === 'thread-memory'" class="tuning-fixture">
    <ChatHeader context-label="" :show-context-label="false" context-detail="" :available-channel-bindings="[]" selected-channel-binding-id="">
      <template #team><ConversationMemoryMenu :control="fixtureMemory" @manage="category = 'memory'; polishPage = ''" /></template>
    </ChatHeader>
  </div>
  <div v-else-if="polishPage === 'model-tuning'" class="tuning-fixture">
    <ChatHeader context-label="主 Agent" :show-context-label="false" context-detail="" :available-channel-bindings="[]" selected-channel-binding-id="">
      <template #title>
        <ConversationTitleMenu :conversation="tuningConversation" :pinned="tuningPinned" @toggle-pin="tuningPinned = !tuningPinned"
          :rename="async (_, title) => { tuningConversation.title = title; return true }"
          can-fork :fork="async () => { titleAction = 'fork'; return 'fork-1' }"
          can-open-project @open-with="titleAction = $event" />
      </template>
    </ChatHeader>
    <ChatInput v-model="draft" :is-loading="false" :pending-images="[]" :pending-files="[]" :is-uploading-files="false"
      upload-feedback="" :workspace-visible="false" auth-mode="strict"
      :model-picker="{ providers: tuningProviders, activeProviderId: tuningSelection.providerId, selectedModel: tuningSelection.model,
        showTuning: true, reasoningStrength: tuningLevel, persistentReasoning: tuningPersistent, temperature: tuningTemperature,
        reasoningEffortOptions: tuningSelection.model === 'gpt-6.3-astra' ? ['low', 'medium', 'high', 'xhigh', 'max', 'persistent'] : undefined }"
      @select-provider-model="tuningSelection = $event; changeTuningLevel('max')"
      @update:reasoning-strength="changeTuningLevel" @update:temperature="tuningTemperature = $event"
      @open-project="openedProject = $event" />
  </div>
  <div v-else-if="polishPage === 'workspace-motion'" class="workspace-motion" :class="{open:drawerOpen}">
    <div class="motion-chat"><div class="motion-header">工具栏</div><div class="motion-text" :style="{width: `calc(100vw - ${drawerOpen ? 360 : 0}px - 40px)`}">{{ '聊天内容 '.repeat(80) }}</div><div class="motion-composer">输入框</div></div>
    <WorkspacePanel :visible="drawerOpen" :tabs="[]" :workspace-width="360" @close="drawerOpen=false" />
  </div>
  <div v-else-if="polishPage === 'island'" class="island-regression">
    <DockBar current-view="chat" :show-launchpad="false" :running-apps="new Map()" :pinned-apps="[]" :embedded-project-id="null" />
    <TitleBar floating view-label="对话" :context-title="longIslandTitle ? '很长的对话标题'.repeat(30) : '新对话'" :is-maximized="windowMaximized" @close="windowEvents.close++" @minimize="windowEvents.minimize++" @maximize="windowEvents.maximize++; windowMaximized = !windowMaximized" />
    <div class="island-body"><button class="island-underlay" @click="windowEvents.underlay++">底层操作</button></div>
  </div>
  <div v-else-if="polishPage === 'icons'" class="icon-regression">
    <div v-for="name in UI_ICON_CHOICES" :key="name" class="svg-choice"><UiIconText :text="`svg:${name}`" /></div>
    <div v-for="(name,legacy) in EMOJI_ICON_NAMES" :key="legacy" class="legacy-icon"><UiIconText :text="`${legacy} ${name}`" /></div>
    <div class="icon-user-content">用户消息 👋 不转换</div>
    <UiIconPicker v-model="pickerIcon" />
  </div>
  <ProjectAppearanceDialog v-else-if="polishPage === 'icon-picker'" :visible="iconPickerOpen" :project="{id:'svg-test',name:'SVG 图标测试',type:'frontend',icon:'🎨'}" @save="payload => {savedProjectIcon = payload.icon;iconPickerOpen=false}" @cancel="iconPickerOpen=false" />
  <div v-else-if="polishPage === 'components'" class="polish-components">
    <div class="polish-sidebar"><ConversationSidebarItemCard :item="sidebarItem" variant="conversation" compact show-pin show-delete @pin="events.pin++" @delete="events.delete++" /></div>
    <Input variant="search" v-model="search" placeholder="搜索任务名称或指令" aria-label="测试搜索" />
    <ChatHeader context-label="测试对话" context-detail="" :available-channel-bindings="[]" selected-channel-binding-id="" :workspace-visible="workspaceOpen" @toggle-workspace="workspaceOpen = !workspaceOpen" />
    <ChatInput v-model="draft" :is-loading="composerLoading" :active-stream-session-id="composerLoading ? 'live-chat' : undefined"
      :is-group-conversation="!!composerGroup" :online-group-mode="composerGroup === 'online'" :selected-group-id="composerGroup"
      :pending-images="composerImages" :pending-files="composerFiles" :is-uploading-files="uploadBusy" upload-feedback="" :workspace-visible="false"
      :model-picker="{ providers: tuningProviders, activeProviderId: 'lite', selectedModel: 'deepseek-v4.1-flash', showTuning: true, reasoningStrength: 'max' }"
      allow-full-access v-model:auth-mode="composerAuth" :computer-use-permission-granted="false" @toggle-computer-use="computerAccessRequested = true"
      :available-skills="[{ id: 'review', name: '代码审查' }]" :active-skill-ids="composerSkills"
      :show-skill-picker="composerSkillPicker" @toggle-skill-picker="composerSkillPicker = !composerSkillPicker"
      @toggle-skill="id => composerSkills.has(id) ? composerSkills.delete(id) : composerSkills.add(id)"
      @send="events.send++" @stop="events.stop++" @add-attachments="files => attachmentNames = files.map(file => file.name)" />
  </div>
  <div v-else-if="polishPage === 'sidebar-group'" class="polish-sidebar" style="width:280px"><ConversationSidebarItemCard :item="{...sidebarItem,id:'fixture-group',title:'来聊天了',groupType:'online',humanCount:5,agentCount:4,subtitle:'5 位真人 · 4 个 Agent'}" variant="group" /></div>
  <div v-else-if="polishPage === 'sidebar'" class="polish-full-sidebar">
    <ConversationSidebar :agent-items="[]" :group-items="[]" :show-online-groups="true" :long-term-goal-items="[]" :conversation-items="sidebarItems" :project-items="[sidebarProject]" :conversation-list-loaded="true" :grouping-mode="groupingMode" @update:grouping-mode="groupingMode = $event"
      :workspace-folders="workspaceFolders" :project-group-names="projectGroupNames" @update-project-group-name="setProjectGroupName"
      @edit-workspace="(groupId, name, rootPath) => workspaceDraft = { groupId, name, rootPath }"
      @rename-conversation="(id, title) => sidebarItems = sidebarItems.map(item => item.id === id ? { ...item, title } : item)"
      @delete-conversation="id => sidebarItems = sidebarItems.filter(item => item.id !== id)" />
    <WorkspaceFoldersDialog v-if="workspaceDraft" :name="workspaceDraft.name" :root-path="workspaceDraft.rootPath"
      :additional-roots="workspaceFolders[workspaceDraft.groupId] || []" @save="saveWorkspaceDraft" @close="workspaceDraft = undefined" />
  </div>
  <PluginWorkbench v-else-if="polishPage === 'studio'" :plugin-id="creativeCanvasManifest.id">
    <template #workspace-tools>
      <UiButton variant="secondary" size="sm" class="test-canvas-workspace" :aria-expanded="studioWorkspaceOpen" @click="studioWorkspaceOpen = !studioWorkspaceOpen">
        <UiIcon name="globe" /> 工作区
      </UiButton>
    </template>
    <template #workspace>
      <WorkspacePanel compact isolated :visible="studioWorkspaceOpen" :tabs="[]" :workspace-width="studioWorkspaceWidth"
        @close="studioWorkspaceOpen = false" @update-width="studioWorkspaceWidth = $event" />
    </template>
  </PluginWorkbench>
  <ScheduledTasksPanel v-else-if="polishPage === 'scheduled'" />
  <GroupEntries v-else-if="polishPage === 'group-entries'" />
  <OnlineGroupsDialog v-else-if="polishPage === 'online'" :open="modalOpen" @close="modalOpen=false" />
  <div v-else-if="suggestions" class="suggestion-regression">
    <EmptyStateSuggestions :snapshot="snapshot"
      @pick="item => suggestionEvents.push('pick:' + item.id)"
      @dismiss="item => suggestionEvents.push('dismiss:' + item.id)"
      @refresh-card="item => suggestionEvents.push('swap:' + item.id)"
      @refresh="suggestionEvents.push('refresh')" />
  </div>
  <ExecutionPanel v-else-if="execution" />
  <AISettings v-else :initial-category="category" provider-template="openai" @open-web-link="settingsLink = $event" />
  <ConfirmDialog
    :visible="confirm"
    message="确认删除测试项目？"
    @confirm="confirm = false"
    @cancel="confirm = false"
  />
</template>

<style>
.suggestion-regression { height:100%; display:flex; align-items:center; justify-content:center; background:var(--app-chat-canvas); }
</style>

<style>
.group-header-fixture {position:relative;height:100%;overflow:hidden;background:var(--ui-canvas);}
.header-underlay {position:absolute;inset:0;font:18px/22px sans-serif;color:var(--ui-ink);}
.group-header-fixture .fixture-chat-header {position:absolute;inset:0 0 auto;z-index:2;}
.fixture-settings-slot {position:absolute;right:0;top:44px;bottom:0;width:400px;z-index:10;}
.fixture-members {position:absolute;right:0;top:44px;bottom:0;width:292px;}
.group-messages-fixture {position:relative;display:flex;flex-direction:column;height:100%;background:var(--ui-canvas);}
.group-messages-fixture {--chat-input-card-inset:100px;}
.fixture-bottom-dock {position:absolute;inset:auto 0 0;pointer-events:none;}
.fixture-bottom-dock > * {pointer-events:auto;}
.polish-components {box-sizing:border-box;overflow:hidden;position:relative;display:flex;flex-direction:column;justify-content:center;gap:32px;height:100%;max-width:850px;margin:auto;padding:32px;background:var(--ui-canvas);}
.polish-sidebar {width:260px;}
.polish-components .chat-input {position:absolute;left:0;bottom:0;width:100%;}
.tuning-fixture { display:flex; flex-direction:column; justify-content:space-between; height:100vh; background:var(--ui-canvas); }
</style>

<style>.polish-full-sidebar {display:flex;width:260px;height:100%;background:var(--ui-canvas);}</style>
<style>.polish-outline {position:relative;width:100%;height:100%;background:var(--ui-canvas);}.polish-outline-copy {position:absolute;right:30px;top:50%;transform:translateY(-50%);color:var(--ui-ink);user-select:text;}</style>
<style>.icon-regression {display:flex;flex-wrap:wrap;gap:16px;padding:32px;align-content:start;background:var(--ui-canvas);height:100%;color:var(--ui-ink);}.svg-choice {font-size:24px;}.legacy-icon {font-size:13px;}.icon-user-content {width:100%;}</style>
<style>.island-regression {--dock-width:56px;--dock-top-inset:32px;display:flex;position:relative;height:100%;background:var(--ui-canvas);}.island-body {flex:1;position:relative;height:100%;}.island-underlay {position:absolute;right:8px;top:8px;}</style>
<style>.workspace-motion {position:relative;display:grid;grid-template-columns:minmax(640px,1fr) minmax(0,auto);height:100%;overflow:hidden;background:var(--ui-canvas);}.workspace-motion .motion-chat {grid-column:1;grid-row:1;min-width:0;overflow:hidden;}.motion-header,.motion-composer {width:100%;height:48px;background:var(--ui-composer);}.motion-text {margin:20px;}.motion-composer {position:absolute;bottom:0;width:inherit;}.workspace-motion .workspace-panel {grid-column:2;grid-row:1;justify-self:end;}</style>

<style>
.markdown-fixture {height:100%; overflow:auto; padding:40px max(24px,calc((100% - 860px)/2)); background:var(--app-chat-canvas);}
.markdown-fixture .message-output {font-size:14px;}
</style>

import { appendSubagentDraft } from './components/chat/subagent-progress'
import { subagentPreview } from '../../tests/ui/subagent-preview'
import { createApp, defineComponent, h, ref } from 'vue'
import '../style.css'
import { i18n } from './i18n'
import ConversationSidebar from './components/chat/layout/ConversationSidebar.vue'
import ConversationTitleMenu from './components/chat/layout/ConversationTitleMenu.vue'
import ChatHeader from './components/chat/layout/ChatHeader.vue'
import MessageList from './components/chat/messages/MessageList.vue'
import ChatInput from './components/chat/layout/ChatInput.vue'
import { acknowledgeSteering, beginSteering } from './components/chat/panel/steering-queue'
import { useChatDock } from './components/chat/layout/useChatDock'
import ChatAttentionPanel from './components/chat/layout/ChatAttentionPanel.vue'
import WorkspacePanel from './components/workspace/WorkspacePanel.vue'
import { provideSubagentWorkspace } from './components/workspace/subagent-workspace'
import { activateWorkspaceTab, ensureWorkspaceTab, removeWorkspaceTab, workspaceStore } from './components/workspace/workspace-store'
import CodingDiffTab from './components/workspace/tabs/CodingDiffTab.vue'
import type { ChatMessage } from './components/chat/types'
import type { AIExecutionAuthMode, ReasoningStrength } from './components/chat/panel/types'
import type { CodingDiffState, CodingStatus } from '../shared/coding-status-types.js'
import { sharedChatPanelState } from './components/chat/panel/shared-state'
import type { AgentSidebarItem, ConversationSidebarItem, GroupSidebarItem, LongTermGoalSidebarItem } from './components/chat/layout/ConversationSidebar.types'

document.documentElement.dataset.theme = 'light'
const agentItems: AgentSidebarItem[] = [{ id:'a1', conversationId:'c1', title:'前端工程师', subtitle:'settings 表格虚拟滚动 · 进行中', searchText:'', icon:'', modelId:'', providerName:'', modelOptions:[], isStreaming:true, pendingAuthCount:0, unreadCount:0, isActive:false }]
const groupItems: GroupSidebarItem[] = []
const goalItems: LongTermGoalSidebarItem[] = []
const conversationItems: ConversationSidebarItem[] = [
  { id:'c1', title:'settings 表格虚拟滚动', subtitle:'刚刚', searchText:'', icon:'', isStreaming:true, pendingAuthCount:0, unreadCount:0, isActive:true, isPinned:true },
  { id:'c2', title:'周报数据看板', subtitle:'昨天', searchText:'', icon:'', isStreaming:false, pendingAuthCount:0, unreadCount:0, isActive:false },
  { id:'c3', title:'登录跳转修复', subtitle:'9 月 15 日', searchText:'', icon:'', isStreaming:false, pendingAuthCount:0, unreadCount:0, isActive:false }
]
const messages: ChatMessage[] = [
  { id:'m1', role:'user', content:'把 settings 页的表格换成虚拟滚动。' },
  { id:'m2', role:'assistant', speakerName:'前端工程师', modelLabel:'Opus 4.8', content:'', blocks:[
    { id:'t1', kind:'thinking', text:'正在定位表格渲染瓶颈，并核对排序状态的存储位置。', startedAt: Date.now() - 14000, endedAt: Date.now() - 12000 },
    { id:'tool1', kind:'tool', toolRun:{ id:'r1', name:'read_current_page', status:'completed', startedAt: Date.now() - 12000, endedAt: Date.now() - 9000, progress:[{stage:'读取当前页面',detail:'定位到 settings/Table.vue'}] } },
    { id:'tool1b', kind:'tool', toolRun:{ id:'r1b', name:'grep_search', status:'completed', startedAt: Date.now() - 9000, endedAt: Date.now() - 6000, progress:[{stage:'检索列表项',detail:'匹配 3 处可优化点'}] } },
    { id:'w1', kind:'web_search', query:'best lightweight CI/CD docker build push deploy self-hosted 2025', engine:'web', results:[
      { rank:1, title:'Gitea Actions + Woodpecker on a single box', url:'https://example.com/a', snippet:'…', source:'example.com' },
      { rank:2, title:'Coolify vs Dokku for CI', url:'https://example.com/b', snippet:'…', source:'example.com' }
    ] },
    { id:'w2', kind:'web_search', query:'自建服务器 docker 镜像 CI/CD 流水线 平台推荐', engine:'web', results:[
      { rank:1, title:'云效 CODING GitHub Actions 对比', url:'https://example.com/c', snippet:'…', source:'example.com' }
    ] },
    { id:'t1b', kind:'thinking', text:'比较候选方案的维护成本与部署体验，选定 Gitea Actions。', startedAt: Date.now() - 6000, endedAt: Date.now() - 3000 },
    { id:'c21', kind:'content', content:'已定位瓶颈：1 万行全量 DOM。方案：只渲染可视区 ±10 行。' }
  ] },
  { id:'m3', role:'user', content:'排序状态切视图后会丢吗？' },
  { id:'m4', role:'assistant', speakerName:'前端工程师', modelLabel:'Opus 4.8', content:'排序与筛选写入 URL query，切回默认视图可恢复。', blocks:[
    { id:'t4', kind:'thinking', text:'排序状态需要持久化到 URL，同时保留默认视图恢复路径。' },
    { id:'tool4', kind:'tool', toolRun:{ id:'r4', name:'edit_project_file', status:'completed', progress:[{stage:'编辑 settings/Table.vue',detail:'排序参数写入 query'}] } },
    { id:'c4', kind:'content', content:'排序与筛选写入 URL query，切回默认视图可恢复。\n\n```ts\nconst visibleRows = rows.slice(start, end)\n```' }
  ] },
  { id:'m5', role:'user', content:'什么时候能看到性能数据？' },
  { id:'m6', role:'assistant', speakerName:'前端工程师', modelLabel:'Opus 4.8', content:'回归脚本跑完就发给你，预计 10 分钟内。', blocks:[
    { id:'c6', kind:'content', content:'回归脚本跑完就发给你，预计 10 分钟内。' },
    { id:'tool2', kind:'tool', toolRun:{ id:'r2', name:'run_project_command', status:'running', startedAt: Date.now() - 21000, progress:[{stage:'运行性能回归',detail:'npx vitest run bench'}] } }
  ] }
]

const codingStatus: CodingStatus = {
  phase: 'repair',
  repairRound: 1,
  maxRepairRounds: 3,
  verificationAttempts: 2,
  changedFiles: ['src/components/Table.vue', 'src/lib/virtual.ts'],
  commands: [{
    kind: 'typecheck',
    program: 'pnpm',
    args: ['run', 'typecheck'],
    exitCode: 2,
    timedOut: false,
    cancelled: false,
    durationMs: 8420,
    stdout: '> tsc --noEmit\n',
    stderr: "src/components/Table.vue(42,9): error TS2339: Property 'visibleRows' does not exist on type 'TableState'."
  }],
  diagnostics: [
    { severity: 'error', message: "Property 'visibleRows' does not exist on type 'TableState'.", code: 'TS2339', file: 'src/components/Table.vue', line: 42, column: 9, confidence: 0.95 },
    { severity: 'error', message: "Cannot find name 'rowHeight'.", code: 'TS2304', file: 'src/lib/virtual.ts', line: 18, column: 22, confidence: 0.95 },
    { severity: 'warning', message: "React Hook useMemo has a missing dependency: 'rows'.", code: 'react-hooks/exhaustive-deps', file: 'src/components/Table.vue', line: 61, column: 5, confidence: 0.8 }
  ],
  dependencyIssues: [],
  repairInstructions: ['Add visibleRows to TableState.', "Declare or import rowHeight in virtual.ts."],
  stopReason: 'verificationFailed',
  summary: '2 errors, 1 warning',
  updatedAt: Date.now()
}

const codingDiff: CodingDiffState = {
  files: [{
    filePath: 'src/components/Table.vue',
    operationCount: 2,
    changes: [{
      operation: 'edit',
      before: "const rows = computed(() => props.rows)\nconst rendered = rows.value",
      after: "const rows = computed(() => props.rows)\nconst visibleRows = computed(() => rows.value.slice(start.value, end.value))"
    }, {
      operation: 'edit',
      before: 'watch(() => props.sortKey, resetScroll)',
      after: 'watch(() => [props.sortKey, props.sortDirection], resetScroll)'
    }]
  }, {
    filePath: 'src/lib/virtual.ts',
    operationCount: 1,
    changes: [{
      operation: 'edit',
      before: 'const ROW_HEIGHT = 32',
      after: 'const ROW_HEIGHT = 36'
    }]
  }],
  updatedAt: Date.now()
}

const blockedCodingStatus: CodingStatus = {
  ...codingStatus,
  phase: 'blocked',
  repairRound: 3,
  diagnostics: [
    ...codingStatus.diagnostics,
    { severity: 'warning', message: 'Table virtualization may still drop sorted rows on resize.', code: 'WB-TABLE-02', file: 'src/components/Table.vue', line: 88, column: 3, confidence: 0.42 }
  ],
  stopReason: 'maxRepairRounds',
  summary: '2 errors remain after 3 repair rounds',
  updatedAt: Date.now()
}

const App = defineComponent({
  setup () {
    const text = ref('')
    // ?busy=1 renders the running state (runtime bar + amber/stop key),
    // ?auth=1 additionally shows the auth strip in the attention zone —
    // handy for eyeballing the attention-zone anchoring against the
    // taller input card.
    const params = new URLSearchParams(window.location.search)
    const busy = params.get('busy') === '1'
    const auth = params.get('auth') === '1'
    const ask = params.get('ask') === '1'
    // ?coding=1 previews an active run; ?coding=blocked previews the
    // retryable failed state (including a low-confidence suggestion).
    const codingParam = params.get('coding')
    const coding = codingParam === '1' || codingParam === 'blocked' || codingParam === 'failed'
    const codingBlocked = codingParam === 'blocked' || codingParam === 'failed'
    const codingLoading = coding && !codingBlocked
    const previewCodingStatus = codingBlocked ? blockedCodingStatus : codingStatus
    const previewConversationId = 'c1'
    if (coding) {
      sharedChatPanelState.codingStatusByConversation.set(previewConversationId, previewCodingStatus)
      sharedChatPanelState.codingDiffByConversation.set(previewConversationId, codingDiff)
    }
    // ?coding=1 exposes the real diagnostics tab; switch to the diff tab to
    // exercise the new per-file open/copy actions.
    // ?new=1 renders a brand-new conversation without saved-chat actions.
    const isNew = params.get('new') === '1'
    const agents = params.get('subagents') === '1'
    if (agents && params.has('withDiff')) {
      sharedChatPanelState.codingDiffByConversation.set(previewConversationId, codingDiff)
      ensureWorkspaceTab('coding-diff', { conversationId: previewConversationId })
      workspaceStore.visible.value = true
    }
    const previewConversation = ref(conversationItems[0])
    const effort = ref<ReasoningStrength>('high')
    const temperature = ref<number | null>(null)
    const authMode = ref<AIExecutionAuthMode>(agents ? 'review' : 'strict')
    const previewMessages = agents ? subagentPreview(params.has('complete')) : messages
    const subagentWorkspace = agents ? provideSubagentWorkspace(
      () => [{ id: previewConversationId, messages: previewMessages, sessionId: 'preview-stream' }],
      (_owner, action, draft) => { text.value = appendSubagentDraft(text.value, action, draft) },
      () => workspaceStore.visible.value
    ) : undefined
    function openSubagent (taskId: string | undefined, keyboard: boolean) {
      if (!subagentWorkspace) return
      subagentWorkspace.focusTask(taskId, keyboard)
      ensureWorkspaceTab('subagents')
      workspaceStore.visible.value = true
    }
    const isLoading = busy || auth || codingLoading || agents
    const dock = useChatDock()
    const sudo = params.get('sudo') === '1'
    if (params.get('queue') === '1') {
      for (const text of ['先测长对话的滚动帧率，再对比内存占用。', '补一份窄屏测试结果。']) {
        acknowledgeSteering(beginSteering(previewConversationId, 'preview-stream', text), true)
      }
    }
    return () => h('div',{class:'preview-shell'},[
      h(ConversationSidebar,{agentItems,groupItems,longTermGoalItems:goalItems,conversationItems,conversationListLoaded:true,onNewConversation:()=>{},onToggleCollapse:()=>{},onSelectConversation:()=>{},onOpenAgent:()=>{},onOpenGroup:()=>{},onOpenLongTermGoal:()=>{},onNewLongTermGoal:()=>{},onDeleteLongTermGoal:()=>{},onDeleteConversation:()=>{},onRenameConversation:()=>{}}),
      h('main',{class:'preview-chat', style: agents ? { minWidth: '0' } : undefined},[
        h(ChatHeader,{
          workspaceVisible: workspaceStore.visible.value,
          onToggleWorkspace: () => { workspaceStore.visible.value = !workspaceStore.visible.value },
          contextLabel: '', showContextLabel: false, contextDetail: '', availableChannelBindings: [], selectedChannelBindingId: '',
          codingStatus: coding ? previewCodingStatus : null, codingDiffFileCount: coding ? 2 : 0, codingLoading,
        }, isNew ? {} : {
          title: () => h(ConversationTitleMenu, {
            conversation: previewConversation.value, pinned: !!previewConversation.value.isPinned,
            rename: async (_id, title) => { previewConversation.value.title = title; return true },
            onTogglePin: () => { previewConversation.value.isPinned = !previewConversation.value.isPinned }
          })
        }),
        h(MessageList,{messages:previewMessages,isLoading,
          onAddToContext:(quote:string)=>{text.value = quote},
          onOpenSubagent:(taskId:string,keyboard:boolean)=>openSubagent(taskId,keyboard),
          onOpenSubagents:(keyboard:boolean)=>openSubagent(undefined,keyboard),
          filePreview:{active:false,filePath:'',lineCount:0,added:0,removed:0},assistantName:'前端工程师'}),
        h('div',{class:'preview-dock',ref:dock},[
        h('div',{class:'preview-attention'},[
          h(ChatAttentionPanel, {
            authRequest: auth ? { requestId: 'r1', title: '运行命令', detail: 'pnpm run test:ui', reviewStatus: 'manual' } : null,
            authCount: 2,
            sudoRequest: sudo ? { requestId: 's1', command: '查看系统诊断信息' } : null,
            items: agents ? [] : [
              { id: 1, title: '定位表格渲染瓶颈', status: 'completed' },
              { id: 2, title: '实现虚拟滚动窗口', status: 'in-progress' },
              { id: 3, title: '补充性能回归数据', status: 'not-started' }
            ],
            requests: ask ? [{ requestId: 'q1', questions: [
              { id: 'q-1', question: '优先优化哪部分内容？', options: ['长对话滚动', '图表加载', '代码块高亮'] },
              { id: 'q-2', question: '希望在哪种设备上测试？', options: ['桌面端', '移动端'] },
              { id: 'q-3', question: '测试时使用哪种主题？', options: ['跟随系统', '深色', '浅色'] }
            ] }] : [],
            isLoading: true, onSubmit: () => {}, onCancel: () => {}
          })
        ]),
        h(ChatInput,{
          modelPicker: {
            providers: [{ id:'anthropic', name:'Anthropic', models:['Opus 4.8'] }], activeProviderId:'anthropic', selectedModel:'Opus 4.8',
            showTuning: true, reasoningStrength: effort.value, temperature: temperature.value, providerDefaultTemperature: 1
          },
          'onUpdate:reasoning-strength': level => { if (level !== 'persistent') effort.value = level },
          'onUpdate:temperature': value => { temperature.value = value },
          conversationId: previewConversationId,
          modelValue:text.value,'onUpdate:modelValue':(v:string)=>text.value=v,isLoading,pendingAuthCount:auth?1:0,pendingImages:[],pendingFiles:[],isUploadingFiles:false,uploadFeedback:'',workspaceVisible:false,
          authMode:authMode.value, 'onUpdate:auth-mode':(mode:AIExecutionAuthMode)=>authMode.value=mode,
          computerUseEnabled:false,computerUsePermissionGranted:true,availableSkills:[{id:'s1',name:'网页开发'},{id:'s2',name:'代码审查'}],activeSkillIds:new Set(['s1']),showSkillPicker:false,isGroupConversation:false,onSend:()=>{},onStop:()=>{},onAddAttachments:()=>{},onRemoveImage:()=>{},onRemoveFile:()=>{},onToggleWorkspace:()=>{},onToggleComputerUse:()=>{},onToggleSkillPicker:()=>{},onSelectAllSkills:()=>{},onClearSkills:()=>{},onToggleSkill:()=>{}
        })
        ])
      ]),
      ...(agents ? [h(WorkspacePanel, {
        visible: workspaceStore.visible.value, tabs: workspaceStore.tabs.value,
        activeTabId: workspaceStore.activeTabId.value, workspaceWidth: workspaceStore.width.value,
        conversationId: previewConversationId,
        onClose: () => { workspaceStore.visible.value = false },
        onCloseTab: (id: string) => { removeWorkspaceTab(id); if (!workspaceStore.tabs.value.length) workspaceStore.visible.value = false },
        onActivateTab: activateWorkspaceTab,
        onUpdateWidth: (width: number) => { workspaceStore.width.value = width }
      })] : []),
      ...(coding ? [h('aside',{class:'preview-workspace'},[
        h('div',{class:'preview-workspace-tabs'},[
          h('button',{type:'button',class:{active:true}},'Diff')
        ]),
        h('div',{class:'preview-workspace-body'},[
          h(CodingDiffTab,{conversationId:previewConversationId})
        ])
      ])] : [])
    ])
  }
})
const app=createApp(App); app.use(i18n); app.mount('#app')

const style=document.createElement('style'); style.textContent=`
html,body,#app{height:100%;overflow:hidden}.preview-shell{display:flex;height:100%;background:var(--app-main-surface)}.preview-shell>.conv-sidebar{width:224px;flex:0 0 224px}.preview-chat{--chat-message-gutter:clamp(24px,4vw,64px);--chat-message-track-max:980px;--chat-user-message-max:680px;--chat-user-bubble-max:540px;--chat-event-card-max:100%;--chat-input-gutter:16px;position:relative;display:flex;flex:1;min-width:640px;min-height:0;flex-direction:column;overflow:hidden;background:var(--app-chat-canvas)}.preview-dock{position:absolute;left:0;right:0;bottom:0;z-index:9;display:flex;flex-direction:column;width:100%;pointer-events:none}.preview-attention{position:relative;width:calc(100% - 32px);overflow:visible;margin:0 auto 8px;padding:0;display:flex;flex-direction:column;align-items:center;gap:6px;pointer-events:none}.preview-attention>*{flex:0 0 auto}.preview-dock>.chat-input{pointer-events:auto}.preview-workspace{display:flex;flex:0 0 min(460px,42vw);min-width:0;flex-direction:column;border-left:1px solid var(--app-border);background:var(--app-panel)}.preview-workspace-tabs{display:flex;gap:6px;padding:8px 10px;border-bottom:1px solid var(--app-border)}.preview-workspace-tabs button{appearance:none;border:1px solid var(--app-border);border-radius:999px; corner-shape: round;background:var(--app-panel-muted);color:var(--app-text-muted);padding:3px 9px;font:inherit;font-size:.7rem;cursor:pointer}.preview-workspace-tabs button.active{border-color:var(--app-accent);color:var(--app-accent)}.preview-workspace-tabs button:focus-visible{outline:2px solid var(--app-accent);outline-offset:1px}.preview-workspace-body{flex:1;min-width:0;min-height:0;overflow:hidden}
`; document.head.appendChild(style)

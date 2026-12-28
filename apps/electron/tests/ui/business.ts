import { createApp } from "vue";
import "../../src/style.css";
import "katex/dist/katex.min.css";
import { i18n } from "../../src/renderer/i18n";
import { applyThemePreference } from "../../src/renderer/utils/theme";
import BusinessFixture from "./BusinessFixture.vue";
import type { ComputerUsePermissionStatus, ComputerUsePermissionTarget } from '../../src/shared/computer-use-permissions';
import type { LocalCliRunOptions, RoomLocalWorker, RoomLocalWorkerOptions } from '../../src/shared/local-agent-types';
const writes: unknown[] = [];
let redactionEnabled = false;
let redactions = [
  { id: 'r1', field: 'email', preview: 'a•••@•••', replacement: '[WB_email_30a061371cc471ff_0]', source: 'chat', count: 3 },
  { id: 'r2', field: 'phone', preview: '••••1234', replacement: '[WB_phone_30a061371cc471ff_1]', source: 'chat', count: 1 },
  { id: 'r3', field: 'apiKey', preview: '••••4f9c', replacement: '[REDACTED_apiKey]', source: 'embedding', count: 2 },
  { id: 'r4', field: 'password', preview: '••••', replacement: '[REDACTED_password]', source: 'image', count: 1 },
  { id: 'r5', field: 'token', preview: '••••5b6c', replacement: '[REDACTED_token]', source: 'media', count: 1 },
].map((item, index) => ({ ...item, updatedAt: new Date(Date.now() - index * 70000).toISOString() }));
const shellProjects = [{ id: 'switchwan', name: 'SwitchWAN' }, { id: 'unavailable', name: 'Unavailable' }];
const projectChats = shellProjects.map(({ id, name }) => ({
  id: 'chat-' + id, projectId: id, title: name + ' 会话', updatedAt: '2026-12-15T10:00:00Z',
}));
// Keep system changes independent of opening a pane or dragging the app.
const computerAccess = {
  screen: false, accessibility: false, requests: [] as ComputerUsePermissionTarget[],
  drags: 0, reveals: 0, checks: 0
};
function computerPermissionStatus(): ComputerUsePermissionStatus {
  return {
    platform: 'darwin', isPackaged: true, appPath: '/Applications/WorldBase.app',
    screen: computerAccess.screen ? 'granted' : 'denied', accessibility: computerAccess.accessibility,
    granted: computerAccess.screen && computerAccess.accessibility
  };
}
const groupReminders = new Map<string, boolean>();
let openEmbeddedPage: ((event: { url: string }) => void) | undefined;
const scheduledTask = {
  id: 'daily-report',
  title: '每日工作日报',
  enabled: true,
  createdBy: 'manual',
  prompt: '整理今日工作进展',
  schedule: { kind: 'daily', timeOfDay: '18:00' },
  selectedSkillIds: [],
  selectedMcpServerIds: [],
  retryPolicy: { maxRetries: 2, retryDelayMinutes: 15 },
  lastStatus: 'completed',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-03T10:00:00Z',
} satisfies ScheduledTaskDefinition;
const scheduledRunSamples = [
  { status: 'completed', trigger: 'schedule', attempt: 1, summary: '## 工作进展\n\n**已完成部署**，详见[变更清单](https://example.test/report)。' },
  { status: 'failed', trigger: 'manual', attempt: 2, summary: `连接超时，请检查服务状态。\n${'long-diagnostic-'.repeat(30)}` },
  { status: 'retrying', trigger: 'schedule', attempt: 2, summary: '等待自动重试。' },
  { status: 'running', trigger: 'manual', attempt: 1, summary: '正在收集工作进展。' },
] as const;
const scheduledReports: ScheduledTaskRunReport[] = scheduledRunSamples.map((sample, index) => ({
  ...sample,
  id: `daily-report-${index}`,
  taskId: scheduledTask.id,
  taskTitle: scheduledTask.title,
  prompt: scheduledTask.prompt,
  startedAt: scheduledTask.updatedAt,
  finishedAt: index < 2 ? '2026-12-03T10:00:42Z' : null,
  progress: [],
  selectedSkillIds: [],
  selectedMcpServerIds: [],
  createdAt: scheduledTask.createdAt,
  updatedAt: scheduledTask.updatedAt,
}));
const onlineState = {
 identity:{instanceId:'ui-self',displayName:'我的工作空间',avatar:'',background:'aurora',tags:[],discoveryEnabled:false,advertiseGroups:true,createdAt:'',updatedAt:''},
 discovery:{running:false,enabled:false,local:null,peers:[{instanceId:'peer-ui',displayName:'发现的设备',role:'研发',avatar:'svg:bot',background:'rose',tags:['研发','协作'],baseUrl:'https://192.168.1.11:19529',address:'192.168.1.11',appVersion:'1.7.8',hostname:'peer',capabilities:[],online:true,link:'secure',freshness:'new',safetyCode:'1234 5678 90AB',lastSeenAt:'',groups:[]}],multicastAddress:'239.255.76.87',port:19528},
 groups:[],inbox:[],localAddresses:['192.168.1.10'],serverPort:19529
};
const discoveryPeer = onlineState.discovery.peers[0];
onlineState.discovery.peers = Array.from({length:5}, (_, index) => ({...discoveryPeer, instanceId:index ? `peer-ui-${index}` : 'peer-ui', displayName:`发现的设备 ${index + 1}`,address:`192.168.1.${11+index}`}));
Object.assign(window, {
  __businessWrites: writes,
  __computerAccess: computerAccess,
  electronAPI: {
    listProjectOpenTargets: async () => ['file-manager', 'vscode', 'cursor', 'zed', 'terminal'].map(id => ({ id })),
    steerChatStream: async (sessionId: string, text: string) => {
      writes.push({ sessionId, text });
      return { queued: true };
    },
    getThemePreference: async () => "light",
    saveThemePreference: async () => {},
    getLocalePreference: async () => "zh-CN",
    getChatFontPreferences: async () => ({ fontFamily: "", fontSize: 16 }),
    getAIExecutionPreferences: async () => ({
      notifyOnTaskComplete: true,
      enableAiLogging: false,
    }),
    saveAIExecutionPreferences: async (value: unknown) => {
      writes.push(value);
    },
    getPrivacyRedaction: async () => ({
      enabled: redactionEnabled,
      fields: ['apiKey', 'privateKey', 'token', 'password', 'email', 'phone', 'idCard', 'bankCard'],
    }),
    savePrivacyRedaction: async (enabled: boolean) => { redactionEnabled = enabled; },
    listPrivacyRedactions: async () => redactions,
    revealPrivacyRedaction: async (id: string) => {
      if (id !== 'r1') throw new Error('Unexpected reveal')
      return 'alice@example.test'
    },
    clearPrivacyRedactions: async () => { redactions = []; },
    getComputerUsePermissions: async () => computerPermissionStatus(),
    refreshComputerUsePermissions: async () => {
      computerAccess.checks++;
      return computerPermissionStatus();
    },
    requestComputerUsePermissions: async (target: ComputerUsePermissionTarget) => {
      computerAccess.requests.push(target);
      return { granted: computerPermissionStatus().granted };
    },
    startComputerUseAppDrag: () => { computerAccess.drags++; },
    revealComputerUseApp: async () => { computerAccess.reveals++; return true; },
    updateOnlineGroup: async (groupId: string, patch: object) => { writes.push({groupId,...patch}); return {} },
    getOnlineGroupMessageReminders: async (groupId: string) => groupReminders.get(groupId) ?? true,
    saveOnlineGroupMessageReminders: async (groupId: string, enabled: boolean) => { groupReminders.set(groupId, enabled); },
    getOnlineGroupState: async () => structuredClone(onlineState),
    saveOnlineGroupIdentity: async (value: object) => {Object.assign(onlineState.identity,value);return structuredClone(onlineState)},
    refreshOnlineGroups: async () => structuredClone(onlineState),
    onOnlineGroupsChanged: () => () => {},
    getOnlineGroupAgentSettings: async () => ({ grantedPeerIds: [] }),
    getAgent: async () => ({ id: 'design-assistant', name: '设计助手', providerId: 'main', modelId: 'gpt-test', temperature: 0.4 }),
    setOnlineGroupAgentGrants: async (_groupId: string, memberId: string, peerIds: string[]) => {
      writes.push({ memberId, peerIds });
      return peerIds;
    },
    setOnlineGroupViewed: async () => {},
    getRoomLocalWorkspace: async () => ({ path: '/tmp/ui-room', source: 'room' }),
    pickFolderWorkspace: async () => ({ canceled: false, rootPath: '/tmp/ui-room', rootName: 'ui-room' }),
    pickBotExtraFolder: async () => '/tmp/ui-bot/工作记录',
    setRoomLocalWorkspace: async (id: string, workspaceRoot: string) => ({ id, name: '本地开发群', workspaceRoot, memberAgentIds: [], maxRounds: 1 }),
    discoverLocalAgents: async () => [
      { agentId: 'local_cli_codex', kind: 'codex', name: 'Codex CLI', available: true },
      { agentId: 'local_cli_claude', kind: 'claude', name: 'Claude Code', available: true }
    ],
    getLocalCliModels: async (agentId: string, groupId?: string) => ({
      defaultModelId: agentId === 'local_cli_claude' ? 'claude-default-model' : groupId ? 'room-default-model' : 'cli-default-model',
      models: agentId === 'local_cli_claude'
        ? [{ id: 'claude-default-model', label: 'Claude Default' }, { id: 'claude-test-model', label: 'Claude Test' }]
        : groupId ? [{ id: 'room-default-model', label: 'Room Default' }, { id: 'test-model', label: 'Room Test' }]
          : [{ id: 'cli-default-model', label: 'CLI Default' }, { id: 'online-test-model', label: 'Online Test' }]
    }),
    inviteRoomLocalWorker: async (agentId: string, groupId: string, options: RoomLocalWorkerOptions) => {
      writes.push({ agentId, groupId, ...options });
      const worker: RoomLocalWorker = { id: 'local_worker_codex_ui-fixture', kind: 'codex', ...options };
      return { worker, group: { id: groupId, name: '本地开发群', memberAgentIds: [], localWorkers: [worker], maxRounds: 1 } };
    },
    addOnlineGroupAgent: async (groupId: string, agentId: string, role: string | undefined, description: string, name: string, options: LocalCliRunOptions) => {
      writes.push({ groupId, agentId, description, name, options });
      return {};
    },
    listScheduledTasks: async () => [scheduledTask],
    listScheduledTaskReports: async () => scheduledReports,
    listSkills: async () => [],
    listProjects: async () => [],
    getOpenWindows: async () => [],
    onBrowserOpenUrlInDock: (callback: typeof openEmbeddedPage) => {
      openEmbeddedPage = callback;
      return () => { openEmbeddedPage = undefined; };
    },
    getMcpServers: async () => [],
    readOnlineGroupAttachment: async () => ({name:'preview.svg',mimeType:'image/svg+xml',dataBase64:btoa('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="#5262b3"/></svg>')}),
    getImageLibrary: async () => [],
    getImageStudioTasks: async () => [],
    getProviders: async () => ({
      providers: [{ id: 'main', name: '测试服务商', models: ['gpt-test', 'gpt-test-fast'], activeModel: 'gpt-test' }],
      activeProviderId: 'main',
      enabledProviderIds: ['main'],
    }),
    getCostSettings: async () => ({ modelPricing: [], budgetLimit: null }),
    onAppUpdateState: () => () => {},
  },
});
i18n.global.locale.value = "zh-CN";
const businessApp = createApp(BusinessFixture).use(i18n);
businessApp.mount("#app");
Object.assign(window, {
  __applyWorkspaceTheme: applyThemePreference,
  __mockProjectWorkspace() {
    const rootPath = '/tmp/workspace-ui/projects/switchwan';
    const rootName = 'switchwan';
    const requests = { projects: [] as string[], reads: [] as string[], picks: 0 };
    // Older indexes may list an extensionless executable before the source.
    const executable = { type: 'file', kind: 'unknown', name: 'switchwan', path: 'switchwan' };
    const source = { type: 'file', kind: 'code', language: 'typescript', name: 'main.ts', path: 'main.ts' };
    Object.assign(window.electronAPI, {
      getProjectWorkspaceRoot: async (projectId: string) => {
        requests.projects.push(projectId);
        return projectId === 'switchwan' ? { rootPath, rootName } : null;
      },
      pickFolderWorkspace: async () => {
        requests.picks++;
        return { canceled: true };
      },
      listFolderWorkspaceFiles: async (root: string) => {
        if (root !== rootPath) throw new Error('Unexpected project root ' + root);
        return { rootPath, rootName, entries: [executable, source], totalEntries: 2, truncated: false };
      },
      readFolderWorkspaceFile: async (root: string, filePath: string) => {
        requests.reads.push(filePath);
        if (root !== rootPath) throw new Error('Unexpected project root ' + root);
        if (filePath === executable.path) {
          throw new Error('Error invoking remote method: Cannot preview binary file: switchwan.app/Contents/MacOS/switchwan');
        }
        if (filePath !== source.path) throw new Error('Unexpected project file ' + filePath);
        const content = 'export const switchWanEnabled = true';
        return { ...source, rootPath, filePath, fileName: source.name, content, size: content.length,
          lineCount: 1, isMarkdown: false, truncated: false };
      },
    });
    return requests;
  },
  __mockWorkspaceFolder() {
    const rootPath = '/tmp/workspace-ui/navigation';
    const rootName = 'navigation';
    const files = ['index.ts', 'virtualized-workspace-navigation.ts', 'types.ts'].map(name => ({
      type: 'file', kind: 'code', language: 'typescript', name, path: 'src/' + name,
    }));
    const entries = [{ type: 'directory', name: 'src', path: 'src', children: files }];
    Object.assign(window.electronAPI, {
      pickFolderWorkspace: async () => ({ rootPath, rootName, canceled: false }),
      listFolderWorkspaceFiles: async () => ({ rootPath, rootName, entries, totalEntries: 4, truncated: false }),
      readFolderWorkspaceFile: async (root: string, filePath: string) => {
        const file = files.find(entry => entry.path === filePath);
        if (root !== rootPath || !file) throw new Error('Unexpected folder preview');
        const lines = file === files[1]
          ? Array.from({ length: 6400 }, (_, index) => [
              '// Page ' + (index + 1),
              'export function page' + (index + 1) + '(offset: number) {',
              '  const width = 48',
              '  const limit = ' + (index + 1) * 48,
              '  const start = Math.max(0, offset)',
              '  return { start, end: Math.min(start + width, limit) }',
              '}',
              '',
            ]).flat()
          : ['export const initialPage = 1'];
        const content = lines.join('\n');
        return { ...file, rootPath, filePath, fileName: file.name, content, size: content.length,
          lineCount: lines.length, isMarkdown: false, truncated: false };
      }
    });
  },
  __openEmbeddedPage: () => {
    openEmbeddedPage?.({ url: 'https://example.test/' });
    return Boolean(openEmbeddedPage);
  },
  async __mountChatShell(prepare?: () => void | Promise<void>) {
    const { default: App } = await import("../../src/App.vue");
    localStorage.setItem("chat-conversation-sidebar-collapsed", "false");
    businessApp.unmount();
    Object.assign(window.electronAPI, {
      listProjects: async () => structuredClone(shellProjects),
      listConversations: async () => structuredClone(projectChats),
      getConversation: async (id: string) => {
        const chat = projectChats.find(entry => entry.id === id);
        return chat ? { ...chat, messages: [{ role: 'user', content: chat.title + '的历史消息' }] } : null;
      },
    });
    await prepare?.();
    createApp(App).use(i18n).mount("#app");
  },
});

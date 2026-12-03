import { createApp } from "vue";
import "../../src/style.css";
import "katex/dist/katex.min.css";
import { i18n } from "../../src/renderer/i18n";
import BusinessFixture from "./BusinessFixture.vue";
const writes: unknown[] = [];
const groupReminders = new Map<string, boolean>();
const onlineState = {
 identity:{instanceId:'ui-self',displayName:'我的工作空间',avatar:'',background:'aurora',tags:[],discoveryEnabled:false,advertiseGroups:true,createdAt:'',updatedAt:''},
 discovery:{running:false,enabled:false,local:null,peers:[{instanceId:'peer-ui',displayName:'发现的设备',role:'研发',avatar:'svg:bot',background:'rose',tags:['研发','协作'],baseUrl:'https://192.168.1.11:19529',address:'192.168.1.11',appVersion:'1.7.8',hostname:'peer',capabilities:[],online:true,link:'secure',freshness:'new',safetyCode:'1234 5678 90AB',lastSeenAt:'',groups:[]}],multicastAddress:'239.255.76.87',port:19528},
 groups:[],inbox:[],localAddresses:['192.168.1.10'],serverPort:19529
};
const discoveryPeer = onlineState.discovery.peers[0];
onlineState.discovery.peers = Array.from({length:5}, (_, index) => ({...discoveryPeer, instanceId:index ? `peer-ui-${index}` : 'peer-ui', displayName:`发现的设备 ${index + 1}`,address:`192.168.1.${11+index}`}));
Object.assign(window, {
  __businessWrites: writes,
  electronAPI: {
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
    getComputerUsePermissions: async () => ({ granted: true }),
    updateOnlineGroup: async (groupId: string, patch: object) => { writes.push({groupId,...patch}); return {} },
    getOnlineGroupMessageReminders: async (groupId: string) => groupReminders.get(groupId) ?? true,
    saveOnlineGroupMessageReminders: async (groupId: string, enabled: boolean) => { groupReminders.set(groupId, enabled); },
    getOnlineGroupState: async () => structuredClone(onlineState),
    saveOnlineGroupIdentity: async (value: object) => {Object.assign(onlineState.identity,value);return structuredClone(onlineState)},
    refreshOnlineGroups: async () => structuredClone(onlineState),
    onOnlineGroupsChanged: () => () => {},
    setOnlineGroupViewed: async () => {},
    listScheduledTasks: async () => [],
    listScheduledTaskReports: async () => [],
    listSkills: async () => [],
    getMcpServers: async () => [],
    readOnlineGroupAttachment: async () => ({name:'preview.svg',mimeType:'image/svg+xml',dataBase64:btoa('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><rect width="200" height="120" fill="#5262b3"/></svg>')}),
    getImageLibrary: async () => [],
    getImageStudioTasks: async () => [],
    getProviders: async () => ({
      providers: [],
      activeProviderId: "",
      enabledProviderIds: [],
    }),
    getCostSettings: async () => ({ modelPricing: {}, budgetLimit: null }),
    onAppUpdateState: () => () => {},
  },
});
i18n.global.locale.value = "zh-CN";
const businessApp = createApp(BusinessFixture).use(i18n);
businessApp.mount("#app");
Object.assign(window, {
  async __mountChatShell() {
    const { default: App } = await import("../../src/App.vue");
    localStorage.setItem("chat-conversation-sidebar-collapsed", "false");
    businessApp.unmount();
    createApp(App).use(i18n).mount("#app");
  },
});

import { createApp } from "vue";
import "../../src/style.css";
import { i18n } from "../../src/renderer/i18n";
import BusinessFixture from "./BusinessFixture.vue";
const writes: unknown[] = [];
const onlineState = {
 identity:{instanceId:'ui-self',displayName:'我的工作空间',avatar:'',background:'aurora',tags:[],discoveryEnabled:false,advertiseGroups:true,createdAt:'',updatedAt:''},
 discovery:{running:false,enabled:false,local:null,peers:[],multicastAddress:'239.255.76.87',port:19528},
 groups:[],inbox:[],localAddresses:['192.168.1.10'],serverPort:19529
};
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
    getOnlineGroupState: async () => structuredClone(onlineState),
    saveOnlineGroupIdentity: async (value: object) => {Object.assign(onlineState.identity,value);return structuredClone(onlineState)},
    refreshOnlineGroups: async () => structuredClone(onlineState),
    onOnlineGroupsChanged: () => () => {},
    listScheduledTasks: async () => [],
    listScheduledTaskReports: async () => [],
    listSkills: async () => [],
    getMcpServers: async () => [],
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
createApp(BusinessFixture).use(i18n).mount("#app");

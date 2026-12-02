<script setup lang="ts">
import { onMounted, ref } from "vue";
import AISettings from "../../src/renderer/components/settings/AISettings.vue";
import ExecutionPanel from "../../src/renderer/components/settings/ExecutionPanel.vue";
import ConfirmDialog from "../../src/renderer/components/launchpad/ConfirmDialog.vue";
import EmptyStateSuggestions from "../../src/renderer/components/chat/messages/EmptyStateSuggestions.vue";
import { DEFAULT_DAILY_SUGGESTION_PREFERENCES, type DailySuggestionSnapshot, type WorkSuggestion } from "../../src/shared/daily-suggestion-types";
const suggestions = ref(false);
const picked = ref('');
const snapshot: DailySuggestionSnapshot = {
  preferences: structuredClone(DEFAULT_DAILY_SUGGESTION_PREFERENCES),
  daily: [], knowledge: [],
  explore: Array.from({length: 17}, (_, index): WorkSuggestion => ({
    id: `regression-${index}`, layer: 'explore', type: 'feature-tip', source: 'llm',
    title: ['把日常工作交给自动化', '用 MCP 连接外部工具', '梳理项目的数据趋势'][index % 3],
    description: '整理已有资料，检查运行情况，再把清晰的结果保存到项目中。',
    prompt: `测试提示 ${index}`, sendMode: 'fill', featureTag: 'mcp',
    generatedAt: '2026-12-02T00:00:00Z', validUntil: '2026-12-09T00:00:00Z'
  })),
  knowledgePool: {builtin: 0,generated:0,unseen:0,cards:0,cardsUnseen:0,lastReplenishAt:null,lastReplenishError:null,replenishing:false},
  weekTheme: 'automation', lastGeneration: null, generating: false, providerMissing: false
};
import ConversationSidebar from '../../src/renderer/components/chat/layout/ConversationSidebar.vue';
import ConversationSidebarItemCard from '../../src/renderer/components/chat/layout/ConversationSidebarItemCard.vue';
import ChatHeader from '../../src/renderer/components/chat/layout/ChatHeader.vue';
import ChatInput from '../../src/renderer/components/chat/layout/ChatInput.vue';
import ImageStudio from '../../src/renderer/components/studio/ImageStudio.vue';
import ScheduledTasksPanel from '../../src/renderer/components/settings/ScheduledTasksPanel.vue';
import OnlineGroupsDialog from '../../src/renderer/components/chat/layout/OnlineGroupsDialog.vue';
import Input from '../../src/renderer/components/ui/input/Input.vue';
import UiIconText from '../../src/renderer/components/ui/icon/UiIconText.vue';
import ProjectAppearanceDialog from '../../src/renderer/components/launchpad/ProjectAppearanceDialog.vue';
import UiIconPicker from '../../src/renderer/components/ui/icon/UiIconPicker.vue';
import TitleBar from '../../src/renderer/components/app/TitleBar.vue';
import WorkspacePanel from '../../src/renderer/components/workspace/WorkspacePanel.vue';
import { EMOJI_ICON_NAMES, UI_ICON_CHOICES } from '../../src/renderer/lib/ui-icons';
const iconPickerOpen = ref(false);
const savedProjectIcon = ref('');
const pickerIcon = ref('🤖');
const windowEvents = ref({close:0,minimize:0,maximize:0,underlay:0});
const longIslandTitle = ref(false);
const groupingMode = ref<'time'|'project'|'folder'>('time');
const workspaceOpen = ref(false);
const drawerOpen = ref(false);
const uploadBusy = ref(false);
const attachmentNames = ref<string[]>([]);
const polishPage = ref('');
const modalOpen = ref(false);
const draft = ref('');
const search = ref('');
const events = ref({pin:0,delete:0,send:0});
const sidebarItem = {id:'ui-conversation',title:'你好',subtitle:'',searchText:'',icon:'',isActive:true,isStreaming:false,pendingAuthCount:0,unreadCount:0};
const category = ref("general");
const execution = ref(false);
const confirm = ref(false);
onMounted(() => {
  Object.assign(window, {
    __businessTest: {
      polish: (page: string) => {polishPage.value=page;modalOpen.value=page==='online';iconPickerOpen.value=page==='icon-picker'},
      savedProjectIcon: () => savedProjectIcon.value,
      pickerIcon: () => pickerIcon.value,
      windowEvents: () => ({...windowEvents.value}),
      longIslandTitle: (value: boolean) => {longIslandTitle.value=value},
      workspace: () => workspaceOpen.value,
      drawer: (value: boolean) => {drawerOpen.value=value},
      uploadBusy: (value: boolean) => {uploadBusy.value=value},
      attachmentNames: () => [...attachmentNames.value],
      events: () => ({...events.value}),
      suggestions: () => { suggestions.value = true },
      picked: () => picked.value,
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
  <div v-if="polishPage === 'workspace-motion'" class="workspace-motion" :class="{open:drawerOpen}">
    <div class="motion-chat"><div class="motion-header">工具栏</div><div class="motion-text" :style="{width: `calc(100vw - ${drawerOpen ? 360 : 0}px - 40px)`}">{{ '聊天内容 '.repeat(80) }}</div><div class="motion-composer">输入框</div></div>
    <WorkspacePanel :visible="drawerOpen" :tabs="[]" :workspace-width="360" @close="drawerOpen=false" />
  </div>
  <div v-else-if="polishPage === 'island'" class="island-regression">
    <TitleBar floating view-label="对话" :context-title="longIslandTitle ? '很长的对话标题'.repeat(30) : '新对话'" @close="windowEvents.close++" @minimize="windowEvents.minimize++" @maximize="windowEvents.maximize++" />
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
    <ChatInput v-model="draft" :is-loading="false" :pending-images="[]" :pending-files="[]" :is-uploading-files="uploadBusy" upload-feedback="" :workspace-visible="false" auth-mode="strict" :plan-mode-active="false" @send="events.send++" @add-attachments="files => attachmentNames = files.map(file => file.name)" />
  </div>
  <div v-else-if="polishPage === 'sidebar'" class="polish-full-sidebar"><ConversationSidebar :agent-items="[]" :group-items="[]" :show-online-groups="true" :long-term-goal-items="[]" :conversation-items="[sidebarItem]" :conversation-list-loaded="true" :grouping-mode="groupingMode" @update:grouping-mode="groupingMode = $event" /></div>
  <ImageStudio v-else-if="polishPage === 'studio'" />
  <ScheduledTasksPanel v-else-if="polishPage === 'scheduled'" />
  <OnlineGroupsDialog v-else-if="polishPage === 'online'" :open="modalOpen" @close="modalOpen=false" />
  <div v-else-if="suggestions" class="suggestion-regression">
    <EmptyStateSuggestions :snapshot="snapshot" @pick="item => picked = item.id" />
  </div>
  <ExecutionPanel v-else-if="execution" />
  <AISettings v-else :initial-category="category" provider-template="openai" />
  <ConfirmDialog
    :visible="confirm"
    message="确认删除测试项目？"
    @confirm="confirm = false"
    @cancel="confirm = false"
  />
</template>

<style>
.suggestion-regression { height:100%; display:flex; align-items:center; justify-content:center; padding:40px; background:var(--ui-canvas); }
</style>

<style>
.polish-components {display:flex;flex-direction:column;justify-content:center;gap:32px;height:100%;max-width:850px;margin:auto;padding:32px;background:var(--ui-canvas);}
.polish-sidebar {width:260px;}
.polish-components .chat-input {width:100%;}
</style>

<style>.polish-full-sidebar {width:260px;height:100%;background:var(--ui-canvas);}</style>
<style>.icon-regression {display:flex;flex-wrap:wrap;gap:16px;padding:32px;align-content:start;background:var(--ui-canvas);height:100%;color:var(--ui-ink);}.svg-choice {font-size:24px;}.legacy-icon {font-size:13px;}.icon-user-content {width:100%;}</style>
<style>.island-regression {position:relative;height:100%;background:var(--ui-canvas);}.island-body {position:relative;height:100%;}.island-underlay {position:absolute;right:8px;top:8px;}</style>
<style>.workspace-motion {position:relative;display:grid;grid-template-columns:minmax(640px,1fr) minmax(0,auto);height:100%;overflow:hidden;background:var(--ui-canvas);}.workspace-motion .motion-chat {grid-column:1;grid-row:1;min-width:0;overflow:hidden;}.motion-header,.motion-composer {width:100%;height:48px;background:var(--ui-composer);}.motion-text {margin:20px;}.motion-composer {position:absolute;bottom:0;width:inherit;}.workspace-motion .workspace-panel {grid-column:2;grid-row:1;justify-self:end;}</style>

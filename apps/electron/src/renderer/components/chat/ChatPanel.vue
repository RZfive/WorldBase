<script setup lang="ts">
import ChatPanelContainer from './panel/ChatPanelContainer.vue'
import { computed, ref } from 'vue'
import type { CompanionThreadRequest } from '../companion/companion-state'
import type { ChatPanelEmit, ChatPanelProps } from './panel/types'

const props = withDefaults(defineProps<ChatPanelProps>(), { visible: true })
const emit = defineEmits<ChatPanelEmit>()
const panel = ref<InstanceType<typeof ChatPanelContainer>>()
defineExpose({
  companionState: computed(() => panel.value?.companionState ?? 'idle'),
  focusComposer: () => panel.value?.focusComposer(),
  restoreOrdinaryChat: () => panel.value?.restoreOrdinaryChat(),
  openCompanionThread: (request: CompanionThreadRequest) => panel.value?.openCompanionThread(request)
})
</script>

<template>
  <ChatPanelContainer
    ref="panel"
    :project-context="props.projectContext"
    :active-page-context="props.activePageContext"
    :active-terminal-context="props.activeTerminalContext"
    :visible="props.visible"
    :workspace-tab-request="props.workspaceTabRequest"
    :workspace-draft-request="props.workspaceDraftRequest"
    :workspace-tab-control-request="props.workspaceTabControlRequest"
    :online-group-open-request="props.onlineGroupOpenRequest"
    :agent-open-request="props.agentOpenRequest"
    :plugin-authoring-request="props.pluginAuthoringRequest"
    :light-app-authoring-request="props.lightAppAuthoringRequest"
    @context-consumed="emit('contextConsumed')"
    @open-desktop-target="emit('openDesktopTarget', $event)"
    @current-conversation-change="conversationId => emit('currentConversationChange', conversationId)"
    @workspace-draft-request-consumed="emit('workspaceDraftRequestConsumed')"
    @workspace-tab-request-consumed="emit('workspaceTabRequestConsumed')"
    @workspace-tab-control-result="response => emit('workspaceTabControlResult', response)"
    @online-group-open-request-consumed="emit('onlineGroupOpenRequestConsumed')"
    @agent-open-request-consumed="emit('agentOpenRequestConsumed')"
    @plugin-authoring-request-consumed="emit('pluginAuthoringRequestConsumed')"
    @light-app-authoring-request-consumed="emit('lightAppAuthoringRequestConsumed')"
    @background-workspace-tab-opened="payload => emit('backgroundWorkspaceTabOpened', payload)"
    @background-workspace-tab-closed="payload => emit('backgroundWorkspaceTabClosed', payload)"
    @page-surface-change="surface => emit('pageSurfaceChange', surface)"
    @terminal-surface-change="surface => emit('terminalSurfaceChange', surface)"
    @open-web-link="(url) => emit('openWebLink', url)"
    @status-change="(status) => emit('statusChange', status)"
    @open-settings="(category, options) => emit('openSettings', category, options)"
  />
</template>

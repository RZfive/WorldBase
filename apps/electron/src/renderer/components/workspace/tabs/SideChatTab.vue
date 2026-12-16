<script setup lang="ts">
import { MessagesSquare } from '@lucide/vue'
import { computed, inject, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import ComputerUsePermissionDialog from '../../ComputerUsePermissionDialog.vue'
import AskUserPanel from '../../chat/layout/AskUserPanel.vue'
import AuthPermissionPanel from '../../chat/layout/AuthPermissionPanel.vue'
import SudoPasswordPanel from '../../chat/layout/SudoPasswordPanel.vue'
import PinnedTodoPanel from '../../chat/layout/PinnedTodoPanel.vue'
import ChatInput from '../../chat/layout/ChatInput.vue'
import MessageList from '../../chat/messages/MessageList.vue'
import { createAttentionAccordion, type AttentionPanelId } from '../../chat/panel/attention-accordion'
import { getLatestVisibleTodoItems } from '../../chat/panel/message-runtime'
import { addSelectionQuote } from '../../chat/panel/selection-quote-state'
import { sharedChatPanelState as shared } from '../../chat/panel/shared-state'
import { sideChatHostKey, useSideChat } from '../../chat/panel/side-chat-sessions'
import { computerUsePermissions } from '../../../utils/computer-use-permissions'
import type { WorkspaceTabInstance } from '../tab-registry'

const props = defineProps<{ tab: WorkspaceTabInstance }>()
const { t } = useI18n()
const host = inject(sideChatHostKey)!
const { currentAssistantName, currentAssistantIcon, toggleSkill, selectAllSkills, clearSkills } = host
const { activeSkillIds, availableSkills, activeComputerUseConversationId, computerUsePermissionGranted } = shared
const {
  messages, inputText, filePreview, isLoading, activeStreamSessionId, send, stopCurrentStream,
  editingMessageId, startEditMessage, cancelEditMessage, submitEdit,
  pendingFiles, pendingImages, isUploadingFiles, uploadFeedback, addAttachments, removeFile, removeImage,
  currentAuthMode, changeAuthMode, computerUseEnabled, toggleComputerUse, computerPermissionDialogOpen,
  currentPendingAuthCount, currentPendingAuthRequest, currentPendingSudoPasswordCount, currentSudoPasswordRequest,
  currentAskUserRequests, respondToAskUserRequest, respondToAuthRequest, respondToSudoPasswordRequest
} = useSideChat(props.tab.id, host)

const composer = ref<InstanceType<typeof ChatInput> | null>(null)
const showSkillPicker = ref(false)
const activeTodoItems = computed(() => getLatestVisibleTodoItems(messages.value, isLoading.value))
const { expandedPanel, togglePanel } = createAttentionAccordion(() => {
  const ids: AttentionPanelId[] = []
  if (currentPendingAuthRequest.value) ids.push('auth')
  if (currentSudoPasswordRequest.value) ids.push('sudo')
  if (currentAskUserRequests.value.length) ids.push('ask')
  if (activeTodoItems.value.length) ids.push('todo')
  return ids
}, () => [
  currentPendingAuthRequest.value?.requestId, currentSudoPasswordRequest.value?.requestId,
  ...currentAskUserRequests.value.map(request => request.requestId)
].join('|'))

function addToContext (text: string) {
  inputText.value = [inputText.value.trimEnd(), addSelectionQuote(text)].filter(Boolean).join(' ')
  void nextTick(() => composer.value?.focus())
}

function openLink (url: string) {
  if (/^https?:\/\//i.test(url)) void window.electronAPI?.openExternalUrl(url)
}
</script>

<template>
  <section class="side-chat" :aria-label="t('chatUi.workspaceTabSideChat')">
    <MessageList
      :messages="messages" :is-loading="isLoading" :file-preview="filePreview"
      :assistant-icon="currentAssistantIcon" :assistant-name="currentAssistantName"
      side-chat :editing-message-id="editingMessageId"
      @request-edit-message="startEditMessage" @cancel-edit="cancelEditMessage"
      @submit-edit="({ messageId, text }) => submitEdit(messageId, text, 'inplace')"
      @respond-auth="respondToAuthRequest" @respond-sudo-password="respondToSudoPasswordRequest"
      @add-to-context="addToContext" @open-link="openLink" @open-file-path="addToContext"
    >
      <template #empty>
        <div class="side-chat-empty">
          <MessagesSquare class="size-6" aria-hidden="true" />
          <h3>{{ t('chatUi.workspaceTabSideChat') }}</h3>
          <p>{{ t('chatUi.sideChatHint') }}</p>
        </div>
      </template>
    </MessageList>

    <div class="side-chat-attention" aria-live="polite">
      <AuthPermissionPanel v-if="currentPendingAuthRequest"
        :request="currentPendingAuthRequest" :pending-count="currentPendingAuthCount"
        :expanded="expandedPanel === 'auth'" @toggle="togglePanel('auth')" @respond="respondToAuthRequest" />
      <SudoPasswordPanel v-if="currentSudoPasswordRequest"
        :request="currentSudoPasswordRequest" :pending-count="currentPendingSudoPasswordCount"
        :expanded="expandedPanel === 'sudo'" @toggle="togglePanel('sudo')" @respond="respondToSudoPasswordRequest" />
      <AskUserPanel v-if="currentAskUserRequests.length"
        :requests="currentAskUserRequests" :expanded="expandedPanel === 'ask'" @toggle="togglePanel('ask')"
        @submit="respondToAskUserRequest" @cancel="id => respondToAskUserRequest(id, null)" />
      <PinnedTodoPanel v-if="activeTodoItems.length"
        :items="activeTodoItems" :is-loading="isLoading" :expanded="expandedPanel === 'todo'" @toggle="togglePanel('todo')" />
    </div>

    <ChatInput
      ref="composer" v-model="inputText" side-chat :workspace-visible="false" :is-loading="isLoading"
      :conversation-id="tab.id" :active-stream-session-id="activeStreamSessionId"
      :pending-auth-count="currentPendingAuthCount" :auth-review-status="currentPendingAuthRequest?.reviewStatus"
      :auth-mode="currentAuthMode" @update:auth-mode="changeAuthMode"
      :pending-images="pendingImages" :pending-files="pendingFiles"
      :is-uploading-files="isUploadingFiles" :upload-feedback="uploadFeedback"
      :available-skills="availableSkills" :active-skill-ids="activeSkillIds" :show-skill-picker="showSkillPicker"
      :computer-use-enabled="computerUseEnabled" :computer-use-permission-granted="computerUsePermissionGranted"
      :computer-use-pending-grant="!!computerUsePermissions.status.value?.inactive?.length"
      :computer-use-running="activeComputerUseConversationId === tab.id"
      :computer-use-in-background="!!activeComputerUseConversationId && activeComputerUseConversationId !== tab.id"
      @toggle-computer-use="toggleComputerUse" @toggle-skill-picker="showSkillPicker = !showSkillPicker"
      @select-all-skills="selectAllSkills" @clear-skills="clearSkills" @toggle-skill="toggleSkill"
      @add-attachments="addAttachments" @remove-image="removeImage" @remove-file="removeFile"
      @send="send" @stop="stopCurrentStream()"
    />
    <ComputerUsePermissionDialog v-if="computerPermissionDialogOpen" from-chat
      @enable="computerUseEnabled = true" @close="computerPermissionDialogOpen = false" />
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.side-chat {
  --chat-header-inset: var(--chat-toolbar-height);
  --chat-final-track-width: 100%;
  --chat-message-gutter: clamp(12px, 4cqi, 64px);
  --chat-message-start-gutter: var(--chat-message-gutter);
  --chat-input-card-inset: 0px;
  isolation: isolate;
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--app-chat-canvas);
}
.side-chat-empty {
  @apply flex flex-col items-center gap-2 text-center text-muted-foreground text-ui-body;
  max-width: 25em;
  padding: 12px;
  line-height: 1.65;
}
.side-chat-empty h3 { @apply text-foreground font-medium; }
.side-chat-attention {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin: 0 var(--chat-input-gutter, 16px) 8px;
}
.side-chat-attention:empty { display: none; }
</style>

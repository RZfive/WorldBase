<script setup lang="ts">
import { MessagesSquare } from '@lucide/vue'
import { computed, inject, nextTick, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import ComputerUsePermissionDialog from '../../ComputerUsePermissionDialog.vue'
import ChatAttentionPanel from '../../chat/layout/ChatAttentionPanel.vue'
import ChatInput from '../../chat/layout/ChatInput.vue'
import { useChatDock } from '../../chat/layout/useChatDock'
import MessageList from '../../chat/messages/MessageList.vue'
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
  messages, inputText, focusDraft, filePreview, isLoading, activeStreamSessionId, send, stopCurrentStream,
  editingMessageId, startEditMessage, cancelEditMessage, submitEdit,
  pendingFiles, pendingImages, isUploadingFiles, uploadFeedback, addAttachments, removeFile, removeImage,
  currentAuthMode, changeAuthMode, computerUseEnabled, toggleComputerUse, computerPermissionDialogOpen,
  currentPendingAuthCount, currentPendingAuthRequest, currentPendingSudoPasswordCount, currentSudoPasswordRequest,
  currentAskUserRequests, respondToAskUserRequest, respondToAuthRequest, respondToSudoPasswordRequest
} = useSideChat(props.tab.id, host)

const chatDock = useChatDock()
const composer = ref<InstanceType<typeof ChatInput> | null>(null)
onMounted(() => {
  if (!focusDraft.value) return
  focusDraft.value = false
  void nextTick(() => composer.value?.focus())
})
const showSkillPicker = ref(false)
const activeTodoItems = computed(() => getLatestVisibleTodoItems(messages.value, isLoading.value))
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
      :messages="messages" :is-loading="isLoading"
      :file-preview="filePreview"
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

    <div ref="chatDock" class="side-chat-dock">
      <div class="side-chat-attention" aria-live="polite">
        <ChatAttentionPanel :requests="currentAskUserRequests" :items="activeTodoItems" :is-loading="isLoading"
          :auth-request="currentPendingAuthRequest" :auth-count="currentPendingAuthCount"
          :sudo-request="currentSudoPasswordRequest" :sudo-count="currentPendingSudoPasswordCount"
          @respond-auth="respondToAuthRequest" @respond-sudo-password="respondToSudoPasswordRequest"
          @submit="respondToAskUserRequest" @cancel="id => respondToAskUserRequest(id, null)" />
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
    </div>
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
  --chat-input-card-inset: 100px;
  position: relative;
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
.side-chat-dock {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  z-index: 9;
  display: flex;
  flex-direction: column;
  pointer-events: none;
}
.side-chat-dock > .chat-input { pointer-events: auto; }
.side-chat-attention {
  --chat-task-position: absolute;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  margin: 0 var(--chat-input-gutter, 16px) 8px;
}
.side-chat-attention:empty { display: none; }
</style>

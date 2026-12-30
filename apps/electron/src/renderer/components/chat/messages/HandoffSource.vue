<script setup lang="ts">
import { computed } from 'vue'
import { I18nT, useI18n } from 'vue-i18n'
import { isCompanionThread } from '../../../../shared/companion.js'
import UiButton from '../../ui/button/Button.vue'
import SidebarIcon from '../layout/SidebarIcon.vue'
import { desktopChatOpenRequest } from '../panel/desktop-activity'
import { sharedChatPanelState } from '../panel/shared-state'

const props = defineProps<{ sourceId: string }>()
const { t } = useI18n()
const source = computed(() => sharedChatPanelState.conversations.value.find(chat => chat.id === props.sourceId))
const title = computed(() => isCompanionThread(props.sourceId)
  ? t('chatUi.handoffCompanion')
  : source.value?.title.trim() || t('mainDialog.untitledConversation'))

function openSource () {
  if (source.value) desktopChatOpenRequest.value = { kind: 'conversation', id: source.value.id }
}
</script>

<template>
  <div class="handoff-source flex max-w-full items-center self-end whitespace-pre text-ui-body text-ui-muted">
    <SidebarIcon name="robot" :size="14" class="mr-1 shrink-0" aria-hidden="true" />
    <I18nT v-if="source" keypath="chatUi.conversationHandoff" scope="global">
      <template #source>
        <UiButton
          type="button" variant="link" size="inline" class="min-w-0 shrink font-medium"
          :title="t('chatUi.openHandoffSource', { title })"
          :aria-label="t('chatUi.openHandoffSource', { title })"
          @click="openSource"
        >
          <bdi class="truncate">{{ title }}</bdi>
        </UiButton>
      </template>
    </I18nT>
    <span v-else>{{ t('chatUi.handoffSourceUnavailable') }}</span>
  </div>
</template>

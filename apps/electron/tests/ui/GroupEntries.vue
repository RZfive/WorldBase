<script setup lang="ts">
import { onUnmounted, ref } from 'vue'
import SidebarGroups from '../../src/renderer/components/chat/layout/SidebarGroups.vue'
import OnlineGroupsDialog from '../../src/renderer/components/chat/layout/OnlineGroupsDialog.vue'
import type { GroupEntry, SidebarGroupAction } from '../../src/renderer/components/chat/layout/sidebar-groups'
import type { GroupSidebarItem } from '../../src/renderer/components/chat/layout/ConversationSidebar.types'

const entry = ref<GroupEntry>()
const last = ref('')
const pinned = ref<string[]>([])
const search = ref('')
const common = { isActive: false, isStreaming: false, unreadCount: 0, pendingAuthCount: 0, subtitle: '', icon: '', searchText: '', conversationId: null }
const rows: GroupSidebarItem[] = [
  { ...common, id: 'online:local', title: '办公室协作群', groupType: 'online', mentioned: true },
  { ...common, id: 'agents', title: '研究助手', groupType: 'local', conversationId: 'chat-agent' }
]
function act (action: SidebarGroupAction, groupId?: string, itemId?: string) {
  last.value = action
  if (action !== 'create-ai') entry.value = { action, groupId, itemId }
}
const enter = (event: Event) => {
  const value = (event as CustomEvent<GroupEntry>).detail
  act(value.action, value.groupId, value.itemId)
}
window.addEventListener('test-group-entry', enter)
onUnmounted(() => window.removeEventListener('test-group-entry', enter))
</script>

<template>
  <div class="group-entries-fixture" style="padding:12px;box-sizing:border-box;width:260px;background:var(--app-chat-list-surface);height:100vh;overflow-y:auto" :data-last="last" :data-pin="pinned[0]">
    <SidebarGroups :group-items="search ? [] : rows" :search="search" :pinned-ids="pinned"
      @group-action="act" @open-group="last=$event" @delete-conversation="last=$event"
      @pin="pinned=pinned.length?[]:[$event]" />
    <OnlineGroupsDialog :open="!!entry" :entry="entry" @close="entry=undefined" />
  </div>
</template>

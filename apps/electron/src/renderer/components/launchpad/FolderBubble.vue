<script setup lang="ts">
import ApplicationInfo from './ApplicationInfo.vue'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiDialogFrame from '../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../ui/dialog/DialogSurface.vue'
import FolderNameInput from './FolderNameInput.vue'
import type { LaunchFolder, LaunchpadDropTarget, Project } from './types'

const props = defineProps<{
  openFolderData: LaunchFolder | null
  openFolderProjects: Project[]
  canReorder: boolean
  dropTarget: LaunchpadDropTarget | null
  renamingId: string | null
  renameInput: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'dragoverOverlay', event: DragEvent): void
  (e: 'dropOverlay', event: DragEvent): void
  (e: 'dragstart', payload: { event: DragEvent; itemId: string; itemType: 'project'; source: 'folder'; folderId: string }): void
  (e: 'dragend'): void
  (e: 'dragoverProject', payload: { event: DragEvent; targetProjectId: string; folderId: string }): void
  (e: 'dropProject', payload: { event: DragEvent; targetProjectId: string; folderId: string }): void
  (e: 'dragoverBody', event: DragEvent): void
  (e: 'dropBody', event: DragEvent): void
  (e: 'selectProject', project: Project): void
  (e: 'showMenu', payload: { event: MouseEvent; target: Project; kind: 'project' }): void
  (e: 'update:renameInput', value: string): void
  (e: 'commitRename', folderId: string): void
  (e: 'cancelRename'): void
  (e: 'startRename', folder: LaunchFolder): void
}>()

function dropClass (projectId: string): string | null {
  if (!props.dropTarget || props.dropTarget.id !== projectId) return null
  return `drop-${props.dropTarget.action}`
}

</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :open="Boolean(openFolderData)" @close="emit('close')">
      <template #title>{{ openFolderData?.name }}</template>
      <div
        v-if="openFolderData" class="folder-bubble-overlay" @click.self="emit('close')"
        @dragover="emit('dragoverOverlay', $event)" @drop="emit('dropOverlay', $event)"
      >
        <UiDialogSurface>
          <div class="folder-bubble">
            <header>
              <UiIcon name="folder" class="text-ui-accent" />
              <FolderNameInput
                v-if="renamingId === openFolderData.id" :value="renameInput"
                @input="emit('update:renameInput', $event)" @commit="emit('commitRename', openFolderData.id)"
                @cancel="emit('cancelRename')"
              />
              <template v-else>
                <h3 class="m-0 truncate text-ui-section font-semibold" @dblclick="emit('startRename', openFolderData)">
                  {{ openFolderData.name }}
                </h3>
                <UiButton variant="ghost" size="icon-xs" :aria-label="$t('common.rename')" @click="emit('startRename', openFolderData)">
                  <UiIcon name="pencil" />
                </UiButton>
              </template>
              <UiButton variant="ghost" size="icon-xs" class="ml-auto" :aria-label="$t('common.close')" @click="emit('close')">
                <UiIcon name="x" />
              </UiButton>
            </header>
            <div class="folder-bubble-body" @dragover="emit('dragoverBody', $event)" @drop="emit('dropBody', $event)">
              <div v-if="!openFolderProjects.length" class="py-6 text-center text-ui-body text-ui-muted">
                {{ $t('launchpad.folderEmptyDropHint') }}
              </div>
              <div v-else class="folder-bubble-grid">
                <div
                  v-for="project in openFolderProjects"
                  :key="project.id" :class="['folder-item', dropClass(project.id)]"
                  :draggable="canReorder"
                  @dragstart="emit('dragstart', { event: $event, itemId: project.id, itemType: 'project', source: 'folder', folderId: openFolderData.id })"
                  @dragover="emit('dragoverProject', { event: $event, targetProjectId: project.id, folderId: openFolderData.id })"
                  @drop="emit('dropProject', { event: $event, targetProjectId: project.id, folderId: openFolderData.id })"
                  @dragend="emit('dragend')"
                  @contextmenu="emit('showMenu', { event: $event, target: project, kind: 'project' })"
                >
                  <UiButton variant="ghost" size="row" class="folder-open" :disabled="project.lightApp?.enabled === false" @click="emit('selectProject', project)">
                    <ApplicationInfo :app="project" :size="40" />
                  </UiButton>
                  <UiButton
                    variant="ghost" size="icon-xs" class="folder-more"
                    aria-haspopup="menu" :aria-label="$t('appLibrary.options', { name: project.name || project.id })"
                    @click.stop="emit('showMenu', { event: $event, target: project, kind: 'project' })"
                  ><UiIcon name="more" /></UiButton>
                </div>
              </div>
            </div>
          </div>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </Teleport>
</template>

<style scoped>
@reference '../../../tailwind.css';
.folder-bubble-overlay { @apply fixed inset-0 z-[6000] grid place-items-center bg-black/25; }
.folder-bubble { @apply flex max-h-[68vh] flex-col overflow-hidden; width: min(560px, calc(100vw - 32px)); }
header { @apply flex min-w-0 items-center gap-2 px-5 py-3; border-bottom: 1px solid var(--ui-stroke); }
.folder-bubble-body { @apply overflow-y-auto p-3; }
.folder-bubble-grid { @apply grid gap-2; grid-template-columns: repeat(auto-fill, minmax(min(238px, 100%), 1fr)); }
.folder-item { @apply relative min-w-0; }
.folder-open { @apply min-h-17 w-full gap-3 py-3 pr-9; }
.folder-more { @apply absolute right-1 top-1/2 -translate-y-1/2; }
.drop-before::before, .drop-after::after {
  content: '';
  @apply absolute inset-y-1 w-0.5 rounded-full bg-ui-primary;
}
.drop-before::before { left: -5px; }
.drop-after::after { right: -5px; }
</style>

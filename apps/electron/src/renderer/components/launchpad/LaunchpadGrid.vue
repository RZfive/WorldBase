<script setup lang="ts">
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import ApplicationInfo from './ApplicationInfo.vue'
import { libraryKind } from './library'
import FolderNameInput from './FolderNameInput.vue'
import type { LaunchFolder, LaunchpadDropTarget, LaunchpadGridItem, Project } from './types'
import { computed } from 'vue'

const props = defineProps<{
  gridItems: LaunchpadGridItem[]
  canReorder: boolean
  projects: Project[]
  dropTarget: LaunchpadDropTarget | null
  renamingId: string | null
  renameInput: string
}>()

const emit = defineEmits<{
  (e: 'dragstart', payload: { event: DragEvent; itemId: string; itemType: 'project' | 'folder' }): void
  (e: 'dragover', payload: { event: DragEvent; targetId: string; targetType: 'project' | 'folder' }): void
  (e: 'dragleave'): void
  (e: 'drop', payload: { event: DragEvent; targetId: string; targetType: 'project' | 'folder' }): void
  (e: 'dragend'): void
  (e: 'openFolder', folder: LaunchFolder): void
  (e: 'selectProject', project: Project): void
  (e: 'showMenu', payload: { event: MouseEvent; target: Project | LaunchFolder; kind: 'project' | 'folder' }): void
  (e: 'update:renameInput', value: string): void
  (e: 'commitRename', folderId: string): void
  (e: 'cancelRename'): void
}>()

function dropClass (item: LaunchpadGridItem): string | null {
  if (!props.dropTarget || props.dropTarget.id !== item.data.id) return null
  return `drop-${props.dropTarget.action}`
}

const projectsById = computed(() => new Map(props.projects.map(project => [project.id, project])))
</script>

<template>
  <div class="app-grid">
    <div
      v-for="item in gridItems" :key="item.kind + '-' + item.data.id"
      :class="['app-tile', dropClass(item)]"
      :data-kind="item.kind === 'project' ? libraryKind(item.data) : 'folder'"
      :draggable="canReorder && !renamingId"
      @dragstart="emit('dragstart', { event: $event, itemId: item.data.id, itemType: item.kind })"
      @dragover="emit('dragover', { event: $event, targetId: item.data.id, targetType: item.kind })"
      @dragleave="emit('dragleave')"
      @drop="emit('drop', { event: $event, targetId: item.data.id, targetType: item.kind })"
      @dragend="emit('dragend')"
      @contextmenu="emit('showMenu', { event: $event, target: item.data, kind: item.kind })"
    >
      <template v-if="item.kind === 'folder'">
        <FolderNameInput
          v-if="renamingId === item.data.id" :value="renameInput" class="mx-3"
          @input="emit('update:renameInput', $event)" @commit="emit('commitRename', item.data.id)"
          @cancel="emit('cancelRename')"
        />
        <UiButton v-else variant="ghost" size="row" class="open-app" @click="emit('openFolder', item.data)">
          <span class="folder-preview">
            <ApplicationMark
              v-for="id in item.data.projectIds.slice(0, 4)" :key="id"
              :app-id="id" :type="projectsById.get(id)?.type" :icon="projectsById.get(id)?.icon" :size="16"
            />
            <UiIcon v-if="!item.data.projectIds.length" name="folder" />
          </span>
          <span class="grid min-w-0 gap-1">
            <strong class="truncate font-semibold text-ui-ink" :title="item.data.name">{{ item.data.name }}</strong>
            <span class="text-ui-caption text-ui-muted">{{ $t('appLibrary.folderCount', { count: item.data.projectIds.length }, item.data.projectIds.length) }}</span>
          </span>
        </UiButton>
      </template>
      <UiButton
        v-else variant="ghost" size="row" class="open-app" :class="{ 'installed-app': item.data.lightApp }"
        :disabled="item.data.lightApp?.enabled === false" @click="emit('selectProject', item.data)"
      >
        <ApplicationInfo :app="item.data" />
      </UiButton>
      <UiButton
        v-if="renamingId !== item.data.id" variant="ghost" size="icon-xs" class="tile-more"
        aria-haspopup="menu" :aria-label="$t('appLibrary.options', { name: item.data.name || item.data.id })"
        @click.stop="emit('showMenu', { event: $event, target: item.data, kind: item.kind })"
      ><UiIcon name="more" /></UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';
.app-grid {
  @apply grid gap-3;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 244px), 1fr));
}
.app-tile {
  @apply relative flex min-h-21 min-w-0 items-center rounded-[var(--ui-radius-panel)] bg-ui-surface;
  border: 1px solid var(--ui-stroke);
  transition: background-color .15s, border-color .15s;
}
.app-tile:is(:hover, :focus-within) { @apply bg-ui-field; }
.open-app { @apply h-full min-w-0 flex-1 shrink gap-3 rounded-[inherit] py-4 pl-4 pr-9 hover:bg-transparent; }
.tile-more { @apply absolute right-1.5 top-1/2 -translate-y-1/2 text-ui-muted hover:bg-ui-field-hover; }
.tile-more :deep(svg) { width: 16px; height: 16px; }
.folder-preview {
  @apply grid size-[46px] shrink-0 grid-cols-2 grid-rows-2 place-items-center gap-0.5 rounded-xl p-[5px];
  background: var(--lp-folder-soft);
  border: 1px solid var(--lp-folder-border);
}
.folder-preview > svg { @apply col-span-2 row-span-2; }
.drop-merge, .drop-into-folder { @apply border-ui-accent bg-(--app-accent-soft); }
.drop-before::before, .drop-after::after {
  content: '';
  @apply absolute inset-y-2 w-0.5 rounded-full bg-ui-primary;
}
.drop-before::before { left: -8px; }
.drop-after::after { right: -8px; }
</style>

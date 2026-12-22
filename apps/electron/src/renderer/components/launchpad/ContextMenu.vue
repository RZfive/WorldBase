<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import { useI18n } from 'vue-i18n'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiFloatingSurface from '../ui/popover/FloatingSurface.vue'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'

import type { LaunchFolder, Project } from './types'

const props = defineProps<{
  visible: boolean
  x: number
  y: number
  target: Project | LaunchFolder | null
  kind: 'project' | 'folder' | 'blank'
  folders: LaunchFolder[]
  folderedIds: Set<string>
}>()

const emit = defineEmits<{
  (e: 'hide'): void
  (e: 'details', project: Project): void
  (e: 'editProject', project: Project): void
  (e: 'openProject', project: Project): void
  (e: 'viewSource', project: Project): void
  (e: 'exportProject', project: Project): void
  (e: 'openInWindow', project: Project): void
  (e: 'startProject', project: Project): void
  (e: 'stopProject', project: Project): void
  (e: 'optimizeInChat', project: Project): void
  (e: 'deleteWebApp', appId: string): void
  (e: 'moveToFolder', projectId: string, folderId: string): void
  (e: 'removeFromFolder', projectId: string): void
  (e: 'deleteProject', project: Project): void
  (e: 'renameFolder', folder: LaunchFolder): void
  (e: 'deleteFolder', folderId: string): void
  (e: 'createFolder'): void
  (e: 'importPackage'): void
  (e: 'refresh'): void
}>()

const { t } = useI18n()
const menuRef = ref<HTMLElement | null>(null)
const menuPosition = ref({ x: 0, y: 0 })

function clampMenuPosition () {
  if (!props.visible) return

  const margin = 12
  const menuWidth = menuRef.value?.offsetWidth ?? 0
  const menuHeight = menuRef.value?.offsetHeight ?? 0
  const maxX = Math.max(margin, window.innerWidth - menuWidth - margin)
  const maxY = Math.max(margin, window.innerHeight - menuHeight - margin)

  menuPosition.value = {
    x: Math.min(Math.max(props.x, margin), maxX),
    y: Math.min(Math.max(props.y, margin), maxY)
  }
}

watch(
  () => [props.visible, props.x, props.y, props.kind, props.target],
  async ([visible]) => {
    if (!visible) return
    await nextTick()
    clampMenuPosition()
    menuRef.value?.querySelector<HTMLButtonElement>('.ctx-item')?.focus({ preventScroll: true })
  },
  { immediate: true }
)

onMounted(() => {
  window.addEventListener('resize', clampMenuPosition)
})

onUnmounted(() => {
  window.removeEventListener('resize', clampMenuPosition)
})

type MenuItem = { icon: string; label: string; run: () => void; danger?: boolean }

const sections = computed<MenuItem[][]>(() => {
  if (props.kind === 'blank') {
    return [[
      { icon: 'folder', label: t('launchpad.newFolder'), run: () => emit('createFolder') },
      { icon: 'arrow-down-to-line', label: t('launchpad.importApp'), run: () => emit('importPackage') },
      { icon: 'refresh', label: t('launchpad.refresh'), run: () => emit('refresh') }
    ]]
  }
  if (!props.target) return []
  if (props.kind === 'folder') {
    const folder = props.target as LaunchFolder
    return [[
      { icon: 'pencil', label: t('common.rename'), run: () => emit('renameFolder', folder) },
      { icon: 'trash', label: t('launchpad.deleteFolder'), run: () => emit('deleteFolder', folder.id), danger: true }
    ]]
  }

  const project = props.target as Project
  const web = project.kind === 'web'
  const groups: MenuItem[][] = []
  const actions: MenuItem[] = []
  if (project.lightApp?.enabled !== false) {
    actions.push({
      icon: web ? 'globe' : project.lightApp ? 'zap' : 'wand',
      label: t(web ? 'launchpad.openWeb' : 'launchpad.openApp'), run: () => emit('openProject', project)
    })
  }
  groups.push(actions)
  if (project.lightApp) {
    actions.push({ icon: 'shield', label: t('lightAppUi.details'), run: () => emit('details', project) })
  } else if (!web) {
    actions.push(
      { icon: 'pencil', label: t('launchpad.editNameIcon'), run: () => emit('editProject', project) },
      { icon: 'laptop', label: t('launchpad.viewSource'), run: () => emit('viewSource', project) },
      { icon: 'package', label: t('launchpad.exportApp'), run: () => emit('exportProject', project) },
      { icon: 'arrow-up-right', label: t('launchpad.openInWindow'), run: () => emit('openInWindow', project) }
    )
    groups.push([
      project.runtime?.status === 'running'
        ? { icon: 'stop', label: t('launchpad.stop'), run: () => emit('stopProject', project) }
        : { icon: 'play', label: t('launchpad.start'), run: () => emit('startProject', project) },
      { icon: 'message', label: t('launchpad.continueOptimize'), run: () => emit('optimizeInChat', project) }
    ])
  }
  const moves: MenuItem[] = props.folders.filter(folder => !folder.projectIds.includes(project.id)).map(folder => ({
    icon: 'folder', label: t('launchpad.moveToFolder', { name: folder.name }),
    run: () => emit('moveToFolder', project.id, folder.id)
  }))
  if (props.folderedIds.has(project.id)) {
    moves.push({ icon: 'arrow-up-from-line', label: t('launchpad.removeFromFolder'), run: () => emit('removeFromFolder', project.id) })
  }
  if (moves.length) groups.push(moves)
  if (!project.lightApp) {
    groups.push([web
      ? { icon: 'trash', label: t('launchpad.removeFromLaunchpad'), run: () => emit('deleteWebApp', project.id), danger: true }
      : { icon: 'trash', label: t('launchpad.deleteProject'), run: () => emit('deleteProject', project), danger: true }
    ])
  }
  return groups
})

function navigate (event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.stopPropagation()
    event.preventDefault()
    emit('hide')
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const buttons = Array.from(menuRef.value?.querySelectorAll<HTMLButtonElement>('.ctx-item') ?? [])
  if (!buttons.length) return
  event.preventDefault()
  const index = buttons.findIndex(item => item === document.activeElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
  buttons[next]?.focus()
}
</script>

<template>
  <Teleport to="body">
    <UiFloatingSurface v-if="props.visible">
      <div
        ref="menuRef" class="lp-ctx-menu" role="menu"
        :aria-label="props.target?.name || t('appShell.launchpad')"
        :style="{ left: menuPosition.x + 'px', top: menuPosition.y + 'px' }"
        @click.stop @contextmenu.prevent.stop @keydown="navigate"
      >
        <div v-for="(section, index) in sections" :key="index" role="group" class="ctx-section">
          <UiButton
            v-for="(action, i) in section" :key="i" type="button" size="row" variant="ghost"
            role="menuitem" class="ctx-item" :class="{ 'ctx-danger': action.danger }"
            @click="emit('hide'); action.run()"
          >
            <UiIcon :name="action.icon" /><span class="truncate" :title="action.label">{{ action.label }}</span>
          </UiButton>
        </div>
      </div>
    </UiFloatingSurface>
  </Teleport>
</template>

<style scoped>
@reference '../../../tailwind.css';
.lp-ctx-menu {
  @apply fixed z-[10000] min-w-[180px] overflow-y-auto overscroll-contain p-1;
  max-width: min(340px, calc(100vw - 24px));
  max-height: calc(100vh - 24px);
  width: max-content;
}
.ctx-section { @apply flex flex-col; }
.ctx-section + .ctx-section { @apply mt-1 border-t border-ui-stroke pt-1; }
.ctx-item { @apply w-full min-w-0 px-2.5 py-1.5 text-ui-body text-ui-ink; }
.ctx-item:is(:hover, :focus-visible) { @apply bg-ui-field; }
.ctx-item.ctx-danger { @apply text-(--app-danger); }
.ctx-item.ctx-danger:is(:hover, :focus-visible) {
  background: color-mix(in srgb, var(--app-danger) 12%, transparent);
}
</style>

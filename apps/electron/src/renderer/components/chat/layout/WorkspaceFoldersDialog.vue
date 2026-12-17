<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import { normalizeAdditionalRoots } from '../../../../shared/workspace-folders'
import UiButton from '../../ui/button/Button.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiFormField from '../../ui/field/FormField.vue'
import UiInput from '../../ui/input/Input.vue'
import SidebarIcon from './SidebarIcon.vue'

const props = defineProps<{
  name: string
  rootPath: string
  additionalRoots: string[]
}>()
const emit = defineEmits<{
  save: [name: string, additionalRoots: string[]]
  close: []
}>()

const { t } = useI18n()
const nameId = useId()
const draftName = ref(props.name)
const folders = ref(normalizeAdditionalRoots(props.rootPath, props.additionalRoots))
const picking = ref(false)
const pickFailed = ref(false)

async function addFolders (): Promise<void> {
  if (picking.value) return
  picking.value = true
  pickFailed.value = false
  try {
    const picked = await window.electronAPI?.pickFolderWorkspace({ multiple: true })
    if (!picked) {
      pickFailed.value = true
      return
    }
    if (picked.canceled) return
    const paths = picked.rootPaths?.length ? picked.rootPaths : [picked.rootPath]
    folders.value = normalizeAdditionalRoots(props.rootPath, [...folders.value, ...paths])
  } catch {
    pickFailed.value = true
  } finally {
    picking.value = false
  }
}

function save (): void {
  const name = draftName.value.trim()
  if (name && !picking.value) emit('save', name, [...folders.value])
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="emit('close')">
      <template #title>{{ t('chatUi.editWorkspace') }}</template>
      <div class="workspace-folders-backdrop" @click.self="emit('close')">
        <UiDialogSurface>
          <form class="workspace-folders-dialog" @submit.prevent="save">
            <h2 class="m-0 text-ui-dialog font-semibold">{{ t('chatUi.editWorkspace') }}</h2>
            <div class="workspace-folders-body">
              <UiFormField :id="nameId" :label="t('chatUi.workspaceName')">
                <UiInput :id="nameId" v-model="draftName" autocomplete="off" required />
              </UiFormField>
              <section>
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <h3 class="ui-form-label m-0">{{ t('chatUi.workspaceFolders') }}</h3>
                  <UiButton type="button" variant="ghost" size="xs" class="workspace-add-folders" :disabled="picking" @click="addFolders">
                    <SidebarIcon name="folderPlus" />
                    {{ t('chatUi.workspaceAddFolders') }}
                  </UiButton>
                </div>
                <ul class="workspace-folders-list" :aria-label="t('chatUi.workspaceFolders')">
                  <li v-for="path in [rootPath, ...folders]" :key="path">
                    <SidebarIcon name="folder" class="shrink-0 text-ui-muted" />
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-2">
                        <strong class="truncate font-medium">{{ path.split(/[\\/]/).filter(Boolean).pop() || path }}</strong>
                        <span v-if="path === rootPath" class="primary-folder">{{ t('chatUi.workspacePrimaryFolder') }}</span>
                      </div>
                      <div class="folder-path" dir="ltr">{{ path }}</div>
                    </div>
                    <UiButton
                      v-if="path !== rootPath" type="button" variant="ghost" size="icon-xs"
                      :aria-label="t('chatUi.workspaceRemoveFolder', { path })"
                      :title="t('common.remove')"
                      @click="folders = folders.filter(folder => folder !== path)"
                    >
                      <SidebarIcon name="close" />
                    </UiButton>
                  </li>
                </ul>
                <p class="m-0 text-ui-caption text-ui-muted">{{ t('chatUi.workspaceFoldersHint') }}</p>
                <p v-if="pickFailed" role="alert" class="mt-2 mb-0 text-ui-caption text-(--app-danger)">
                  {{ t('chatUi.workspacePickFailed') }}
                </p>
              </section>
            </div>
            <footer class="flex justify-end gap-2">
              <UiButton type="button" variant="secondary" size="sm" @click="emit('close')">{{ t('common.cancel') }}</UiButton>
              <UiButton type="submit" variant="default" size="sm" :disabled="picking || !draftName.trim()">
                {{ t('common.save') }}
              </UiButton>
            </footer>
          </form>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.workspace-folders-backdrop {
  @apply fixed inset-0 flex items-center justify-center p-4;
  z-index: 12000;
  background: rgb(11 18 28 / 46%);
}
.workspace-folders-dialog {
  @apply flex min-w-0 flex-col gap-5 p-6;
  width: min(480px, 100%);
  max-height: min(680px, calc(100vh - 32px));
}
.workspace-folders-body {
  @apply flex min-h-0 flex-col gap-5 overflow-y-auto overscroll-contain;
  margin: -4px;
  padding: 4px;
}
.workspace-folders-body > * {
  flex-shrink: 0;
}
.workspace-folders-body input,
.workspace-folders-list {
  background: color-mix(in srgb, var(--ui-canvas) 65%, var(--ui-field));
}
.workspace-add-folders {
  @apply text-ui-accent;
}
.workspace-folders-list {
  @apply my-2 list-none rounded-[var(--ui-radius-control)] px-3;
}
.workspace-folders-list li {
  @apply flex items-center gap-2.5 py-2.5;
}
.workspace-folders-list li + li {
  border-top: 1px solid var(--ui-stroke);
}
.folder-path {
  @apply select-text text-ui-caption text-ui-muted;
  overflow-wrap: anywhere;
}
.primary-folder {
  @apply shrink-0 rounded-[var(--ui-radius-xs)] px-1.5 text-ui-caption text-ui-accent;
  background: var(--app-accent-wash);
}
</style>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  DropdownMenuRoot, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuPortal, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent
} from 'reka-ui'
import { CodeXml, FolderOpen, GitFork, SquareTerminal } from '@lucide/vue'
import { projectEditors, type ProjectOpenTarget } from '../../../../shared/project-open-targets.js'
import { isMacPlatform } from './online-group-discovery'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import { floatingStyles } from '../../ui/styles'
import { usePageInteraction } from '../../ui/page-interaction'
import type { ConversationSidebarItem } from './ConversationSidebar.types'
import SidebarIcon from './SidebarIcon.vue'

const props = defineProps<{
  conversation: Pick<ConversationSidebarItem, 'id' | 'title' | 'isStreaming'>
  pinned: boolean
  rename: (id: string, title: string) => Promise<boolean>
  fork?: () => Promise<string | null>
  canFork?: boolean
  canOpenProject?: boolean
}>()
const emit = defineEmits<{
  (e: 'togglePin', id: string): void
  (e: 'newConversation'): void
  (e: 'openWith', target: ProjectOpenTarget): void
  (e: 'delete', id: string): void
}>()
const { t } = useI18n()
const interactive = usePageInteraction()
const showInFinder = isMacPlatform(navigator.platform)
const destinations = ref<Array<{ id: ProjectOpenTarget; icon?: string }>>([{ id: 'file-manager' }])
function targetName (id: ProjectOpenTarget) {
  if (id === 'file-manager') return t(showInFinder ? 'chatUi.conversationDestinations.finder' : 'chatUi.conversationDestinations.fileManager')
  if (id === 'terminal') return t('chatUi.conversationDestinations.terminal')
  return projectEditors[id]
}
const title = computed(() => props.conversation.title || t('chatUi.newConversation'))
const open = ref(false)
const editing = ref(false)
const input = ref<HTMLInputElement | null>(null)
const draft = ref('')
const saving = ref(false)
const forking = ref(false)
const error = ref('')
const forkDisabled = computed(() => !props.fork || !props.canFork || props.conversation.isStreaming || forking.value)

watch(interactive, active => { if (!active) open.value = false })
watch(open, async active => {
  if (active) {
    editing.value = false
    error.value = ''
    if (props.canOpenProject) {
      const apps = await window.electronAPI?.listProjectOpenTargets?.().catch(() => [])
      if (apps?.length) destinations.value = apps
    }
  }
})

async function beginRename () {
  draft.value = props.conversation.title
  editing.value = true
  error.value = ''
  await nextTick()
  input.value?.focus()
  input.value?.select()
}

async function saveRename () {
  const next = draft.value.trim()
  if (!next || saving.value) return
  if (next === props.conversation.title) {
    open.value = false
    return
  }
  saving.value = true
  try {
    if (await props.rename(props.conversation.id, next)) open.value = false
    else error.value = t('common.saveFailed', { message: t('common.unknown') })
  } catch (cause) {
    error.value = t('common.saveFailed', { message: cause instanceof Error ? cause.message : String(cause) })
  } finally {
    saving.value = false
  }
}

async function forkCurrent () {
  if (forkDisabled.value || !props.fork) return
  forking.value = true
  error.value = ''
  try {
    if (await props.fork()) open.value = false
    else error.value = t('chatUi.forkConversationFailed')
  } catch {
    error.value = t('chatUi.forkConversationFailed')
  } finally {
    forking.value = false
  }
}

function confirmDelete () {
  if (props.conversation.isStreaming) return
  open.value = false
  if (window.confirm(t('settings.storage.chat.confirm', { title: title.value }))) {
    emit('delete', props.conversation.id)
  }
}
</script>

<template>
  <DropdownMenuRoot v-model:open="open" :modal="false">
    <DropdownMenuTrigger as-child>
      <UiButton variant="ghost" size="sm" type="button" :title="title"
        class="conversation-title -ml-2.5 min-w-0 max-w-[min(440px,72cqi)] shrink gap-1 px-2.5 text-ui-section font-semibold text-ui-ink">
        <span class="truncate">{{ title }}</span>
        <SidebarIcon name="chevron" class="title-chevron size-3.5 text-ui-muted" />
      </UiButton>
    </DropdownMenuTrigger>
    <DropdownMenuPortal v-if="interactive">
      <DropdownMenuContent align="start" :side-offset="5" :collision-padding="8" :aria-label="title"
        :class="[floatingStyles, 'conversation-menu', editing ? 'w-80 p-3' : 'w-48 p-1']">
        <form v-if="editing" class="grid gap-2" @submit.prevent="saveRename" @keydown.stop @keydown.esc="open = false">
          <UiInput as-child>
            <input ref="input" v-model="draft" type="text" :aria-label="$t('common.rename')" :disabled="saving">
          </UiInput>
          <div class="flex justify-end gap-2">
            <UiButton variant="ghost" size="xs" type="button" @click="open = false">{{ $t('common.cancel') }}</UiButton>
            <UiButton size="xs" type="submit" :disabled="saving || !draft.trim()">{{ $t(saving ? 'common.saving' : 'common.save') }}</UiButton>
          </div>
        </form>
        <div v-else class="conversation-actions">
          <DropdownMenuItem as-child @select.prevent="beginRename">
            <UiButton variant="ghost" size="row" type="button"><UiIcon name="pencil" />{{ $t('common.rename') }}</UiButton>
          </DropdownMenuItem>
          <DropdownMenuItem as-child @select="emit('togglePin', conversation.id)">
            <UiButton variant="ghost" size="row" type="button"><UiIcon name="pin" />{{ $t(pinned ? 'chatUi.unpin' : 'chatUi.pin') }}</UiButton>
          </DropdownMenuItem>
          <DropdownMenuSeparator class="menu-rule" />
          <DropdownMenuItem as-child @select="emit('newConversation')">
            <UiButton variant="ghost" size="row" type="button"><UiIcon name="message-plus" />{{ $t('chatUi.newConversation') }}</UiButton>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="fork" as-child :disabled="forkDisabled" @select.prevent="forkCurrent">
            <UiButton variant="ghost" size="row" type="button" class="conversation-fork" :disabled="forkDisabled"
              :title="$t('chatUi.forkConversationHint')">
              <GitFork aria-hidden="true" />{{ $t('chatUi.forkConversation') }}
            </UiButton>
          </DropdownMenuItem>
          <DropdownMenuSub v-if="canOpenProject">
            <DropdownMenuSubTrigger as-child>
              <UiButton variant="ghost" size="row" type="button" class="conversation-open-with">
                <UiIcon name="arrow-up-right" />{{ $t('chatUi.conversationOpenWith') }}
                <UiIcon name="chevron-right" class="ml-auto" />
              </UiButton>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent :side-offset="6" :align-offset="-5" :collision-padding="8"
                :class="[floatingStyles, 'conversation-menu w-52 p-1']">
                <div class="conversation-actions conversation-destinations">
                  <DropdownMenuItem v-for="target in destinations" :key="target.id" as-child @select="emit('openWith', target.id)">
                    <UiButton variant="ghost" size="row" type="button" :data-open-with="target.id">
                      <img v-if="target.icon" :src="target.icon" class="size-4 shrink-0" alt="" />
                      <FolderOpen v-else-if="target.id === 'file-manager'" aria-hidden="true" />
                      <SquareTerminal v-else-if="target.id === 'terminal'" aria-hidden="true" />
                      <CodeXml v-else aria-hidden="true" />
                      {{ targetName(target.id) }}
                    </UiButton>
                  </DropdownMenuItem>
                </div>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuSeparator class="menu-rule" />
          <DropdownMenuItem as-child :disabled="conversation.isStreaming" @select="confirmDelete">
            <UiButton variant="ghost" size="row" type="button" class="conversation-delete"
              :disabled="conversation.isStreaming" :title="conversation.isStreaming ? $t('chatUi.stopBeforeDeletingConversation') : undefined">
              <UiIcon name="trash" />{{ $t('common.delete') }}
            </UiButton>
          </DropdownMenuItem>
        </div>
        <p v-if="error" role="alert" class="m-1 px-1 text-ui-caption text-(--app-danger)">{{ error }}</p>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.conversation-title[data-slot='button'] {
  isolation: isolate;
  position: relative;
  background: transparent;
  border-radius: 999px;
  corner-shape: round;
}

.conversation-title::before {
  content: '';
  position: absolute;
  inset: 1px 0;
  z-index: -1;
  border-radius: inherit;
  corner-shape: round;
  background: color-mix(in srgb, var(--ui-field) 48%, transparent);
  backdrop-filter: blur(12px) saturate(125%);
  box-shadow: inset 0 0 0 1px var(--ui-stroke), inset 0 1px 0 rgb(255 255 255 / 10%), 0 1px 3px rgb(0 0 0 / 4%);
  opacity: 0;
  transition: opacity 140ms ease, background-color 140ms ease;
}

.conversation-title:is(:hover, :focus-visible, [data-state=open])::before { opacity: 0.65; }
.conversation-title[data-state=open]::before { background: color-mix(in srgb, var(--ui-field) 66%, transparent); }
.title-chevron { transition: transform 150ms ease; }
.conversation-title[data-state=open] .title-chevron { transform: rotate(180deg); }

.conversation-menu {
  z-index: 60;
  max-width: calc(100vw - 16px);
  max-height: var(--reka-popper-available-height);
  overflow-y: auto;
  background: color-mix(in srgb, var(--ui-floating) 93%, transparent);
  backdrop-filter: blur(22px) saturate(125%);
  transform-origin: var(--reka-popper-transform-origin);
  @apply data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 duration-150;
}

.conversation-actions { @apply grid gap-0.5; }
.menu-rule { @apply mx-2 my-1 h-px bg-ui-stroke; }
.conversation-actions [role=menuitem] {
  @apply min-h-8 gap-2.5 px-2.5 py-1.5 text-ui-ink outline-none;
}
.conversation-actions [role=menuitem] :deep(svg) { @apply text-ui-muted; }
.conversation-actions [role=menuitem]:is([data-highlighted], [data-state=open]) { @apply bg-ui-field; }
.conversation-actions .conversation-delete[role=menuitem],
.conversation-actions .conversation-delete :deep(svg) { color: var(--app-danger); }
.conversation-actions .conversation-delete[role=menuitem][data-highlighted] { @apply bg-destructive/10; }
@media (prefers-reduced-motion: reduce) {
  .conversation-title::before, .title-chevron { transition: none; }
}
@media (prefers-reduced-transparency: reduce) {
  .conversation-title::before, .conversation-title[data-state=open]::before { background: var(--ui-field); }
  .conversation-menu { background: var(--ui-floating); }
}
</style>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { MAX_PREVIEW_BYTES } from '../../../shared/skill-types'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'

const props = defineProps<{ skill: SkillInfo; formatSize: (size: number) => string }>()
type FileInfo = SkillInfo['files'][number]
interface Node {
  name: string
  path: string
  depth: number
  children: Map<string, Node>
  file?: FileInfo
}

const closed = ref(new Set<string>())
const previewPane = ref<HTMLElement>()
type Preview = { path: string } & ({ state: 'loading' } | { state: 'failed' } | { state: 'ready'; text: string })
const preview = shallowRef<Preview>()
const languages = computed(() => new Map(props.skill.scripts.map(script => [script.relativePath, script.language])))
const tree = computed(() => {
  const root = new Map<string, Node>()
  for (const file of props.skill.files) {
    let children = root
    let path = ''
    file.relativePath.split('/').forEach((name, depth) => {
      path = path ? path + '/' + name : name
      if (!children.has(name)) children.set(name, { name, path, depth, children: new Map() })
      const node = children.get(name)!
      if (path === file.relativePath) node.file = file
      children = node.children
    })
  }
  return root
})

const rows = computed(() => {
  const visible: Node[] = []
  const order = (node: Node) => node.path === props.skill.entryFile ? 0 : node.file ? 2 : 1
  function visit (nodes: Map<string, Node>) {
    const sorted = [...nodes.values()].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name))
    for (const node of sorted) {
      visible.push(node)
      if (!node.file && !closed.value.has(node.path)) visit(node.children)
    }
  }
  visit(tree.value)
  return visible
})

function toggle (path: string) {
  if (!closed.value.delete(path)) closed.value.add(path)
}

async function readFile (path: string) {
  if (!window.electronAPI) return
  const pending: Preview = { path, state: 'loading' }
  preview.value = pending
  void nextTick(() => previewPane.value?.scrollIntoView({ block: 'nearest' }))
  try {
    const text = await window.electronAPI.readSkillFile(props.skill.id, path)
    if (preview.value === pending) preview.value = { path, state: 'ready', text }
  } catch {
    if (preview.value === pending) preview.value = { path, state: 'failed' }
  }
}

function closePreview () {
  preview.value = undefined
}

watch([() => props.skill.id, () => props.skill.updatedAt, () => props.skill.mcp?.revision], closePreview)
onBeforeUnmount(closePreview)
</script>

<template>
  <div class="files" :class="{ 'with-preview': preview }" @keydown.esc="closePreview">
    <ul class="tree">
      <li v-for="row in rows" :key="row.path" :style="{ paddingLeft: Math.min(row.depth, 6) * 12 + 'px' }">
        <UiButton v-if="!row.file" size="row" variant="ghost" class="branch" :aria-expanded="!closed.has(row.path)"
          :title="row.path" @click="toggle(row.path)">
          <UiIcon name="chevron-right" :class="{ 'rotate-90': !closed.has(row.path) }" />
          <UiIcon :name="closed.has(row.path) ? 'folder' : 'folder-open'" />
          <span>{{ row.name }}</span>
        </UiButton>
        <UiButton v-else variant="ghost" size="row" class="leaf" :aria-pressed="preview?.path === row.path"
          :title="row.path" :disabled="row.file.size > MAX_PREVIEW_BYTES"
          :aria-label="row.file.size > MAX_PREVIEW_BYTES ? undefined : $t('settings.skills.previewFile', { path: row.path })"
          @click="preview?.path === row.path ? closePreview() : readFile(row.path)">
          <UiIcon :name="row.file.type === 'script' || row.file.type === 'code' ? 'code' : row.file.type === 'markdown' ? 'document' : 'file'" />
          <span class="truncate">{{ row.name }}</span>
          <span v-if="row.file.size > MAX_PREVIEW_BYTES" class="size">{{ $t('settings.skills.tooLarge') }}</span>
          <template v-else>
            <strong v-if="row.path === skill.entryFile">{{ $t('settings.skills.entry') }}</strong>
            <span v-else class="type">{{ languages.get(row.path) || $t('settings.skills.fileTypes.' + row.file.type) }}</span>
            <span v-if="!skill.mcp?.dynamic" class="size">{{ formatSize(row.file.size) }}</span>
            <UiIcon name="book" class="preview-icon" />
          </template>
        </UiButton>
      </li>
    </ul>
    <div v-if="preview" ref="previewPane" class="preview">
      <div class="preview-heading">
        <code :title="preview.path">{{ preview.path }}</code>
        <UiButton v-if="preview.state === 'ready'" variant="ghost" size="icon-xs" :title="$t('common.refresh')"
          :aria-label="$t('common.refresh')" @click="readFile(preview.path)">
          <UiIcon name="refresh" />
        </UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-label="$t('common.close')" @click="closePreview">
          <UiIcon name="x" />
        </UiButton>
      </div>
      <div v-if="preview.state === 'loading'" role="status">{{ $t('settings.skills.reading') }}</div>
      <div v-else-if="preview.state === 'failed'" role="alert">
        {{ $t(skill.mcp ? 'settings.skills.previewMcpError' : 'settings.skills.previewError') }}
        <UiButton variant="secondary" size="xs" @click="readFile(preview.path)">{{ $t('common.retry') }}</UiButton>
      </div>
      <pre v-else-if="preview.text" tabindex="0">{{ preview.text }}</pre>
      <div v-else role="status">{{ $t('settings.skills.emptyFile') }}</div>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.files { @apply grid min-w-0 grid-cols-1 gap-2; }
.tree, .preview { @apply min-w-0 rounded-[var(--ui-radius-sm)] bg-ui-canvas text-ui-caption; }
.tree { @apply max-h-80 list-none overflow-auto p-2; }
.branch, .leaf { @apply flex min-h-7 w-full items-center gap-1.5 rounded-[var(--ui-radius-xs)] py-1 pr-2 text-ui-caption text-ui-ink; }
.branch { @apply pl-1; }
.branch span { @apply truncate; }
.branch :deep(svg), .leaf :deep(svg) { @apply size-3.5 text-ui-muted; }
.leaf { @apply pl-6; }
.leaf strong { @apply shrink-0 font-medium text-ui-accent; }
.type { @apply shrink-0 text-ui-muted; }
.size { @apply ml-auto shrink-0 text-ui-muted tabular-nums; }
.leaf[aria-pressed='true'] { @apply bg-(--app-accent-soft) text-ui-accent; }
.preview { @apply flex max-h-80 flex-col overflow-hidden; }
.preview-heading { @apply flex items-center gap-1 py-1 pr-1 pl-3; border-bottom: 1px solid var(--ui-stroke); }
.preview-heading code { @apply min-w-0 flex-1 select-text truncate font-medium; }
.preview [role] { @apply flex flex-wrap items-center gap-2 p-3 text-ui-muted; }
.preview pre { @apply min-h-0 overflow-auto p-3 font-mono whitespace-pre-wrap select-text; overflow-wrap: anywhere; }
@container settings-content (width >= 720px) {
  .with-preview { grid-template-columns: minmax(230px, 35%) minmax(0, 1fr); }
  .with-preview .type, .with-preview .preview-icon, .with-preview .size { display: none; }
}
@container settings-content (width < 480px) {
  .type { display: none; }
}
</style>

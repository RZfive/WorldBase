<script setup lang="ts">
import { computed, ref } from 'vue'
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
</script>

<template>
  <ul class="tree">
    <li v-for="row in rows" :key="row.path" :style="{ paddingLeft: Math.min(row.depth, 8) * 14 + 'px' }">
      <UiButton v-if="!row.file" size="row" variant="ghost" class="branch" :aria-expanded="!closed.has(row.path)"
        :title="row.path" @click="toggle(row.path)">
        <UiIcon name="chevron-right" :class="{ 'rotate-90': !closed.has(row.path) }" />
        <UiIcon :name="closed.has(row.path) ? 'folder' : 'folder-open'" />
        <span>{{ row.name }}</span>
      </UiButton>
      <div v-else class="leaf" :title="row.path">
        <UiIcon :name="row.file.type === 'script' || row.file.type === 'code' ? 'code' : row.file.type === 'markdown' ? 'document' : 'file'" />
        <span class="truncate">{{ row.name }}</span>
        <strong v-if="row.path === skill.entryFile">{{ $t('settings.skills.entry') }}</strong>
        <span v-else class="type">{{ languages.get(row.path) || $t('settings.skills.fileTypes.' + row.file.type) }}</span>
        <span class="size">{{ formatSize(row.file.size) }}</span>
      </div>
    </li>
  </ul>
</template>

<style scoped>
@reference '../../../tailwind.css';

.tree { @apply max-h-80 list-none overflow-auto rounded-[var(--ui-radius-sm)] bg-ui-canvas p-2 text-ui-caption; }
.branch, .leaf { @apply flex min-h-7 w-full items-center gap-1.5 py-1 pr-2 text-ui-caption; }
.branch { @apply rounded-[var(--ui-radius-xs)] pl-1 text-ui-ink; }
.branch span { @apply truncate; }
.branch :deep(svg), .leaf :deep(svg) { @apply size-3.5 text-ui-muted; }
.leaf { @apply pl-6; }
.leaf strong { @apply shrink-0 font-medium text-ui-accent; }
.type { @apply shrink-0 text-ui-muted; }
.size { @apply ml-auto shrink-0 text-ui-muted tabular-nums; }
@container settings-content (width < 480px) {
  .type { display: none; }
}
</style>

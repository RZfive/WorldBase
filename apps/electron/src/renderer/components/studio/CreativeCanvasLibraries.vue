<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'
import UiScrollArea from '../ui/scroll-area/ScrollArea.vue'

interface ProjectEntry {
  id: string
  title: string
  updatedAt: number
  nodeCount?: number
  covers?: string[]
  graph?: Array<{ id: string; kind: string; x: number; y: number }>
  links?: Array<{ from: string; to: string }>
}

interface ResourceEntry {
  id: string
  title: string
  src: string
  mime: string
}

const props = defineProps<{
  view: 'projects' | 'materials' | 'resources'
  projects: ProjectEntry[]
  activeId: string | null
  resources: ResourceEntry[]
}>()

const emit = defineEmits<{
  (e: 'create-project', title: string): void
  (e: 'rename-project', id: string, title: string): void
  (e: 'open-project', id: string): void
  (e: 'delete-project', id: string): void
  (e: 'import-resource'): void
  (e: 'use-resource', id: string): void
  (e: 'delete-resource', id: string): void
}>()

function projectDiagram (project: ProjectEntry) {
  const graph = project.graph ?? []
  const minX = Math.min(0, ...graph.map(node => node.x))
  const minY = Math.min(0, ...graph.map(node => node.y))
  const width = Math.max(100, ...graph.map(node => node.x - minX))
  const height = Math.max(100, ...graph.map(node => node.y - minY))
  const nodes = graph.map(node => ({ ...node, x: 23 + (node.x - minX) / width * 139, y: 18 + (node.y - minY) / height * 65 }))
  const indexed = new Map(nodes.map(node => [node.id, node]))
  return { nodes, links: (project.links ?? []).flatMap(({ from, to }) => {
    const source = indexed.get(from)
    const target = indexed.get(to)
    return source && target ? [{ source, target }] : []
  }) }
}

const projectDiagrams = computed(() => new Map(props.projects.map(project => [project.id, projectDiagram(project)])))

interface Copy {
  projectsTitle: string
  materialsTitle: string
  resourcesTitle: string
  createProjectPlaceholder: string
  createProject: string
  searchProjects: string
  searchResources: string
  openProject: string
  renameProject: string
  deleteProject: string
  noProjectsTitle: string
  noProjectsHint: string
  noProjectResultsTitle: string
  noProjectResultsHint: string
  untitledProject: string
  updatedPrefix: string
  confirmDeleteProject: string
  deleteConfirm: string
  cancel: string
  save: string
  useResource: string
  deleteResource: string
  confirmDeleteResource: string
  noResourcesTitle: string
  noResourcesHint: string
  noResourceResultsTitle: string
  noResourceResultsHint: string
  importResource: string
  materialsEmptyTitle: string
  materialsEmptyHint: string
  untitledResource: string
  imageType: string
  videoType: string
  fileType: string
  previewUnavailable: string
  playVideo: string
  pauseVideo: string
  clearSearch: string
}

const copyMap: Record<'zh' | 'en', Copy> = {
  zh: {
    projectsTitle: '项目',
    materialsTitle: '素材',
    resourcesTitle: '资源',
    createProjectPlaceholder: '项目名称',
    createProject: '创建',
    searchProjects: '搜索项目',
    searchResources: '搜索资源',
    openProject: '打开项目',
    renameProject: '重命名',
    deleteProject: '删除项目',
    noProjectsTitle: '还没有项目',
    noProjectsHint: '创建一个空白项目，开始搭建画布。',
    noProjectResultsTitle: '没有找到项目',
    noProjectResultsHint: '试试其他关键词。',
    untitledProject: '未命名项目',
    updatedPrefix: '更新于',
    confirmDeleteProject: '确定删除项目「{title}」？',
    deleteConfirm: '删除',
    cancel: '取消',
    save: '保存',
    useResource: '使用',
    deleteResource: '删除资源',
    confirmDeleteResource: '删除资源「{title}」？',
    noResourcesTitle: '还没有资源',
    noResourcesHint: '导入图片或视频，就能在画布中使用。',
    noResourceResultsTitle: '没有找到资源',
    noResourceResultsHint: '试试其他关键词。',
    importResource: '导入',
    materialsEmptyTitle: '素材区还是空的',
    materialsEmptyHint: '历史生成内容会显示在这里，可直接添加到画布。',
    untitledResource: '未命名资源',
    imageType: '图片',
    videoType: '视频',
    fileType: '文件',
    previewUnavailable: '预览不可用',
    playVideo: '播放视频',
    pauseVideo: '暂停视频',
    clearSearch: '清除搜索'
  },
  en: {
    projectsTitle: 'Projects',
    materialsTitle: 'Materials',
    resourcesTitle: 'Resources',
    createProjectPlaceholder: 'Project name',
    createProject: 'Create',
    searchProjects: 'Search projects',
    searchResources: 'Search resources',
    openProject: 'Open project',
    renameProject: 'Rename',
    deleteProject: 'Delete project',
    noProjectsTitle: 'No projects yet',
    noProjectsHint: 'Create an empty project to start building a canvas.',
    noProjectResultsTitle: 'No matching projects',
    noProjectResultsHint: 'Try a different search term.',
    untitledProject: 'Untitled project',
    updatedPrefix: 'Updated',
    confirmDeleteProject: 'Delete project “{title}”?',
    deleteConfirm: 'Delete',
    cancel: 'Cancel',
    save: 'Save',
    useResource: 'Use',
    deleteResource: 'Delete resource',
    confirmDeleteResource: 'Delete resource “{title}”?',
    noResourcesTitle: 'No resources yet',
    noResourcesHint: 'Import images or videos to use them on the canvas.',
    noResourceResultsTitle: 'No matching resources',
    noResourceResultsHint: 'Try a different search term.',
    importResource: 'Import',
    materialsEmptyTitle: 'No materials yet',
    materialsEmptyHint: 'Generated images will appear here, ready to add to the canvas.',
    untitledResource: 'Untitled resource',
    imageType: 'Image',
    videoType: 'Video',
    fileType: 'File',
    previewUnavailable: 'Preview unavailable',
    playVideo: 'Play video',
    pauseVideo: 'Pause video',
    clearSearch: 'Clear search'
  }
}

const { locale } = useI18n()

const isZh = computed(() => locale.value.toLowerCase().startsWith('zh'))
const copy = computed(() => (isZh.value ? copyMap.zh : copyMap.en))

const localeCode = computed(() => (isZh.value ? 'zh-CN' : 'en-US'))
const relativeFormatter = computed(() => new Intl.RelativeTimeFormat(localeCode.value, {
  numeric: 'auto',
  style: 'short'
}))
const dateFormatter = computed(() => new Intl.DateTimeFormat(localeCode.value, {
  year: 'numeric',
  month: 'short',
  day: 'numeric'
}))
const fullDateFormatter = computed(() => new Intl.DateTimeFormat(localeCode.value, {
  dateStyle: 'medium',
  timeStyle: 'short'
}))

const now = ref(Date.now())
let clockId: number | undefined

onMounted(() => {
  clockId = window.setInterval(() => {
    now.value = Date.now()
  }, 60_000)
})

onUnmounted(() => {
  if (clockId !== undefined) window.clearInterval(clockId)
})

function toDate (timestamp: number): Date | null {
  if (!Number.isFinite(timestamp)) return null
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? null : date
}

function formatRelativeTime (timestamp: number): string {
  const date = toDate(timestamp)
  if (!date) return ''
  const difference = timestamp - now.value
  const absolute = Math.abs(difference)
  if (absolute < 60_000) return relativeFormatter.value.format(0, 'second')
  if (absolute < 3_600_000) return relativeFormatter.value.format(Math.round(difference / 60_000), 'minute')
  if (absolute < 86_400_000) return relativeFormatter.value.format(Math.round(difference / 3_600_000), 'hour')
  if (absolute < 30 * 86_400_000) return relativeFormatter.value.format(Math.round(difference / 86_400_000), 'day')
  return dateFormatter.value.format(date)
}

function formatFullDate (timestamp: number): string {
  const date = toDate(timestamp)
  return date ? fullDateFormatter.value.format(date) : ''
}

function isoTimestamp (timestamp: number): string | undefined {
  return toDate(timestamp)?.toISOString()
}

function fillTitle (template: string, title: string): string {
  return template.replace('{title}', () => title)
}

const viewIcon = computed(() => {
  if (props.view === 'projects') return 'folder'
  if (props.view === 'materials') return 'layers'
  return 'image'
})

const viewTitle = computed(() => {
  if (props.view === 'projects') return copy.value.projectsTitle
  if (props.view === 'materials') return copy.value.materialsTitle
  return copy.value.resourcesTitle
})

const projectQuery = ref('')
const newProjectTitle = ref('')
const renamingProjectId = ref<string | null>(null)
const renameDraft = ref('')
const confirmingDeleteProjectId = ref<string | null>(null)

const filteredProjects = computed(() => {
  const query = projectQuery.value.trim().toLowerCase()
  if (!query) return props.projects
  return props.projects.filter(project => project.title.toLowerCase().includes(query))
})

const projectCountText = computed(() => {
  if (!projectQuery.value.trim()) return String(props.projects.length)
  return `${filteredProjects.value.length}/${props.projects.length}`
})

function projectTitle (project: ProjectEntry): string {
  return project.title.trim() || copy.value.untitledProject
}

function projectUpdatedText (project: ProjectEntry): string {
  const relative = formatRelativeTime(project.updatedAt)
  return relative ? `${copy.value.updatedPrefix} ${relative}` : ''
}

function createProject () {
  const title = newProjectTitle.value.trim()
  if (!title) return
  emit('create-project', title)
  newProjectTitle.value = ''
}

function onCreateProjectKeydown (event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  createProject()
}

function openProject (id: string) {
  confirmingDeleteProjectId.value = null
  emit('open-project', id)
}

function startRenameProject (project: ProjectEntry) {
  confirmingDeleteProjectId.value = null
  renamingProjectId.value = project.id
  renameDraft.value = project.title
}

function saveRenameProject (id: string) {
  if (renamingProjectId.value !== id) return
  const title = renameDraft.value.trim()
  if (!title) return
  const project = props.projects.find(item => item.id === id)
  renamingProjectId.value = null
  renameDraft.value = ''
  if (project && project.title !== title) emit('rename-project', id, title)
}

function commitRenameOnBlur (id: string) {
  if (renamingProjectId.value !== id) return
  if (!renameDraft.value.trim()) {
    cancelRenameProject()
    return
  }
  saveRenameProject(id)
}

function cancelRenameProject () {
  renamingProjectId.value = null
  renameDraft.value = ''
}

function onRenameProjectKeydown (event: KeyboardEvent, id: string) {
  if (event.isComposing) return
  event.preventDefault()
  saveRenameProject(id)
}

function onRenameProjectEscape (event: KeyboardEvent) {
  if (event.isComposing) return
  event.stopPropagation()
  event.preventDefault()
  cancelRenameProject()
}

function askDeleteProject (id: string) {
  if (renamingProjectId.value === id) cancelRenameProject()
  confirmingDeleteProjectId.value = id
}

function confirmDeleteProject (id: string) {
  if (confirmingDeleteProjectId.value !== id) return
  confirmingDeleteProjectId.value = null
  emit('delete-project', id)
}

const resourceQuery = ref('')
const confirmingDeleteResourceId = ref<string | null>(null)
const brokenSources = ref<Record<string, string>>({})
const playingIds = ref<Set<string>>(new Set())

const filteredResources = computed(() => {
  const query = resourceQuery.value.trim().toLowerCase()
  if (!query) return props.resources
  return props.resources.filter(resource => resource.title.toLowerCase().includes(query))
})

const resourceCountText = computed(() => {
  if (!resourceQuery.value.trim()) return String(props.resources.length)
  return `${filteredResources.value.length}/${props.resources.length}`
})

const viewCountText = computed(() => {
  if (props.view === 'projects') return projectCountText.value
  if (props.view === 'resources') return resourceCountText.value
  return ''
})

function resourceTitle (resource: ResourceEntry): string {
  return resource.title.trim() || copy.value.untitledResource
}

type MediaKind = 'image' | 'video' | 'other'

function mediaKind (resource: ResourceEntry): MediaKind {
  const mime = resource.mime.toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  const path = resource.src.split('?')[0].split('#')[0].toLowerCase()
  if (/\.(png|jpe?g|webp|gif|avif|svg)$/.test(path)) return 'image'
  if (/\.(mp4|webm|mov|m4v|ogv)$/.test(path)) return 'video'
  return 'other'
}

function mediaTypeLabel (resource: ResourceEntry): string {
  if (mediaKind(resource) === 'image') return copy.value.imageType
  if (mediaKind(resource) === 'video') return copy.value.videoType
  return copy.value.fileType
}

function mimeSubtype (mime: string): string {
  const subtype = mime.split('/')[1]?.split(';')[0]?.split('+')[0]?.trim()
  return subtype ? subtype.toUpperCase() : ''
}

function mimeLabel (resource: ResourceEntry): string {
  const subtype = mimeSubtype(resource.mime)
  return subtype ? `${mediaTypeLabel(resource)} · ${subtype}` : mediaTypeLabel(resource)
}

function placeholderIcon (resource: ResourceEntry): string {
  if (mediaKind(resource) === 'image') return 'image'
  if (mediaKind(resource) === 'video') return 'layers'
  return 'file'
}

function isBroken (resource: ResourceEntry): boolean {
  if (!resource.src.trim()) return true
  return brokenSources.value[resource.id] === resource.src
}

function markBroken (resource: ResourceEntry) {
  brokenSources.value = {
    ...brokenSources.value,
    [resource.id]: resource.src
  }
  if (playingIds.value.has(resource.id)) setPlaying(resource.id, false)
}

function setPlaying (id: string, playing: boolean) {
  const next = new Set(playingIds.value)
  if (playing) next.add(id)
  else next.delete(id)
  playingIds.value = next
}

function isPlaying (id: string): boolean {
  return playingIds.value.has(id)
}

function toggleVideo (resource: ResourceEntry, event: MouseEvent) {
  const shell = event.currentTarget as HTMLElement | null
  const video = shell?.querySelector('video')
  if (!video) return
  if (video.paused) {
    void video.play().catch(() => undefined)
  } else {
    video.pause()
  }
}

function useResource (resource: ResourceEntry) {
  confirmingDeleteResourceId.value = null
  emit('use-resource', resource.id)
}

function askDeleteResource (id: string) {
  confirmingDeleteResourceId.value = confirmingDeleteResourceId.value === id ? null : id
}

function confirmDeleteResource (id: string) {
  if (confirmingDeleteResourceId.value !== id) return
  confirmingDeleteResourceId.value = null
  emit('delete-resource', id)
}

function onPanelKeydown (event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing) return
  if (!renamingProjectId.value && !confirmingDeleteProjectId.value && !confirmingDeleteResourceId.value) return
  event.stopPropagation()
  cancelRenameProject()
  confirmingDeleteProjectId.value = null
  confirmingDeleteResourceId.value = null
}

const vFocus = {
  mounted: (element: HTMLInputElement) => {
    element.focus()
    element.select()
    element.scrollIntoView({ block: 'nearest' })
  }
}

watch(() => props.view, () => {
  cancelRenameProject()
  confirmingDeleteProjectId.value = null
  confirmingDeleteResourceId.value = null
})
</script>

<template>
  <section
    class="canvas-libraries"
    :aria-label="viewTitle"
    @keydown="onPanelKeydown"
  >
    <header class="library-head">
      <div class="library-title-wrap">
        <UiIcon :name="viewIcon" class="library-title-icon" />
        <span class="library-title">{{ viewTitle }}</span>
        <span v-if="view !== 'materials'" class="library-count">{{ viewCountText }}</span>
      </div>
    </header>

    <template v-if="view === 'projects'">
      <div class="project-toolbar">
      <div class="project-create">
        <UiInput as-child>
          <input
            v-model="newProjectTitle"
            class="project-create-input"
            type="text"
            :aria-label="copy.createProjectPlaceholder"
            :placeholder="copy.createProjectPlaceholder"
            @keydown.enter="onCreateProjectKeydown"
          />
        </UiInput>
        <UiButton
          variant="secondary"
          size="sm"
          class="project-create-btn"
          type="button"
          :disabled="!newProjectTitle.trim()"
          @click="createProject"
        >＋ {{ copy.createProject }}</UiButton>
      </div>

      <UiInput
        v-model="projectQuery"
        variant="search"
        class="library-search"
        :aria-label="copy.searchProjects"
        :placeholder="copy.searchProjects"
      />
      </div>

      <UiScrollArea class="library-scroll">
        <div class="library-scroll-content">
          <div v-if="projects.length === 0" class="empty-state">
            <UiIcon name="folder" class="empty-icon" />
            <p class="empty-title">{{ copy.noProjectsTitle }}</p>
            <p class="empty-hint">{{ copy.noProjectsHint }}</p>
          </div>
          <div v-else-if="filteredProjects.length === 0" class="empty-state">
            <UiIcon name="search" class="empty-icon" />
            <p class="empty-title">{{ copy.noProjectResultsTitle }}</p>
            <p class="empty-hint">{{ copy.noProjectResultsHint }}</p>
            <UiButton variant="secondary" size="sm" type="button" @click="projectQuery = ''">
              {{ copy.clearSearch }}
            </UiButton>
          </div>
          <ul v-else class="project-list">
            <li
              v-for="project in filteredProjects"
              :key="project.id"
              class="project-item"
              :class="{
                'is-active': project.id === activeId,
                'is-renaming': renamingProjectId === project.id,
                'is-confirming-delete': confirmingDeleteProjectId === project.id
              }"
            >
              <div v-if="renamingProjectId === project.id" class="project-rename">
                <UiInput as-child>
                  <input
                    v-focus
                    v-model="renameDraft"
                    class="project-rename-input"
                    type="text"
                    :aria-label="copy.renameProject"
                    @keydown.enter="onRenameProjectKeydown($event, project.id)"
                    @keydown.esc="onRenameProjectEscape"
                    @blur="commitRenameOnBlur(project.id)"
                  />
                </UiInput>
                <UiButton
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  :title="copy.save"
                  :aria-label="copy.save"
                  @mousedown.prevent
                  @click="saveRenameProject(project.id)"
                ><UiIcon name="check" /></UiButton>
                <UiButton
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  :title="copy.cancel"
                  :aria-label="copy.cancel"
                  @mousedown.prevent
                  @click="cancelRenameProject"
                ><UiIcon name="x" /></UiButton>
              </div>

              <template v-else>
                <button
                  type="button"
                  class="project-open"
                  :aria-current="project.id === activeId ? 'true' : undefined"
                  :aria-label="`${copy.openProject}: ${projectTitle(project)}`"
                  @click="openProject(project.id)"
                >
                  <span class="project-cover" aria-hidden="true">
                    <img v-if="project.covers?.[0]" :src="project.covers[0]" alt="" decoding="async" loading="lazy">
                    <svg v-else-if="project.graph?.length" viewBox="0 0 200 104">
                      <path v-for="(line, index) in projectDiagrams.get(project.id)?.links" :key="index"
                        :d="`M${line.source.x + 15} ${line.source.y + 7} L${line.target.x + 15} ${line.target.y + 7}`" />
                      <rect v-for="node in projectDiagrams.get(project.id)?.nodes" :key="node.id" :x="node.x" :y="node.y" width="28" height="14" rx="3" />
                    </svg>
                    <UiIcon v-else name="layers" />
                  </span>
                  <span class="project-card-copy">
                  <span class="project-name" :title="projectTitle(project)">{{ projectTitle(project) }}</span>
                  <span class="project-card-meta"><span>{{ project.nodeCount ?? 0 }} {{ locale.startsWith('zh') ? '个节点' : 'nodes' }}</span><span aria-hidden="true">·</span>
                  <time
                    v-if="projectUpdatedText(project)"
                    class="project-time"
                    :datetime="isoTimestamp(project.updatedAt)"
                    :title="formatFullDate(project.updatedAt)"
                  >{{ projectUpdatedText(project) }}</time>
                  </span></span>
                </button>
                <div class="project-actions">
                  <UiButton
                    variant="ghost"
                    size="icon-xs"
                    type="button"
                    :title="copy.renameProject"
                    :aria-label="`${copy.renameProject}: ${projectTitle(project)}`"
                    @click="startRenameProject(project)"
                  ><UiIcon name="pencil" /></UiButton>
                  <UiButton
                    variant="ghost"
                    size="icon-xs"
                    class="project-delete"
                    type="button"
                    :title="copy.deleteProject"
                    :aria-label="`${copy.deleteProject}: ${projectTitle(project)}`"
                    @click="askDeleteProject(project.id)"
                  ><UiIcon name="trash" /></UiButton>
                </div>
              </template>

              <div v-if="confirmingDeleteProjectId === project.id" class="project-confirm">
                <span class="project-confirm-text">
                  {{ fillTitle(copy.confirmDeleteProject, projectTitle(project)) }}
                </span>
                <div class="project-confirm-actions">
                  <UiButton
                    variant="destructive"
                    size="xs"
                    type="button"
                    @click="confirmDeleteProject(project.id)"
                  >{{ copy.deleteConfirm }}</UiButton>
                  <UiButton
                    variant="ghost"
                    size="xs"
                    type="button"
                    @click="confirmingDeleteProjectId = null"
                  >{{ copy.cancel }}</UiButton>
                </div>
              </div>
            </li>
          </ul>
        </div>
      </UiScrollArea>
    </template>

    <div v-else-if="view === 'materials'" class="materials-slot">
      <slot name="materials" />
      <div class="empty-state materials-empty materials-empty-fallback">
        <UiIcon name="layers" class="empty-icon" />
        <p class="empty-title">{{ copy.materialsEmptyTitle }}</p>
        <p class="empty-hint">{{ copy.materialsEmptyHint }}</p>
      </div>
    </div>

    <template v-else>
      <div class="resource-toolbar">
        <UiButton
          variant="secondary"
          size="sm"
          class="resource-import-btn"
          type="button"
          :title="copy.importResource"
          @click="emit('import-resource')"
        >＋ {{ copy.importResource }}</UiButton>
        <UiInput
          v-model="resourceQuery"
          variant="search"
          class="library-search"
          :aria-label="copy.searchResources"
          :placeholder="copy.searchResources"
        />
      </div>

      <UiScrollArea class="library-scroll">
        <div class="library-scroll-content">
          <div v-if="resources.length === 0" class="empty-state">
            <UiIcon name="image" class="empty-icon" />
            <p class="empty-title">{{ copy.noResourcesTitle }}</p>
            <p class="empty-hint">{{ copy.noResourcesHint }}</p>
            <UiButton
              variant="secondary"
              size="sm"
              type="button"
              @click="emit('import-resource')"
            >＋ {{ copy.importResource }}</UiButton>
          </div>
          <div v-else-if="filteredResources.length === 0" class="empty-state">
            <UiIcon name="search" class="empty-icon" />
            <p class="empty-title">{{ copy.noResourceResultsTitle }}</p>
            <p class="empty-hint">{{ copy.noResourceResultsHint }}</p>
            <UiButton variant="secondary" size="sm" type="button" @click="resourceQuery = ''">
              {{ copy.clearSearch }}
            </UiButton>
          </div>
          <ul v-else class="resource-list">
            <li v-for="resource in filteredResources" :key="resource.id" class="resource-card">
              <div class="resource-thumb">
                <template v-if="isBroken(resource)">
                  <span class="resource-placeholder" :title="copy.previewUnavailable">
                    <UiIcon :name="placeholderIcon(resource)" />
                    <span>{{ mediaTypeLabel(resource) }}</span>
                  </span>
                </template>
                <img
                  v-else-if="mediaKind(resource) === 'image'"
                  :src="resource.src"
                  :alt="resourceTitle(resource)"
                  @error="markBroken(resource)"
                />
                <button
                  v-else-if="mediaKind(resource) === 'video'"
                  type="button"
                  class="video-shell"
                  :class="{ 'is-playing': isPlaying(resource.id) }"
                  :title="isPlaying(resource.id) ? copy.pauseVideo : copy.playVideo"
                  :aria-label="`${isPlaying(resource.id) ? copy.pauseVideo : copy.playVideo}: ${resourceTitle(resource)}`"
                  @click="toggleVideo(resource, $event)"
                >
                  <video
                    :src="resource.src"
                    muted
                    playsinline
                    preload="metadata"
                    @play="setPlaying(resource.id, true)"
                    @pause="setPlaying(resource.id, false)"
                    @ended="setPlaying(resource.id, false)"
                    @error="markBroken(resource)"
                  ></video>
                  <span class="video-toggle" aria-hidden="true">
                    <span v-if="isPlaying(resource.id)" class="pause-glyph"><span></span><span></span></span>
                    <UiIcon v-else name="play" />
                  </span>
                </button>
                <span v-else class="resource-placeholder" :title="copy.previewUnavailable">
                  <UiIcon :name="placeholderIcon(resource)" />
                  <span>{{ mediaTypeLabel(resource) }}</span>
                </span>
              </div>

              <div class="resource-meta">
                <span class="resource-title" :title="resourceTitle(resource)">{{ resourceTitle(resource) }}</span>
                <span class="resource-mime" :title="resource.mime || mediaTypeLabel(resource)">{{ mimeLabel(resource) }}</span>
                <span v-if="confirmingDeleteResourceId === resource.id" class="resource-confirm-note">
                  {{ fillTitle(copy.confirmDeleteResource, resourceTitle(resource)) }}
                </span>
                <div class="resource-actions">
                  <template v-if="confirmingDeleteResourceId === resource.id">
                    <UiButton
                      variant="destructive"
                      size="xs"
                      type="button"
                      @click="confirmDeleteResource(resource.id)"
                    >{{ copy.deleteConfirm }}</UiButton>
                    <UiButton
                      variant="ghost"
                      size="xs"
                      type="button"
                      @click="confirmingDeleteResourceId = null"
                    >{{ copy.cancel }}</UiButton>
                  </template>
                  <template v-else>
                    <UiButton
                      variant="secondary"
                      size="xs"
                      type="button"
                      :title="`${copy.useResource}: ${resourceTitle(resource)}`"
                      :aria-label="`${copy.useResource}: ${resourceTitle(resource)}`"
                      @click="useResource(resource)"
                    >{{ copy.useResource }}</UiButton>
                    <UiButton
                      variant="ghost"
                      size="icon-xs"
                      class="resource-delete"
                      type="button"
                      :title="copy.deleteResource"
                      :aria-label="`${copy.deleteResource}: ${resourceTitle(resource)}`"
                      @click="askDeleteResource(resource.id)"
                    ><UiIcon name="trash" /></UiButton>
                  </template>
                </div>
              </div>
            </li>
          </ul>
        </div>
      </UiScrollArea>
    </template>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.canvas-libraries {
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  gap: 10px;
  padding: 12px;
  overflow: hidden;
  background: var(--ui-surface);
  color: var(--ui-ink);
  font-family: var(--font-ui);
}

.library-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.canvas-libraries:has(.project-toolbar) { padding: clamp(18px, 3.2vw, 46px); background: var(--ui-canvas); gap: 16px; }
.canvas-libraries:has(.project-toolbar) .library-title { font-size: 19px; line-height: 28px; }
.project-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.project-toolbar .project-create { width: min(100%, 340px); }
.project-toolbar .library-search { flex: 0 1 270px; }

.library-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.library-title-icon {
  flex-shrink: 0;
  font-size: 14px;
  color: var(--ui-muted);
}

.library-title {
  min-width: 0;
  overflow: hidden;
  color: var(--ui-ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.library-count {
  flex-shrink: 0;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--ui-field);
  color: var(--ui-muted);
  font-size: 11px;
  line-height: 18px;
}

.project-create,
.resource-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.project-create-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 34px;
  font-size: 12px;
}

.project-create-btn,
.resource-import-btn {
  flex-shrink: 0;
}

.library-search {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
}

.library-scroll {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
}

.library-scroll-content {
  padding-right: 8px;
  padding-bottom: 2px;
}

.project-list,
.resource-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.project-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  min-width: 0;
  border: 1px solid transparent;
  border-radius: var(--ui-radius-control);
  background: transparent;
  transition: background-color 120ms, border-color 120ms;
}

.project-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(224px, 100%), 1fr)); gap: 13px; }
.project-item { position: relative; display: flex; flex-direction: column; align-items: stretch; background: var(--ui-surface); border-color: var(--ui-stroke); overflow: hidden; }
.project-list .project-item:hover { background: var(--ui-surface); border-color: color-mix(in srgb, var(--ui-accent-ink) 35%, transparent); }
.project-list .project-item.is-active { background: var(--ui-surface); border-color: color-mix(in srgb, var(--ui-accent-ink) 45%, transparent); }
.project-list .project-open { width: 100%; padding: 0; gap: 0; }
.project-cover { display: grid; place-items: center; width: 100%; height: 112px; overflow: hidden; background: var(--ui-content-surface); color: var(--ui-accent-ink); }
.project-cover img { width: 100%; height: 100%; object-fit: cover; }
.project-cover > :not(img) { width: 28px; height: 28px; opacity: .7; }
.project-cover svg[viewBox='0 0 200 104'] { width: 100%; height: 100%; }
.project-cover path { stroke: currentColor; fill: none; opacity: .48; }
.project-cover rect { stroke: currentColor; fill: var(--ui-field); }
.project-card-copy { display: grid; gap: 3px; width: 100%; padding: 10px 12px 12px; }
.project-card-meta { display: flex; gap: 5px; align-items: center; color: var(--ui-muted); font-size: 11px; }
.project-list .project-actions { position: absolute; top: 6px; right: 6px; padding: 2px; opacity: 0; border-radius: var(--ui-radius-xs); background: var(--ui-surface); }
.project-list .project-item:is(:hover, :focus-within) .project-actions { opacity: 1; }

.project-item:hover {
  background: var(--ui-field);
}

.project-item.is-active {
  border-color: color-mix(in srgb, var(--ui-primary) 30%, transparent);
  background: color-mix(in srgb, var(--ui-primary) 12%, transparent);
}

.project-item.is-confirming-delete {
  border-color: color-mix(in srgb, var(--app-danger) 34%, transparent);
}

.project-open {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  padding: 7px 8px;
  border: 0;
  border-radius: var(--ui-radius-control);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.project-open:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: 1px;
}

.project-name {
  display: block;
  max-width: 100%;
  overflow: hidden;
  color: var(--ui-ink);
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.project-time {
  display: block;
  max-width: 100%;
  overflow: hidden;
  color: var(--ui-muted);
  font-size: 11px;
  line-height: 16px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.project-actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 1px;
  padding-right: 5px;
  opacity: 0.55;
  transition: opacity 120ms;
}

.project-item:hover .project-actions,
.project-item:focus-within .project-actions,
.project-item.is-active .project-actions {
  opacity: 1;
}

.project-delete:hover,
.resource-delete:hover {
  color: var(--app-danger);
}

.project-rename {
  display: flex;
  flex: 1 1 100%;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding: 5px 6px;
}

.project-rename-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 32px;
  font-size: 12px;
}

.project-confirm {
  display: flex;
  flex: 1 1 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 4px 8px 8px;
  border-top: 1px solid var(--ui-stroke);
}

.project-confirm-text {
  flex: 1 1 120px;
  min-width: 0;
  color: var(--ui-muted);
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
}

.project-confirm-actions {
  display: flex;
  flex-shrink: 0;
  gap: 4px;
}

.resource-card {
  display: flex;
  gap: 8px;
  min-width: 0;
  padding: 7px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-surface);
  transition: background-color 120ms, border-color 120ms;
}

.resource-card:hover {
  border-color: color-mix(in srgb, var(--ui-check-border) 22%, transparent);
  background: var(--ui-field);
}

.resource-thumb {
  position: relative;
  flex: 0 0 60px;
  width: 60px;
  height: 60px;
  overflow: hidden;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-sm);
  background: var(--ui-field);
}

.resource-thumb img,
.resource-thumb video {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.resource-thumb video {
  pointer-events: none;
}

.video-shell {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: #fff;
  cursor: pointer;
}

.video-shell:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: -2px;
}

.video-toggle {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgb(0 0 0 / 0.28);
  color: #fff;
  font-size: 18px;
  transition: opacity 120ms;
}

.video-shell.is-playing .video-toggle {
  opacity: 0;
}

.video-shell.is-playing:hover .video-toggle,
.video-shell.is-playing:focus-visible .video-toggle {
  opacity: 1;
}

.pause-glyph {
  display: inline-flex;
  width: 14px;
  height: 14px;
  gap: 3px;
}

.pause-glyph > span {
  flex: 1 1 auto;
  border-radius: 1px;
  background: currentColor;
}

.resource-placeholder {
  display: flex;
  width: 100%;
  height: 100%;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  background: var(--ui-field);
  color: var(--ui-muted);
  font-size: 9px;
  line-height: 11px;
  text-align: center;
}

.resource-placeholder .ui-icon {
  font-size: 18px;
}

.resource-meta {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.resource-title {
  overflow: hidden;
  color: var(--ui-ink);
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.resource-mime {
  align-self: flex-start;
  max-width: 100%;
  overflow: hidden;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--ui-field);
  color: var(--ui-muted);
  font-size: 10px;
  line-height: 16px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.resource-confirm-note {
  display: -webkit-box;
  overflow: hidden;
  color: var(--app-danger);
  font-size: 10px;
  line-height: 14px;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
}

.resource-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 3px;
  margin-top: auto;
}

.empty-state {
  display: flex;
  min-height: 150px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 28px 16px;
  color: var(--ui-muted);
  text-align: center;
}

.empty-icon {
  color: var(--ui-muted);
  font-size: 24px;
  opacity: 0.8;
}

.empty-title {
  margin: 0;
  color: var(--ui-ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
}

.empty-hint {
  max-width: 220px;
  margin: 0;
  color: var(--ui-muted);
  font-size: 12px;
  line-height: 18px;
}

.materials-slot {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.materials-slot > :deep(*) {
  flex: 1 1 auto;
  min-height: 0;
}

.materials-empty {
  flex: 1 1 auto;
}

.materials-slot:has(> :not(.materials-empty-fallback)) .materials-empty-fallback {
  display: none;
}
</style>

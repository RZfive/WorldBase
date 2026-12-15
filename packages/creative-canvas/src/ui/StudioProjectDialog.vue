<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { ArrowDown, ArrowUp, ChevronRight, Clapperboard, Film, FolderPlus, GalleryHorizontalEnd, Scissors, ScrollText, Trash2, Upload, X } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useCanvasHost } from '../host-ui'
import { nextProjectTitle, projectTitleFromMedia, visibleProjects } from '../project-library'
import type { ProjectSummary, StudioAction, StudioProjectRequest } from '../project-library'
import { splitScript } from '../storyboard'

const props = defineProps<{ action: StudioAction; projects: ProjectSummary[]; busy: boolean; error: string }>()
const emit = defineEmits<{ close: []; confirm: [request: StudioProjectRequest] }>()
const { locale } = useI18n()
const { ui: { UiDialogFrame, UiDialogSurface, UiButton, UiInput, UiTextarea } } = useCanvasHost()
const say = (cn: string, en: string) => locale.value.startsWith('zh') ? cn : en
const action = props.action
const sample = action.kind === 'template' ? action.starter : undefined
const heading = computed(() => ({
  script: say('剧本拆镜', 'Start from a script'),
  director: say('导演布景', 'Stage a scene'),
  edit: say('导入剪辑', 'Edit clips'),
  canvas: say('新建画布', 'New canvas'),
  template: sample?.title,
  assets: say('添加到项目', 'Add to project'),
  rename: say('重命名项目', 'Rename project'),
  delete: say('删除项目', 'Delete project'),
})[action.kind])
const script = ref('')
const lines = computed(() => splitScript(script.value))
const projectName = ref<HTMLInputElement>()
const fileInput = ref<HTMLInputElement>()
const dragOver = ref(false)
const scriptField = ref<HTMLTextAreaElement>()
const files = ref<File[]>([])
const fileError = ref('')
const query = ref('')
const targetId = ref('')
const targets = computed(() => visibleProjects(props.projects, query.value, 'updated', [], locale.value))
const suggested = computed(() => {
  if (action.kind === 'rename' || action.kind === 'delete') return action.project.title
  const source = sample?.title || projectTitleFromMedia(files.value[0]?.name ?? '') || lines.value[0] ||
    (action.kind === 'assets' && projectTitleFromMedia(action.assets[0]?.title ?? '')) || say('未命名项目', 'Untitled project')
  const limit = action.kind === 'script' ? 28 : action.kind === 'assets' ? 36 : 148
  const base = Array.from(source).slice(0, limit).join('').trim()
  return nextProjectTitle(base, props.projects)
})
const name = ref(action.kind === 'rename' ? action.project.title : '')
const disabled = computed(() => props.busy || (action.kind === 'rename' && !name.value.trim()) ||
  (action.kind === 'script' && !lines.value.length) || (action.kind === 'edit' && !files.value.length))
const submitText = computed(() => {
  if (props.busy) return say('正在准备…', 'Preparing…')
  if (action.kind === 'delete') return say('确认删除', 'Delete project')
  if (action.kind === 'rename') return say('保存', 'Save')
  if (action.kind === 'template') return say('使用模板', 'Use template')
  if (action.kind === 'assets') return targetId.value ? say('添加并打开', 'Add and open') : say('新建并添加', 'Create and add')
  if (action.kind === 'edit') return say('进入剪辑', 'Start editing')
  return say('创建分镜', 'Create storyboard')
})
function addFiles (incoming?: FileList | null) {
  fileError.value = ''
  dragOver.value = false
  for (const file of Array.from(incoming ?? [])) {
    if (!['video/mp4', 'video/webm', 'video/quicktime'].includes(file.type) || !file.size || file.size > 100 * 1024 * 1024) {
      fileError.value = say('部分文件无法导入。支持 MP4、WEBM、MOV，每个文件最大 100 MB。', 'Some files were skipped. Choose MP4, WebM or MOV up to 100 MB each.')
    } else files.value.push(file)
  }
  if (fileInput.value) fileInput.value.value = ''
}
function move (index: number, delta: number) {
  const [clip] = files.value.splice(index, 1)
  files.value.splice(index + delta, 0, clip)
}
function submit () {
  if (disabled.value) return
  emit('confirm', { title: name.value.trim() || suggested.value, targetId: targetId.value || undefined,
    lines: action.kind === 'script' ? lines.value : undefined, files: action.kind === 'edit' ? files.value : undefined })
}
function close () {
  if (!props.busy) emit('close')
}
onMounted(() => {
  void nextTick(() => {
    if (scriptField.value) scriptField.value.focus()
    else if (action.kind === 'rename') projectName.value?.select()
  })
})
</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :open="true" :escape-dismiss="!busy" @close="close">
      <template #title>{{ heading }}</template>
      <div class="studio-dialog-shade" @click.self="close">
        <UiDialogSurface>
          <form class="studio-home-portal project-dialog" :class="{ 'with-sample': sample }" @submit.prevent="submit">
            <header>
              <ScrollText v-if="action.kind === 'script'" /><Scissors v-else-if="action.kind === 'edit'" />
              <Clapperboard v-else-if="sample" /><Trash2 v-else-if="action.kind === 'delete'" /><FolderPlus v-else />
              <h2>{{ heading }}</h2>
              <UiButton type="button" variant="ghost" size="icon-sm" :disabled="busy" :aria-label="say('关闭', 'Close')" @click="close"><X /></UiButton>
            </header>
            <fieldset :disabled="busy" class="project-options">
              <div v-if="sample" class="sample-layout">
                <div class="sample-copy">
                  <img :src="sample.image" :alt="sample.title">
                  <strong>{{ sample.genre }} · {{ sample.shots.length }} {{ say('镜', 'shots') }} · {{ sample.shots.reduce((total, shot) => total + shot.seconds, 0) }}s</strong>
                  <p>{{ sample.summary }}</p>
                </div>
                <ol class="sample-shots">
                  <li v-for="(shot, i) in sample.shots" :key="i">
                    <span>{{ String(i+1).padStart(2,'0') }}</span>
                    <div><strong>{{ shot.title }}</strong><small>{{ shot.motion }} · {{ shot.seconds }}s</small><p>{{ shot.action }}</p></div>
                  </li>
                </ol>
              </div>
              <div v-if="action.kind === 'script'" class="project-field">
                <label for="start-script">{{ say('每行一个镜头', 'One shot per line') }}<span>{{ lines.length }} {{ say('镜', 'shots') }}</span></label>
                <UiTextarea as-child><textarea id="start-script" ref="scriptField" v-model="script" maxlength="20000" rows="7" :placeholder="say('远景，清晨的海岸线，列车从山后驶出。\n近景，阳光掠过车厢里的木质座椅。', 'A train emerges from the hills at dawn.\nSunlight crosses a wooden seat inside the carriage.')" /></UiTextarea>
              </div>
              <template v-if="action.kind === 'edit'">
                <UiInput as-child><input ref="fileInput" type="file" hidden multiple accept="video/mp4,video/webm,video/quicktime" @change="addFiles(fileInput?.files)"></UiInput>
                <UiButton type="button" variant="custom" class="video-drop" :class="{ over: dragOver }" @click="fileInput?.click()"
                  @dragover.prevent="dragOver = true" @dragleave="dragOver = false" @drop.prevent="addFiles($event.dataTransfer?.files)">
                  <Upload />{{ say('选择或拖入视频', 'Choose or drop videos') }}
                  <small>MP4 · WEBM · MOV　{{ say('单个文件最大 100 MB', 'Up to 100 MB per file') }}</small>
                </UiButton>
                <p v-if="fileError" role="alert">{{ fileError }}</p>
                <ol v-if="files.length" class="video-order">
                  <li v-for="(file, index) in files" :key="index">
                    <Film /><span :title="file.name">{{ file.name }}</span>
                    <UiButton type="button" variant="ghost" size="icon-xs" :disabled="!index" :aria-label="say('前移', 'Move up')" @click="move(index, -1)"><ArrowUp /></UiButton>
                    <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === files.length - 1" :aria-label="say('后移', 'Move down')" @click="move(index, 1)"><ArrowDown /></UiButton>
                    <UiButton type="button" variant="ghost" size="icon-xs" :aria-label="say('移除', 'Remove')" @click="files.splice(index, 1)"><X /></UiButton>
                  </li>
                </ol>
              </template>
              <template v-if="action.kind === 'assets'">
                <strong>{{ say('已选 ' + action.assets.length + ' 份素材', action.assets.length + ' assets selected') }}</strong>
                <UiInput v-if="projects.length > 6" v-model="query" type="search" variant="search" :placeholder="say('搜索项目', 'Search projects')" @input="targetId = ''" />
                <div v-if="projects.length" class="target-list">
                  <UiButton type="button" variant="ghost" size="row" :aria-pressed="!targetId" @click="targetId = ''"><FolderPlus />{{ say('新建项目', 'New project') }}</UiButton>
                  <UiButton v-for="project in targets" :key="project.id" type="button" variant="ghost" size="row" :aria-pressed="targetId === project.id" @click="targetId = project.id">
                    <img v-if="project.cover?.kind === 'image'" :src="project.cover.src" alt="" loading="lazy"><GalleryHorizontalEnd v-else />
                    <span>{{ project.title }}</span><ChevronRight />
                  </UiButton>
                </div>
              </template>
              <p v-if="action.kind === 'delete'">{{ say('要删除「' + action.project.title + '」吗？项目中的画布和分镜无法恢复。素材库中的文件会保留。', 'Delete “' + action.project.title + '”? Its canvas and storyboards cannot be restored. Library files will be kept.') }}</p>
              <label v-else-if="!targetId" class="project-field">
                {{ say('项目名称', 'Project name') }}
                <UiInput as-child><input ref="projectName" v-model="name" type="text" maxlength="160" :placeholder="suggested" autocomplete="off" @keydown.enter="($event.isComposing && $event.preventDefault())"></UiInput>
              </label>
              <p v-if="error" role="alert">{{ error }}</p>
            </fieldset>
            <footer>
              <small v-if="sample || action.kind === 'script'">{{ say('仅创建草稿，不提交生成任务', 'Creates drafts without running generation') }}</small>
              <UiButton type="button" size="sm" variant="ghost" :disabled="busy" @click="close">{{ say('取消', 'Cancel') }}</UiButton>
              <UiButton class="confirm-project" type="submit" size="sm" :variant="action.kind === 'delete' ? 'destructive' : 'default'" :disabled="disabled">{{ submitText }}</UiButton>
            </footer>
          </form>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </Teleport>
</template>

<style scoped>
.studio-dialog-shade { position: fixed; inset: 0; display: grid; place-items: center; z-index: 10260; background: #07091099; backdrop-filter: blur(6px); padding: 20px; -webkit-app-region: no-drag; }
form.project-dialog.studio-home-portal[data-state] { display: flex; flex-direction: column; overflow: hidden; width: min(460px, 100%); min-width: 0; max-height: calc(100dvh - 44px); border-radius: 18px; background: var(--ui-surface); border: 1px solid var(--ui-stroke); }
form.project-dialog.with-sample[data-state] { width: min(810px, 100%); }
header, footer, .video-order li { display: flex; align-items: center; gap: 9px; }
header, footer { padding: 15px 22px; }
header > svg, .video-order li > svg { width: 18px; height: 18px; color: var(--ui-accent-ink); flex-shrink: 0; }
header h2 { flex: 1; font-size: 17px; font-weight: 600; }
.project-options { display: grid; grid-template-columns: minmax(0,1fr); gap: 18px; min-width: 0; min-height: 0; padding: 5px 22px 18px; border: none; overflow: auto; }
.project-field { display: grid; gap: 8px; font-weight: 550; }
.project-field label { display: flex; justify-content: space-between; }
.project-field input, .project-field textarea { width: 100%; font-weight: 400; }
.project-field textarea { min-height: 130px; max-height: 42vh; resize: vertical; line-height: 1.75; }
.project-field span, small, p { color: var(--ui-muted); font-weight: 400; overflow-wrap: anywhere; }
small { font-size: 12px; }
[role=alert] { color: var(--app-danger); }
.video-drop { display: grid; justify-items: center; gap: 6px; border: 1px dashed var(--ui-check-border); border-radius: 12px; padding: 26px 12px; background: var(--ui-field); color: var(--ui-ink); }
.video-drop > * { pointer-events: none; }
.video-drop svg { color: var(--ui-accent-ink); margin-bottom: 3px; }
.video-drop:is(:hover,.over), .target-list button[aria-pressed=true] { background: var(--app-accent-soft); color: var(--ui-accent-ink); }
.target-list, .video-order { display: grid; max-height: 30vh; gap: 4px; overflow: auto; }
.video-order li > span, .target-list button > span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.target-list button { justify-content: start; color: var(--ui-ink); }
.target-list img { width: 50px; height: 30px; border-radius: 4px; object-fit: cover; }
.sample-layout { display: grid; grid-template-columns: 1fr 1.1fr; gap: 25px; }
.sample-copy img { width: 100%; max-height: 30vh; object-fit: cover; border-radius: 10px; margin-bottom: 14px; }
.sample-copy p { margin-top: 6px; }
.sample-shots { display: grid; align-content: start; gap: 16px; }
.sample-shots li { display: flex; align-items: baseline; gap: 9px; }
.sample-shots li > span { font: 12px ui-monospace, monospace; color: var(--ui-accent-ink); }
.sample-shots small { margin-left: 10px; }
.sample-shots p { margin-top: 4px; font-size: 12px; line-height: 1.55; }
footer { border-top: 1px solid var(--ui-stroke); justify-content: flex-end; flex-wrap: wrap; }
footer small { margin-right: auto; }
@media (max-width: 660px) { .sample-layout { grid-template-columns: minmax(0, 1fr); } }
</style>

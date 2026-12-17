<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ArrowUpRight, AudioLines, Check, ChevronDown, Clapperboard, Clock3, Ellipsis, FilePenLine, Film,
  GalleryHorizontalEnd, Image, LayoutDashboard, LayoutGrid, List, ListFilter, PanelsTopLeft, Pencil,
  Pin, PinOff, Plus, ScanSearch, Scissors, ScrollText, Sparkles, Trash2, Video, X,
} from '@lucide/vue'
import { useCanvasHost } from '../host-ui'
import { visibleProjects } from '../project-library'
import type { ProjectOrder, ProjectSummary, StudioAction } from '../project-library'
import { studioStarters } from '../studio-starters'
import { vPoster } from './shot-poster'

const props = defineProps<{ projects: ProjectSummary[]; active: boolean }>()
const emit = defineEmits<{
  guide: []
  action: [action: StudioAction]
  open: [id: string, destination?: 'board' | 'cut']
  quick: [kind: 'image' | 'video' | 'audio']
}>()
const { locale } = useI18n()
const { ui: { UiButton, UiButtonGroup, UiInput, UiPopover, UiPopoverTrigger, UiPopoverContent } } = useCanvasHost()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const starters = computed(() => studioStarters(zh.value))
const startModes = computed(() => [
  { id: 'canvas', title: say('新建画布', 'New canvas'), icon: Plus },
  { id: 'script', title: say('AI 分镜', 'AI storyboard'), icon: ScrollText },
  { id: 'director', title: say('AI 导演', 'AI director'), icon: Clapperboard },
  { id: 'edit', title: say('导入剪辑', 'Edit clips'), icon: Scissors },
] as const)
const quickModes = computed(() => [
  { id: 'image', title: say('生成图片', 'Create image'), icon: Image, hint: say('文生图、参考图编辑', 'Text to image or edit') },
  { id: 'video', title: say('生成视频', 'Create video'), icon: Video, hint: say('文生视频、首尾帧', 'Text or keyframes') },
  { id: 'audio', title: say('生成配音', 'Voiceover'), icon: AudioLines, hint: say('文本转语音', 'Text to speech') },
] as const)
const orders = computed(() => ({
  updated: say('最近编辑', 'Last edited'), name: say('项目名称', 'Name'), shots: say('镜头数量', 'Shot count'),
}))
const kindLabels = computed(() => ({
  empty: say('空白画布', 'Blank canvas'), note: say('创作笔记', 'Notes'), director: say('导演布景', 'Staging'),
  sequence: say('分镜', 'Storyboard'), timeline: say('剪辑', 'Edit'), image: say('图片', 'Image'), video: say('视频', 'Video'), audio: say('音频', 'Audio'),
}))
const icons = { empty: PanelsTopLeft, note: FilePenLine, director: Clapperboard, sequence: GalleryHorizontalEnd, timeline: Scissors, video: Film, audio: AudioLines, image: Image }

const prefKey = 'creative-canvas:project-library'
function readPreferences () {
  try {
    const prefs = JSON.parse(localStorage.getItem(prefKey) || '{}')
    return {
      pins: Array.isArray(prefs?.pins) ? prefs.pins.filter((id: unknown) => typeof id === 'string') as string[] : [],
      order: (prefs?.order === 'name' || prefs?.order === 'shots' ? prefs.order : 'updated') as ProjectOrder,
      list: prefs?.list === true,
    }
  } catch { return { pins: [] as string[], order: 'updated' as const, list: false } }
}
const prefs = ref(readPreferences())
const search = ref('')
const filter = ref<HTMLInputElement>()
const menu = ref('')
const orderOpen = ref(false)
const samples = ref(false)
const root = ref<HTMLElement>()
const scrolled = ref(false)
let scrollPosition = 0
const showSamples = computed(() => !props.projects.length || samples.value)
const shown = computed(() => props.active ? visibleProjects(props.projects, search.value, prefs.value.order, prefs.value.pins, locale.value) : [])

watch(prefs, value => {
  try { localStorage.setItem(prefKey, JSON.stringify(value)) } catch { /* Preferences remain available this session. */ }
}, { deep: true })
watch(() => props.projects.map(p => p.id), ids => {
  if (!props.active) return
  const keep = new Set(ids)
  if (prefs.value.pins.some(id => !keep.has(id))) prefs.value.pins = prefs.value.pins.filter(id => keep.has(id))
}, { immediate: true })
watch(() => props.active, active => {
  if (active) {
    void nextTick(() => { if (root.value) root.value.scrollTop = scrollPosition })
  } else {
    scrollPosition = root.value?.scrollTop ?? 0
    menu.value = ''
    orderOpen.value = false
  }
})
function pin (id: string) {
  menu.value = ''
  const pins = prefs.value.pins
  prefs.value.pins = pins.includes(id) ? pins.filter(pin => pin !== id) : [...pins, id]
}
function launch (action: StudioAction) {
  menu.value = ''
  if (action.kind === 'canvas' || action.kind === 'director' || action.kind === 'script' || action.kind === 'edit' || action.kind === 'template') {
    samples.value = false
    search.value = ''
    if (root.value) root.value.scrollTop = 0
  }
  emit('action', action)
}
function editProject (id: string, dest?: 'board' | 'cut') {
  menu.value = ''
  emit('open', id, dest)
}
function toggleSamples () {
  samples.value = !samples.value
  if (root.value) root.value.scrollTop = 0
}
function searchProjects () {
  samples.value = false
  void nextTick(() => filter.value?.focus())
}
function keyboard (event: KeyboardEvent) {
  if (!props.active || event.defaultPrevented || event.isComposing || !root.value?.isConnected ||
    (event.target as HTMLElement)?.closest('input,textarea,[contenteditable=true],[role=dialog]') || document.querySelector('[role=dialog][data-state=open]')) return
  if (props.projects.length && (event.key === '/' || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f'))) {
    event.preventDefault()
    searchProjects()
  }
}
const now = ref(Date.now())
let clock: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  window.addEventListener('keydown', keyboard)
  clock = setInterval(() => { if (props.active) now.value = Date.now() }, 60_000)
})
onUnmounted(() => {
  window.removeEventListener('keydown', keyboard)
  clearInterval(clock)
})
const formatter = computed(() => new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto', style: 'short' }))
const date = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }))
function edited (timestamp: number) {
  const delta = Math.max(0, now.value - timestamp)
  if (delta < 60_000) return say('刚刚', 'Just now')
  if (delta < 3_600_000) return formatter.value.format(-Math.floor(delta / 60_000), 'minute')
  if (delta < 86_400_000) return formatter.value.format(-Math.floor(delta / 3_600_000), 'hour')
  return date.value.format(timestamp)
}
const failed = ref<Record<string, string>>({})
</script>

<template>
  <section ref="root" class="canvas-libraries" :aria-label="say('项目库', 'Projects')" @scroll="scrolled = ($event.target as HTMLElement).scrollTop > 190">
    <div class="project-home" :class="{ 'has-projects': projects.length }">
      <section class="launchpad">
        <div class="launch-art">
          <img :src="starters[0].image" alt="" draggable="false" fetchpriority="high">
          <div class="launch-content">
            <h1>{{ say('开始创作', 'Start creating') }}</h1>
            <p v-if="!projects.length">{{ say('从一句想法开始，跟着 AI 设计镜头、生成素材、剪辑并导出短片。', 'Turn an idea into a short film with AI, from the first frame to the final edit.') }}</p>
            <div class="launch-actions">
              <UiButton variant="custom" data-start="guide" @click="emit('guide')"><Sparkles />{{ say('AI 带做短片', 'Create with AI') }}</UiButton>
              <UiButton v-for="mode in startModes" :key="mode.id" variant="custom" :data-start="mode.id" @click="launch({ kind: mode.id })">
                <component :is="mode.icon" />{{ mode.title }}
              </UiButton>
            </div>
          </div>
          <UiButton variant="custom" class="featured-sample" :title="say('预览分镜模板', 'Preview storyboard')" @click="launch({ kind: 'template', starter: starters[0] })">
            <Film />{{ starters[0].title }}<ArrowUpRight />
          </UiButton>
        </div>
        <div class="quick-launch">
          <span><Sparkles />{{ say('快速生成', 'Quick Generate') }}</span>
          <UiButton v-for="mode in quickModes" :key="mode.id" variant="custom" :data-quick="mode.id" @click="emit('quick', mode.id)">
            <component :is="mode.icon" /><span><strong>{{ mode.title }}</strong><small>{{ mode.hint }}</small></span><ArrowUpRight />
          </UiButton>
        </div>
      </section>

      <header class="project-toolbar">
        <div class="project-heading">
          <h2>{{ showSamples ? say('从模板开始', 'Start with a template') : say('我的项目', 'My projects') }}</h2>
          <span v-if="!showSamples" class="project-count">{{ search ? shown.length + '/' : '' }}{{ projects.length }}</span>
          <UiButton v-if="projects.length" size="sm" variant="ghost" class="toggle-samples" :aria-pressed="samples" @click="toggleSamples">
            <LayoutDashboard v-if="!samples" /><PanelsTopLeft v-else />
            {{ samples ? say('返回项目', 'My projects') : say('模板', 'Templates') }}
          </UiButton>
        </div>
        <div v-if="!showSamples" class="project-tools">
          <UiInput as-child variant="search" class="studio-search">
            <input ref="filter" v-model="search" type="search" :aria-label="say('搜索项目', 'Search projects')" :placeholder="say('搜索项目', 'Search projects')" @keydown.esc="search = ''">
            <template #trailing><kbd v-if="!search">/</kbd></template>
          </UiInput>
          <UiPopover :open="orderOpen" @update:open="orderOpen = $event">
            <UiPopoverTrigger as-child>
              <UiButton variant="ghost" size="sm" class="order-btn" :aria-label="say('排序', 'Sort') + ' · ' + orders[prefs.order]">
                <ListFilter /><span>{{ orders[prefs.order] }}</span><ChevronDown />
              </UiButton>
            </UiPopoverTrigger>
            <UiPopoverContent class="studio-home-portal project-menu" align="end">
              <UiButton v-for="(text, key) in orders" :key="key" size="row" variant="ghost" :aria-pressed="prefs.order === key"
                @click="prefs.order = key; orderOpen = false">{{ text }}<Check v-if="prefs.order === key" /></UiButton>
            </UiPopoverContent>
          </UiPopover>
          <UiButtonGroup class="project-view" size="sm" :aria-label="say('项目显示方式', 'Project layout')">
            <UiButton v-for="item in [false, true]" :key="String(item)" size="icon-xs" variant="ghost" :aria-pressed="prefs.list === item"
              :aria-label="item ? say('列表', 'List') : say('网格', 'Grid')" @click="prefs.list = item"><List v-if="item" /><LayoutGrid v-else /></UiButton>
          </UiButtonGroup>
          <UiButton v-if="scrolled" size="icon-sm" variant="default" :aria-label="startModes[0].title" @click="launch({kind:'canvas'})"><Plus /></UiButton>
        </div>
      </header>

      <div v-if="showSamples" class="starter-grid">
        <UiButton v-for="starter in starters.slice(1)" :key="starter.id" variant="custom" class="starter" :data-example="starter.id" @click="launch({ kind: 'template', starter })">
          <span class="starter-frame">
            <img :src="starter.image" alt="" draggable="false" decoding="async">
            <span class="starter-overlay"><GalleryHorizontalEnd />{{ say('预览分镜', 'Preview shots') }}</span>
          </span>
          <span class="starter-info"><strong>{{ starter.title }}</strong><small>{{ starter.genre }}<i />{{ say(starter.shots.length + ' 个镜头', starter.shots.length + ' shots') }}</small></span>
          <ArrowUpRight class="starter-link" />
        </UiButton>
      </div>
      <div v-else-if="!shown.length" class="no-match">
        <ScanSearch /><h3>{{ say('没有找到匹配的项目', 'No matching projects') }}</h3>
        <UiButton variant="secondary" size="sm" @click="search = ''; searchProjects()"><X />{{ say('清除搜索', 'Clear search') }}</UiButton>
      </div>
      <ul v-else class="project-list" :class="{ rows: prefs.list }">
        <li v-for="project in shown" :key="project.id" class="project-item">
          <UiButton variant="custom" class="project-open" :title="project.title" @click="editProject(project.id)">
            <span class="project-cover" :data-lead="project.lead">
              <template v-if="project.cover && failed[project.id] !== project.cover.src">
                <img v-if="project.cover.kind === 'image'" :src="project.cover.src" alt="" loading="lazy" decoding="async" @error="failed[project.id] = project.cover!.src">
                <video v-else v-poster="project.cover.src" preload="metadata" muted playsinline @error="failed[project.id] = project.cover!.src" />
              </template>
              <span v-else class="project-placeholder">
                <component :is="icons[project.lead]" /><small v-if="project.excerpt">{{ project.excerpt }}</small>
                <small v-else>{{ kindLabels[project.lead] }}</small>
              </span>
              <span v-if="project.shots" class="shot-total"><GalleryHorizontalEnd />{{ say(project.shots + ' 镜', project.shots + ' shots') }}</span>
            </span>
            <span class="project-name"><Pin v-if="prefs.pins.includes(project.id)" />{{ project.title }}</span>
            <span class="project-meta">
              <span>{{ say(project.nodeCount + ' 个节点', project.nodeCount + ' nodes') }}</span>
              <time :title="new Date(project.updatedAt).toLocaleString(locale)"><Clock3 />{{ edited(project.updatedAt) }}</time>
            </span>
          </UiButton>
          <div class="project-shortcuts">
            <UiButton v-if="project.sequences" variant="ghost" size="xs" :title="say('管理分镜', 'Storyboard')" :aria-label="say('管理分镜', 'Storyboard') + ' · ' + project.title"
              @click="editProject(project.id, 'board')"><GalleryHorizontalEnd /><span>{{ say('分镜', 'Storyboard') }}</span></UiButton>
            <UiButton variant="ghost" size="xs" :title="say('打开剪辑', 'Open editor')" :aria-label="say('打开剪辑', 'Open editor') + ' · ' + project.title"
              @click="editProject(project.id, 'cut')"><Scissors /><span>{{ say('剪辑', 'Edit') }}</span></UiButton>
          </div>
          <UiPopover :open="menu === project.id" @update:open="menu = $event ? project.id : ''">
            <UiPopoverTrigger as-child>
              <UiButton variant="ghost" size="icon-xs" class="project-more" :aria-label="say('项目操作', 'Project actions') + ' · ' + project.title"><Ellipsis /></UiButton>
            </UiPopoverTrigger>
            <UiPopoverContent align="end" class="studio-home-portal project-menu" :collision-padding="12">
              <UiButton size="row" variant="ghost" @click="pin(project.id)">
                <template v-if="prefs.pins.includes(project.id)"><PinOff />{{ say('取消置顶', 'Unpin') }}</template>
                <template v-else><Pin />{{ say('置顶项目', 'Pin project') }}</template>
              </UiButton>
              <UiButton size="row" variant="ghost" @click="launch({kind: 'rename', project})"><Pencil />{{ say('重命名', 'Rename') }}</UiButton>
              <UiButton size="row" variant="destructive" @click="launch({kind: 'delete', project})"><Trash2 />{{ say('删除项目', 'Delete project') }}</UiButton>
            </UiPopoverContent>
          </UiPopover>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
:where(button[data-variant='custom']) { appearance: none; border: none; background: none; padding: 0; color: inherit; font: inherit; }
.canvas-libraries { flex: 1; min-width: 0; min-height: 0; overflow: auto; container: library / inline-size; }
.project-home { max-width: 1640px; margin: auto; padding: 2px var(--studio-gutter) 32px; }
.launchpad { border-radius: 18px; overflow: hidden; box-shadow: inset 0 0 0 1px var(--ui-stroke); background: var(--ui-surface); }
.launch-art { position: relative; isolation: isolate; display: flex; align-items: center; height: clamp(186px, 20cqw, 304px); background: #111930; color: #fff; }
.launch-art > img, .launch-art::after { position: absolute; inset: 0; width: 100%; height: 100%; z-index: -1; pointer-events: none; }
.launch-art > img { object-fit: cover; object-position: 73% 52%; }
.launch-art::after { content: ''; background: linear-gradient(95deg, #060d22a6, #10193914 62%, transparent); }
.launch-content { padding-inline: clamp(26px, 3.6cqw, 58px); }
.launch-content h1 { font-size: clamp(28px, 2.8cqw, 40px); font-weight: 600; letter-spacing: -.025em; line-height: 1.3; margin: 0 0 clamp(20px, 2.2cqw, 32px); }
.launch-content p { font-size: 13px; line-height: 1.6; color: #edf1fc; margin: -12px 0 22px; text-shadow: 0 1px 5px #020612a8; }
@container library (min-width: 701px) {
  .has-projects .launch-art { height: clamp(144px, 13cqw, 190px); }
  .has-projects .launch-content h1 { font-size: 25px; margin-bottom: 16px; }
  .has-projects .quick-launch { padding-block: 4px; }
  .has-projects .project-toolbar { padding-block: 22px 14px; }
}
.launch-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.launch-actions button, .featured-sample, .starter-overlay { display: flex; align-items: center; justify-content: center; gap: 8px; height: 39px; padding: 0 clamp(12px, 1.4cqw, 22px); border-radius: 9px; color: #fff; font-size: 13px; font-weight: 550; background: #ffffff17; box-shadow: inset 0 0 0 1px #fff3; backdrop-filter: blur(12px); white-space: nowrap; transition: background .15s, transform .15s; }
.launch-actions button:first-child { color: #151723; background: #fff; font-weight: 650; }
.launch-actions button:not(:first-child):hover, .featured-sample:hover { background: #ffffff32; }
.launch-actions button:first-child:hover { background: color-mix(in srgb, white 89%, var(--ui-primary)); }
.launch-actions button:active { transform: scale(.97); }
.launch-actions svg, .quick-launch > span svg { width: 17px; height: 17px; }
.featured-sample { position: absolute; bottom: 14px; right: 16px; height: 28px; padding: 0 10px; font-size: 12px; font-weight: 450; gap: 6px; background: #050b2180; box-shadow: inset 0 0 0 1px #fff2; }
.featured-sample svg, .starter-overlay svg, .project-meta svg, .shot-total svg { width: 14px; height: 14px; }
.quick-launch { display: grid; grid-template-columns: auto repeat(3, minmax(0,1fr)); align-items: center; padding: 12px 14px; }
.quick-launch > span, .quick-launch button { display: flex; align-items: center; gap: 13px; padding: 12px clamp(16px, 2cqw, 40px); border-radius: 10px; text-align: left; }
.quick-launch > span { gap: 9px; font-weight: 600; }
.quick-launch > span svg { color: var(--ui-accent-ink); }
.quick-launch button { position: relative; color: var(--ui-ink); transition: background .15s; }
.quick-launch button::before { content: ''; position: absolute; left: -1px; height: 28px; width: 1px; background: var(--ui-stroke); }
.quick-launch button:hover { background: var(--ui-hover); }
.quick-launch button > svg:first-child { color: var(--ui-accent-ink); width: 24px; height: 24px; stroke-width: 1.6; }
.quick-launch button > svg:last-child, .starter-link { width: 16px; height: 16px; margin-left: auto; color: var(--ui-muted); }
.quick-launch button:hover > svg:last-child, .starter:hover .starter-link { color: var(--ui-accent-ink); transform: translate(1px, -1px); }
.quick-launch strong, .quick-launch small { display: block; white-space: nowrap; }
.quick-launch strong { font-size: 14px; font-weight: 550; }
.quick-launch small, .starter-info small { color: var(--ui-muted); font-size: 12px; margin-top: 3px; }
.project-toolbar, .project-heading, .project-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.project-toolbar { position: sticky; z-index: 1; top: 0; background: var(--ui-canvas); justify-content: space-between; padding: clamp(23px, 2.7cqw, 36px) 0 17px; }
.project-heading { gap: 8px; min-height: 34px; }
.project-heading h2 { font-size: 19px; line-height: 1.4; font-weight: 630; letter-spacing: -.025em; margin: 0; }
.project-count { font-size: 14px; color: var(--ui-muted); font-variant-numeric: tabular-nums; }
.toggle-samples { margin-left: 4px; }
.project-tools { gap: 8px; }
.order-btn svg:last-child { width: 12px; }
.studio-search { width: clamp(165px, 18cqw, 265px); }
.studio-search kbd { display: grid; place-items: center; width: 19px; height: 19px; border: 1px solid var(--ui-stroke); border-radius: 4px; color: var(--ui-muted); font: 12px ui-monospace, monospace; }
.project-list, .starter-grid { display: grid; grid-template-columns: repeat(auto-fill,minmax(min(100%,220px),1fr)); gap: 25px 20px; list-style: none; padding: 0; margin: 0; }
.starter-grid { grid-template-columns: repeat(3, minmax(0,1fr)); }
.starter, .project-item { position: relative; min-width: 0; border-radius: 12px; }
.starter { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; text-align: left; }
.starter-frame, .project-cover { position: relative; display: grid; grid-column: 1/-1; aspect-ratio: 16 / 9; overflow: hidden; width: 100%; border-radius: 12px; background: var(--ui-content-inset); }
.starter-frame::after, .project-cover::after { content: ''; position: absolute; inset: 0; pointer-events: none; border-radius: inherit; box-shadow: inset 0 0 0 1px var(--ui-stroke); }
.starter-frame img, .project-cover > :is(img,video) { border-radius: inherit; width: 100%; height: 100%; position: absolute; inset: 0; object-fit: cover; transition: transform .35s; }
.starter-overlay { position: absolute; bottom: 12px; left: 12px; background: #10131aa6; font-weight: 500; font-size: 12px; height: 30px; padding: 0 10px; opacity: 0; }
.starter:is(:hover, :focus-visible) .starter-overlay { opacity: 1; }
.starter-info { padding: 13px 0 0 1px; }
.starter-info strong { font-size: 15px; font-weight: 600; }
.starter-info small { display: flex; align-items: center; gap: 8px; }
.starter-info i { width: 3px; height: 3px; border-radius: 50%; background: var(--ui-muted); }
.starter-link { margin-top: 10px; }
.project-item:hover .project-cover::after, .starter:hover .starter-frame::after { box-shadow: inset 0 0 0 2px var(--ui-accent-ink); }
.project-open { display: grid; grid-template-columns: minmax(0,1fr); width: 100%; text-align: left; border-radius: 12px; }
.project-cover { grid-column: 1; container: project-cover / inline-size; }
.project-placeholder { position: absolute; inset: 0; display: grid; grid-template-columns: minmax(0, 1fr); align-content: center; justify-items: center; gap: 8px; padding: 8px 12px; color: var(--ui-accent-ink); background: radial-gradient(circle at center, color-mix(in srgb, var(--ui-primary) 25%, transparent), transparent 87%), radial-gradient(circle, var(--ui-stroke) .8px, transparent 1px) center / 16px 16px; }
.project-list:not(.rows) .project-placeholder:has(+ .shot-total) { padding-bottom: 38px; }
.project-placeholder svg { width: 30px; height: 30px; stroke-width: 1.5; }
.project-placeholder small { font-size: 12px; line-height: 16px; text-align: center; color: var(--ui-muted); max-width: 88%; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.shot-total { display: flex; align-items: center; gap: 5px; position: absolute; left: 10px; bottom: 10px; padding: 3px 7px; border-radius: 5px; color: white; font-size: 11px; line-height: 16px; background: #0709139c; backdrop-filter: blur(12px); }
@container project-cover (max-width: 215px) {
  .project-placeholder { gap: 5px; }
  .project-placeholder svg { width: 24px; height: 24px; }
  .project-placeholder small { -webkit-line-clamp: 1; }
}
@container project-cover (max-width: 170px) {
  .project-placeholder small { display: none; }
  .shot-total { bottom: 6px; left: 6px; }
}
.project-name { display: block; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 570; font-size: 14px; margin: 12px 88px 3px 0; }
.project-name svg { display: inline; vertical-align: -2px; width: 14px; height: 14px; margin-right: 5px; color: var(--ui-accent-ink); }
.project-meta, .project-meta time { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--ui-muted); }
.project-meta time { gap: 5px; }
.project-meta > span:after { display: inline-block; margin-left: 8px; content: '·'; }
.project-meta svg { display: none; }
.project-shortcuts { display: flex; gap: 2px; position: absolute; bottom: 18px; right: 26px; }
.project-shortcuts button { width: 28px; height: 28px; padding: 0; color: var(--ui-muted); }
.project-shortcuts button:hover { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.project-shortcuts span { display: none; }
.project-more { position: absolute; bottom: 18px; right: -3px; }
.project-more svg { width: 18px; height: 18px; }
.project-list.rows { display: block; }
.rows .project-item { border-radius: 9px; }
.rows .project-item:hover { background: var(--ui-surface); }
.rows .project-open { display: grid; grid-template-columns: 88px minmax(0,1fr) auto; align-items: center; gap: 18px; padding: 10px 114px 10px 10px; border-bottom: 1px solid var(--ui-stroke); }
.rows .project-name { margin: 0; }
.rows .project-cover { border-radius: 6px; }
.rows .project-meta { gap: 26px; }
.rows time { width: 136px; }
.rows time svg { display: inline-block; }
.rows .shot-total, .rows .project-meta > span:after, .rows .project-placeholder small { display: none; }
.rows .project-placeholder svg { width: 21px; height: 21px; }
.rows .project-more { top: calc(50% - 14px); right: 8px; }
.rows .project-shortcuts { top: calc(50% - 14px); bottom: auto; right: 40px; }
@container library (min-width: 850px) {
  .rows .project-open { padding-right: 250px; }
  .rows .project-shortcuts button { width: auto; padding-inline: 8px; }
  .rows .project-shortcuts span { display: inline; }
}
.no-match { display: grid; justify-items: center; align-content: center; gap: 14px; padding-block: 64px; color: var(--ui-muted); }
@media (prefers-reduced-motion: no-preference) {
  .starter:hover img, .project-open:hover img { transform: scale(1.035); }
}
@container library (max-width: 850px) {
  .quick-launch > span { display: none; }
  .quick-launch { grid-template-columns: repeat(3,minmax(0,1fr)); padding: 9px 7px; }
  .quick-launch button:first-of-type::before { display: none; }
  .launch-actions { gap: 6px; }
  .launch-actions button { gap: 6px; padding: 0 10px; font-size: 12px; }
  .starter-grid, .project-list { column-gap: 14px; }
  .quick-launch button { gap: 9px; padding-inline: 12px; }
}
@container library (max-width: 700px) {
  .launch-content p { display: none; }
  .launch-art { height: 230px; }
  .launch-actions [data-start=guide] { grid-column: 1 / -1; }
  .launch-actions { display: grid; grid-template-columns: repeat(2,auto); }
  .launch-content h1 { margin-bottom: 13px; font-size: 24px; }
  .launch-actions button { height: 35px; }
  .quick-launch button { gap: 7px; justify-content: center; padding: 10px 2px; }
  .quick-launch button > svg:first-child { width: 18px; height: 18px; }
  .quick-launch button > svg:last-child, .quick-launch small, .order-btn span, .order-btn svg:last-child { display: none; }
  .quick-launch strong { font-size: 13px; }
  .project-toolbar { gap: 6px; }
  .project-heading { gap: 5px; }
  .project-tools { gap: 4px; }
  .rows .project-meta > span { display: none; }
  .rows time { width: auto; }
}
@container library (max-width: 535px) {
  .project-tools { width: 100%; }
  .studio-search { flex: 1; }
  .launch-art > img { object-position: 68% 55%; }
  .launch-content { padding-inline: 16px; }
  .launch-content h1 { font-size: 22px; }
  .launch-actions button { padding-inline: 8px; }
  .featured-sample { right: 9px; bottom: 9px; }
  .starter-grid { grid-template-columns: 1fr; }
  .project-list { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .project-meta { gap: 4px; font-size: 11px; flex-wrap: wrap; }
  .rows .project-open { grid-template-columns: 60px minmax(0,1fr); gap: 10px; padding-right: 102px; }
  .rows .project-meta { display: none; }
}
@container library (max-width: 425px) {
  .featured-sample { top: 15px; right: 12px; bottom: auto; height: 28px; font-size: 11px; padding-inline: 7px; }
}
@container library (max-width: 475px) {
  .project-list:not(.rows) { grid-template-columns: 1fr; }
  .project-tools { flex-wrap: nowrap; }
  .studio-search { min-width: 0; }
  .project-toolbar { padding-block: 12px; }
  .quick-launch strong { white-space: normal; font-size: 12px; }
}
</style>

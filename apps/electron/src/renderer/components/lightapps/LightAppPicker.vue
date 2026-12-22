<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppSummary } from '../../../shared/lightapps'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import Popover from '../ui/popover/Popover.vue'
import PopoverContent from '../ui/popover/PopoverContent.vue'
import PopoverTrigger from '../ui/popover/PopoverTrigger.vue'
import Dialog from '../ui/dialog/Dialog.vue'
import DialogContent from '../ui/dialog/DialogContent.vue'
import DialogTitle from '../ui/dialog/DialogTitle.vue'
import DialogDescription from '../ui/dialog/DialogDescription.vue'
import { usePageInteraction } from '../ui/page-interaction'
import LightAppSurface from './LightAppSurface.vue'
import { actionTag, actionInstruction } from './action-ref'
import { authorLightApp } from './links'

const props = defineProps<{ surface: 'canvas' | 'bot' | 'automation' | 'chat'; context?: unknown }>()
const emit = defineEmits<{ insert: [text: string]; 'update:open': [value: boolean] }>()
const { locale, t } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const opened = ref(false)
const busy = ref(false)
const failed = ref(false)
const apps = ref<LightAppSummary[]>([])
const active = ref<LightAppSummary>()
const canvas = computed(() => props.surface === 'canvas')
const compact = computed(() => props.surface === 'bot' || props.surface === 'chat')
const label = computed(() => canvas.value ? t('lightAppUi.title') : zh.value ? '引用应用操作' : 'Insert app action')

function available (app: LightAppSummary) {
  const { surface } = props
  const headless = surface === 'chat' && app.format === 'headless' && !app.surfaces?.length
  return app.enabled !== false && (headless || app.surfaces?.includes(surface)) &&
    (canvas.value || Boolean(app.actions?.length))
}

let generation = 0
watch(opened, value => emit('update:open', value), { flush: 'sync' })
watch(opened, async value => {
  const token = ++generation
  if (!value) return
  busy.value = true
  failed.value = false
  try {
    const result = await window.electronAPI!.lightapps.list()
    if (generation !== token) return
    apps.value = result.apps.filter(available)
  } catch {
    if (generation === token) failed.value = true
  } finally { if (generation === token) busy.value = false }
})
watch(usePageInteraction(), visible => {
  if (!visible) { opened.value = false; active.value = undefined }
})

function insert (app: LightAppSummary, name: string) {
  emit('insert', props.surface === 'chat' ? actionTag(app, name) : actionInstruction(app.id, name, zh.value))
  opened.value = false
}

function create () {
  opened.value = false
  authorLightApp(zh.value
    ? '请用 create_lightweight_app 为创意画布做一个轻应用，声明 canvas 入口与 context.read 权限，通过 wb.context.read() 读取用户选中的 nodes，每项含 title、kind、text、prompt 和 seconds。我的需求是'
    : 'Use create_lightweight_app with a canvas surface and context.read permission. wb.context.read() returns the selected nodes with title, kind, text, prompt and seconds. Build ')
}
</script>

<template>
  <Popover v-model:open="opened">
    <PopoverTrigger as-child>
      <UiButton class="lightapp-picker-trigger" type="button" :variant="canvas ? 'secondary' : 'ghost'" :size="compact ? 'icon-sm' : 'sm'" :aria-label="label" :title="label">
        <UiIcon name="puzzle" /><span v-if="!compact">{{ label }}</span>
      </UiButton>
    </PopoverTrigger>
    <PopoverContent :align="compact ? 'start' : 'end'" class="lightapp-action-list z-[6000] w-80 max-h-(--reka-popover-content-available-height) overflow-y-auto p-2" :side="compact ? 'top' : 'bottom'" @close-auto-focus.prevent>
      <div v-if="busy" role="status" class="p-2 text-ui-muted">{{ t('common.loading') }}</div>
      <div v-else-if="failed" role="alert" class="p-2">{{ t('lightAppUi.loadError') }}</div>
      <div v-else-if="!apps.length" class="p-2 text-ui-body text-ui-muted">
        {{ zh ? '还没有可用的轻应用。可先从启动台添加模板。' : 'No matching apps. Add a template from Launchpad.' }}
      </div>
      <div v-else class="max-h-[min(55vh,480px)] overflow-auto">
        <div v-for="item in apps" :key="item.id">
          <UiButton v-if="canvas" variant="ghost" size="row" class="w-full" @click="opened = false; active = item">
            <UiIcon name="layers" /><span class="truncate">{{ item.name }}</span>
          </UiButton>
          <template v-else>
            <div class="truncate px-3 pt-2 text-ui-caption text-ui-muted">{{ item.name }}</div>
            <UiButton v-for="action in item.actions" :key="action.name" variant="ghost" size="row"
              class="h-auto w-full flex-col items-start gap-0.5 whitespace-normal py-2 text-left" @click="insert(item, action.name)">
              <strong>{{ action.name }}</strong>
              <span class="line-clamp-2 text-ui-caption text-ui-muted">{{ action.description }}</span>
              <span v-if="action.mutates" class="text-ui-caption text-(--app-danger)">{{ t('lightAppUi.writes') }}</span>
            </UiButton>
          </template>
        </div>
      </div>
      <UiButton v-if="surface === 'chat'" variant="secondary" size="sm" class="mt-1 w-full"
        @click="emit('insert', zh ? '请帮我创建一个轻应用，提供可在对话中调用的操作。我的需求是' : 'Build a light app with actions I can use in chat. I need '); opened = false">
        <UiIcon name="sparkles" />{{ t('lightAppUi.create') }}
      </UiButton>
      <UiButton v-if="canvas" variant="secondary" size="sm" class="mt-1 w-full" @click="create">
        <UiIcon name="sparkles" />{{ t('lightAppUi.create') }}
      </UiButton>
    </PopoverContent>
  </Popover>
  <Dialog v-if="canvas" :open="!!active" @update:open="v => { if (!v) active = undefined }">
    <DialogContent v-if="active" class="grid h-[min(82vh,780px)] grid-rows-[auto_1fr] gap-2 overflow-hidden p-3 sm:max-w-[min(92vw,880px)]">
      <DialogTitle class="px-2 pt-1">{{ active.name }}</DialogTitle>
      <DialogDescription class="sr-only">{{ active.description || label }}</DialogDescription>
      <LightAppSurface :app-id="active.id" :context="context" />
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { ArrowUp, Globe2, Link2, Square, Download } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useCanvasHost } from '../host-ui'
import { platformLabel, sharedLinks, type SearchScope } from '../material-collection'

const props = defineProps<{ compact: boolean; busy: boolean; platform: SearchScope; sites?: SearchScope[] }>()
const emit = defineEmits<{ submit: [text: string, scope?: SearchScope]; stop: [] }>()
const { ui: { UiButton, UiTextarea, UiNativeSelect } } = useCanvasHost()
const { locale } = useI18n()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const scopes: SearchScope[] = ['all', 'douyin', 'xiaohongshu', 'channels', 'bilibili']
const field = ref<HTMLTextAreaElement>()
const text = ref('')
const scope = ref<SearchScope>()
const selected = computed(() => scope.value ?? (props.sites?.length ? 'subset' : props.platform))
const links = computed(() => sharedLinks(text.value))
const prompt = computed(() => props.compact
  ? say('继续描述，或粘贴分享链接…', 'Refine your search or paste a link…')
  : say('描述想找的素材，或粘贴作品、下载链接…', 'Describe what you need or paste post or file links…'))
const submitLabel = computed(() => links.value.length ? say('解析并入库', 'Import links') : say('搜索素材', 'Find assets'))
function submit () {
  if (!text.value.trim() || props.busy) return
  emit('submit', text.value.trim(), scope.value)
  if (links.value.length > 12 || (/https?:\/\//i.test(text.value) && !links.value.length)) return
  text.value = ''
  scope.value = undefined
}
function keydown (event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    submit()
  }
}
function focus () { void nextTick(() => field.value?.focus({ preventScroll: true })) }
function suggest (value: string) { text.value = value; focus() }
function clear () { text.value = ''; scope.value = undefined; focus() }
defineExpose({ focus, suggest, clear })
</script>

<template>
  <div class="collection-composer" :class="{ compact }">
    <UiTextarea as-child>
      <textarea ref="field" v-model="text" class="collection-input" rows="2" maxlength="12000" :placeholder="prompt" :aria-label="prompt" @keydown="keydown" />
    </UiTextarea>
    <div class="composer-controls">
      <span v-if="links.length" class="link-counter"><Link2 />{{ say(links.length + ' 个链接', links.length + ' links') }}</span>
      <div v-else-if="!compact" class="scopes" role="group" :aria-label="say('搜索范围', 'Sources')">
        <UiButton v-for="site in scopes" :key="site" variant="ghost" size="sm" :data-scope="site" :aria-pressed="selected === site"
          @click="scope = site; focus()"><Globe2 v-if="site === 'all'" />{{ platformLabel(site, locale.startsWith('zh')) }}</UiButton>
      </div>
      <UiNativeSelect v-else :model-value="selected" :aria-label="say('搜索范围', 'Sources')" class="composer-scope"
        @update:model-value="scope = $event as SearchScope">
        <option v-if="sites?.length" value="subset" disabled>{{ say('已选 ' + sites.length + ' 站', sites.length + ' sites') }}</option>
        <option v-for="site in scopes" :key="site" :value="site">{{ platformLabel(site, locale.startsWith('zh')) }}</option>
      </UiNativeSelect>
      <UiButton v-if="busy" variant="secondary" size="icon-sm" class="stop-collection" :title="say('停止', 'Stop')" :aria-label="say('停止', 'Stop')" @click="emit('stop')"><Square fill="currentColor" /></UiButton>
      <UiButton v-else variant="default" :size="links.length ? 'sm' : 'icon'" class="collection-submit" :class="{ 'submit-links': links.length }"
        :disabled="!text.trim()" :title="submitLabel" :aria-label="submitLabel" @click="submit">
        <template v-if="links.length"><Download />{{ submitLabel }}</template>
        <ArrowUp v-else />
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
.collection-composer {
  width: 100%; background: var(--ui-surface); border-radius: 21px; padding: 17px 15px 13px;
  box-shadow: 0 0 0 1px var(--ui-stroke), 0 12px 40px -20px #22325833, 0 3px 10px -6px #1122561a;
  transition: box-shadow .16s;
}
.collection-composer:focus-within {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--ui-accent-ink) 60%, var(--ui-stroke)),
    0 0 0 4px color-mix(in srgb, var(--ui-accent-ink) 6%, transparent), 0 12px 36px -17px #25376029;
}
.collection-composer .collection-input[data-slot] {
  min-height: 62px; max-height: 130px; resize: none; border: 0; outline: none; color: var(--ui-ink);
  box-shadow: none; width: 100%; font: inherit; line-height: 1.6; font-size: 16px; background: transparent;
  overflow-y: auto; padding: 0 6px 8px; display: block; field-sizing: content;
}
.collection-input::placeholder { color: var(--ui-muted); opacity: .78; }
.composer-controls, .scopes, .link-counter { display: flex; align-items: center; gap: 3px; }
.link-counter { gap: 6px; font-size: 13px; color: var(--ui-accent-ink); padding: 3px; }
.link-counter svg { width: 16px; }
.composer-controls > button { margin-left: auto; border-radius: 50%; }
.composer-controls .submit-links { border-radius: 10px; height: 34px; }
.composer-controls .collection-submit:not(.submit-links) svg { width: 20px; height: 20px; }
.scopes button { font-size: 13px; border-radius: 9px; height: 32px; padding-inline: 11px; }
.scopes button[aria-pressed=true] { background: var(--studio-selection); color: var(--ui-accent-ink); }
.collection-composer.compact { padding: 12px 11px 10px; border-radius: 15px; }
.compact .collection-input[data-slot] { font-size: 14px; min-height: 58px; padding-inline: 3px; }
.compact .collection-submit:not(.submit-links) { width: 32px; height: 32px; }
.compact :deep(.composer-scope) { border: 0; box-shadow: none; font-size: 12px; height: 29px; padding-block: 3px; }
@container collection (max-width: 520px) {
  .collection-composer { padding: 13px 10px 10px; border-radius: 16px; }
  .scopes button { padding-inline: 7px; font-size: 12px; }
  .scopes svg { display: none; }
  .collection-composer .collection-input[data-slot] { font-size: 14px; }
}
</style>

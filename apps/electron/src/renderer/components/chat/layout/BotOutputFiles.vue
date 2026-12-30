<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BotRunOutputs, LongTermGoalRun } from '../../../../shared/long-term-goal-types'
import { formatFileSize } from '../panel/attachment-utils'
import { botRunReferences, openBotOutputKey } from '../panel/bot-workspace'
import { openWorkspaceFileKey } from '../../workspace/workspace-file'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'

const props = defineProps<{ source: BotRunOutputs; run?: LongTermGoalRun; limit?: number; query?: string }>()
const { t } = useI18n()
const host = inject(openWorkspaceFileKey, null)
const openOutput = inject(openBotOutputKey, null)
const expanded = ref(false)
watch(() => props.source, () => { expanded.value = false })
const outputs = computed(() => {
  const files = props.source.outputFiles
  const matches = files?.length ? files.map(file => ({ path: file.path, file }))
    : (props.run ? botRunReferences(props.run) : []).map(path => ({ path, file: undefined }))
  // Distinguish names across the full run, even when a search or limit hides a sibling.
  const paths = matches.map(row => row.path.replaceAll('\\', '/'))
  return matches.map((row, index) => {
    const parts = paths[index].split('/')
    let label = parts.pop()!
    while (parts.length && paths.some((path, i) => i !== index && (path === label || path.endsWith('/' + label)))) {
      label = parts.pop() + '/' + label
    }
    return { ...row, label }
  })
})
const rows = computed(() => {
  const needle = props.query?.trim().toLocaleLowerCase()
  return needle ? outputs.value.filter(row => row.path.toLocaleLowerCase().includes(needle)) : outputs.value
})
const visible = computed(() => expanded.value ? rows.value : rows.value.slice(0, props.limit ?? 6))
</script>

<template>
  <section v-if="rows.length || source.outputFilesTruncated" class="bot-outputs">
    <h4>
      <UiIcon name="paperclip" />
      {{ t(source.outputFiles?.length ? 'chatUi.botHistory.outputs' : 'chatUi.botHistory.references') }}
      <span>{{ rows.length }}</span>
    </h4>
    <UiButton v-for="row in visible" :key="row.path" type="button" variant="ghost" size="row" class="output"
      :title="row.path" :data-bot-output="row.path"
      @click="row.file && openOutput ? openOutput(row.path, [row.file]) : host?.follow(row.path)"
      @contextmenu.prevent="row.file && openOutput ? openOutput(row.path, [row.file], true) : host?.follow(row.path, { menu: true })">
      <UiIcon name="document" />
      <span dir="rtl"><bdi dir="ltr">{{ row.label }}</bdi></span>
      <small v-if="row.file">{{ formatFileSize(row.file.size) }}</small>
      <UiIcon name="arrow-up-right" />
    </UiButton>
    <UiButton v-if="rows.length > (limit ?? 6)" type="button" variant="link" size="xs" :aria-expanded="expanded" @click="expanded = !expanded">
      {{ expanded ? t('chatUi.botRail.less') : t('chatUi.botRail.more', { count: rows.length - visible.length }) }}
    </UiButton>
    <p v-if="source.outputFilesTruncated">{{ t('chatUi.botHistory.partial') }}</p>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.bot-outputs { @apply min-w-0; margin-block: 10px; padding: 10px; border-radius: 10px; background: var(--app-panel-subtle); }
h4 { @apply flex items-center; gap: 6px; margin: 0 4px 4px; font-weight: 550; font-size: 12px; color: var(--app-text-strong); }
h4 span, small, p { font-size: 12px; color: var(--app-text-muted); font-variant-numeric: tabular-nums; }
.output { width: 100%; min-width: 0; gap: 8px; padding: 6px 5px; font-size: 13px; color: var(--app-accent-strong); }
.output span { @apply flex-1 min-w-0 truncate text-left; }
.output small { @apply flex-none; }
</style>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, FileDiff } from '@lucide/vue'
import Button from '../../ui/button/Button.vue'
import { buildUnifiedRows } from '../unified-diff'
import type { TeamArtifact, TeamFilePreview, TeamFileRequest } from '../../../../shared/team.js'

const props = defineProps<{ artifact: TeamArtifact; root: string; conversation: string; eligible: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const expanded = ref(false)
const preview = ref<TeamFilePreview>()
const busy = ref(false)
const message = ref('')
const status = computed(() => props.artifact.status === 'missing' ? 'missing' :
  preview.value?.status ?? props.artifact.status)
function request (): TeamFileRequest {
  const { taskId, version, file } = props.artifact
  return { conversationId: props.conversation, rootId: props.root, taskId, version, file }
}
async function inspect () {
  if (expanded.value) { expanded.value = false; return }
  busy.value = true
  message.value = ''
  try {
    preview.value = await window.electronAPI!.teams.preview(request())
    expanded.value = true
  } catch { message.value = t('team.missing') }
  finally { busy.value = false }
}
async function apply () {
  if (!props.eligible || !expanded.value || !preview.value || status.value !== 'staged') return
  busy.value = true
  message.value = ''
  try {
    const ok = await window.electronAPI!.teams.apply(request())
    if (!ok) {
      preview.value = await window.electronAPI!.teams.preview(request())
      if (status.value !== 'staged') message.value = t('team.draftExpired')
    } else {
      expanded.value = false
      preview.value = undefined
      emit('changed')
    }
  } catch { message.value = t('team.draftExpired') }
  finally { busy.value = false }
}
const rows = computed(() => {
  if (!preview.value || !expanded.value) return []
  // Include trailing newline and CR-only changes in the user's decision.
  const show = (text: string) => text.replace(/\r/g, '␍') + '⏹'
  const diff = buildUnifiedRows(show(preview.value.before), show(preview.value.after))
  // Merge adjacent lines to bound DOM size for generated and minified files.
  const groups: Array<{ kind: string; text: string }> = []
  for (const row of diff) {
    const prefix = row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '
    const text = prefix + ' ' + row.text + '\n'
    const previous = groups.at(-1)
    if (previous?.kind === row.kind) previous.text += text
    else groups.push({ kind: row.kind, text })
  }
  return groups
})
</script>

<template>
  <section class="grid min-w-0 gap-2 py-1.5 text-xs">
    <div class="flex flex-wrap items-center gap-x-2">
      <FileDiff class="size-4 shrink-0" />
      <span class="min-w-0 flex-1 truncate font-medium" :title="artifact.file">{{ artifact.file }}</span>
      <Button v-if="artifact.status !== 'missing'" variant="ghost" size="xs" type="button" :disabled="busy"
        :aria-expanded="expanded" @click="inspect">
        {{ t('team.preview') }}<ChevronDown :class="{ 'rotate-180': expanded }" class="size-3" />
      </Button>
    </div>
    <p class="break-words text-ui-muted">{{ artifact.baseline.slice(0, 9) }} → {{ artifact.version.slice(0, 9) }} · {{ t('team.' + status) }}</p>
    <p v-if="message" role="alert">{{ message }}</p>
    <template v-if="expanded && preview && artifact.status !== 'missing'">
      <div class="flex flex-wrap justify-between gap-1"><span>− {{ t('team.before') }}</span><span>+ {{ t('team.after') }}</span></div>
      <pre class="draft-diff" tabindex="0"><span v-for="(part, i) in rows" :key="i" :class="part.kind">{{ part.text }}</span></pre>
      <Button v-if="eligible && status === 'staged'" size="sm" type="button" :disabled="busy" @click="apply">{{ t('team.apply') }}</Button>
      <p v-else-if="status === 'staged'" class="text-ui-muted">{{ t('team.inactive') }}</p>
    </template>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.draft-diff { @apply max-h-[44vh] overflow-auto bg-ui-field font-mono text-xs leading-[19px] select-text; border-radius: var(--ui-radius-control); }
.draft-diff span { @apply block min-w-max px-2; }
.added { background: color-mix(in srgb, var(--app-success) 12%, transparent); }
.removed { background: color-mix(in srgb, var(--app-danger) 12%, transparent); }
</style>

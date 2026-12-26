<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { MessageCirclePlus, Square } from '@lucide/vue'
import type { TeamContact, TeamRecord, TeamReply } from '../../../../shared/team.js'
import Button from '../../ui/button/Button.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'

const props = defineProps<{
  request: TeamContact
  records: TeamRecord[]
  busy: boolean
  available: boolean
  clock: (at: number) => string
}>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const draft = ref('')
const sending = ref(false)
const problem = ref('')
const entries = computed(() => props.records.filter(r => r.owner === props.request.taskId &&
  (r.action === 'followup' || r.action === 'answered' || r.action === 'followupFailed' || r.action === 'followupStopped')))

async function ask () {
  const question = draft.value.trim()
  if (!question || sending.value || props.busy || !props.available) return
  sending.value = true
  problem.value = ''
  try {
    const api = window.electronAPI?.teams
    if (!api) { problem.value = 'askUnavailable'; return }
    const result: TeamReply = await api.ask({ ...props.request, question })
    if (result === 'answered') draft.value = ''
    if (result === 'invalid') problem.value = 'askInvalid'
    if (result === 'busy') problem.value = 'askBusy'
    if (result === 'unavailable') problem.value = 'askUnavailable'
    if (result === 'failed') problem.value = 'followupFailed'
  } catch {
    problem.value = 'askUnavailable'
  } finally {
    sending.value = false
    emit('changed')
  }
}
async function stop () {
  await window.electronAPI?.teams.stopQuestion({ ...props.request }).catch(() => false)
  emit('changed')
}
</script>

<template>
  <section v-if="available || entries.length || problem" class="grid min-w-0 gap-2 px-4 pb-3 text-xs">
    <article v-for="entry in entries" :key="entry.order" class="rounded-xl bg-ui-field px-3 py-2">
      <div class="flex flex-wrap items-center justify-between gap-1">
        <b class="font-medium">{{ t('team.' + entry.action) }}</b>
        <time class="text-ui-muted">{{ clock(entry.at) }}</time>
      </div>
      <p v-if="entry.detail" class="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{{ entry.detail }}</p>
    </article>
    <div v-if="available && busy" class="flex flex-wrap items-center justify-between gap-1" role="status">
      {{ t('team.questionBusy') }}
      <Button type="button" variant="ghost" size="xs" @click="stop"><Square />{{ t('team.stopQuestion') }}</Button>
    </div>
    <form v-else-if="available" class="grid min-w-0 gap-2" @submit.prevent="ask">
      <UiTextarea v-model="draft" :disabled="sending" rows="2" maxlength="2000"
        class="min-h-14 min-w-0 rounded-lg bg-ui-field p-2 text-[13px]"
        :aria-label="t('team.ask')" :placeholder="t('team.askPlaceholder')" />
      <div class="flex flex-wrap items-center gap-2">
        <span class="min-w-0 flex-1 basis-32 text-ui-muted">{{ t('team.askHint') }}</span>
        <Button type="submit" variant="secondary" size="xs" :disabled="sending || !draft.trim()">
          <MessageCirclePlus />{{ t('team.ask') }}
        </Button>
      </div>
    </form>
    <p v-if="problem && !(problem === 'followupFailed' && entries.at(-1)?.action === problem)" role="alert">{{ t('team.' + problem) }}</p>
  </section>
</template>

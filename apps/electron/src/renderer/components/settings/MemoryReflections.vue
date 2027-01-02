<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import type { MemoryReflection } from '../../../shared/agent-workspace-types.js'

const props = defineProps<{
  items: MemoryReflection[]
  busy: boolean
  enabled: boolean
  scopeLabel: (entry: Pick<MemoryEntry, 'scopeType' | 'scopeId'>) => string
}>()
const emit = defineEmits<{ change: [patch: MemoryPreferencesUpdate]; settings: [] }>()
const { t, locale } = useI18n()
const limit = ref(5)
const ready = computed(() => props.items.filter(item => item.ready).length)
function title (item: MemoryReflection) {
  if (item.alternative) return t('settings.memory.reflection.conditional')
  const check = item.checkLabel || t('settings.memory.reflection.check')
  return t('settings.memory.reflection.action.' + item.choice.action, { check })
}
function branch (item: Pick<MemoryReflection, 'choice' | 'support'>) {
  return t('settings.memory.reflection.branch', {
    action: t('settings.memory.reflection.action.' + item.choice.action), count: item.support
  })
}
function subject (item: MemoryReflection) {
  const task = t('settings.memory.reflection.task.' + item.task)
  const component = item.component && item.axis === 'tradeoff'
    ? t('settings.memory.reflection.situations.' + item.component)
    : locale.value.startsWith('en') && item.component === '前端' ? 'Frontend' : item.component
  const project = item.project
    ? props.scopeLabel({ scopeType: 'project', scopeId: item.project })
    : t('settings.memory.localUser')
  const actor = item.owner && props.scopeLabel({ scopeType: 'agent', scopeId: item.owner })
  const audience = item.audience && t('settings.memory.reflection.forAudience', {
    audience: t('settings.memory.reflection.audiences.' + item.audience)
  })
  return [task, component, audience, project, actor].filter(Boolean).join(' · ')
}
function dismiss (item: MemoryReflection) {
  if (window.confirm(t('settings.memory.reflection.dismissConfirm', { title: [subject(item), title(item)].join(' · ') }))) {
    emit('change', { dismissReflection: item.id })
  }
}
function reset () {
  if (window.confirm(t('settings.memory.reflection.clearConfirm'))) emit('change', { clearReflections: true })
}
</script>

<template>
  <details class="memory-lessons">
    <summary>
      <span class="symbol"><UiIcon name="brain" /></span>
      <span class="caption">
        <strong>{{ t('settings.memory.reflection.title') }}</strong>
        <small>{{ enabled ? t('settings.memory.reflection.counts', { ready, pending: items.length - ready }) : t('settings.memory.reflection.paused') }}</small>
      </span>
      <UiIcon class="chevron" name="chevron-right" />
    </summary>
    <p class="intro">{{ t('settings.memory.reflection.hint') }}</p>
    <div v-for="item in items.slice(0, limit)" :key="item.id" class="lesson">
      <div class="caption">
        <small>{{ subject(item) }}</small>
        <strong>{{ title(item) }}</strong>
        <template v-if="item.alternative">
          <small>{{ branch(item) }}</small>
          <small>{{ branch(item.alternative) }}</small>
        </template>
        <small v-if="item.axis === 'tradeoff'">{{ t('settings.memory.reflection.contrast') }}</small>
        <small v-if="item.axis === 'followUp'">{{ t('settings.memory.reflection.followUp') }}</small>
        <small>
          <span :class="{ supported: item.ready }">{{ t('settings.memory.reflection.' + (item.choice.action === 'hold' ? 'hold' : item.ready ? 'supported' : 'observing')) }}</span>
          <template v-if="item.alternative"> · {{ t('settings.memory.reflection.unique') }}</template>
          <template v-else>
            · {{ t('settings.memory.reflection.evidence', { count: item.support, total: item.observations }) }}
            <template v-if="item.corrections"> · {{ t('settings.memory.reflection.corrections', { count: item.corrections }) }}</template>
          </template>
        </small>
      </div>
      <UiButton type="button" size="xs" variant="ghost" :disabled="busy"
        :aria-label="t('settings.memory.reflection.dismiss') + ' ' + subject(item) + ' · ' + title(item)" @click="dismiss(item)">
        {{ t('settings.memory.reflection.dismiss') }}
      </UiButton>
    </div>
    <footer>
      <UiButton v-if="items.length > limit" variant="ghost" size="xs" @click="limit += 10">
        {{ t('settings.memory.more', { count: items.length - limit }) }}
      </UiButton>
      <UiButton variant="ghost" size="xs" @click="emit('settings')">{{ t('settings.memory.control.manage') }}</UiButton>
      <UiButton class="reset" variant="ghost" size="xs" :disabled="busy" @click="reset">{{ t('settings.memory.reflection.clear') }}</UiButton>
    </footer>
  </details>
</template>

<style scoped>
@reference '../../../tailwind.css';
.memory-lessons { min-width: 0; padding-inline: 16px; background: var(--ui-surface); border-radius: var(--ui-radius-panel); }
summary, .lesson, footer { display: flex; align-items: center; gap: 10px; min-width: 0; padding-block: 12px; }
summary { list-style: none; cursor: pointer; }
summary::-webkit-details-marker { display: none; }
summary:focus-visible { outline: 2px solid var(--ui-focus); border-radius: var(--ui-radius-xs); }
.symbol { display: grid; place-items: center; color: var(--ui-accent-ink); width: 27px; height: 27px; border-radius: var(--ui-radius-sm); background: color-mix(in srgb, currentColor 9%, transparent); }
.caption { flex: 1; min-width: 0; display: grid; gap: 3px; overflow-wrap: anywhere; }
strong { font-weight: 550; line-height: 1.5; }
small, .intro, .chevron { @apply text-ui-caption text-ui-muted; line-height: 1.6; }
.supported { color: var(--ui-accent-ink); }
[open] .chevron { transform: rotate(90deg); }
.intro { margin: 0 0 12px; }
.lesson, footer { border-top: 1px solid var(--ui-stroke); }
footer { flex-wrap: wrap; gap: 6px; }
.reset { margin-inline-start: auto; }
@container memories (max-width: 440px) {
  .memory-lessons { padding-inline: 11px; }
  .lesson { flex-wrap: wrap; }
  .lesson .caption { flex: 1 1 170px; }
}
</style>

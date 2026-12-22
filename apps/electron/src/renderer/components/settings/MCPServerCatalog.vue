<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'

const props = defineProps<{
  snapshot: MCPServerSnapshot
  busy: boolean
  lookupSkill: (uri: string) => Promise<void>
  search: string
  focusSkills: boolean
}>()
const emit = defineEmits<{ 'open-skill': [id: string] }>()
const { t } = useI18n()

const groups = ['tools', 'skills', 'resources', 'prompts'] as const
type Group = typeof groups[number]
const PAGE_SIZE = 24
const visibleCount = ref(PAGE_SIZE)
const choice = ref<Group>()
const query = ref('')
const uri = ref('')
const lookupPending = ref(false)
const lookupError = ref('')
const lookupResult = ref('')

const items = computed(() => ({
  tools: props.snapshot.tools,
  skills: props.snapshot.skills ?? [],
  resources: props.snapshot.resources,
  prompts: props.snapshot.prompts
}))

const active = computed<Group>(() => {
  if (choice.value) return choice.value
  const term = props.search.trim().toLowerCase()
  if (term) {
    if (items.value.skills.some(item => matches([item.name, item.uri], term))) return 'skills'
    if (items.value.tools.some(item => matches([item.name, item.localName], term))) return 'tools'
  }
  if (props.focusSkills || items.value.skills.length || props.snapshot.skillsError) return 'skills'
  return groups.find(key => items.value[key].length) ?? (props.snapshot.capabilities.skills ? 'skills' : 'tools')
})

const entries = computed(() => {
  const term = query.value.trim().toLowerCase()
  const result = items.value[active.value].filter(item => matches([
    item.name, item.description, 'uri' in item ? item.uri : '', 'localName' in item ? item.localName : '',
    'mimeType' in item ? item.mimeType : ''
  ], term))
  // A server can expose thousands of tools. Rank matches from the server
  // search first so the chosen item is visible on the first page.
  const search = props.search.trim().toLowerCase()
  if (search && !term && !lookupResult.value) {
    const hits: typeof result = []
    const rest: typeof result = []
    for (const item of result) {
      const alias = 'uri' in item ? item.uri : 'localName' in item ? item.localName : ''
      if (matches([item.name, alias], search)) hits.push(item)
      else rest.push(item)
    }
    return hits.concat(rest)
  }
  const index = result.findIndex(item => 'id' in item && item.id === lookupResult.value)
  if (index > 0) result.unshift(...result.splice(index, 1))
  return result
})

function matches (values: (string | undefined)[], term: string) {
  return !term || values.some(value => value?.toLowerCase().includes(term))
}

const emptyMessage = computed(() => {
  if (query.value.trim()) return t('settings.mcp.noEntries')
  const empty = {
    tools: 'emptyTools', resources: 'emptyResources', prompts: 'emptyPrompts',
    skills: props.snapshot.capabilities.skills ? 'emptySkills' : 'skillsUnsupported'
  }
  return t('settings.mcp.' + empty[active.value])
})

watch(() => props.search, () => {
  choice.value = undefined
  lookupResult.value = ''
  query.value = ''
})
watch([active, query, lookupResult, () => props.search], () => { visibleCount.value = PAGE_SIZE })
watch(active, () => { query.value = '' })

async function lookup () {
  if (props.busy || lookupPending.value || !props.snapshot.capabilities.skills) return
  lookupError.value = ''
  lookupResult.value = ''
  const target = uri.value.trim()
  if (!URL.canParse(target) || !target.endsWith('/SKILL.md') || /\s/.test(target)) {
    lookupError.value = t('settings.mcp.invalidSkillUri')
    return
  }
  lookupPending.value = true
  try {
    await props.lookupSkill(target)
    const found = items.value.skills.find(skill => skill.uri === target)
    if (!found) throw new Error(t('settings.mcp.skillNotFound'))
    lookupResult.value = found.id
    query.value = ''
    uri.value = ''
  } catch (error) {
    lookupError.value = error instanceof Error ? error.message : t('settings.mcp.skillNotFound')
  } finally {
    lookupPending.value = false
  }
}
</script>

<template>
  <section class="catalog">
    <div v-if="snapshot.skillsError" class="warning" role="alert">
      <UiIcon name="alert" /><span>{{ t('settings.mcp.skillsError') }} · {{ snapshot.skillsError }}</span>
    </div>
    <div class="catalog-head">
      <div class="categories" role="group" :aria-label="t('settings.mcp.capabilities')">
        <UiButton v-for="group in groups" :key="group" variant="ghost" size="sm"
          :aria-pressed="active === group" @click="choice = group">
          {{ t('settings.mcp.' + group) }} <span>{{ items[group].length }}</span>
        </UiButton>
      </div>
      <UiInput v-if="query || items[active].length > 5" variant="search" v-model="query" class="search"
        :placeholder="t('settings.mcp.filterEntries')" :aria-label="t('settings.mcp.filterEntries')">
        <template #trailing>
          <UiButton v-if="query" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="query = ''">
            <UiIcon name="x" />
          </UiButton>
        </template>
      </UiInput>
    </div>
    <template v-if="active === 'skills' && snapshot.capabilities.skills">
      <form class="lookup" @submit.prevent="lookup">
        <UiInput v-model="uri" type="text" placeholder="skill://team/code-review/SKILL.md" spellcheck="false"
          :disabled="lookupPending" :aria-label="t('settings.mcp.skillUri')" :aria-invalid="!!lookupError" @input="lookupError = ''" />
        <UiButton type="submit" size="sm" variant="secondary" :disabled="busy || lookupPending || !uri.trim()">
          <UiIcon v-if="lookupPending" name="refresh" class="motion-safe:animate-spin" />
          {{ t('settings.mcp.lookup') }}
        </UiButton>
      </form>
      <p v-if="lookupError" class="lookup-error" role="alert">{{ lookupError }}</p>
    </template>

    <p v-if="!entries.length" class="empty">{{ emptyMessage }}</p>
    <div v-else class="entries" :key="active + query + lookupResult + search" tabindex="0" :aria-label="t('settings.mcp.' + active)">
      <div v-for="item in entries.slice(0, visibleCount)" :key="'uri' in item ? item.uri : item.name" class="entry">
        <div class="description">
          <div class="entry-heading">
            <strong>{{ item.name }}</strong>
            <template v-if="'id' in item">
              <span v-if="item.dynamic" class="dynamic" :title="t('settings.mcp.dynamicHint')">{{ t('settings.mcp.dynamic') }}</span>
              <span v-else>{{ t('settings.skills.fileCount', item.files.length) }}</span>
              <span v-if="item.id === lookupResult" role="status" class="found">{{ t('settings.mcp.found') }}</span>
            </template>
            <span v-else-if="'mimeType' in item">{{ item.mimeType }}</span>
            <span v-else-if="'arguments' in item">{{ t('settings.mcp.argsCount', { count: item.arguments.length }) }}</span>
          </div>
          <p>{{ item.description || t('settings.mcp.noDescription') }}</p>
          <code v-if="'uri' in item">{{ item.uri }}</code>
          <code v-if="'localName' in item">{{ item.localName }}</code>
          <div v-if="'arguments' in item && item.arguments.length" class="arguments">
            <code v-for="arg in item.arguments" :key="arg.name" :title="arg.description">{{ arg.name }}{{ arg.required ? '*' : '' }}</code>
          </div>
        </div>
        <UiButton v-if="'id' in item" variant="link" size="xs" :aria-label="t('settings.mcp.openSkill') + ' ' + item.name"
          @click="emit('open-skill', item.id)">
          {{ t('settings.mcp.openSkill') }}<UiIcon name="arrow-right" />
        </UiButton>
      </div>
      <UiButton v-if="visibleCount < entries.length" variant="link" size="sm" @click="visibleCount += PAGE_SIZE">
        {{ t('settings.mcp.showMore', { count: entries.length - visibleCount }) }}
      </UiButton>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.catalog { @apply mt-3 pt-3 text-ui-caption text-ui-muted; border-top: 1px solid var(--ui-stroke); }
.warning { @apply mb-3 flex gap-2 rounded-[var(--ui-radius-control)] bg-(--app-warning-soft) p-3; }
.warning svg { @apply mt-0.5 text-(--app-warning); }
.catalog-head, .categories, .lookup, .entry, .entry-heading, .arguments { @apply flex flex-wrap items-center gap-2; }
.catalog-head { @apply justify-between; }
.categories { @apply gap-1; }
.categories button { @apply px-2.5 text-ui-caption; }
.categories button[aria-pressed=true] { @apply bg-(--app-accent-soft) text-ui-accent; }
.categories span { @apply tabular-nums; }
.catalog-head :deep(.search) { @apply min-w-0 flex-1; flex-basis: 152px; max-width: 220px; }
.lookup { @apply mt-3 flex-nowrap; }
.lookup :deep(input) { @apply min-w-0 flex-1; }
.lookup-error { @apply mt-2 text-(--app-danger); }
.empty { @apply px-2 py-5 text-center; }
.entries { @apply mt-2 min-w-0 max-h-80 overflow-y-auto rounded-[var(--ui-radius-xs)] outline-none focus-visible:outline-1 focus-visible:outline-ui-focus; }
.entry { @apply gap-x-3 gap-y-1 px-2 py-3; }
.entry + .entry { border-top: 1px solid var(--ui-stroke); }
.description { @apply flex min-w-0 flex-1 select-text flex-col gap-1; flex-basis: 190px; }
.entry-heading strong { @apply text-ui-body font-semibold text-ui-ink; }
.entry-heading span, .arguments code { @apply rounded-[var(--ui-radius-xs)] bg-ui-field px-1.5 py-0.5; }
.entry-heading .dynamic { @apply bg-(--app-warning-soft) text-(--app-warning); }
.entry-heading .found { @apply bg-(--app-success-soft) text-(--app-success); }
code { @apply text-ui-caption; }
@container settings-content (width < 540px) {
  .categories button { @apply px-2; }
  .lookup :deep(input) { @apply text-ui-caption; }
  .catalog-head :deep(.search) { @apply max-w-full; }
}
</style>

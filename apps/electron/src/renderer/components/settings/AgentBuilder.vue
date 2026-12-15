<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import AgentAvatar from '../ui/icon/AgentAvatar.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiTextarea from '../ui/textarea/Textarea.vue'
import { agentTemplates, generateAgentBlueprint, type AgentBlueprint } from './agent-creation'

const props = defineProps<{ selection: { providerId: string; modelId: string } }>()
const brief = defineModel<string>({ required: true })
const emit = defineEmits<{ edit: [draft?: AgentBlueprint] }>()
const { locale } = useI18n()
const templates = computed(() => agentTemplates(locale.value))
const generating = ref(false)
const error = ref('')
let generation = 0

function stopWaiting () {
  generation++
  generating.value = false
}

onBeforeUnmount(stopWaiting)

async function generate () {
  if (!brief.value.trim() || generating.value) return
  const request = ++generation
  error.value = ''
  generating.value = true
  try {
    const draft = await generateAgentBlueprint(brief.value, locale.value, props.selection)
    if (request === generation) emit('edit', draft)
  } catch (reason) {
    if (request === generation) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (request === generation) generating.value = false
  }
}

function onKeydown (event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.isComposing && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    void generate()
  }
}
</script>

<template>
  <section class="editor-panel agent-builder">
    <div class="builder-content">
      <label class="builder-heading" for="agent-brief">
        <UiIcon name="sparkles" />
        {{ $t('settings.agentWorkspace.builderTitle') }}
      </label>
      <div class="agent-brief" :aria-busy="generating">
        <UiTextarea
          id="agent-brief"
          v-model="brief"
          :readonly="generating"
          :placeholder="$t('settings.agentWorkspace.briefPlaceholder')"
          rows="3"
          @keydown="onKeydown"
        />
        <div class="brief-actions">
          <span v-if="generating" class="brief-model" role="status">
            <UiIcon name="refresh" class="motion-safe:animate-spin" />
            {{ $t('settings.agentWorkspace.generating') }}
          </span>
          <span v-else class="brief-model" :title="selection.modelId">
            {{ selection.modelId || $t('settings.agentWorkspace.defaultModel') }}
          </span>
          <UiButton v-if="generating" variant="secondary" size="sm" @click="stopWaiting">
            {{ $t('settings.agentWorkspace.stopWaiting') }}
          </UiButton>
          <UiButton v-else variant="default" size="sm" class="generate-agent-btn" :disabled="!brief.trim()" @click="generate">
            <UiIcon name="wand" />
            {{ $t(error ? 'common.retry' : 'settings.agentWorkspace.generateDraft') }}
          </UiButton>
        </div>
      </div>
      <p v-if="error" class="builder-error" role="alert">{{ error }}</p>

      <div class="template-heading">
        <h3>{{ $t('settings.agentWorkspace.useTemplate') }}</h3>
        <UiButton variant="ghost" size="sm" class="blank-agent-btn" @click="emit('edit')">
          <UiIcon name="pencil" />
          {{ $t('settings.agentWorkspace.blankAgent') }}
        </UiButton>
      </div>
      <div class="template-grid">
        <UiButton
          v-for="item in templates"
          :key="item.icon"
          variant="ghost"
          size="row"
          class="agent-template"
          @click="emit('edit', item)"
        >
          <AgentAvatar :icon="item.icon" />
          <span class="role-copy">
            <strong>{{ item.name }}</strong>
            <span>{{ item.description }}</span>
          </span>
        </UiButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.agent-builder {
  overflow-y: auto;
  container: builder / inline-size;
}

.builder-content {
  flex: none;
  width: min(100%, 780px);
  margin-inline: auto;
  padding: clamp(16px, 4cqi, 32px);
}

.builder-heading,
.brief-actions,
.template-heading {
  display: flex;
  align-items: center;
  gap: 10px;
}

.builder-heading {
  @apply text-ui-section font-semibold;
  font-size: 16px;
  line-height: 24px;
  margin-bottom: 14px;
}

.builder-heading .ui-icon,
.blank-agent-btn {
  color: var(--ui-accent-ink);
}

.agent-brief {
  padding: 12px;
  border-radius: var(--ui-radius-panel);
  background: color-mix(in srgb, var(--ui-field) 62%, var(--ui-surface));
  outline: 1px solid var(--ui-stroke);
}

.agent-brief:focus-within {
  outline-color: var(--ui-accent-ink);
}

.agent-brief textarea {
  display: block;
  min-height: 68px;
  resize: none;
  padding: 2px 4px;
  line-height: 1.6;
  background: transparent;
  outline: none;
}

.brief-actions,
.template-heading {
  justify-content: space-between;
}

.brief-model {
  @apply text-ui-caption text-ui-muted truncate;
  padding-inline-start: 4px;
}

.builder-error {
  @apply text-ui-caption;
  margin-top: 8px;
  color: var(--app-danger);
  overflow-wrap: anywhere;
}

.template-heading {
  margin: 22px 0 8px;
}

.template-heading h3 {
  @apply text-ui-body font-semibold;
}

.template-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.agent-template {
  min-width: 0;
  align-items: flex-start;
  gap: 10px;
  padding: 14px 12px;
  border-radius: var(--ui-radius-panel);
  background: color-mix(in srgb, var(--ui-field) 45%, var(--ui-surface));
}

.agent-template:hover,
.agent-template:focus-visible {
  background: var(--ui-field);
  outline: 1px solid color-mix(in srgb, var(--ui-accent-ink) 40%, transparent);
}

.role-copy {
  @apply text-ui-caption text-ui-muted;
  display: grid;
  gap: 4px;
  text-wrap: pretty;
}

.role-copy strong {
  @apply text-ui-body text-ui-ink font-semibold;
}

@container builder (min-width: 680px) {
  .template-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .agent-template { flex-direction: column; padding: 16px; }
}

@container builder (max-width: 435px) {
  .template-grid { grid-template-columns: 1fr; }
}
</style>

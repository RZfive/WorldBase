<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import type {
  BotAcceptanceCheck,
  BotAcceptanceCheckKind,
  BotJsonEqualsCheck
} from '../../../../shared/bot-acceptance-types'

const props = withDefaults(defineProps<{
  checks: BotAcceptanceCheck[]
  texts?: Record<string, string>
  disabled?: boolean
}>(), {
  texts: () => ({}),
  disabled: false
})

const emit = defineEmits<{
  (e: 'update:checks', value: BotAcceptanceCheck[]): void
  (e: 'update:texts', value: Record<string, string>): void
}>()

const { t } = useI18n()
const preferences = 'chatUi.bot.preferences.'
const kinds: BotAcceptanceCheckKind[] = ['file_exists', 'file_contains', 'json_equals', 'command', 'http']
const addKind = ref<BotAcceptanceCheckKind>('file_exists')

function kindLabel (kind: BotAcceptanceCheckKind): string {
  return t(preferences + 'acceptanceKind_' + kind)
}

function newId (): string {
  return `check_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function createCheck (kind: BotAcceptanceCheckKind): BotAcceptanceCheck {
  const id = newId()
  switch (kind) {
    case 'file_exists':
      return { id, kind, description: '', path: '' }
    case 'file_contains':
      return { id, kind, description: '', path: '', pattern: '', flags: '' }
    case 'json_equals':
      return { id, kind, description: '', path: '', jsonPath: '', value: null }
    case 'command':
      return { id, kind, description: '', command: '', cwd: '', expectExitCode: 0, stdoutContains: '', timeoutSeconds: 30 }
    case 'http':
      return { id, kind, description: '', url: '', method: 'GET', expectStatus: 200, bodyContains: '', timeoutSeconds: 15 }
  }
}

function addCheck (): void {
  if (props.disabled) return
  const check = createCheck(addKind.value)
  emit('update:checks', [...props.checks, check])
  if (check.kind === 'json_equals') {
    emit('update:texts', { ...props.texts, [check.id]: 'null' })
  }
}

function removeCheck (id: string): void {
  if (props.disabled) return
  emit('update:checks', props.checks.filter(check => check.id !== id))
  if (Object.prototype.hasOwnProperty.call(props.texts, id)) {
    const next = { ...props.texts }
    delete next[id]
    emit('update:texts', next)
  }
}

function updateCheck (id: string, patch: Record<string, unknown>): void {
  if (props.disabled) return
  emit('update:checks', props.checks.map(check => check.id === id ? { ...check, ...patch } as BotAcceptanceCheck : check))
}

function inputValue (event: Event): string {
  return (event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value
}

function optionalNumber (event: Event): number | undefined {
  const raw = inputValue(event).trim()
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function valueTextFor (check: BotJsonEqualsCheck): string {
  return props.texts[check.id] ?? JSON.stringify(check.value ?? null)
}

function isJsonValid (check: BotJsonEqualsCheck): boolean {
  try {
    JSON.parse(valueTextFor(check))
    return true
  } catch {
    return false
  }
}

function updateValueText (check: BotJsonEqualsCheck, text: string): void {
  if (props.disabled) return
  emit('update:texts', { ...props.texts, [check.id]: text })
  try {
    updateCheck(check.id, { value: JSON.parse(text) })
  } catch {
    // Keep the previous valid value; the dialog reports invalid JSON on save.
  }
}
</script>

<template>
  <section class="acceptance-section" :aria-label="t(preferences + 'acceptanceChecks')">
    <div class="checks-head">
      <div class="copy">
        <strong>{{ t(preferences + 'acceptanceChecks') }}</strong>
        <small>{{ t(preferences + 'acceptanceChecksHint') }}</small>
      </div>
      <div class="add-row">
        <UiNativeSelect as-child>
          <select v-model="addKind" :disabled="disabled" class="kind-select" :aria-label="t(preferences + 'acceptanceKind_file_exists')">
            <option v-for="kind in kinds" :key="kind" :value="kind">{{ kindLabel(kind) }}</option>
          </select>
        </UiNativeSelect>
        <UiButton type="button" size="sm" variant="outline" :disabled="disabled" @click="addCheck">
          {{ t(preferences + 'acceptanceAdd') }}
        </UiButton>
      </div>
    </div>

    <small v-if="!checks.length" class="empty">{{ t(preferences + 'acceptanceEmpty') }}</small>

    <article v-for="check in checks" :key="check.id" class="check-card" :data-kind="check.kind">
      <header>
        <strong>{{ kindLabel(check.kind) }}</strong>
        <small class="check-id">{{ check.id }}</small>
        <UiButton type="button" size="icon-xs" variant="ghost" :disabled="disabled"
          :title="t(preferences + 'acceptanceRemove')" :aria-label="t(preferences + 'acceptanceRemove')" @click="removeCheck(check.id)">
          <UiIcon name="trash" />
        </UiButton>
      </header>
      <div class="check-fields">
        <label class="field wide">
          <small>{{ t(preferences + 'acceptanceFieldDescription') }}</small>
          <UiInput as-child><input type="text" :value="check.description || ''" :disabled="disabled"
            @input="updateCheck(check.id, { description: inputValue($event) })"></UiInput>
        </label>

        <template v-if="check.kind === 'file_exists'">
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldPath') }}</small>
            <UiInput as-child><input type="text" :value="check.path" :disabled="disabled"
              @input="updateCheck(check.id, { path: inputValue($event) })"></UiInput>
          </label>
        </template>

        <template v-else-if="check.kind === 'file_contains'">
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldPath') }}</small>
            <UiInput as-child><input type="text" :value="check.path" :disabled="disabled"
              @input="updateCheck(check.id, { path: inputValue($event) })"></UiInput>
          </label>
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldPattern') }}</small>
            <UiInput as-child><input type="text" :value="check.pattern" :disabled="disabled"
              @input="updateCheck(check.id, { pattern: inputValue($event) })"></UiInput>
          </label>
          <label class="field">
            <small>{{ t(preferences + 'acceptanceFieldFlags') }}</small>
            <UiInput as-child><input type="text" :value="check.flags || ''" :disabled="disabled"
              @input="updateCheck(check.id, { flags: inputValue($event) })"></UiInput>
          </label>
        </template>

        <template v-else-if="check.kind === 'json_equals'">
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldPath') }}</small>
            <UiInput as-child><input type="text" :value="check.path" :disabled="disabled"
              @input="updateCheck(check.id, { path: inputValue($event) })"></UiInput>
          </label>
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldJsonPath') }}</small>
            <UiInput as-child><input type="text" :value="check.jsonPath || ''" :disabled="disabled"
              @input="updateCheck(check.id, { jsonPath: inputValue($event) })"></UiInput>
          </label>
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldValue') }}</small>
            <UiTextarea rows="2" :model-value="valueTextFor(check)" :disabled="disabled" :class="{ 'invalid-input': !isJsonValid(check) }"
              @update:model-value="updateValueText(check, String($event))" />
            <small v-if="!isJsonValid(check)" class="invalid" role="alert">{{ t(preferences + 'acceptanceInvalidJson', { name: check.description || check.id }) }}</small>
          </label>
        </template>

        <template v-else-if="check.kind === 'command'">
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldCommand') }}</small>
            <UiInput as-child><input type="text" :value="check.command" :disabled="disabled"
              @input="updateCheck(check.id, { command: inputValue($event) })"></UiInput>
          </label>
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldCwd') }}</small>
            <UiInput as-child><input type="text" :value="check.cwd || ''" :disabled="disabled"
              @input="updateCheck(check.id, { cwd: inputValue($event) })"></UiInput>
          </label>
          <label class="field">
            <small>{{ t(preferences + 'acceptanceFieldExitCode') }}</small>
            <UiInput as-child><input type="number" :value="check.expectExitCode ?? ''" :disabled="disabled"
              @input="updateCheck(check.id, { expectExitCode: optionalNumber($event) })"></UiInput>
          </label>
          <label class="field">
            <small>{{ t(preferences + 'acceptanceFieldTimeout') }}</small>
            <UiInput as-child><input type="number" min="1" max="120" :value="check.timeoutSeconds ?? ''" :disabled="disabled"
              @input="updateCheck(check.id, { timeoutSeconds: optionalNumber($event) })"></UiInput>
          </label>
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldStdout') }}</small>
            <UiInput as-child><input type="text" :value="check.stdoutContains || ''" :disabled="disabled"
              @input="updateCheck(check.id, { stdoutContains: inputValue($event) })"></UiInput>
          </label>
        </template>

        <template v-else-if="check.kind === 'http'">
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldUrl') }}</small>
            <UiInput as-child><input type="url" :value="check.url" :disabled="disabled"
              @input="updateCheck(check.id, { url: inputValue($event) })"></UiInput>
          </label>
          <label class="field">
            <small>{{ t(preferences + 'acceptanceFieldMethod') }}</small>
            <UiNativeSelect as-child>
              <select :value="check.method || 'GET'" :disabled="disabled"
                @change="updateCheck(check.id, { method: inputValue($event) })">
                <option value="GET">GET</option>
                <option value="HEAD">HEAD</option>
              </select>
            </UiNativeSelect>
          </label>
          <label class="field">
            <small>{{ t(preferences + 'acceptanceFieldStatus') }}</small>
            <UiInput as-child><input type="number" min="100" max="599" :value="check.expectStatus ?? ''" :disabled="disabled"
              @input="updateCheck(check.id, { expectStatus: optionalNumber($event) })"></UiInput>
          </label>
          <label class="field">
            <small>{{ t(preferences + 'acceptanceFieldTimeout') }}</small>
            <UiInput as-child><input type="number" min="1" max="60" :value="check.timeoutSeconds ?? ''" :disabled="disabled"
              @input="updateCheck(check.id, { timeoutSeconds: optionalNumber($event) })"></UiInput>
          </label>
          <label class="field wide">
            <small>{{ t(preferences + 'acceptanceFieldBody') }}</small>
            <UiInput as-child><input type="text" :value="check.bodyContains || ''" :disabled="disabled"
              @input="updateCheck(check.id, { bodyContains: inputValue($event) })"></UiInput>
          </label>
        </template>
      </div>
    </article>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.acceptance-section { display: grid; gap: 10px; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--app-border); }
.checks-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.copy { display: grid; gap: 3px; min-width: 0; flex: 1 1 220px; }
.copy strong { font-weight: 600; }
small { @apply text-ui-caption text-muted-foreground; line-height: 1.5; overflow-wrap: anywhere; }
.add-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.kind-select { height: 28px; padding-block: 0; @apply text-ui-caption; }
.empty { padding: 4px 0; }
.check-card {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--ui-radius-control);
  background: var(--ui-content-surface);
}
.check-card header { display: flex; align-items: center; gap: 8px; }
.check-card header strong { flex: 1; min-width: 0; font-weight: 600; }
.check-id { flex: none; max-width: 45%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.check-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 10px; }
.field { display: grid; gap: 4px; min-width: 0; }
.field.wide { grid-column: 1 / -1; }
.invalid { color: var(--app-danger); }
.invalid-input { border-color: var(--app-danger); }
@media (max-width: 680px) {
  .check-fields { grid-template-columns: minmax(0, 1fr); }
}
</style>

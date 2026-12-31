<script setup lang="ts">
import { ChevronUp, ShieldEllipsis, ShieldQuestionMark } from '@lucide/vue'
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { parseReviewReason } from '../../../../shared/agent-workspace-types.js'
import { BOT_DECISION_TIMEOUT_MS, isBotWorkspaceId } from '../../../../shared/bot-workspace.js'
import UiButton from '../../ui/button/Button.vue'
import type { AuthRequestPayload } from '../panel/types'
import { requiresAuthDecision } from '../panel/authorization-state'
import { approvalScopeHint, translateAuthDetail, translateAuthTitle } from '../auth-i18n'

const props = withDefaults(defineProps<{
  request: AuthRequestPayload
  pendingCount: number
  expanded?: boolean
}>(), { expanded: undefined })

const emit = defineEmits<{
  (e: 'respond', requestId: string, approved: boolean): void
  (e: 'toggle'): void
}>()

const { t } = useI18n()
const detailId = useId()
const reviewing = computed(() => !requiresAuthDecision(props.request))
const localExpanded = ref(!reviewing.value)
const collapsed = computed(() => !(props.expanded ?? localExpanded.value))
const scopeHint = computed(() => approvalScopeHint(props.request, t))
const botExpiryHint = computed(() => !reviewing.value && isBotWorkspaceId(props.request.conversationId)
  ? t('chatUi.botApprovalExpiry', { minutes: BOT_DECISION_TIMEOUT_MS / 60_000 })
  : '')
const translatedTitle = computed(() => translateAuthTitle(props.request.title, t))
// A line in a command can look like a translatable permission label.
const translatedDetail = computed(() => props.request.windowsElevation || props.request.purpose === 'team_package'
  ? props.request.detail
  : translateAuthDetail(props.request.detail, t))
const statusLabel = computed(() => t(reviewing.value ? 'chatUi.authReviewing'
  : props.request.reviewStatus === 'manual' ? 'chatUi.authReviewManual' : 'chatUi.waitingAuth'))
const reviewHint = computed(() => {
  if (reviewing.value) return t('chatUi.authReviewHint')
  if (props.request.windowsElevation || props.request.reviewStatus !== 'manual') return ''
  const reason = parseReviewReason(props.request.reviewReason)
  return reason ? t(`chatUi.authReviewReason.${reason}`) : ''
})
const stripLabel = computed(() => [
  statusLabel.value,
  !reviewing.value && translatedTitle.value,
  props.pendingCount > 1 && t('chatUi.pendingQueue', { count: props.pendingCount })
].filter(Boolean).join(' · '))

watch([() => props.request.requestId, reviewing], () => { localExpanded.value = !reviewing.value })

function approve () {
  emit('respond', props.request.requestId, true)
}

function deny () {
  emit('respond', props.request.requestId, false)
}

function toggleCollapsed (): void {
  if (props.expanded === undefined) localExpanded.value = collapsed.value
  emit('toggle')
}
</script>

<template>
  <section class="auth-shell" :class="{ reviewing, 'team-request': !reviewing && props.request.purpose === 'team_package' }"
    :aria-live="reviewing ? 'off' : undefined" :aria-label="reviewing ? statusLabel : $t('chatUi.pendingToolAuth')">
    <UiButton
      variant="ghost"
      size="row"
      class="task-strip auth-strip"
      type="button"
      :aria-label="stripLabel"
      :title="stripLabel"
      :aria-expanded="!collapsed"
      :aria-controls="collapsed ? undefined : detailId"
      @click="toggleCollapsed"
    >
      <ShieldEllipsis v-if="reviewing" class="strip-icon size-4" aria-hidden="true" />
      <ShieldQuestionMark v-else class="strip-icon size-4" aria-hidden="true" />
      <span class="strip-title auth-strip-title">
        {{ statusLabel }}<span v-if="collapsed && !reviewing && translatedTitle" class="auth-operation"> · {{ translatedTitle }}</span>
      </span>
      <span v-if="props.pendingCount > 1" class="strip-count auth-strip-count">{{ props.pendingCount }}</span>
      <ChevronUp class="strip-chevron size-4" aria-hidden="true" />
    </UiButton>

    <Transition name="task-expand" @before-leave="element => element.setAttribute('inert', '')">
      <div v-if="!collapsed" :id="detailId" class="task-detail auth-detail">
        <div :key="'details-' + props.request.requestId" class="auth-detail-body" tabindex="0">
          <div class="auth-detail-title">{{ translatedTitle }}</div>
          <p v-if="props.request.windowsElevation" class="mt-2 text-ui-caption text-muted-foreground">
            {{ $t('mainDialog.permissionWindowsElevationHint') }}
          </p>
          <p v-else-if="scopeHint" class="mt-2 text-ui-caption text-muted-foreground">{{ scopeHint }}</p>
          <p v-if="botExpiryHint" class="mt-2 text-ui-caption text-muted-foreground">{{ botExpiryHint }}</p>
          <pre v-if="translatedDetail">{{ translatedDetail }}</pre>
        </div>
        <!-- A review can resolve between pointerdown and click. Replace the
             buttons so that gesture cannot approve the next request. -->
        <div :key="props.request.requestId" class="auth-actions">
          <span v-if="reviewHint" class="auth-review-hint">{{ reviewHint }}</span>
          <UiButton variant="destructive" size="sm" class="auth-btn deny" type="button" @click="deny">
            {{ $t(props.request.purpose === 'team_package' ? 'team.denyPackage' : 'chatUi.deny') }}
          </UiButton>
          <UiButton variant="default" size="sm" class="auth-btn allow" type="button" @click="approve">
            {{ $t(props.request.purpose === 'team_package' ? 'team.allowPackage' : props.request.windowsElevation ? 'mainDialog.permissionWindowsElevationAllow' : 'chatUi.allowExecution') }}
          </UiButton>
        </div>
      </div>
    </Transition>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.auth-shell { display: contents; }
.auth-strip .strip-icon { color: var(--app-warning); }
.reviewing .strip-icon { color: var(--ui-accent-ink); }
.team-request .auth-detail { background: color-mix(in srgb,var(--app-warning) 7%,var(--ui-surface)); }
.team-request .auth-detail-title { color: color-mix(in srgb,var(--app-warning) 74%,var(--ui-ink)); font-size: 13px; }
.team-request .auth-detail-body { padding-top: 11px; }
.team-request .auth-detail-body pre { margin-top: 5px; font: 12px/1.55 var(--font-ui); }
.team-request .auth-actions { padding-top: 6px; padding-bottom: 10px; }
.team-request .auth-actions .deny { background: var(--ui-surface); box-shadow: inset 0 0 0 1px var(--ui-stroke); color: var(--ui-ink); }
.team-request .auth-actions .deny:hover { color: var(--app-danger); }

.auth-detail-body {
  max-height: min(240px, 36vh);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
  padding: 14px 16px 4px;
  overflow-wrap: anywhere;
}

.auth-detail-title {
  @apply text-ui-body font-semibold text-foreground;
}

.auth-detail-body pre {
  @apply text-ui-caption text-foreground;
  margin: 8px 0 0;
  font-family: var(--font-mono);
  white-space: pre-wrap;
  tab-size: 4;
}

.auth-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px 12px;
}

.auth-review-hint {
  flex: 1 1 165px;
  @apply text-ui-caption text-muted-foreground;
}

@container task (max-width: 380px) {
  .auth-operation { display: none; }
  .auth-detail-body, .auth-actions { padding-inline: 12px; }
  .auth-review-hint { flex-basis: 100%; }
}
</style>

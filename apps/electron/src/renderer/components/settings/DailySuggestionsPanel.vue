<script setup lang="ts">
import { languageModels } from "../../../shared/generation-models.js";
import { suggestionTypeIcons } from "../suggestion-icons";
import UiSwitch from "../ui/switch/Switch.vue";
import UiCheckbox from "../ui/checkbox/Checkbox.vue";
import UiIcon from "../ui/icon/UiIcon.vue";
import ButtonGroup from "../ui/button-group/ButtonGroup.vue";
import UiButton from "../ui/button/Button.vue";
import UiInput from "../ui/input/Input.vue";
import UiNativeSelect from "../ui/native-select/NativeSelect.vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import {
  DEFAULT_DAILY_SUGGESTION_PREFERENCES,
  KNOWLEDGE_INTEREST_MAX_LENGTH,
  KNOWLEDGE_MAX_INTERESTS,
  KNOWLEDGE_PROFESSION_MAX_LENGTH,
  KNOWLEDGE_SOURCES,
  LLM_KNOWLEDGE_SOURCES,
  SUGGESTION_TYPES,
  normalizeDailySuggestionPreferences,
  type DailySuggestionCountPerType,
  type DailySuggestionPreferences,
  type DailySuggestionSnapshot,
  type KnowledgeCountPerSource,
  type KnowledgeSource,
  type SuggestionType,
  type WorkSuggestion,
} from "../../../shared/daily-suggestion-types.js";
import {
  dailySuggestionSnapshot,
  ensureDailySuggestionSubscription,
  knowledgeShuffling,
  loadDailySuggestions,
  refreshKnowledgeSuggestionCard,
} from "../chat/panel/suggestion-state";

interface ProviderChoice {
  id: string;
  name: string;
  models: string[];
}

const emit = defineEmits<{ providers: [] }>();
const { t, te, locale } = useI18n();

const FEEDBACK_DISPLAY_DURATION_MS = 2200;
const COUNT_OPTIONS: DailySuggestionCountPerType[] = [2, 3, 5];

const preferences = ref<DailySuggestionPreferences>(
  normalizeDailySuggestionPreferences(DEFAULT_DAILY_SUGGESTION_PREFERENCES),
);
const providers = ref<ProviderChoice[]>([]);
const saving = ref(false);
const generating = ref(false);
const feedback = ref("");
const loaded = ref(false);
const loadFailed = ref(false);
const modelOpen = ref(false);
const contextOpen = ref(false);
const poolOpen = ref(false);
const saveStatus = ref("");
let feedbackTimer: number | undefined;
let savedPreferences = preferences.value;
let pendingSave: DailySuggestionPreferences | undefined;
const sourceIcons: Record<KnowledgeSource, string> = {
  random: "sparkles", "cross-discipline": "globe", "work-domain": "layers", interest: "target",
};
const contextOptions = [
  { key: "projects", label: "contextProjects" },
  { key: "conversationTitles", label: "contextTitles" },
  { key: "conversationSummaries", label: "contextSummaries" },
] as const;
const interestInput = ref("");
const professionInput = ref("");

const snapshot = computed<DailySuggestionSnapshot | null>(
  () => dailySuggestionSnapshot.value,
);
const lastGeneration = computed(() => snapshot.value?.lastGeneration ?? null);
const enabled = computed(() => preferences.value.enabled);
const knowledge = computed(() => preferences.value.knowledge);
const knowledgeEnabled = computed(() => knowledge.value.enabled);
const hasProviders = computed(() => providers.value.length > 0);
const modelKnowledge = computed(() =>
  knowledgeEnabled.value && knowledge.value.sources.some(source => LLM_KNOWLEDGE_SOURCES.includes(source)),
);
const hasGeneration = computed(() => enabled.value || modelKnowledge.value);
const contextSummary = computed(() => contextOptions
  .filter(({ key }) => preferences.value.context[key] &&
    (key !== "conversationSummaries" || preferences.value.context.conversationTitles))
  .map(({ label }) => t("settings.dailySuggestions." + label)).join(" · ") ||
    t("settings.dailySuggestions.noContext"));
const needsInterests = computed(
  () =>
    knowledge.value.sources.includes("interest") &&
    knowledge.value.interests.length === 0,
);
const knowledgeCards = computed(() => snapshot.value?.knowledge ?? []);
const previewSummary = computed(() => {
  const cards = knowledgeCards.value;
  const count = t("settings.dailySuggestions.knowledge.todayMeta", { count: cards.length });
  return !poolOpen.value && cards.length === 1 ? knowledgeCardText(cards[0], "title") : count;
});
const knowledgeSourceOptions = computed(() =>
  KNOWLEDGE_SOURCES.map((source) => ({
    id: source,
    label: t(`chatUi.suggestions.knowledgeSources.${source}.label`),
    description: t(`chatUi.suggestions.knowledgeSources.${source}.description`),
    needsModel: (LLM_KNOWLEDGE_SOURCES as readonly string[]).includes(source),
  })),
);
const selectedProvider = computed(
  () =>
    providers.value.find(
      (provider) => provider.id === preferences.value.providerId,
    ) || null,
);
const modelChoices = computed(() => selectedProvider.value?.models ?? []);
const modelUnavailable = computed(() =>
  !!preferences.value.providerId && (!selectedProvider.value ||
    (!!preferences.value.modelId && !modelChoices.value.includes(preferences.value.modelId))),
);
const modelSummary = computed(() => [
  selectedProvider.value?.name || preferences.value.providerId, preferences.value.modelId,
].filter(Boolean).join(" · ") || t("settings.dailySuggestions.followDefault"));
const typeOptions = computed(() =>
  SUGGESTION_TYPES.map((type) => ({
    id: type,
    label: t(`chatUi.suggestions.types.${type}.label`),
    description: t(`chatUi.suggestions.types.${type}.description`),
    uses: t(`chatUi.suggestions.types.${type}.uses`),
  })),
);
function setTrigger(kind: "time" | "first-open"): void {
  const current = preferences.value.trigger;
  if (kind === current.kind) return;
  const timeOfDay = current.timeOfDay ?? "09:00";
  preferences.value = { ...preferences.value, trigger: { kind, timeOfDay } };
  void persist();
}

function setTime(event: Event): void {
  const input = event.target as HTMLInputElement;
  const trigger = preferences.value.trigger;
  if (trigger.kind !== "time") return;
  if (!input.value || !input.validity.valid) {
    input.value = trigger.timeOfDay;
    return;
  }
  preferences.value = { ...preferences.value, trigger: { kind: "time", timeOfDay: input.value } };
  void persist();
}

const generateDisabled = computed(() =>
  !hasGeneration.value || !hasProviders.value ||
  (!enabled.value && needsInterests.value && !knowledge.value.sources.some(
    source => source === "cross-discipline" || source === "work-domain")) ||
  saving.value || generating.value || snapshot.value?.generating === true,
);

const replenishing = ref(false);
const knowledgePool = computed(() => snapshot.value?.knowledgePool ?? null);
const randomSelected = computed(
  () => knowledgeEnabled.value && knowledge.value.sources.includes("random"),
);
const replenishDisabled = computed(
  () =>
    !knowledgeEnabled.value ||
    !hasProviders.value ||
    saving.value ||
    replenishing.value ||
    knowledgePool.value?.replenishing === true,
);
const knowledgePoolLabel = computed(() => {
  const pool = knowledgePool.value;
  if (!pool) return "";
  return t("settings.dailySuggestions.knowledge.poolSize", {
    builtin: pool.builtin,
    generated: pool.generated,
    unseen: pool.unseen,
  });
});
const knowledgeCardsLabel = computed(() => {
  const pool = knowledgePool.value;
  if (!pool) return "";
  return t("settings.dailySuggestions.knowledge.cardPoolSize", {
    cards: pool.cards,
    unseen: pool.cardsUnseen,
  });
});
const knowledgePoolStatus = computed(() => {
  const pool = knowledgePool.value;
  if (!pool) return "";
  if (pool.lastReplenishError) {
    const reason =
      pool.lastReplenishError === "PROVIDER_MISSING"
        ? t("settings.dailySuggestions.errorProviderMissing")
        : pool.lastReplenishError === "MODEL_OUTPUT_NOT_JSON" ||
            pool.lastReplenishError === "MODEL_OUTPUT_EMPTY"
          ? t("settings.dailySuggestions.errorNotJson")
          : pool.lastReplenishError;
    return t("settings.dailySuggestions.knowledge.poolFailed", { reason });
  }
  if (!pool.lastReplenishAt) {
    return hasProviders.value
      ? t("settings.dailySuggestions.knowledge.poolNeverReplenished")
      : t("settings.dailySuggestions.knowledge.poolNoProvider");
  }
  const when = new Intl.DateTimeFormat(locale.value, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(pool.lastReplenishAt));
  return t("settings.dailySuggestions.knowledge.poolReplenishedAt", {
    time: when,
  });
});

const lastGenerationLabel = computed(() => {
  const state = lastGeneration.value;
  if (!state) return t("settings.dailySuggestions.neverGenerated");
  const when = new Intl.DateTimeFormat(locale.value, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(state.at));
  if (state.status === "failed") {
    const reason =
      state.error === "PROVIDER_MISSING"
        ? t("settings.dailySuggestions.errorProviderMissing")
        : state.error === "MODEL_OUTPUT_NOT_JSON"
          ? t("settings.dailySuggestions.errorNotJson")
          : state.error || t("settings.dailySuggestions.errorUnknown");
    return t("settings.dailySuggestions.lastFailed", { time: when, reason });
  }
  if (state.status === "partial")
    return t("settings.dailySuggestions.lastPartial", { time: when });
  return t("settings.dailySuggestions.lastOk", { time: when });
});

function setFeedback(message: string): void {
  feedback.value = message;
  window.clearTimeout(feedbackTimer);
  feedbackTimer = window.setTimeout(() => {
    if (feedback.value === message) feedback.value = "";
  }, FEEDBACK_DISPLAY_DURATION_MS);
}

async function loadProviders(): Promise<void> {
  try {
    const config = await window.electronAPI?.getProviders?.();
    const enabledIds = new Set(config?.enabledProviderIds ?? []);
    const candidates = (config?.providers ?? [])
      .map(provider => ({ id: provider.id, name: provider.name, models: languageModels(provider) }))
      .filter(provider => provider.models.length > 0);
    const active = candidates.filter(provider => enabledIds.has(provider.id));
    providers.value = active.length ? active : candidates;
  } catch {
    providers.value = [];
  }
}

async function loadPreferences(): Promise<void> {
  loadFailed.value = false;
  try {
    const next = await window.electronAPI?.getDailySuggestionPreferences?.();
    if (!next) {
      loadFailed.value = true;
      return;
    }
    savedPreferences = normalizeDailySuggestionPreferences(next);
    preferences.value = savedPreferences;
    professionInput.value = savedPreferences.knowledge.profession;
    loaded.value = true;
  } catch {
    // Do not let an edit of the defaults overwrite unread preferences.
    loadFailed.value = true;
  }
}

async function persist(): Promise<void> {
  const api = window.electronAPI;
  if (!loaded.value || !api) return;
  // A blur and the following click can both edit preferences before IPC returns.
  // Serialize writes and only replace the draft once the latest edit is saved.
  pendingSave = normalizeDailySuggestionPreferences(preferences.value);
  if (saving.value) return;
  saving.value = true;
  saveStatus.value = "";
  try {
    while (pendingSave) {
      const next = pendingSave;
      pendingSave = undefined;
      try {
        savedPreferences = normalizeDailySuggestionPreferences(
          await api.saveDailySuggestionPreferences(next),
        );
        if (!pendingSave) {
          preferences.value = savedPreferences;
          saveStatus.value = t("common.saved");
        }
      } catch (error) {
        if (pendingSave) continue;
        preferences.value = savedPreferences;
        professionInput.value = savedPreferences.knowledge.profession;
        setFeedback(t("common.saveFailed", { message: (error as Error).message }));
      }
    }
  } finally {
    saving.value = false;
  }
}

function toggleEnabled(): void {
  preferences.value = {
    ...preferences.value,
    enabled: !preferences.value.enabled,
  };
  void persist();
}

function toggleType(type: SuggestionType): void {
  const current = new Set(preferences.value.types);
  if (current.has(type)) {
    // Keep at least one type selected so generation always has a target.
    if (current.size === 1) {
      setFeedback(t("settings.dailySuggestions.atLeastOneType"));
      return;
    }
    current.delete(type);
  } else {
    current.add(type);
  }
  preferences.value = {
    ...preferences.value,
    types: SUGGESTION_TYPES.filter((item) => current.has(item)),
  };
  void persist();
}

function setCount(count: DailySuggestionCountPerType): void {
  if (preferences.value.countPerType === count) return;
  preferences.value = { ...preferences.value, countPerType: count };
  void persist();
}

function onProviderChange(event: Event): void {
  const providerId = (event.target as HTMLSelectElement).value || null;
  if (providerId === preferences.value.providerId) return;
  preferences.value = { ...preferences.value, providerId, modelId: null };
  void persist();
}

function onModelChange(event: Event): void {
  const modelId = (event.target as HTMLSelectElement).value || null;
  preferences.value = { ...preferences.value, modelId };
  void persist();
}

function toggleContext(key: keyof DailySuggestionPreferences["context"]): void {
  preferences.value = {
    ...preferences.value,
    context: {
      ...preferences.value.context,
      [key]: !preferences.value.context[key],
    },
  };
  void persist();
}

// ── Knowledge exploration ────────────────────────────────────────────────
function patchKnowledge(
  patch: Partial<DailySuggestionPreferences["knowledge"]>,
): void {
  preferences.value = {
    ...preferences.value,
    knowledge: { ...preferences.value.knowledge, ...patch },
  };
  void persist();
}

function toggleKnowledgeEnabled(): void {
  patchKnowledge({ enabled: !knowledge.value.enabled });
}

function toggleKnowledgeSource(source: KnowledgeSource): void {
  const current = new Set(knowledge.value.sources);
  if (current.has(source)) {
    if (current.size === 1) {
      setFeedback(t("settings.dailySuggestions.knowledge.atLeastOneSource"));
      return;
    }
    current.delete(source);
  } else {
    current.add(source);
  }
  patchKnowledge({
    sources: KNOWLEDGE_SOURCES.filter((item) => current.has(item)),
  });
}

function commitOnEnter(event: KeyboardEvent, commit: () => void): void {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  commit();
}

function addInterest(): void {
  const value = interestInput.value.trim().replace(/\s+/g, " ");
  if (!value) return;
  if (knowledge.value.interests.length >= KNOWLEDGE_MAX_INTERESTS) {
    setFeedback(
      t("settings.dailySuggestions.knowledge.interestsFull", {
        max: KNOWLEDGE_MAX_INTERESTS,
      }),
    );
    return;
  }
  const next = value.slice(0, KNOWLEDGE_INTEREST_MAX_LENGTH);
  if (
    knowledge.value.interests.some(
      (item) => item.toLowerCase() === next.toLowerCase(),
    )
  ) {
    interestInput.value = "";
    return;
  }
  interestInput.value = "";
  patchKnowledge({ interests: [...knowledge.value.interests, next] });
}

function removeInterest(interest: string): void {
  patchKnowledge({
    interests: knowledge.value.interests.filter((item) => item !== interest),
  });
}

function commitProfession(): void {
  const next = professionInput.value
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, KNOWLEDGE_PROFESSION_MAX_LENGTH);
  professionInput.value = next;
  if (next === knowledge.value.profession) return;
  patchKnowledge({ profession: next });
}

function setKnowledgeCount(count: KnowledgeCountPerSource): void {
  if (knowledge.value.countPerSource === count) return;
  patchKnowledge({ countPerSource: count });
}

/** Built-in seeds carry i18n keys; generated copy carries literal model text. */
function knowledgeCardText(
  item: WorkSuggestion,
  field: "title" | "description",
): string {
  const raw = item[field];
  if (!raw) return "";
  return item.source === "static" && te(raw) ? t(raw) : raw;
}

function knowledgeCardSourceLabel(item: WorkSuggestion): string {
  const source = item.knowledge?.source;
  if (!source) return "";
  return t(`chatUi.suggestions.knowledgeSources.${source}.label`);
}

/** Swap one knowledge card for the next pool entry; unlimited. */
async function refreshCard(item: WorkSuggestion): Promise<void> {
  const result = await refreshKnowledgeSuggestionCard(item.id);
  if (result === "swapped") {
    setFeedback(t("settings.dailySuggestions.knowledge.cardRefreshed"));
  } else if (result === "unchanged") {
    setFeedback(t("settings.dailySuggestions.knowledge.cardUnchanged"));
  } else {
    setFeedback(t("settings.dailySuggestions.knowledge.cardRefreshFailed"));
  }
}

async function replenishPool(): Promise<void> {
  if (replenishDisabled.value || !window.electronAPI?.replenishKnowledgePool)
    return;
  replenishing.value = true;
  try {
    const before = (knowledgePool.value?.generated ?? 0) + (knowledgePool.value?.cards ?? 0);
    dailySuggestionSnapshot.value =
      await window.electronAPI.replenishKnowledgePool();
    const pool = dailySuggestionSnapshot.value.knowledgePool;
    if (pool.lastReplenishError) {
      setFeedback(knowledgePoolStatus.value);
      return;
    }
    const after = pool.generated + pool.cards;
    setFeedback(
      t("settings.dailySuggestions.knowledge.poolReplenishDone", {
        count: Math.max(0, after - before),
      }),
    );
  } catch (error) {
    const message = (error as Error).message || "";
    setFeedback(
      message.includes("PROVIDER_MISSING")
        ? t("settings.dailySuggestions.errorProviderMissing")
        : t("settings.dailySuggestions.generateFailedWith", { message }),
    );
  } finally {
    replenishing.value = false;
  }
}

/** One-line per-type / per-source breakdown of what a run just produced. */
function generationReport(snapshotAfter: DailySuggestionSnapshot): string {
  const parts: string[] = [];
  for (const type of SUGGESTION_TYPES) {
    const count = snapshotAfter.daily.filter(
      (item) => item.type === type,
    ).length;
    if (count > 0)
      parts.push(`${t(`chatUi.suggestions.types.${type}.label`)} ×${count}`);
  }
  for (const source of KNOWLEDGE_SOURCES) {
    const count = snapshotAfter.knowledge.filter(
      (item) => item.knowledge?.source === source,
    ).length;
    if (count > 0)
      parts.push(
        `${t(`chatUi.suggestions.knowledgeSources.${source}.label`)} ×${count}`,
      );
  }
  return parts.join(" · ");
}

async function generateNow(): Promise<void> {
  if (
    generateDisabled.value ||
    !window.electronAPI?.generateDailySuggestionsNow
  )
    return;
  generating.value = true;
  try {
    dailySuggestionSnapshot.value =
      await window.electronAPI.generateDailySuggestionsNow();
    const snapshotAfter = dailySuggestionSnapshot.value;
    const state = snapshotAfter.lastGeneration;
    if (state?.status === "failed") {
      setFeedback(t("settings.dailySuggestions.generateFailed"));
      return;
    }
    const detail = generationReport(snapshotAfter);
    setFeedback(
      detail
        ? t("settings.dailySuggestions.generateDoneDetail", { detail })
        : t("settings.dailySuggestions.generateDone", {
            count: snapshotAfter.daily.length + snapshotAfter.knowledge.length,
          }),
    );
  } catch (error) {
    setFeedback(
      t("settings.dailySuggestions.generateFailedWith", {
        message: (error as Error).message,
      }),
    );
  } finally {
    generating.value = false;
  }
}

onBeforeUnmount(() => window.clearTimeout(feedbackTimer));

onMounted(() => {
  // Shared with the chat empty state; the subscription lives for the app session.
  ensureDailySuggestionSubscription();
  void Promise.all([
    loadPreferences(),
    loadProviders(),
    loadDailySuggestions(),
  ]);
});
</script>

<template>
  <div class="ds-root">
    <header class="ds-header ui-window-drag">
      <div class="ds-heading">
        <h2>{{ t("settings.dailySuggestions.title") }}</h2>
        <span class="ds-saved" role="status">{{ saving ? t("common.saving") : saveStatus }}</span>
      </div>
      <UiButton v-if="loaded && hasGeneration && hasProviders" variant="default" size="sm" type="button"
        class="ds-generate" :disabled="generateDisabled" @click="generateNow">
        <UiIcon :name="generating || snapshot?.generating ? 'refresh' : 'sparkles'" />
        {{ t(generating || snapshot?.generating ? "settings.dailySuggestions.generating" : "settings.dailySuggestions.generateNow") }}
      </UiButton>
    </header>
    <p v-if="loadFailed" role="alert" class="ds-row">
      {{ t("settings.dailySuggestions.loadFailed") }}
      <UiButton variant="secondary" size="sm" @click="loadPreferences">{{ t("common.retry") }}</UiButton>
    </p>
    <p v-else-if="!loaded" role="status">{{ t("common.loading") }}</p>
    <div v-else class="ds-scroll">
      <div class="ds-intro">
        <p>{{ t("settings.dailySuggestions.description") }}</p>
        <p v-if="hasGeneration && lastGeneration && hasProviders" class="ds-status"
          :class="{ failed: lastGeneration.status === 'failed' }" role="status">
          <UiIcon :name="lastGeneration.status === 'ok' ? 'check' : 'alert'" />{{ lastGenerationLabel }}
        </p>
      </div>
      <div v-if="!hasProviders && (enabled || knowledgeEnabled)" class="ds-row ds-notice">
        <span>{{ t("settings.dailySuggestions.knowledge.needsProvider") }}</span>
        <UiButton variant="secondary" size="sm" type="button" @click="emit('providers')">
          {{ t("settings.dailySuggestions.configureProvider") }}<UiIcon name="arrow-right" />
        </UiButton>
      </div>

      <section class="ds-card ds-daily">
        <div class="ds-main">
          <span class="ds-mark"><UiIcon name="sparkles" /></span>
          <div>
            <h3>{{ t("settings.dailySuggestions.enableTitle") }}</h3>
            <p>{{ t("settings.dailySuggestions.enableHint") }}</p>
          </div>
          <UiSwitch :model-value="enabled" :aria-label="t('settings.dailySuggestions.enableTitle')"
            @update:model-value="toggleEnabled" />
        </div>
        <Transition name="ds-reveal">
          <div v-if="enabled" class="ds-expand">
            <div class="ds-options">
              <div class="ds-row">
                <h4>{{ t("settings.dailySuggestions.typesTitle") }}
                  <small>{{ t("settings.dailySuggestions.typesSelected", { count: preferences.types.length }) }}</small>
                </h4>
                <div class="ds-count" :title="t('settings.dailySuggestions.countHint')">
                  {{ t("settings.dailySuggestions.countTitle") }}
                  <ButtonGroup variant="segmented" size="sm" :aria-label="t('settings.dailySuggestions.countTitle')">
                    <UiButton v-for="count in COUNT_OPTIONS" :key="count" variant="ghost" size="xs" type="button"
                      :aria-pressed="preferences.countPerType === count" @click="setCount(count)">{{ count }}</UiButton>
                  </ButtonGroup>
                </div>
              </div>
              <div class="ds-choice-grid" role="group" :aria-label="t('settings.dailySuggestions.typesTitle')">
                <UiButton v-for="option in typeOptions" :key="option.id" variant="ghost" size="row" type="button"
                  class="ds-choice ds-type" :data-type="option.id" :aria-pressed="preferences.types.includes(option.id)"
                  :title="option.description + ' · ' + t('settings.dailySuggestions.typeUses', { data: option.uses })"
                  @click="toggleType(option.id)">
                  <UiIcon :name="suggestionTypeIcons[option.id]" />{{ option.label }}
                  <UiIcon class="ds-check" name="check" />
                </UiButton>
              </div>
            </div>
          </div>
        </Transition>
      </section>

      <section class="ds-card ds-knowledge">
        <div class="ds-main">
          <span class="ds-mark"><UiIcon name="book" /></span>
          <div>
            <h3>{{ t("settings.dailySuggestions.knowledge.title") }}</h3>
            <p>{{ t("settings.dailySuggestions.knowledge.hint") }}</p>
          </div>
          <UiSwitch :model-value="knowledgeEnabled" :aria-label="t('settings.dailySuggestions.knowledge.title')"
            @update:model-value="toggleKnowledgeEnabled" />
        </div>
        <Transition name="ds-reveal">
          <div v-if="knowledgeEnabled" class="ds-expand">
            <div class="ds-options">
              <div class="ds-row">
                <h4>{{ t("settings.dailySuggestions.knowledge.sourcesTitle") }}
                  <small>{{ t("settings.dailySuggestions.typesSelected", { count: knowledge.sources.length }) }}</small>
                </h4>
                <div v-if="modelKnowledge" class="ds-count" :title="t('settings.dailySuggestions.knowledge.countHint')">
                  {{ t("settings.dailySuggestions.knowledge.countTitle") }}
                  <ButtonGroup variant="segmented" size="sm" :aria-label="t('settings.dailySuggestions.knowledge.countTitle')">
                    <UiButton v-for="count in [1, 2] as const" :key="count" variant="ghost" size="xs" type="button"
                      :aria-pressed="knowledge.countPerSource === count" @click="setKnowledgeCount(count)">{{ count }}</UiButton>
                  </ButtonGroup>
                </div>
              </div>
              <div class="ds-choice-grid" role="group" :aria-label="t('settings.dailySuggestions.knowledge.sourcesTitle')">
                <UiButton v-for="option in knowledgeSourceOptions" :key="option.id" variant="ghost" size="row" type="button"
                  class="ds-choice ds-source" :data-source="option.id" :title="option.description"
                  :disabled="option.needsModel && !hasProviders && !knowledge.sources.includes(option.id)"
                  :aria-pressed="knowledge.sources.includes(option.id)" @click="toggleKnowledgeSource(option.id)">
                  <UiIcon :name="sourceIcons[option.id]" />{{ option.label }}
                  <UiIcon class="ds-check" name="check" />
                </UiButton>
              </div>
              <div v-if="modelKnowledge" class="ds-profile">
                <div class="ds-fields">
                  <label class="ds-field ds-profession">
                    {{ t("settings.dailySuggestions.knowledge.professionTitle") }}
                    <UiInput as-child>
                      <input v-model="professionInput" type="text" :maxlength="KNOWLEDGE_PROFESSION_MAX_LENGTH"
                        :placeholder="t('settings.dailySuggestions.knowledge.professionPlaceholder')"
                        @keydown.enter="commitOnEnter($event, commitProfession)" @blur="commitProfession" />
                    </UiInput>
                  </label>
                  <div class="ds-field ds-interests">
                    <label>
                      {{ t("settings.dailySuggestions.knowledge.interestsTitle") }}
                      <UiInput as-child>
                        <input v-model="interestInput" type="text" :maxlength="KNOWLEDGE_INTEREST_MAX_LENGTH"
                          :placeholder="t('settings.dailySuggestions.knowledge.interestsPlaceholder')"
                          @keydown.enter="commitOnEnter($event, addInterest)" @blur="addInterest" />
                      </UiInput>
                    </label>
                    <div v-if="knowledge.interests.length" class="ds-tags">
                      <UiButton v-for="item in knowledge.interests" :key="item" variant="secondary" size="xs" type="button"
                        :aria-label="t('common.remove') + ' ' + item" @click="removeInterest(item)">
                        <span>{{ item }}</span><UiIcon name="x" />
                      </UiButton>
                    </div>
                    <p :class="{ failed: needsInterests }">
                      {{ needsInterests ? t("settings.dailySuggestions.knowledge.interestsRequired")
                        : t("settings.dailySuggestions.knowledge.interestsHint", { max: KNOWLEDGE_MAX_INTERESTS }) }}
                    </p>
                  </div>
                </div>
                <p><UiIcon name="shield" /> {{ t("settings.dailySuggestions.knowledge.privacyNote") }}</p>
              </div>
              <template v-if="knowledgeCards.length || knowledgePool">
                <UiButton variant="ghost" size="row" type="button" class="ds-disclosure ds-pool"
                  :aria-expanded="poolOpen" @click="poolOpen = !poolOpen">
                  <UiIcon name="layers" />{{ t("settings.dailySuggestions.knowledge.todayTitle") }}
                  <span class="ds-summary">{{ previewSummary }}</span>
                  <UiIcon name="chevron-right" class="ds-chevron" />
                </UiButton>
                <Transition name="ds-reveal">
                  <div v-if="poolOpen" class="ds-expand">
                    <div class="ds-pool-body">
                      <div v-for="(item, index) in knowledgeCards" :key="index" class="ds-row ds-preview">
                        <div>
                          <span>{{ knowledgeCardSourceLabel(item) }}</span>
                          <strong>{{ knowledgeCardText(item, 'title') }}</strong>
                          <p>{{ knowledgeCardText(item, 'description') }}</p>
                        </div>
                        <UiButton variant="ghost" size="sm" type="button" :disabled="knowledgeShuffling"
                          :title="t('chatUi.suggestions.shuffleHint')" @click="refreshCard(item)">
                          <UiIcon name="refresh" />{{ t("chatUi.suggestions.shuffle") }}
                        </UiButton>
                      </div>
                      <div v-if="knowledgePool" class="ds-row ds-pool-info">
                        <div>
                          <h4>{{ t("settings.dailySuggestions.knowledge.poolTitle") }}</h4>
                          <p v-if="randomSelected">{{ knowledgePoolLabel }}</p>
                          <p v-if="modelKnowledge">{{ knowledgeCardsLabel }}</p>
                          <p :class="{ failed: !!knowledgePool.lastReplenishError }">{{ knowledgePoolStatus }}</p>
                        </div>
                        <UiButton v-if="hasProviders" variant="secondary" size="sm" type="button"
                          :disabled="replenishDisabled" @click="replenishPool">
                          {{ t(replenishing || knowledgePool.replenishing
                            ? "settings.dailySuggestions.knowledge.poolReplenishing"
                            : "settings.dailySuggestions.knowledge.poolReplenishNow") }}
                        </UiButton>
                      </div>
                    </div>
                  </div>
                </Transition>
              </template>
            </div>
          </div>
        </Transition>
      </section>

      <section v-if="hasGeneration || (knowledgeEnabled && poolOpen && hasProviders)" class="ds-card ds-shared">
        <h3>{{ t("settings.dailySuggestions.generationTitle") }}</h3>
        <div v-if="hasGeneration" class="ds-row ds-trigger">
          <div class="ds-setting-name"><UiIcon name="clock" />{{ t("settings.dailySuggestions.triggerTitle") }}</div>
          <div class="ds-when">
            <ButtonGroup variant="segmented" size="sm" :aria-label="t('settings.dailySuggestions.triggerTitle')">
              <UiButton variant="ghost" size="sm" type="button" :aria-pressed="preferences.trigger.kind === 'first-open'"
                @click="setTrigger('first-open')">{{ t("settings.dailySuggestions.triggerFirstOpen") }}</UiButton>
              <UiButton variant="ghost" size="sm" type="button" :aria-pressed="preferences.trigger.kind === 'time'"
                @click="setTrigger('time')">{{ t("settings.dailySuggestions.triggerTime") }}</UiButton>
            </ButtonGroup>
            <UiInput v-if="preferences.trigger.kind === 'time'" as-child>
              <input type="time" required :aria-label="t('settings.dailySuggestions.triggerTime')"
                :value="preferences.trigger.timeOfDay" @change="setTime" />
            </UiInput>
          </div>
        </div>
        <p v-if="hasGeneration && preferences.trigger.kind === 'time'" class="ds-subhint">{{ t("settings.dailySuggestions.triggerHint") }}</p>
        <UiButton variant="ghost" size="row" type="button" class="ds-disclosure ds-model"
          :aria-expanded="modelOpen" @click="modelOpen = !modelOpen">
          <UiIcon name="box" />{{ t("settings.dailySuggestions.generationModel") }}
          <span class="ds-summary" :class="{ failed: modelUnavailable }">{{ modelSummary }}</span>
          <UiIcon name="chevron-right" class="ds-chevron" />
        </UiButton>
        <Transition name="ds-reveal">
          <div v-if="modelOpen" class="ds-expand">
            <div class="ds-details">
              <p>{{ t("settings.dailySuggestions.generationHint") }}</p>
              <p v-if="modelUnavailable" class="failed">{{ t("settings.dailySuggestions.modelUnavailable") }}</p>
              <div class="ds-fields">
                <label class="ds-field">
                  {{ t("settings.dailySuggestions.provider") }}
                  <UiNativeSelect as-child>
                    <select :value="preferences.providerId || ''" @change="onProviderChange">
                      <option value="">{{ t("settings.dailySuggestions.followDefault") }}</option>
                      <option v-if="preferences.providerId && !selectedProvider" :value="preferences.providerId" disabled>{{ preferences.providerId }}</option>
                      <option v-for="provider in providers" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
                    </select>
                  </UiNativeSelect>
                </label>
                <label v-if="selectedProvider" class="ds-field">
                  {{ t("settings.dailySuggestions.model") }}
                  <UiNativeSelect as-child>
                    <select :value="preferences.modelId || ''" @change="onModelChange">
                      <option value="">{{ t("settings.dailySuggestions.followDefault") }}</option>
                      <option v-if="preferences.modelId && !modelChoices.includes(preferences.modelId)" :value="preferences.modelId" disabled>{{ preferences.modelId }}</option>
                      <option v-for="model in modelChoices" :key="model" :value="model">{{ model }}</option>
                    </select>
                  </UiNativeSelect>
                </label>
              </div>
            </div>
          </div>
        </Transition>
        <UiButton v-if="hasGeneration" variant="ghost" size="row" type="button" class="ds-disclosure ds-context"
          :aria-expanded="contextOpen" @click="contextOpen = !contextOpen">
          <UiIcon name="shield" />{{ t("settings.dailySuggestions.contextTitle") }}
          <span class="ds-summary">{{ contextSummary }}</span>
          <UiIcon name="chevron-right" class="ds-chevron" />
        </UiButton>
        <Transition name="ds-reveal">
          <div v-if="hasGeneration && contextOpen" class="ds-expand">
            <div class="ds-details">
              <p>{{ t("settings.dailySuggestions.contextHint") }}</p>
              <label v-for="{ key, label } in contextOptions" :key="key" class="ds-permission">
                <UiCheckbox as-child>
                  <input type="checkbox" :checked="preferences.context[key] && (key !== 'conversationSummaries' || preferences.context.conversationTitles)"
                    :disabled="key === 'conversationSummaries' && !preferences.context.conversationTitles"
                    @change="toggleContext(key)" />
                </UiCheckbox>
                <span>{{ t('settings.dailySuggestions.' + label) }}
                  <small>{{ t('settings.dailySuggestions.' + label + 'Hint') }}</small>
                </span>
              </label>
              <p v-if="enabled">{{ t("settings.dailySuggestions.capabilitiesHint") }}</p>
            </div>
          </div>
        </Transition>
      </section>
    </div>
    <div v-if="feedback" role="status" class="ds-feedback">{{ feedback }}</div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.ds-root {
  container: daily / inline-size;
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 20px clamp(14px, 3vw, 24px) 0;
  @apply text-ui-body text-ui-ink;
}
h2, h3, h4, p { margin: 0; }
h2 { @apply text-ui-title font-semibold; }
h3 { @apply text-ui-section font-semibold; }
h4, strong { font-weight: 550; }
p, small, .ds-summary, .ds-count, .ds-saved { @apply text-ui-caption text-ui-muted; }
p, .ds-main, .ds-preview, .ds-field { overflow-wrap: anywhere; }
.ds-header, .ds-row, .ds-heading, .ds-count, .ds-when, .ds-setting-name, .ds-status {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ds-header, .ds-row { justify-content: space-between; flex-wrap: wrap; }
.ds-header { min-height: 32px; }
.ds-scroll {
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
  scrollbar-gutter: stable;
  margin-inline: -4px var(--settings-scroll-offset, -4px);
  padding: 4px 4px 28px;
}
.ds-intro { display: flex; gap: 4px 16px; flex-wrap: wrap; justify-content: space-between; margin-bottom: 16px; }
.ds-status { gap: 5px; }
.ds-status :deep(svg) { color: var(--ui-online-badge-text); }
.failed, .failed :deep(svg) { color: var(--app-danger); }
.ds-notice { padding: 0 4px 12px; color: var(--ui-muted); }
.ds-card {
  --tone: var(--ui-accent-ink);
  padding: 18px 20px;
  border-radius: var(--ui-radius-panel);
  border: 1px solid var(--ui-stroke);
  background: var(--ui-surface);
}
.ds-card + .ds-card { margin-top: 12px; }
.ds-knowledge { --tone: var(--ui-online-badge-text); }
.ds-main { display: grid; grid-template-columns: 36px minmax(0,1fr) auto; align-items: center; gap: 12px; }
.ds-main p { margin-top: 3px; }
.ds-mark {
  display: grid;
  place-items: center;
  color: var(--tone);
  background: color-mix(in srgb, var(--tone) 10%, transparent);
  border-radius: var(--ui-radius-sm);
  aspect-ratio: 1;
  font-size: 18px;
}
.ds-options { padding-top: 16px; }
.ds-count { gap: 10px; }
h4 small { margin-left: 6px; font-weight: 400; }
.ds-choice-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 10px; }
.ds-knowledge .ds-choice-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.ds-choice {
  min-width: 0;
  min-height: 42px;
  padding: 9px 12px;
  font-weight: 500;
  background: color-mix(in srgb, var(--ui-field) 64%, transparent);
  color: var(--ui-muted);
  overflow-wrap: anywhere;
}
.ds-choice:hover { background: var(--ui-field-hover); }
.ds-choice[aria-pressed="true"] {
  color: var(--tone);
  background: color-mix(in srgb, var(--tone) 10%, transparent);
}
.ds-choice[aria-pressed="true"]:hover { background: color-mix(in srgb, var(--tone) 16%, transparent); }
.ds-check { margin-left: auto; visibility: hidden; }
.ds-choice[aria-pressed="true"] .ds-check { visibility: visible; }
.ds-profile, .ds-fields, .ds-field, .ds-interests label, .ds-details { display: grid; min-width: 0; gap: 8px; }
.ds-profile { margin-top: 16px; }
.ds-fields { grid-template-columns: repeat(2, minmax(0,1fr)); gap: 16px; align-items: start; }
.ds-field { grid-template-columns: minmax(0,1fr); font-weight: 500; }
.ds-field p, .ds-field input { font-weight: 400; }
.ds-tags { display: flex; flex-wrap: wrap; gap: 6px; }
.ds-tags button { max-width: 100%; }
.ds-tags span, .ds-summary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ds-disclosure {
  display: flex;
  width: calc(100% + 16px);
  margin: 0 -8px;
  min-height: 42px;
  gap: 10px;
  padding-inline: 8px;
  color: var(--ui-ink);
  font-weight: 500;
}
.ds-summary { margin-left: auto; min-width: 0; font-weight: 400; }
.ds-pool .ds-summary { max-width: 60%; }
.ds-disclosure :deep(svg), .ds-setting-name :deep(svg) { color: var(--ui-muted); }
.ds-disclosure[aria-expanded="true"] .ds-chevron { transform: rotate(90deg); }
.ds-pool { margin-top: 10px; margin-bottom: -8px; }
.ds-pool-body { padding-top: 8px; }
.ds-preview, .ds-pool-info { border-top: 1px solid var(--ui-stroke); padding-block: 12px; }
.ds-preview > div, .ds-pool-info > div { flex: 1 1 200px; min-width: 0; }
.ds-preview span { margin-right: 8px; color: var(--tone); font-size: 12px; }
.ds-preview p, .ds-pool-info p { margin-top: 4px; }
.ds-pool-info { padding-bottom: 0; }
.ds-shared { padding-bottom: 10px; }
.ds-shared h3 { margin-bottom: 8px; }
.ds-trigger { min-height: 46px; }
.ds-setting-name { gap: 10px; font-weight: 500; }
.ds-setting-name :deep(svg) { font-size: 16px; }
.ds-when { flex-wrap: wrap; }
.ds-when input { height: 34px; width: 116px; }
.ds-subhint { text-align: right; margin-block: 2px 8px; }
.ds-details { padding: 4px 0 12px 26px; gap: 12px; }
.ds-permission { display: flex; gap: 10px; align-items: start; cursor: pointer; width: fit-content; }
.ds-permission:has(:disabled) { cursor: default; color: var(--ui-muted); }
.ds-permission small { display: block; }
.ds-feedback {
  position: absolute;
  z-index: 2;
  inset: auto 50% 24px auto;
  transform: translateX(50%);
  width: max-content;
  max-width: calc(100% - 48px);
  overflow-wrap: anywhere;
  pointer-events: none;
  padding: 10px 14px;
  @apply rounded-[var(--ui-radius-control)] bg-ui-floating shadow-(--ui-shadow-floating);
}
@media (prefers-reduced-motion: no-preference) {
  .ds-chevron { transition: transform 200ms ease; }
  .ds-reveal-enter-active, .ds-reveal-leave-active {
    display: grid;
    grid-template-rows: minmax(0,1fr);
    overflow: clip;
    transition: grid-template-rows 220ms cubic-bezier(.22,.7,.22,1), opacity 150ms ease;
  }
  .ds-reveal-enter-from, .ds-reveal-leave-to { grid-template-rows: minmax(0,0fr); opacity: 0; }
}
@container daily (max-width: 680px) {
  .ds-knowledge .ds-choice-grid, .ds-choice-grid { grid-template-columns: repeat(2, minmax(0,1fr)); }
  .ds-fields { grid-template-columns: minmax(0,1fr); }
  .ds-main { align-items: start; }
  .ds-card { padding-inline: 16px; }
}
@container daily (max-width: 460px) {
  .ds-mark, .ds-choice :deep(svg:first-child) { display: none; }
  .ds-main { grid-template-columns: minmax(0,1fr) auto; }
  .ds-choice { padding-inline: 8px; gap: 4px; }
  .ds-choice-grid { gap: 6px; }
  .ds-saved:empty { display: none; }
  .ds-pool .ds-summary { max-width: 100%; }
  .ds-details { padding-left: 0; }
  .ds-when { padding-block: 4px; }
  .ds-disclosure { display: grid; grid-template-columns: auto minmax(0,1fr) auto; gap: 2px 8px; }
  .ds-summary { grid-row: 2; grid-column: 2; margin: 0; }
  .ds-chevron { grid-row: 1 / 3; grid-column: 3; }
  .ds-disclosure :deep(svg:first-child) { grid-row: 1; }
  .ds-subhint { text-align: left; }
}
</style>

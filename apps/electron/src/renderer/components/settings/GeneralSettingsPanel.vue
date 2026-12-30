<script setup lang="ts">
import { DEFAULT_AI_EXECUTION_PREFERENCES } from '../../../shared/ai-execution-preferences.js'
import { MAX_SUBAGENT_PARALLELISM, SUBAGENT_MODES, normalizeSubagentOptions, type SubagentOptions } from '../../../shared/subagents.js'
import NumberStepper from '../ui/number-stepper/NumberStepper.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import { ChevronDown } from '@lucide/vue'
import UiPageTeleport from '../ui/PageTeleport.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiBadge from "../ui/badge/Badge.vue";
import RecentRedactions from "./RecentRedactions.vue";
import DesktopNotificationSettings from "./DesktopNotificationSettings.vue";
import { usePageInteraction } from "../ui/page-interaction";
import type { PrivacyRedaction } from "../../../shared/privacy-redaction";
import UiSwitch from "../ui/switch/Switch.vue";
import UiButton from "../ui/button/Button.vue";
import UiInput from "../ui/input/Input.vue";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { computerUsePermissions as permissionState } from "../../utils/computer-use-permissions";
import ComputerUsePermissionDialog from "../ComputerUsePermissionDialog.vue";
import {
  loadAIExecutionPreferences,
  persistAIExecutionPreferences,
} from "../../utils/ai-execution-preferences";
import { THEME_PALETTES, type ThemePalette } from "../../../shared/theme-palette.js";
import {
  type ThemePreference,
  appliedThemePalette as themePalette,
  applyThemePalette,
  applyThemePreference,
  resolveThemePreference,
  watchSystemThemeChange,
} from "../../utils/theme";
import { setLocale } from "../../i18n";
import {
  loadLocalePreference,
  persistLocalePreference,
} from "../../utils/locale";
import type { LanguagePreference } from "../../../locales";
import {
  applyChatFontPreferences,
  CHAT_FONT_SIZE_MAX,
  CHAT_FONT_SIZE_MIN,
  CHAT_FONT_SIZE_TICKS,
  chatFontSizeToPercent,
  getChatFontDisplayName,
  getChatFontSearchText,
  getChatFontSecondaryName,
  loadChatFontPreferences,
  loadSystemFonts,
  persistChatFontPreferences,
  resolveChatFontFamilyValue,
} from "../../utils/chat-font-preferences";
import { DEFAULT_CHAT_FONT_SIZE } from "../../../shared/chat-font-preferences";

import { generalSections as sections, type GeneralSectionId } from './settings-navigation'
import AboutUpdatesPanel from './AboutUpdatesPanel.vue'
import GeneralSettingsList from './GeneralSettingsList.vue'
import { useCliInstall } from './use-cli-install'
import CliInstallPanel from './CliInstallPanel.vue'
import { appUpdateState } from '../../utils/app-update-state'

interface ThemeOption {
  id: ThemePreference;
  labelKey: string;
  descKey: string;
  previewTone: "light" | "dark" | "system";
}

interface LanguageOption {
  id: LanguagePreference;
  labelKey: string;
  descKey: string;
  sample: string;
}

const props = defineProps<{ section?: GeneralSectionId }>();
const emit = defineEmits<{ sectionChange: [id: GeneralSectionId | undefined]; openWebLink: [url: string] }>();
const { updateAvailable, state: updateState } = appUpdateState;

const FEEDBACK_DISPLAY_DURATION_MS = 2200;
const { t, te } = useI18n();

const themeOptions: ThemeOption[] = [
  {
    id: "system",
    labelKey: "settings.general.appearance.themeSystem",
    descKey: "settings.general.appearance.themeSystemDesc",
    previewTone: "system",
  },
  {
    id: "light",
    labelKey: "settings.general.appearance.themeLight",
    descKey: "settings.general.appearance.themeLightDesc",
    previewTone: "light",
  },
  {
    id: "dark",
    labelKey: "settings.general.appearance.themeDark",
    descKey: "settings.general.appearance.themeDarkDesc",
    previewTone: "dark",
  },
];

const languageOptions: LanguageOption[] = [
  {
    id: "zh-CN",
    labelKey: "settings.general.language.zhCN",
    descKey: "settings.general.language.zhCNDesc",
    sample: "你好，世界",
  },
  {
    id: "en-US",
    labelKey: "settings.general.language.enUS",
    descKey: "settings.general.language.enUSDesc",
    sample: "Hello, world",
  },
  {
    id: "system",
    labelKey: "settings.general.language.system",
    descKey: "settings.general.language.systemDesc",
    sample: "文 / A",
  },
];

const activeSectionId = ref<GeneralSectionId | undefined>(props.section);
const themePreference = ref<ThemePreference>("system");
const languagePreference = ref<LanguagePreference>("system");
const pageInteractive = usePageInteraction();
const cliInstaller = useCliInstall();
const redaction = ref<PrivacyRedaction | null>(null);
const redactionBusy = ref(false);
const executionPreferences = ref<AIExecutionPreferences>(DEFAULT_AI_EXECUTION_PREFERENCES);
const subagents = computed(() => executionPreferences.value.subagents);
const showParallelLimit = ref(false);
const savingTheme = ref(false);
const savingPalette = ref(false);
const savingLanguage = ref(false);
const savingExecution = ref(false);
const savingFont = ref(false);
const exporting = ref(false);
const importing = ref(false);
const feedback = ref("");

const chatFontPreferences = ref<ChatFontPreferences>({
  fontFamily: "",
  fontSize: DEFAULT_CHAT_FONT_SIZE,
});
let savedFontSize = DEFAULT_CHAT_FONT_SIZE;
const systemFonts = ref<string[]>([]);
const fontsLoading = ref(false);
const fontsUnavailable = ref(false);
const fontDropdownOpen = ref(false);
const fontSearch = ref("");
const fontTriggerRef = ref<HTMLButtonElement | null>(null);
const fontPanelRef = ref<HTMLDivElement | null>(null);
const fontPanelStyle = ref<Record<string, string>>({ display: "none" });

let stopThemeWatcher: (() => void) | null = null;
let stopAppPreferencesWatcher: (() => void) | undefined;

const fontSizeTicks = CHAT_FONT_SIZE_TICKS;
const fontSliderMin = CHAT_FONT_SIZE_MIN;
const fontSliderMax = CHAT_FONT_SIZE_MAX;
const fontSliderStyle = computed(() => ({
  // Position the filled portion of the track and the thumb via a CSS var the
  // webkit slider pseudo-elements read, so the track reflects the live value.
  "--gs-font-slider-progress": `${chatFontSizeToPercent(chatFontPreferences.value.fontSize)}%`,
}));

const filteredSystemFonts = computed(() => {
  const query = fontSearch.value.trim().toLowerCase();
  if (!query) return systemFonts.value;
  return systemFonts.value.filter((font) =>
    getChatFontSearchText(font).includes(query),
  );
});

const currentFontFamilyLabel = computed(() => {
  return chatFontPreferences.value.fontFamily.trim()
    ? getChatFontDisplayName(chatFontPreferences.value.fontFamily.trim())
    : t("settings.general.font.systemDefault");
});

const currentFontFamilyStyle = computed(() =>
  resolveChatFontFamilyValue(chatFontPreferences.value.fontFamily),
);

const currentThemeOption = computed(() => {
  return (
    themeOptions.find((option) => option.id === themePreference.value) ||
    themeOptions[0]
  );
});

const currentLanguageOption = computed(() => {
  return (
    languageOptions.find((option) => option.id === languagePreference.value) ||
    languageOptions[0]
  );
});

const systemTheme = ref(resolveThemePreference("system"));
const effectiveThemeLabel = computed(() => systemTheme.value === "dark"
  ? t("settings.general.appearance.statusDark")
  : t("settings.general.appearance.statusLight"));

const redactionFields = computed(() => {
  if (!redaction.value?.enabled) return [];
  return redaction.value.fields.map(field => {
    const key = `settings.general.privacy.fields.${field}`;
    return te(key) ? t(key) : field;
  });
});

const sectionSummaries = computed<Record<GeneralSectionId, string>>(() => ({
  appearance: `${t(currentThemeOption.value.labelKey)} · ${t("settings.general.appearance.palettes." + themePalette.value)}`,
  font: `${currentFontFamilyLabel.value} · ${chatFontPreferences.value.fontSize}px`,
  language: t(currentLanguageOption.value.labelKey),
  privacy: redaction.value
    ? t(redaction.value.enabled ? "settings.general.privacy.summaryOn" : "settings.general.privacy.summaryOff")
    : t(redactionBusy.value ? "common.loading" : "settings.general.privacy.unavailable"),
  execution: executionPreferences.value.notifyOnTaskComplete
    ? t("settings.general.execution.summaryOn")
    : t("settings.general.execution.summaryOff"),
  transfer: exporting.value
    ? t("settings.general.transfer.summaryExporting")
    : importing.value
      ? t("settings.general.transfer.summaryImporting")
      : t("settings.general.transfer.summaryIdle"),
  cli: t("settings.general.cli." + cliInstaller.state.value),
  about: updateAvailable.value
    ? t("appShell.updateAvailable")
    : updateState.value?.currentVersion ? `v${updateState.value.currentVersion}` : "WorldBase",
}));

watch(() => props.section, (section) => {
  activeSectionId.value = section;
});
watch(activeSectionId, () => {
  closeFontDropdown();
  computerPermissionDialogOpen.value = false;
});

function sectionHint(id: GeneralSectionId) {
  const value = sectionSummaries.value[id];
  return id === "appearance" && themePreference.value === "system"
    ? `${value} · ${effectiveThemeLabel.value}`
    : value;
}

function selectSection(value: string | number | undefined) {
  if (value === undefined) {
    activeSectionId.value = undefined;
    emit("sectionChange", undefined);
    return;
  }
  const id = sections.find(item => item.id === value)?.id;
  if (!id || activeSectionId.value === id) return;
  activeSectionId.value = id;
  emit("sectionChange", id);
}

function setFeedback(message: string) {
  feedback.value = message;
  window.setTimeout(() => {
    if (feedback.value === message) {
      feedback.value = "";
    }
  }, FEEDBACK_DISPLAY_DURATION_MS);
}

async function loadSettings() {
  try {
    const nextPreference = await window.electronAPI?.getThemePreference?.();
    themePreference.value = nextPreference || "system";
  } catch {
    themePreference.value = "system";
  }

  executionPreferences.value = await loadAIExecutionPreferences();

  languagePreference.value = await loadLocalePreference();

  try {
    chatFontPreferences.value = await loadChatFontPreferences();
    savedFontSize = chatFontPreferences.value.fontSize;
    applyChatFontPreferences(chatFontPreferences.value);
  } catch {
    // Keep CSS defaults on failure.
  }

  applyThemePreference(themePreference.value);
}

async function ensureSystemFonts() {
  if (systemFonts.value.length > 0 || fontsLoading.value) return;
  fontsLoading.value = true;
  try {
    const fonts = await loadSystemFonts();
    systemFonts.value = fonts;
    fontsUnavailable.value = fonts.length === 0;
  } catch {
    fontsUnavailable.value = true;
  } finally {
    fontsLoading.value = false;
  }
}

/** Live preview while dragging: update the value + CSS immediately, no IPC. */
function onFontSizeInput(event: Event) {
  if (savingFont.value) return;
  const target = event.target as HTMLInputElement;
  const px = Number.parseInt(target.value, 10);
  if (!Number.isFinite(px)) return;
  chatFontPreferences.value = { ...chatFontPreferences.value, fontSize: px };
  applyChatFontPreferences(chatFontPreferences.value);
}

/** Persist on release (change fires once when the drag ends). */
async function onFontSizeChange(event: Event) {
  const target = event.target as HTMLInputElement;
  const px = Number.parseInt(target.value, 10);
  if (!Number.isFinite(px) || savingFont.value) return;

  // Sync the source of truth in case the input rounded/clamped.
  chatFontPreferences.value = { ...chatFontPreferences.value, fontSize: px };
  applyChatFontPreferences(chatFontPreferences.value);

  savingFont.value = true;
  feedback.value = "";

  try {
    await persistChatFontPreferences(chatFontPreferences.value);
    savedFontSize = px;
    setFeedback(t("common.saved"));
  } catch (err) {
    chatFontPreferences.value = { ...chatFontPreferences.value, fontSize: savedFontSize };
    applyChatFontPreferences(chatFontPreferences.value);
    setFeedback(t("common.saveFailed", { message: (err as Error).message }));
  } finally {
    savingFont.value = false;
  }
}

async function selectFontFamily(family: string) {
  if (savingFont.value) return;

  const previous = chatFontPreferences.value.fontFamily;
  const normalized = family.trim();
  if (previous === normalized) {
    fontDropdownOpen.value = false;
    return;
  }

  chatFontPreferences.value = {
    ...chatFontPreferences.value,
    fontFamily: normalized,
  };
  applyChatFontPreferences(chatFontPreferences.value);
  fontDropdownOpen.value = false;

  savingFont.value = true;
  feedback.value = "";

  try {
    await persistChatFontPreferences(chatFontPreferences.value);
    setFeedback(t("common.saved"));
  } catch (err) {
    chatFontPreferences.value = {
      ...chatFontPreferences.value,
      fontFamily: previous,
    };
    applyChatFontPreferences(chatFontPreferences.value);
    setFeedback(t("common.saveFailed", { message: (err as Error).message }));
  } finally {
    savingFont.value = false;
  }
}

function updateFontPanelPosition() {
  if (!fontDropdownOpen.value || !fontTriggerRef.value) {
    fontPanelStyle.value = { display: "none" };
    return;
  }

  const rect = fontTriggerRef.value.getBoundingClientRect();
  const viewportPadding = 10;
  const panelGap = 6;
  const preferredWidth = Math.max(rect.width, 280);
  const maxWidth = Math.max(220, window.innerWidth - viewportPadding * 2);
  const width = Math.min(preferredWidth, maxWidth);
  const left = Math.min(
    Math.max(rect.left, viewportPadding),
    window.innerWidth - viewportPadding - width,
  );
  const spaceBelow = Math.max(
    0,
    window.innerHeight - rect.bottom - panelGap - viewportPadding,
  );
  const spaceAbove = Math.max(0, rect.top - panelGap - viewportPadding);
  const measuredHeight = fontPanelRef.value?.offsetHeight || 320;
  const desiredHeight = Math.min(measuredHeight, 320);
  const placeAbove = spaceBelow < desiredHeight && spaceAbove > spaceBelow;
  const availableHeight = placeAbove ? spaceAbove : spaceBelow;
  const maxHeight = Math.min(
    320,
    Math.max(120, availableHeight),
    Math.max(120, window.innerHeight - viewportPadding * 2),
  );
  const topLimit = Math.max(
    viewportPadding,
    window.innerHeight - viewportPadding - maxHeight,
  );
  const preferredTop = placeAbove
    ? rect.top - panelGap - maxHeight
    : rect.bottom + panelGap;
  const top = Math.min(Math.max(preferredTop, viewportPadding), topLimit);

  fontPanelStyle.value = {
    position: "fixed",
    left: `${left}px`,
    top: `${top}px`,
    width: `${width}px`,
    maxHeight: `${maxHeight}px`,
  };
}

async function toggleFontDropdown() {
  if (savingFont.value) return;
  fontDropdownOpen.value = !fontDropdownOpen.value;
  if (fontDropdownOpen.value) {
    fontSearch.value = "";
    // Position immediately so the panel pops in (showing a loading state) while
    // fonts enumerate in the background, rather than waiting for queryLocalFonts.
    updateFontPanelPosition();
    void ensureSystemFonts();
    await nextTick(() => {
      updateFontPanelPosition();
      const searchEl =
        document.querySelector<HTMLInputElement>(".gs-font-search");
      searchEl?.focus();
    });
  }
}

function closeFontDropdown() {
  fontDropdownOpen.value = false;
}

function dismissFontDropdown(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  closeFontDropdown();
  fontTriggerRef.value?.focus({ preventScroll: true });
}

function handleFontSearchKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.key !== "Enter") return;
  const match = filteredSystemFonts.value[0];
  if (match) void selectFontFamily(match);
}

async function selectPalette(next: ThemePalette) {
  if (savingPalette.value || themePalette.value === next) return;
  const previous = themePalette.value;
  savingPalette.value = true;
  feedback.value = "";
  applyThemePalette(next);
  try {
    const result = await window.electronAPI?.saveThemePalette?.(next);
    if (!result?.success) throw new Error();
    setFeedback(t("common.saved"));
  } catch {
    // A newer selection from another window must survive a failed local write.
    if (themePalette.value === next) applyThemePalette(previous);
    setFeedback(t("settings.general.appearance.paletteSaveFailed"));
  } finally {
    savingPalette.value = false;
  }
}

async function selectTheme(nextPreference: ThemePreference) {
  if (savingTheme.value) return;

  const previousPreference = themePreference.value;
  themePreference.value = nextPreference;
  applyThemePreference(nextPreference);

  savingTheme.value = true;
  feedback.value = "";

  try {
    await window.electronAPI?.saveThemePreference?.(nextPreference);
    setFeedback(t("common.saved"));
  } catch (err) {
    themePreference.value = previousPreference;
    applyThemePreference(previousPreference);
    setFeedback(t("common.saveFailed", { message: (err as Error).message }));
  } finally {
    savingTheme.value = false;
  }
}

async function selectLanguage(nextPreference: LanguagePreference) {
  if (savingLanguage.value) return;

  const previousPreference = languagePreference.value;
  languagePreference.value = nextPreference;
  setLocale(nextPreference);

  savingLanguage.value = true;
  feedback.value = "";

  try {
    await persistLocalePreference(nextPreference);
    setFeedback(t("settings.general.language.saved"));
  } catch (err) {
    languagePreference.value = previousPreference;
    setLocale(previousPreference);
    setFeedback(t("common.saveFailed", { message: (err as Error).message }));
  } finally {
    savingLanguage.value = false;
  }
}

async function loadPrivacyRedaction() {
  if (redactionBusy.value) return;
  redactionBusy.value = true;
  try {
    redaction.value = await window.electronAPI?.getPrivacyRedaction() ?? null;
  } catch {
    redaction.value = null;
  } finally {
    redactionBusy.value = false;
  }
}

async function savePrivacyRedaction(enabled: boolean) {
  const api = window.electronAPI;
  if (!api || redactionBusy.value || !redaction.value || redaction.value.enabled === enabled) return;
  redactionBusy.value = true;
  feedback.value = "";
  try {
    await api.savePrivacyRedaction(enabled);
    // Only display protection once the running harness confirms it.
    redaction.value = await api.getPrivacyRedaction();
    setFeedback(t(redaction.value.enabled === enabled ? "common.saved" : "settings.general.privacy.saveFailed"));
  } catch {
    // A lost acknowledgement can mean the write did reach the harness.
    redaction.value = null;
    setFeedback(t("settings.general.privacy.saveFailed"));
  } finally {
    redactionBusy.value = false;
  }
}

async function saveExecutionPreferences(patch: Partial<AIExecutionPreferences>) {
  if (savingExecution.value) return;

  const previous = executionPreferences.value;
  executionPreferences.value = { ...previous, ...patch };

  savingExecution.value = true;
  feedback.value = "";

  try {
    await persistAIExecutionPreferences(executionPreferences.value);
    setFeedback(t("common.saved"));
  } catch (err) {
    executionPreferences.value = previous;
    setFeedback(t("common.saveFailed", { message: (err as Error).message }));
  } finally {
    savingExecution.value = false;
  }
}

function saveSubagents(patch: Partial<SubagentOptions>) {
  const next = normalizeSubagentOptions({ ...subagents.value, ...patch });
  if (next.mode === subagents.value.mode && next.maxParallel === subagents.value.maxParallel &&
    next.sharedMaxParallel === subagents.value.sharedMaxParallel) return;
  return saveExecutionPreferences({ subagents: next });
}

function saveTaskNotificationPreference(notifyOnTaskComplete: boolean) {
  return saveExecutionPreferences({ notifyOnTaskComplete });
}

function toggleTaskNotificationPreference() {
  void saveTaskNotificationPreference(
    !executionPreferences.value.notifyOnTaskComplete,
  );
}

async function exportConfig() {
  if (
    !window.electronAPI?.exportAppConfig ||
    exporting.value ||
    importing.value
  )
    return;

  exporting.value = true;
  feedback.value = "";
  try {
    const result = await window.electronAPI.exportAppConfig();
    if (result.canceled) return;
    setFeedback(
      result.success
        ? t("settings.general.transfer.exportDone", {
            path: result.filePath || t("settings.general.transfer.targetFile"),
          })
        : t("settings.general.transfer.exportIncomplete"),
    );
  } catch (error) {
    setFeedback(
      t("settings.general.transfer.exportFailed", {
        message: (error as Error).message,
      }),
    );
  } finally {
    exporting.value = false;
  }
}

async function importConfig() {
  if (
    !window.electronAPI?.importAppConfig ||
    exporting.value ||
    importing.value
  )
    return;
  if (!window.confirm(t("settings.general.transfer.importConfirm"))) return;

  importing.value = true;
  feedback.value = "";
  try {
    const result = await window.electronAPI.importAppConfig();
    if (result.canceled) return;
    setFeedback(t("settings.general.transfer.importDone"));
    if (result.requiresReload) {
      window.setTimeout(() => {
        window.location.reload();
      }, 500);
    }
  } catch (error) {
    setFeedback(
      t("settings.general.transfer.importFailed", {
        message: (error as Error).message,
      }),
    );
  } finally {
    importing.value = false;
  }
}

onMounted(() => {
  stopAppPreferencesWatcher = window.electronAPI?.onAppPreferencesChanged?.(loadSettings);
  void loadSettings();
  void loadPrivacyRedaction();
  window.addEventListener("focus", loadPrivacyRedaction);
  stopThemeWatcher = watchSystemThemeChange(() => {
    systemTheme.value = resolveThemePreference("system");
    if (themePreference.value === "system") {
      applyThemePreference("system");
    }
  });
  window.addEventListener("resize", handleFontReposition);
  window.addEventListener("scroll", handleFontReposition, true);
});

onUnmounted(() => {
  stopAppPreferencesWatcher?.();
  stopThemeWatcher?.();
  window.removeEventListener("focus", loadPrivacyRedaction);
  window.removeEventListener("resize", handleFontReposition);
  window.removeEventListener("scroll", handleFontReposition, true);
});

// Opening General/Appearance must not run synchronous macOS TCC probes.
const { status: computerUsePermissions, grantedCount } = permissionState;
const computerPermissionDialogOpen = ref(false);

function handleFontReposition() {
  if (fontDropdownOpen.value) updateFontPanelPosition();
}
</script>

<template>
  <div class="gs-root">
    <header class="gs-header ui-window-drag">
      <h2 class="gs-title">{{ $t("settings.nav.general") }}</h2>
    </header>
    <p v-if="feedback" class="gs-feedback" role="status">{{ feedback }}</p>
    <GeneralSettingsList :active-section-id="activeSectionId" :section-summaries="sectionSummaries"
      :section-hint="sectionHint" :update-available="updateAvailable" @select="selectSection">
      <div v-if="activeSectionId === 'appearance'" class="gs-detail-shell">
          <div class="gs-palette-grid" role="group" :aria-label="$t('settings.general.appearance.paletteTitle')">
            <span class="gs-control-title">{{ $t("settings.general.appearance.paletteTitle") }}</span>
            <UiButton
              v-for="palette in THEME_PALETTES"
              :key="palette"
              type="button"
              variant="card"
              size="row"
              class="gs-palette-card"
              :class="{ active: themePalette === palette }"
              :data-palette-swatch="palette"
              :aria-pressed="themePalette === palette"
              :disabled="savingPalette"
              @click="selectPalette(palette)"
            >
              <span class="gs-palette-swatch" aria-hidden="true" />
              <span>{{ $t("settings.general.appearance.palettes." + palette) }}</span>
              <span class="gs-choice-check" aria-hidden="true">
                <UiIcon v-if="themePalette === palette" name="check" />
              </span>
            </UiButton>
          </div>
          <div class="gs-theme-grid" role="group" :aria-label="$t('settings.general.appearance.modeTitle')"
            :data-palette-swatch="themePalette">
            <span class="gs-control-title">{{ $t("settings.general.appearance.modeTitle") }}</span>
            <UiButton
              v-for="option in themeOptions"
              :key="option.id"
              variant="card"
              size="row"
              class="gs-theme-card"
              :class="{ active: themePreference === option.id }"
              :aria-pressed="themePreference === option.id"
              :disabled="savingTheme"
              @click="selectTheme(option.id)"
            >
              <span class="gs-theme-visual" aria-hidden="true">
                <span
                  v-for="tone in option.previewTone === 'system' ? ['light', 'dark'] : [option.previewTone]"
                  :key="tone"
                  class="gs-theme-window"
                  :class="`tone-${tone}`"
                >
                  <span class="gs-preview-nav"><span /><span /><span /></span>
                  <span class="gs-preview-chat"><span /><span /><span /></span>
                </span>
              </span>
              <span class="gs-choice-title">
                {{ $t(option.labelKey) }}
                <span class="gs-choice-check" aria-hidden="true">
                  <UiIcon v-if="themePreference === option.id" name="check" />
                </span>
              </span>
              <span class="gs-control-hint">{{ $t(option.descKey) }}</span>
            </UiButton>
          </div>
      </div>
      <div v-else-if="activeSectionId === 'font'" class="gs-detail-shell">
        <p class="gs-detail-desc">{{ $t("settings.general.font.description") }}</p>
          <section class="gs-control-card gs-font-family-card">
            <div class="gs-control-copy">
              <span class="gs-control-title">{{
                $t("settings.general.font.familyTitle")
              }}</span>
              <p class="gs-control-hint">
                {{ $t("settings.general.font.familyHint") }}
              </p>
            </div>
            <div class="gs-font-picker">
              <UiButton as-child variant="secondary" size="sm"
                ><button
                  ref="fontTriggerRef"
                  type="button"
                  class="gs-font-trigger"
                  :aria-expanded="fontDropdownOpen"
                  :disabled="savingFont"
                  @click="toggleFontDropdown"
                >
                  <span
                    class="gs-font-trigger-name"
                    :style="{ fontFamily: currentFontFamilyStyle }"
                    >{{ currentFontFamilyLabel }}</span
                  >
                  <span class="gs-font-trigger-caret" aria-hidden="true"
                    >▾</span
                  >
                </button></UiButton
              >
              <UiPageTeleport>
                <template v-if="fontDropdownOpen">
                  <div class="gs-font-backdrop" @click="closeFontDropdown" />
                  <div
                    ref="fontPanelRef"
                    class="gs-font-panel"
                    :style="fontPanelStyle"
                    @click.stop
                    @keydown.esc="dismissFontDropdown"
                  >
                    <UiInput as-child
                      ><input
                        v-model="fontSearch"
                        class="gs-font-search"
                        type="text"
                        :placeholder="
                          $t('settings.general.font.searchPlaceholder')
                        "
                        @keydown="handleFontSearchKeydown"
                    /></UiInput>
                    <div v-if="fontsLoading" class="gs-font-status">
                      {{ $t("settings.general.font.loading") }}
                    </div>
                    <div v-else-if="fontsUnavailable" class="gs-font-status">
                      {{ $t("settings.general.font.unavailable") }}
                    </div>
                    <div v-else class="gs-font-list">
                      <UiButton
                        variant="ghost"
                        size="row"
                        type="button"
                        class="gs-font-item"
                        :aria-pressed="chatFontPreferences.fontFamily === ''"
                        :class="{
                          active: chatFontPreferences.fontFamily === '',
                        }"
                        @click="selectFontFamily('')"
                      >
                        <span class="gs-font-item-name gs-font-item-default">{{
                          $t("settings.general.font.systemDefault")
                        }}</span>
                      </UiButton>
                      <UiButton
                        variant="ghost"
                        size="row"
                        v-for="font in filteredSystemFonts"
                        :key="font"
                        type="button"
                        class="gs-font-item"
                        :aria-pressed="chatFontPreferences.fontFamily === font"
                        :class="{
                          active: chatFontPreferences.fontFamily === font,
                        }"
                        :style="{
                          fontFamily: resolveChatFontFamilyValue(font),
                        }"
                        @click="selectFontFamily(font)"
                      >
                        <span class="gs-font-item-copy">
                          <span class="gs-font-item-name">{{
                            getChatFontDisplayName(font)
                          }}</span>
                          <span
                            v-if="getChatFontSecondaryName(font)"
                            class="gs-font-item-meta"
                            >{{ getChatFontSecondaryName(font) }}</span
                          >
                        </span>
                      </UiButton>
                      <div
                        v-if="filteredSystemFonts.length === 0"
                        class="gs-font-status"
                      >
                        {{ $t("settings.general.font.noMatch") }}
                      </div>
                    </div>
                  </div>
                </template>
              </UiPageTeleport>
            </div>
          </section>

          <section class="gs-font-size-card">
            <span class="gs-control-title">{{ $t("settings.general.font.sizeTitle") }}</span>
            <div
              class="gs-font-preview"
              :style="{
                fontSize: `${chatFontPreferences.fontSize}px`,
                fontFamily: currentFontFamilyStyle,
              }"
            >
              <span class="gs-font-preview-text">{{
                $t("settings.general.font.previewSample")
              }}</span>
              <span class="gs-font-size-value"
                >{{ chatFontPreferences.fontSize }}px</span
              >
            </div>

            <div class="gs-font-slider" :style="fontSliderStyle">
              <UiInput as-child
                ><input
                  class="gs-font-slider-input"
                  type="range"
                  :min="fontSliderMin"
                  :max="fontSliderMax"
                  step="1"
                  :value="chatFontPreferences.fontSize"
                  :disabled="savingFont"
                  :aria-label="$t('settings.general.font.sizeTitle')"
                  @input="onFontSizeInput"
                  @change="onFontSizeChange"
              /></UiInput>
              <div class="gs-font-slider-ticks" aria-hidden="true">
                <span
                  v-for="tick in fontSizeTicks"
                  :key="tick.px"
                  class="gs-font-slider-tick"
                  :class="{ active: chatFontPreferences.fontSize === tick.px }"
                  :style="{ left: `${chatFontSizeToPercent(tick.px)}%` }"
                >
                  <span class="gs-font-slider-tick-mark" />
                  <span class="gs-font-slider-tick-label">{{
                    $t(tick.labelKey)
                  }}</span>
                </span>
              </div>
              <div class="gs-font-slider-scale">
                <span>{{ fontSliderMin }}</span>
                <span>{{ fontSliderMax }}</span>
              </div>
            </div>
          </section>
      </div>
      <div v-else-if="activeSectionId === 'privacy'" class="gs-detail-shell" :aria-busy="redactionBusy">
        <section class="gs-control-card">
          <div class="gs-control-copy">
            <span class="gs-control-title">{{ $t("settings.general.privacy.title") }}</span>
            <p class="gs-control-hint">{{ $t("settings.general.privacy.description") }}</p>
            <p v-if="!redaction && !redactionBusy" class="gs-permission-status" role="alert">
              {{ $t("settings.general.privacy.loadFailed") }}
            </p>
          </div>
          <UiSwitch v-if="redaction"
            :model-value="redaction.enabled"
            :aria-label="$t('settings.general.privacy.title')"
            :disabled="redactionBusy"
            @update:model-value="savePrivacyRedaction"
          />
          <span v-else-if="redactionBusy" class="gs-control-hint" role="status">{{ $t("common.loading") }}</span>
          <UiButton v-else variant="secondary" size="sm" @click="loadPrivacyRedaction">
            {{ $t("common.retry") }}
          </UiButton>
        </section>
        <div class="gs-note-card" aria-live="polite">
          <template v-if="redactionFields.length">
            <span class="gs-note-title">{{ $t("settings.general.privacy.fieldsTitle") }}</span>
            <ul class="gs-redaction-fields">
              <UiBadge v-for="field in redactionFields" :key="field" as="li" variant="secondary">{{ field }}</UiBadge>
            </ul>
          </template>
          <p>{{ $t("settings.general.privacy.limits") }}</p>
        </div>
        <RecentRedactions
          v-if="redaction?.enabled && !redactionBusy && activeSectionId === 'privacy' && pageInteractive"
        />
      </div>
      <div v-else-if="activeSectionId === 'execution'" class="gs-detail-shell">
        <p class="gs-detail-desc">{{ $t("settings.general.execution.description") }}</p>
          <section class="gs-control-card gs-subagents">
            <div class="gs-control-copy">
              <span class="gs-control-title">{{ $t('settings.general.execution.subagents') }}</span>
              <p class="gs-control-hint">{{ $t('settings.general.execution.hints.' + subagents.mode) }}</p>
              <UiButton v-if="subagents.mode !== 'off'" variant="ghost" size="xs" type="button"
                class="gs-limit-disclosure" :aria-expanded="showParallelLimit" @click="showParallelLimit = !showParallelLimit">
                {{ $t('settings.general.execution.limitCount', { count: subagents.maxParallel }) }}
                <span v-if="subagents.sharedMaxParallel">· {{ $t('team.sharedBrief', { n: subagents.sharedMaxParallel }) }}</span>
                <ChevronDown aria-hidden="true" />
              </UiButton>
            </div>
            <UiNativeSelect as-child>
              <select class="gs-subagent-mode" :aria-label="$t('settings.general.execution.subagents')"
                :disabled="savingExecution" :value="subagents.mode"
                @change="saveSubagents({ mode: ($event.target as HTMLSelectElement).value as SubagentOptions['mode'] })">
                <option v-for="mode in SUBAGENT_MODES" :key="mode" :value="mode">
                  {{ $t('settings.general.execution.modes.' + mode) }}
                </option>
              </select>
            </UiNativeSelect>
            <div v-if="showParallelLimit && subagents.mode !== 'off'" class="gs-subagent-limit">
              <div class="gs-control-copy">
                <span class="gs-control-title">{{ $t('settings.general.execution.limit') }}</span>
                <p class="gs-control-hint">{{ $t('settings.general.execution.limitHint') }}</p>
              </div>
              <NumberStepper editable :model-value="subagents.maxParallel" :max="MAX_SUBAGENT_PARALLELISM"
                :disabled="savingExecution" :label="$t('settings.general.execution.limit')"
                :decrease-label="$t('settings.general.execution.decrease')" :increase-label="$t('settings.general.execution.increase')"
                @update:model-value="saveSubagents({ maxParallel: $event })" />
            </div>
            <div v-if="showParallelLimit && subagents.mode !== 'off'" class="gs-subagent-limit gs-shared-limit">
              <div class="gs-control-copy">
                <span class="gs-control-title">{{ $t('team.sharedLimit') }}</span>
                <p class="gs-control-hint">{{ $t('team.sharedHint') }}</p>
              </div>
              <div class="flex shrink-0 items-center gap-3">
                <NumberStepper v-if="subagents.sharedMaxParallel" editable :model-value="subagents.sharedMaxParallel"
                  :max="MAX_SUBAGENT_PARALLELISM" :disabled="savingExecution" :label="$t('team.sharedLimit')"
                  :decrease-label="$t('settings.general.execution.decrease')" :increase-label="$t('settings.general.execution.increase')"
                  @update:model-value="saveSubagents({ sharedMaxParallel: $event })" />
                <UiSwitch :model-value="!!subagents.sharedMaxParallel" :disabled="savingExecution"
                  :aria-label="$t('team.sharedLimit')" @update:model-value="saveSubagents({ sharedMaxParallel: $event ? subagents.maxParallel : undefined })" />
              </div>
            </div>
          </section>
          <section class="gs-control-card">
            <div class="gs-control-copy">
              <span class="gs-control-title">{{
                $t("settings.general.execution.notifyTitle")
              }}</span>
              <p class="gs-control-hint">
                {{ $t("settings.general.execution.notifyHint") }}
              </p>
            </div>
            <UiSwitch
              :disabled="savingExecution"
              :model-value="executionPreferences.notifyOnTaskComplete"
              :aria-label="
                executionPreferences.notifyOnTaskComplete
                  ? $t('settings.general.execution.notifyOff')
                  : $t('settings.general.execution.notifyOn')
              "
              @update:model-value="toggleTaskNotificationPreference"
            />
          </section>

          <DesktopNotificationSettings />

          <section class="gs-control-card">
            <div class="gs-control-copy">
              <span class="gs-control-title">{{
                $t("settings.general.execution.computerUseTitle")
              }}</span>
              <p class="gs-control-hint">
                {{ $t("settings.general.execution.computerUseHint") }}
              </p>
              <span v-if="computerUsePermissions?.platform === 'darwin'" class="gs-permission-status"
                :class="{ granted: computerUsePermissions.granted }" role="status">
                {{ computerUsePermissions.inactive?.length ? $t("computerPermissions.inactive") : $t("computerPermissions.progress", { count: grantedCount }) }}
              </span>
            </div>
            <UiButton v-if="!computerUsePermissions || computerUsePermissions.platform === 'darwin'"
              variant="secondary" size="sm" type="button" class="gs-permission-btn" aria-haspopup="dialog"
              @click="computerPermissionDialogOpen = true"
            >
              {{ $t(computerUsePermissions?.granted === false && !computerUsePermissions.inactive?.length ? 'settings.general.execution.computerUseGrant' : 'computerPermissions.manage') }}
            </UiButton>
            <span v-else class="gs-permission-status granted">{{ $t('settings.general.execution.computerUseGranted') }}</span>
            <ComputerUsePermissionDialog v-if="computerPermissionDialogOpen" @close="computerPermissionDialogOpen = false" />
          </section>
      </div>
      <div v-else-if="activeSectionId === 'language'" class="gs-detail-shell">
        <p class="gs-detail-desc">{{ $t("settings.general.language.description") }}</p>
          <div class="gs-language-grid">
            <UiButton
              v-for="option in languageOptions"
              :key="option.id"
              variant="card"
              size="row"
              class="gs-language-card"
              :class="{ active: languagePreference === option.id }"
              :aria-pressed="languagePreference === option.id"
              :disabled="savingLanguage"
              @click="selectLanguage(option.id)"
            >
              <span class="gs-language-visual" aria-hidden="true">{{ option.sample }}</span>
              <span class="gs-choice-title">
                {{ $t(option.labelKey) }}
                <span class="gs-choice-check" aria-hidden="true">
                  <UiIcon v-if="languagePreference === option.id" name="check" />
                </span>
              </span>
              <span class="gs-control-hint">{{ $t(option.descKey) }}</span>
            </UiButton>
          </div>
      </div>
      <div v-else-if="activeSectionId === 'transfer'" class="gs-detail-shell">
        <p class="gs-detail-desc">{{ $t("settings.general.transfer.description") }}</p>
          <div class="gs-transfer-grid">
            <UiButton
              variant="card"
              size="row"
              class="gs-transfer-card"
              :disabled="exporting || importing"
              @click="exportConfig"
            >
              <span class="gs-transfer-icon"><UiIcon name="arrow-down-to-line" /></span>
              <strong class="gs-transfer-title">{{
                $t("settings.general.transfer.exportTitle")
              }}</strong>
              <p class="gs-transfer-text">
                {{ $t("settings.general.transfer.exportText") }}
              </p>
              <span class="gs-transfer-action">{{
                exporting
                  ? $t("settings.general.transfer.exportActionBusy")
                  : $t("settings.general.transfer.exportAction")
              }}</span>
            </UiButton>

            <UiButton
              variant="card"
              size="row"
              class="gs-transfer-card"
              :disabled="exporting || importing"
              @click="importConfig"
            >
              <span class="gs-transfer-icon"><UiIcon name="arrow-up-from-line" /></span>
              <strong class="gs-transfer-title">{{
                $t("settings.general.transfer.importTitle")
              }}</strong>
              <p class="gs-transfer-text">
                {{ $t("settings.general.transfer.importText") }}
              </p>
              <span class="gs-transfer-action">{{
                importing
                  ? $t("settings.general.transfer.importActionBusy")
                  : $t("settings.general.transfer.importAction")
              }}</span>
            </UiButton>
          </div>

          <div class="gs-note-grid">
            <article class="gs-note-card">
              <span class="gs-note-title">{{
                $t("settings.general.transfer.noteIncludedTitle")
              }}</span>
              <p>{{ $t("settings.general.transfer.noteIncludedText") }}</p>
            </article>
            <article class="gs-note-card">
              <span class="gs-note-title">{{
                $t("settings.general.transfer.noteExcludedTitle")
              }}</span>
              <p>{{ $t("settings.general.transfer.noteExcludedText") }}</p>
            </article>
          </div>
      </div>
      <CliInstallPanel v-else-if="activeSectionId === 'cli'" :installer="cliInstaller" />
      <AboutUpdatesPanel v-else-if="activeSectionId === 'about'" active @open-web-link="emit('openWebLink', $event)" />
    </GeneralSettingsList>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.gs-root {
  container: general / inline-size;
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  gap: 14px;
  padding: 20px clamp(14px, 3vw, 24px) 0;
  color: var(--ui-ink);
}

.gs-header {
  display: flex;
  align-items: center;
  min-height: 32px;
}

.gs-title {
  margin: 0;
  @apply text-ui-title font-semibold;
}

.gs-feedback {
  position: absolute;
  z-index: 2;
  inset: auto 24px 24px auto;
  max-width: min(calc(100% - 48px), 460px);
  max-height: 40%;
  overflow-wrap: anywhere;
  overflow: auto;
  margin: 0;
  padding: 10px 14px;
  @apply text-ui-body rounded-[var(--ui-radius-control)] bg-ui-floating shadow-(--ui-shadow-floating);
}

.gs-detail-shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  max-width: 980px;
  gap: 14px;
}

.gs-detail-desc,
.gs-control-hint,
.gs-note-card p,
.gs-transfer-text {
  margin: 0;
  overflow-wrap: anywhere;
  @apply text-ui-caption text-ui-muted;
}

.gs-detail-desc {
  @apply text-ui-body;
}

.gs-transfer-grid,
.gs-note-grid,
.gs-palette-grid,
.gs-theme-grid,
.gs-language-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.gs-transfer-grid,
.gs-note-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.gs-palette-grid {
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.gs-palette-grid > .gs-control-title,
.gs-theme-grid > .gs-control-title {
  grid-column: 1 / -1;
}

.gs-palette-card {
  min-width: 0;
  padding: 10px 12px;
  overflow-wrap: anywhere;
  @apply font-medium;
}

.gs-palette-swatch {
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  corner-shape: round;
  background:
    radial-gradient(circle, var(--swatch-primary) 0 32%, transparent 35%),
    linear-gradient(135deg, var(--swatch-light) 49%, var(--swatch-dark) 51%);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-ink) 14%, transparent);
}

.gs-palette-card .gs-choice-check {
  margin-left: auto;
}

.gs-theme-card,
.gs-language-card,
.gs-transfer-card,
.gs-control-card,
.gs-font-size-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 16px;
  background: var(--ui-surface);
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-panel);
}

.gs-transfer-card:hover:not(:disabled),
.gs-palette-card:hover:not(:disabled),
.gs-theme-card:hover:not(:disabled),
.gs-language-card:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--ui-accent-ink) 52%, transparent);
}

.gs-theme-card,
.gs-language-card {
  align-items: stretch;
}

.gs-palette-card.active,
.gs-theme-card.active,
.gs-language-card.active {
  border-color: var(--ui-accent-ink);
}

.gs-choice-title {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  @apply text-ui-section font-semibold;
}

.gs-choice-check {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  flex: none;
  border: 1px solid var(--ui-check-border);
  border-radius: 50%;
  corner-shape: round;
}

.active .gs-choice-check {
  color: white;
  border-color: transparent;
  background: var(--ui-primary);
}

.gs-theme-visual,
.gs-language-visual {
  display: grid;
  overflow: hidden;
  border-radius: var(--ui-radius-sm);
  border: 1px solid var(--ui-stroke);
}

.gs-language-visual {
  place-items: center;
  height: 64px;
  color: var(--ui-ink);
  background: var(--ui-content-surface);
  @apply text-ui-title font-medium;
}

.gs-theme-visual {
  height: 92px;
}

.gs-theme-window {
  grid-area: 1 / 1;
  display: grid;
  grid-template-columns: 28% minmax(0, 1fr);
  background: var(--swatch-light);
  color: color-mix(in srgb, var(--swatch-dark) 20%, var(--swatch-light));
  --preview-surface: color-mix(in srgb, var(--swatch-dark) 6%, var(--swatch-light));
  --preview-accent: var(--swatch-primary);
}

.gs-theme-window.tone-dark {
  background: var(--swatch-dark);
  color: color-mix(in srgb, var(--swatch-light) 23%, var(--swatch-dark));
  --preview-surface: color-mix(in srgb, var(--swatch-light) 8%, var(--swatch-dark));
  --preview-accent: color-mix(in srgb, var(--swatch-light) 38%, var(--swatch-primary));
}

/* The system option combines the same two previews at their midpoint. */
.gs-theme-window + .gs-theme-window {
  clip-path: inset(0 0 0 50%);
}

.gs-preview-nav,
.gs-preview-chat {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 14%;
}

.gs-preview-nav {
  background: var(--preview-surface);
}

.gs-preview-nav span,
.gs-preview-chat span {
  height: 5px;
  background: currentColor;
  border-radius: var(--ui-radius-xs);
}

.gs-preview-nav span:first-child,
.gs-preview-chat span:first-child {
  background: var(--preview-accent);
}

.gs-preview-nav span:last-child {
  width: 70%;
}

.gs-preview-chat {
  padding: 14px 10%;
}

.gs-preview-chat span:first-child {
  align-self: end;
  width: 58%;
  height: 10px;
}

.gs-preview-chat span:nth-child(2) {
  width: 78%;
  height: 14px;
}

.gs-preview-chat span:last-child {
  margin-top: auto;
  background: var(--preview-surface);
  height: 13px;
}

.gs-control-card {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.gs-control-card.gs-subagents {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  row-gap: 12px;
}
.gs-limit-disclosure {
  color: var(--ui-accent-ink);
  justify-self: start;
  align-self: flex-start;
  padding: 2px 6px;
  height: auto;
  margin-left: -6px;
}
.gs-limit-disclosure:has(span) { flex-wrap:wrap; justify-content:flex-start; white-space:normal; }
.gs-limit-disclosure[aria-expanded=true] svg { transform: rotate(180deg); }
.gs-subagent-limit {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--ui-stroke);
}
@container general (max-width: 460px) {
  .gs-control-card.gs-subagents { grid-template-columns: minmax(0, 1fr); }
  .gs-subagent-limit { flex-wrap: wrap; }
}

.gs-control-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.gs-control-title,
.gs-note-title,
.gs-transfer-title {
  @apply text-ui-body font-semibold;
}

.gs-permission-status {
  @apply text-ui-caption;
  color: var(--app-warning);
}

.gs-permission-status.granted {
  color: var(--ui-online-badge-text);
}

.gs-redaction-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
}

.gs-transfer-card {
  align-items: flex-start;
  text-align: left;
}

.gs-transfer-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--ui-radius-sm);
  color: var(--ui-accent-ink);
  background: var(--app-accent-soft);
}

.gs-transfer-action {
  margin-top: auto;
  padding-top: 6px;
  @apply text-ui-accent text-ui-body font-medium;
}

.gs-note-card {
  display: grid;
  align-content: start;
  gap: 6px;
  padding: 4px 16px;
}

.gs-font-picker {
  position: relative;
  width: min(42%, 250px);
  flex-shrink: 0;
}

.gs-font-trigger {
  width: 100%;
  gap: 10px;
  text-align: left;
  border: 1px solid var(--app-border-strong);
}

.gs-font-trigger:hover:not(:disabled),
.gs-font-trigger[aria-expanded="true"] {
  border-color: var(--ui-accent-ink);
}

.gs-font-trigger:disabled {
  opacity: 0.7;
  @apply cursor-default;
}

.gs-font-trigger-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption;
}

.gs-font-trigger-caret {
  @apply text-muted-foreground text-ui-caption;
}

.gs-font-size-value {
  flex-shrink: 0;
  min-width: 56px;
  @apply text-right;
  font-variant-numeric: tabular-nums;
  @apply text-ui-caption font-semibold text-muted-foreground;
}

.gs-font-preview {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 16px 18px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-card)] [background:var(--app-panel-muted)] text-(--app-text-strong);
  line-height: 1.5;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
  /* font-size + font-family are bound inline so the preview reflects the live
     slider value and chosen family in real time. */
}

.gs-font-preview-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis;
}

/* Slider — macOS-style: a thin track with a filled portion, a circular thumb,
   and labelled recommended ticks (小/中/大) at 14/16/18px. The input itself is
   transparent; the track fill is drawn via ::-webkit-slider-runnable-track
   reading --gs-font-slider-progress. */
.gs-font-slider {
  position: relative;
  padding: 6px 0 0;
}

.gs-font-slider-input {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 28px;
  background: transparent;
  @apply cursor-pointer;
  margin: 0;
}

.gs-font-slider-input:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: 2px;
}

.gs-font-slider-input::-webkit-slider-runnable-track {
  height: 4px;
  @apply rounded-[999px]; corner-shape: round;
  background: linear-gradient(
    to right,
    var(--app-accent) 0%,
    var(--app-accent) var(--gs-font-slider-progress, 50%),
    rgba(148, 163, 184, 0.28) var(--gs-font-slider-progress, 50%),
    rgba(148, 163, 184, 0.28) 100%
  );
}

.gs-font-slider-input::-moz-range-track {
  height: 4px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(148, 163, 184, 0.28);
}

.gs-font-slider-input::-moz-range-progress {
  height: 4px;
  @apply rounded-[999px] [background:var(--app-accent)]; corner-shape: round;
}

.gs-font-slider-input::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 18px;
  height: 18px;
  margin-top: -7px;
  @apply rounded-[999px]; corner-shape: round;
  background: #fff;
  border: 1px solid rgba(148, 163, 184, 0.4);
  box-shadow: none;
  transition: transform 0.12s ease;
}

.gs-font-slider-input:hover::-webkit-slider-thumb {
  transform: scale(1.08);
}

.gs-font-slider-input::-moz-range-thumb {
  width: 18px;
  height: 18px;
  @apply rounded-[999px]; corner-shape: round;
  background: #fff;
  border: 1px solid rgba(148, 163, 184, 0.4);
  box-shadow: none;
}

.gs-font-slider-input:disabled {
  opacity: 0.6;
  @apply cursor-default;
}

/* Tick marks sit on the track; labels hang below. Only the recommended points
   (14/16/18) get a label. */
.gs-font-slider-ticks {
  position: relative;
  height: 0;
  margin-top: 2px;
}

.gs-font-slider-tick {
  position: absolute;
  top: 0;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  pointer-events: none;
}

.gs-font-slider-tick-mark {
  width: 2px;
  height: 7px;
  @apply rounded-[var(--ui-radius-xs)];
  background: rgba(148, 163, 184, 0.5);
  transition: background 0.12s ease;
}

.gs-font-slider-tick.active .gs-font-slider-tick-mark {
  @apply [background:var(--app-accent)];
}

.gs-font-slider-tick-label {
  @apply text-ui-caption text-muted-foreground whitespace-nowrap;
}

.gs-font-slider-tick.active .gs-font-slider-tick-label {
  @apply text-ui-accent font-semibold;
}

.gs-font-slider-scale {
  display: flex;
  justify-content: space-between;
  margin-top: 22px;
  @apply text-ui-caption text-(--app-text-faint);
  font-variant-numeric: tabular-nums;
}

@container general (max-width: 720px) {
  .gs-palette-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@container general (max-width: 340px) {
  .gs-palette-grid { grid-template-columns: minmax(0, 1fr); }
}

@container general (max-width: 650px) {
  .gs-theme-card,
  .gs-language-card {
    padding: 12px;
  }
}

@container general (max-width: 500px) {
  .gs-transfer-grid,
  .gs-note-grid,
  .gs-theme-grid,
  .gs-language-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .gs-theme-card,
  .gs-language-card {
    display: grid;
    grid-template-columns: minmax(88px, 30%) minmax(0, 1fr);
    align-items: center;
    gap: 4px 12px;
  }

  .gs-theme-visual,
  .gs-language-visual {
    grid-row: 1 / 3;
    height: 70px;
  }

  .gs-language-visual {
    @apply text-ui-body;
  }

  .gs-preview-chat,
  .gs-preview-nav {
    padding-block: 9px;
    gap: 6px;
  }

  .gs-choice-title {
    margin: 0;
    align-self: end;
  }

  .gs-control-hint {
    align-self: start;
  }

  .gs-font-family-card,
  .gs-control-card:has(.gs-permission-btn) {
    flex-direction: column;
    align-items: stretch;
  }

  .gs-permission-btn {
    align-self: start;
  }

  .gs-font-picker {
    width: 100%;
  }
}
</style>

<!-- Non-scoped: the font dropdown is Teleport-ed to <body>, so these rules must
     not be scoped or they would not match the teleported nodes. Class names are
     prefixed (gs-font-*) to avoid collisions. -->
<style>
@reference '../../../tailwind.css';

.gs-font-backdrop {
  position: fixed;
  inset: 0;
  z-index: calc(var(--multi-select-panel-z-index, 10000) - 1);
}

.gs-font-panel {
  z-index: var(--multi-select-panel-z-index, 10000);
  display: flex;
  flex-direction: column;
  max-height: 320px;
  overflow: hidden;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-card)] [background:var(--app-panel-strong)];
}

.gs-font-search {
  margin: 8px;
}

.gs-font-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 8px 8px;
  overflow-y: auto;
}

.gs-font-item {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 8px 10px;
  @apply cursor-pointer;
  transition: background 0.12s ease;
}

.gs-font-item-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption;
}

.gs-font-item-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.gs-font-item-meta {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption text-(--app-text-faint);
  line-height: 1.2;
}

.gs-font-item-default {
  @apply text-muted-foreground;
  font-style: italic;
}

.gs-font-status {
  padding: 12px;
  @apply text-muted-foreground text-ui-caption text-center;
}
</style>

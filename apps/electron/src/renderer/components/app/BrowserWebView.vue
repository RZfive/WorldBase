<script setup lang="ts">
import { assertPageAction, assertPageTarget, pageReadExpression, requirePageTarget } from '../../../shared/page-automation-security.js'
import { ArrowRight, Check, ChevronDown, ChevronUp, CircleAlert, Copy, Globe, Minus, Plus, Search, X } from '@lucide/vue'
import { browserAddress, browserLoadErrorCode, createBrowserFinder, nextZoomPercent, type BrowserFindGuest } from './browser-controls'
import { dispatchGuestPointer, interruptibleDelay, type AutomationPointer, type GuestPoint } from './browser-pointer'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiIconText from '../ui/icon/UiIconText.vue'
import UiFloatingSurface from '../ui/popover/FloatingSurface.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { usePageInteraction } from '../ui/page-interaction'
import { computed, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { resolveProjectIcon } from "../../utils/project-icon";
import { normalizeWebUrlInput } from "../../utils/web-app";
import { watchSystemThemeChange } from "../../utils/theme";
import type {
  BrowserAutomationAction,
  BrowserAutomationArticle,
  BrowserAutomationActionResult,
  BrowserAutomationConsoleEntry,
  BrowserAutomationDiagnostics,
  BrowserAutomationEmulateAction,
  BrowserAutomationNetworkEntry,
  BrowserAutomationPageError,
  BrowserAutomationScreenshot,
  BrowserAutomationSearchResults,
  BrowserAutomationSnapshot,
  BrowserAutomationSnapshotElement,
  BrowserAutomationSnapshotFormField,
  BrowserPageContextMenuPayload,
} from "../../../shared/page-automation-types.js";
import { findSearchExtractPreset } from "../../../shared/search-extract-presets.js";

interface BrowserAppStatePayload {
  appId: string;
  url: string;
  title: string;
  icon?: string;
}

interface BrowserContextMenuPayload {
  appId: string;
  x: number;
  y: number;
}

interface BrowserContextElementInfo {
  selector: string;
  tag: string;
  text: string;
}

export interface BrowserContextAddPayload {
  kind: "selection" | "element";
  url: string;
  title: string;
  text: string;
  selector?: string;
  tag?: string;
}

interface PageContextMenuState {
  visible: boolean;
  x: number;
  y: number;
  hasSelection: boolean;
  hasElement: boolean;
  hasLink: boolean;
  copied: boolean;
}

interface NativeImageLike {
  toDataURL: () => string;
  getSize: () => { width: number; height: number };
  resize?: (options: { width?: number; height?: number; quality?: "good" | "better" | "best" }) => NativeImageLike;
}

interface WebviewLikeElement extends HTMLElement, BrowserFindGuest {
  stop?: () => void;
  setZoomFactor?: (factor: number) => void;
  src: string;
  getURL: () => string;
  loadURL?: (url: string) => Promise<void> | void;
  reload?: () => void;
  reloadIgnoringCache?: () => void;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  isLoading?: () => boolean;
  getZoomFactor?: () => number;
  getWebContentsId?: () => number;
  setAudioMuted?: (muted: boolean) => void;
  capturePage?: () => Promise<NativeImageLike>;
  sendInputEvent?: (event: Record<string, unknown>) => Promise<void> | void;
  executeJavaScript?: <T>(code: string, userGesture?: boolean) => Promise<T>;
}

const props = withDefaults(defineProps<{
  appId: string;
  url: string;
  title: string;
  icon?: string;
  hideBar?: boolean;
  compactAppBar?: boolean;
  closable?: boolean;
  allowPopups?: boolean;
  backgroundHost?: boolean;
  chatContextActions?: boolean;
  interactive?: boolean;
  manualControl?: boolean;
}>(), {
  allowPopups: true,
  backgroundHost: false,
  chatContextActions: true,
  interactive: true,
  manualControl: undefined,
});

const emit = defineEmits<{
  (e: "stateChange", payload: BrowserAppStatePayload): void;
  (e: "loadSettled"): void;
  (e: "showAppBar"): void;
  (e: "contextMenu", payload: BrowserContextMenuPayload): void;
  (e: "contextAdd", payload: BrowserContextAddPayload): void;
  (e: "aiOperateRequest"): void;
  (e: "automation-pointer", payload: AutomationPointer): void;
  (e: "close"): void;
}>();

const { t } = useI18n();
const pageInteractive = usePageInteraction();
const tabActive = ref(true);
// A shared guest is view-only until the user takes control. Regular browser
// tabs omit manualControl and keep their normal input behaviour.
const watchOnly = computed(() => props.backgroundHost ? props.manualControl !== true : props.manualControl === false);
const canInteract = computed(() => !watchOnly.value && props.interactive && pageInteractive.value && tabActive.value);
const webviewRef = ref<WebviewLikeElement | null>(null);
const automationPointer = ref<(AutomationPointer & { serial: number; flipX: boolean; flipY: boolean }) | null>(null);
let pointerSerial = 0;
let pointerTimer: ReturnType<typeof setTimeout> | undefined;

function showAutomationPointer(point: GuestPoint, phase: AutomationPointer["phase"]) {
  const view = webviewRef.value;
  if (!view || props.manualControl === true || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  const pointer = { x: point.x, y: point.y, width: view.clientWidth, height: view.clientHeight, phase };
  emit("automation-pointer", pointer);
  if (!props.interactive || !tabActive.value) return;
  const stage = view.parentElement;
  const x = point.x + view.offsetLeft;
  const y = point.y + view.offsetTop;
  automationPointer.value = {
    ...pointer, x, y, serial: ++pointerSerial,
    flipX: point.x + 48 > pointer.width || Boolean(stage && x + 48 > stage.scrollLeft + stage.clientWidth),
    flipY: point.y + 40 > pointer.height || Boolean(stage && y + 40 > stage.scrollTop + stage.clientHeight),
  };
  clearTimeout(pointerTimer);
  pointerTimer = setTimeout(() => { automationPointer.value = null; }, 1400);
}

watch([() => props.manualControl, () => props.interactive, tabActive], () => {
  automationPointer.value = null;
  clearTimeout(pointerTimer);
});
const addressInputRef = ref<HTMLInputElement | null>(null);
const currentUrl = ref(props.url);
const currentTitle = ref(props.title);
const currentIcon = ref(props.icon);
const addressInput = ref(props.url === "about:blank" ? "" : props.url);
const navigationBackAvailable = ref(false);
const navigationForwardAvailable = ref(false);

// Keep the initial src stable. Mirroring every guest URL back into :src can
// re-issue history, redirect, and same-page navigations already made by Electron.
const initialSrc = props.url;
const loadingPage = ref(false);
const failedPage = ref<{ url: string; code: string; crashed: boolean } | null>(null);
const invalidAddress = ref(false);
const zoomPercent = ref(100);
const activeTool = ref<"find" | "zoom" | null>(null);
const findInput = ref<HTMLInputElement | null>(null);
const findButton = ref<{ $el: HTMLElement } | null>(null);
const finder = createBrowserFinder(() => webviewRef.value);
const findQuery = computed({ get: () => finder.state.text, set: finder.input });
const notice = ref("");
const pendingAddress = ref("");
let noticeTimeout: ReturnType<typeof setTimeout> | undefined;
let navigationSerial = 0;
// Unlike navigationSerial, this changes only on a committed top-level document.
// Even a reload of the exact same URL invalidates the previous element refs.
let documentVersion = 0;

function flash(message: string) {
  clearTimeout(noticeTimeout);
  notice.value = message;
  noticeTimeout = setTimeout(() => { notice.value = ""; }, 1800);
}

async function focusAddress() {
  if (!canInteract.value) return;
  if (compactHome.value) {
    emit("showAppBar");
    await nextTick();
    if (!canInteract.value) return;
  }
  addressInputRef.value?.focus({ preventScroll: true });
  addressInputRef.value?.select();
}

function closeTool() {
  activeTool.value = null;
  finder.clear();
}

function toggleTool(tool: "find" | "zoom") {
  if (!canInteract.value) return;
  const open = activeTool.value !== tool;
  closeTool();
  if (!open) return;
  activeTool.value = tool;
  if (tool === "find") void nextTick(() => {
    if (canInteract.value) findInput.value?.focus({ preventScroll: true });
  });
  else syncZoom();
}

function syncZoom() {
  const webview = webviewRef.value;
  if (webview && !props.hideBar) zoomPercent.value = Math.round(webviewZoomFactor(webview) * 100);
}

function changeZoom(direction: -1 | 0 | 1) {
  if (!canInteract.value) return;
  const webview = webviewRef.value;
  try {
    if (!webview?.setZoomFactor) throw new Error("Zoom unavailable");
    const next = nextZoomPercent(Math.round(webviewZoomFactor(webview) * 100), direction);
    webview.setZoomFactor(next / 100);
    zoomPercent.value = next;
  } catch {
    flash(t("chatUi.browserUiUnavailable"));
  }
}

function toolbarShortcut(event: KeyboardEvent) {
  if (!canInteract.value || event.defaultPrevented || event.isComposing || props.hideBar) return;
  const key = event.key.toLowerCase();
  if (event.metaKey || event.ctrlKey) {
    if (key === "l") focusAddress();
    else if (key === "f") {
      if (activeTool.value === "find") { findInput.value?.focus(); findInput.value?.select(); }
      else toggleTool("find");
    } else if (key === "r") reloadPage();
    else if (key === "0") changeZoom(0);
    else if (key === "+" || key === "=") changeZoom(1);
    else if (key === "-") changeZoom(-1);
    else return;
  } else if (event.altKey && (key === "arrowleft" || key === "arrowright")) {
    navigateHistory(key === "arrowleft" ? "back" : "forward");
  } else if (key === "escape" && activeTool.value) {
    const find = activeTool.value === "find";
    closeTool();
    if (find) findButton.value?.$el?.focus({ preventScroll: true });
  } else if (key === "escape" && loadingPage.value) stopLoading();
  else return;
  event.preventDefault();
  event.stopPropagation();
}

function findOnEnter(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  finder.search(!event.shiftKey);
}

function showLoadFailure(url: string, reason: unknown, crashed = false) {
  if (props.hideBar && !props.backgroundHost) return;
  navigationSerial++;
  loadingPage.value = false;
  pendingAddress.value = "";
  const safeUrl = normalizeWebUrlInput(url);
  failedPage.value = { url: safeUrl || "about:blank", code: browserLoadErrorCode(reason), crashed };
  closeTool();
  syncAddressInput();
}

function stopLoading() {
  if (!canInteract.value) return;
  const webview = webviewRef.value;
  if (!webview) return;
  try {
    if (!webview.stop) throw new Error("Stop unavailable");
    navigationSerial++;
    webview.stop();
    loadingPage.value = false;
    pendingAddress.value = "";
    syncFromWebview();
    flash(t("chatUi.browserUiStopped"));
  } catch {
    flash(t("chatUi.browserUiUnavailable"));
  }
}

async function copyUrl() {
  const text = failedPage.value?.url || pendingAddress.value || currentUrl.value;
  if (!text || text === "about:blank") return;
  try {
    await writeTextToClipboard(text);
    flash(t("chatUi.copied"));
  } catch {
    flash(t("chatUi.browserUiCopyFailed"));
  }
}

function navigateHistory(direction: "back" | "forward") {
  if (!canInteract.value) return;
  const webview = webviewRef.value;
  if (!webview || !canWebviewGo(webview, direction)) return;
  try {
    if (direction === "back") webview.goBack?.();
    else webview.goForward?.();
  } catch { /* Guest history may change while navigating. */ }
  syncFromWebview();
}
/** Optional AI device viewport; rendered as the webview's CSS box. */
const agentViewport = ref<{ width: number; height: number } | null>(null);

const MAX_DIAGNOSTICS_ENTRIES = 120;
const consoleBuffer: BrowserAutomationConsoleEntry[] = [];
const pageErrorBuffer: BrowserAutomationPageError[] = [];
let diagnosticsNavigationId = 0;
let diagnosticsNetworkClearedAt = 0;
let diagnosticsHookInstall: { key: string; promise: Promise<void> } | null = null;
const isAddressInputFocused = ref(false);
// Only the initial local app page can use the entire tab. Navigation,
// browser tools and failure recovery must keep their normal controls.
const compactHome = computed(() => {
  if (!props.compactAppBar || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(initialSrc)) return false;
  if (activeTool.value || failedPage.value || invalidAddress.value || isAddressInputFocused.value) return false;
  const home = initialSrc.replace(/\/$/, "");
  return [currentUrl.value, pendingAddress.value || currentUrl.value].every(url => url === home || url === home + "/");
});
const addressContextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  copied: false,
});
let addressContextMenuResetTimer: number | null = null;
let addressContextMenuVersion = 0;

const pageContextMenu = reactive<PageContextMenuState>({
  visible: false,
  x: 0,
  y: 0,
  hasSelection: false,
  hasElement: false,
  hasLink: false,
  copied: false,
});
/** Snapshot of the page content under the most recent right-click. */
let pageContextSnapshot: {
  selectionText: string;
  element: BrowserContextElementInfo | null;
  linkURL: string;
} | null = null;
let pageContextMenuResetTimer: number | null = null;
let pageContextMenuVersion = 0;
let browserPageContextMenuCleanup: (() => void) | null = null;

const resolvedIcon = computed(() =>
  // Viewing a background guest must not fetch its favicon in the shell's session.
  resolveProjectIcon("browser", props.backgroundHost ? undefined : currentIcon.value),
);

const ADDRESS_CONTEXT_MENU_WIDTH = 128;
const ADDRESS_CONTEXT_MENU_HEIGHT = 112;

function syncAddressInput(nextUrl = failedPage.value?.url || pendingAddress.value || currentUrl.value) {
  if (!isAddressInputFocused.value) {
    addressInput.value = nextUrl === "about:blank" ? "" : nextUrl;
  }
}

function loadUrlInWebview(nextUrl: string) {
  const webview = webviewRef.value;
  if (!webview) return;
  const serial = ++navigationSerial;
  failedPage.value = null;
  pendingAddress.value = nextUrl;
  syncAddressInput();
  const rejected = (error: unknown) => {
    if (serial !== navigationSerial || webviewRef.value !== webview) return;
    if (browserLoadErrorCode(error) === "ERR_ABORTED" || /\(-3\)/.test(String(error))) return;
    showLoadFailure(nextUrl, error);
  };

  try {
    if (typeof webview.loadURL === "function") {
      void Promise.resolve(webview.loadURL(nextUrl)).catch(rejected);
    } else {
      webview.src = nextUrl;
    }
  } catch (error) {
    // A newly attached webview may not expose loadURL until its guest exists.
    if (getWebContentsId() == null) webview.src = nextUrl;
    else rejected(error);
  }
}

function submitAddress() {
  if (!canInteract.value) return;
  const nextUrl = browserAddress(addressInput.value);
  invalidAddress.value = !nextUrl;
  if (!nextUrl) {
    addressInputRef.value?.focus();
    return;
  }
  addressInput.value = nextUrl;
  loadUrlInWebview(nextUrl);
  addressInputRef.value?.blur();
}

function handleAddressFocus(event: FocusEvent) {
  if (!canInteract.value) return;
  isAddressInputFocused.value = true;
  const input = event.target as HTMLInputElement | null;
  requestAnimationFrame(() => {
    if (canInteract.value && document.activeElement === input) input?.select();
  });
}

function handleAddressBlur() {
  isAddressInputFocused.value = false;
  invalidAddress.value = false;
  syncAddressInput();
}

function cancelAddressEdit(event: KeyboardEvent) {
  (event.target as HTMLInputElement | null)?.blur();
}

function hideAddressContextMenu() {
  addressContextMenuVersion++;
  addressContextMenu.visible = false;
  addressContextMenu.copied = false;
  if (addressContextMenuResetTimer != null) {
    window.clearTimeout(addressContextMenuResetTimer);
    addressContextMenuResetTimer = null;
  }
}

function openAddressContextMenu(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  if (!canInteract.value) return;
  hideAllContextMenus();
  isAddressInputFocused.value = true;
  addressInputRef.value?.focus({ preventScroll: true });
  addressContextMenu.visible = true;
  addressContextMenu.copied = false;
  addressContextMenu.x = Math.max(
    8,
    Math.min(event.clientX, window.innerWidth - ADDRESS_CONTEXT_MENU_WIDTH - 8),
  );
  addressContextMenu.y = Math.max(
    8,
    Math.min(event.clientY, window.innerHeight - ADDRESS_CONTEXT_MENU_HEIGHT - 8),
  );
}

async function writeTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.select();

  try {
    if (!document.execCommand("copy")) throw new Error("Copy unavailable");
  } finally {
    textarea.remove();
  }
}

function getAddressCopyText(): string {
  const input = addressInputRef.value;
  if (!input) return addressInput.value;
  const start = input.selectionStart ?? 0;
  const end = input.selectionEnd ?? start;
  return start !== end ? input.value.slice(start, end) : input.value;
}

async function copyAddressInputText() {
  if (!canInteract.value || !addressContextMenu.visible) return;
  const text = getAddressCopyText();
  if (!text) return;
  const menuVersion = addressContextMenuVersion;

  try {
    await writeTextToClipboard(text);
  } catch {
    if (menuVersion !== addressContextMenuVersion) return;
    flash(t("chatUi.browserUiCopyFailed"));
    hideAddressContextMenu();
    return;
  }
  if (menuVersion !== addressContextMenuVersion) return;
  addressContextMenu.copied = true;
  if (addressContextMenuResetTimer != null) window.clearTimeout(addressContextMenuResetTimer);
  addressContextMenuResetTimer = window.setTimeout(() => {
    hideAddressContextMenu();
  }, 650);
}

function insertTextIntoAddressInput(text: string) {
  const input = addressInputRef.value;
  if (!input) return;

  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  const nextValue = `${input.value.slice(0, start)}${text}${input.value.slice(end)}`;
  const nextCaret = start + text.length;
  addressInput.value = nextValue;
  input.value = nextValue;
  input.focus({ preventScroll: true });
  window.requestAnimationFrame(() => {
    if (canInteract.value && document.activeElement === input) input.setSelectionRange(nextCaret, nextCaret);
  });
}

async function pasteAddressInputText() {
  const input = addressInputRef.value;
  if (!canInteract.value || !addressContextMenu.visible || !input) return;
  const menuVersion = addressContextMenuVersion;

  input.focus({ preventScroll: true });

  try {
    if (navigator.clipboard?.readText) {
      const text = await navigator.clipboard.readText();
      if (text && menuVersion === addressContextMenuVersion) insertTextIntoAddressInput(text);
    } else {
      document.execCommand("paste");
    }
  } catch {
    if (menuVersion === addressContextMenuVersion) document.execCommand("paste");
  } finally {
    if (menuVersion === addressContextMenuVersion) hideAddressContextMenu();
  }
}

function selectAddressInputText() {
  const input = addressInputRef.value;
  if (!canInteract.value || !addressContextMenu.visible || !input) return;
  input.focus({ preventScroll: true });
  input.select();
  hideAddressContextMenu();
}

interface PageExecutionError extends Error {
  pageExecutionRawMessage?: string;
}

const PAGE_EXECUTION_ERROR_PREFIXES = [
  /^Error invoking remote method '[^']*':\s*/,
  /^Error invoking remote method "[^"]*":\s*/,
  /^Error:\s*/,
];

function cleanPageExecutionMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error ?? "");
  let previous = "";
  while (message !== previous) {
    previous = message;
    for (const prefix of PAGE_EXECUTION_ERROR_PREFIXES) {
      message = message.replace(prefix, "");
    }
  }
  return message.trim() || "Page execution failed.";
}

function pageExecutionRawMessage(error: unknown): string {
  if (error instanceof Error) {
    const raw = (error as PageExecutionError).pageExecutionRawMessage;
    return typeof raw === "string" ? raw : error.message;
  }
  return String(error ?? "");
}

async function executeInPage<T>(runner: string, payload?: unknown, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const webview = webviewRef.value;
  if (!webview || typeof webview.executeJavaScript !== "function") {
    throw new Error("Browser automation is unavailable for this page surface.");
  }

  const guest = requirePageTarget(getWebContentsId(), getURL(), window.location.origin)
  const serializedPayload = JSON.stringify(payload ?? null)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

  // The guest is another JS realm. Explicitly interrupt its pending waits so
  // that a deferred field cannot be filled after takeover or queue expiry.
  const cancellationEvent = signal ? "worldbase-cancel-" + crypto.randomUUID() : "";
  const cancel = () => {
    try {
      void webview.executeJavaScript?.(
        `window.dispatchEvent(new Event(${JSON.stringify(cancellationEvent)}))`, false,
      ).catch(() => {});
    } catch { /* The page was closed or replaced. */ }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = await webview.executeJavaScript<T>(
      `(async () => {
        if (location.origin !== ${JSON.stringify(guest.origin)}) throw new Error('Guest origin changed.');
        const payload = JSON.parse(${JSON.stringify(serializedPayload)});
        const cancellationEvent = ${JSON.stringify(cancellationEvent)};
        let cancelled = false;
        let interrupt;
        const stop = () => { cancelled = true; interrupt?.(); };
        const checkActive = () => { if (cancelled) throw new Error('Page action cancelled.'); };
        const pause = (ms) => new Promise(resolve => {
          checkActive();
          const timer = setTimeout(resolve, ms);
          interrupt = () => { clearTimeout(timer); resolve(); };
        }).then(() => { interrupt = undefined; checkActive(); });
        if (cancellationEvent) window.addEventListener?.(cancellationEvent, stop, { once: true });
        try {
          return await (async () => { ${runner} })();
        } finally {
          if (cancellationEvent) window.removeEventListener?.(cancellationEvent, stop);
        }
      })()`,
      false,
    );
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    const rawMessage = error instanceof Error ? error.message : String(error ?? "");
    const cleaned: PageExecutionError = new Error(cleanPageExecutionMessage(rawMessage));
    cleaned.pageExecutionRawMessage = rawMessage;
    throw cleaned;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: number | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = window.setTimeout(() => {
          const error = new Error(`${message} timed out after ${ms}ms.`);
          error.name = "TimeoutError";
          reject(error);
        }, ms);
      }),
    ]);
  } finally {
    if (timer != null) window.clearTimeout(timer);
  }
}

const PAGE_CAPTURE_TIMEOUT_MS = 12_000;
const SCREENSHOT_DEFAULT_TIMEOUT_MS = 15_000;
const SCREENSHOT_MIN_TIMEOUT_MS = 3_000;
const SCREENSHOT_MAX_TIMEOUT_MS = 30_000;
const SCREENSHOT_FULL_PAGE_TIMEOUT_MS = SCREENSHOT_DEFAULT_TIMEOUT_MS;
const SCREENSHOT_VIEWPORT_TIMEOUT_MS = SCREENSHOT_DEFAULT_TIMEOUT_MS;
const SCREENSHOT_RENDER_TIMEOUT_MS = 8_000;
const PAGE_ACTION_TIMEOUT_MS = 15_000;
const DIAGNOSTICS_HOOK_TIMEOUT_MS = 5_000;
const PAGE_WAIT_TIMEOUT_MAX_MS = 40_000;
const PAGE_WAIT_RETRY_DELAY_MS = 120;
const PAGE_WAIT_SUMMARY_TIMEOUT_MS = 1_000;
const PAGE_WAIT_TEXT_PREVIEW_LIMIT = 240;

const SNAPSHOT_TEXT_PREVIEW_LIMIT = 12000;
const SNAPSHOT_INTERACTIVE_ELEMENT_LIMIT = 96;
const SNAPSHOT_FORM_FIELD_LIMIT = 64;
const SNAPSHOT_ELEMENT_TEXT_LIMIT = 240;
const PAGE_CONTEXT_TEXT_LIMIT = 20000;

/** In-page helpers shared by the snapshot and context-menu capture runners. */
const PAGE_SCRIPT_HELPERS = `
    const interactiveSelector = 'a[href], area[href], button, input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [role="option"], [role="textbox"], [role="searchbox"], [role="slider"], [role="spinbutton"], [role="treeitem"], [contenteditable]:not([contenteditable="false"]), [onclick]';
    const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();

    const waitTextValues = (value) => {
      const values = Array.isArray(value) ? value : (value ? [value] : []);
      return values.map((text) => String(text || '')).filter(Boolean);
    };

    const describeWaitCondition = (value) => {
      const parts = [];
      if (value && value.selector) parts.push('selector="' + String(value.selector) + '"');
      if (value && value.ref) parts.push('ref="' + String(value.ref) + '"');
      const texts = waitTextValues(value && value.text);
      if (texts.length === 1) parts.push('text="' + texts[0] + '"');
      else if (texts.length > 1) parts.push('text matches one of ["' + texts.join('", "') + '"]');
      if (value && value.url) parts.push('url contains "' + String(value.url) + '"');
      if (value && value.state) parts.push('state="' + String(value.state) + '"');
      return parts.length > 0 ? parts.join(' + ') : 'the page';
    };

    const waitTimeoutMessage = (value, timeoutMs) => {
      const reportedTimeoutMs = Math.max(100, Number(value && value.reportTimeoutMs) || timeoutMs);
      const pageText = normalizeText(readableText(document.body)).slice(0, ${PAGE_WAIT_TEXT_PREVIEW_LIMIT});
      return 'wait_for timed out after ' + reportedTimeoutMs + 'ms waiting for ' + describeWaitCondition(value)
        + ' (url=' + location.href + ', title=' + (document.title || '')
        + (pageText ? ', page text starts: "' + pageText + '"' : '')
        + ')';
    };

    const normalizeReadableText = (value) => String(value || '')
      .replace(/\\r\\n?/g, '\\n')
      .replace(/[ \\t]+/g, ' ')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();

    // Same-origin child documents have their own DOM constructors and CSS
    // coordinate space. Keep all native input relative to the top viewport.
    const isKind = (element, name) => {
      const kind = element?.ownerDocument?.defaultView?.[name] || (name === 'Element' ? Element : globalThis[name]);
      return !!kind && element instanceof kind;
    };
    const rootOf = element => element.getRootNode?.() || document;
    const containingFrame = element => element.ownerDocument?.defaultView?.frameElement;
    const ownerBoundary = element => rootOf(element).host || containingFrame(element);
    const frameDocument = frame => {
      try {
        const doc = frame.contentDocument;
        return doc && doc.defaultView?.origin === location.origin ? doc : null;
      } catch { return null; }
    };
    const frameMetrics = frame => {
      const rect = frame.getBoundingClientRect();
      const sx = rect.width / (frame.offsetWidth || rect.width);
      const sy = rect.height / (frame.offsetHeight || rect.height);
      const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
      const left = frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      const top = frame.clientTop + (parseFloat(style.paddingTop) || 0);
      return { x: rect.left + left * sx, y: rect.top + top * sy, sx, sy };
    };
    const viewportRect = (element, clipFrames = false) => {
      let { x, y, width, height } = element.getBoundingClientRect();
      for (let frame = containingFrame(element); frame; frame = containingFrame(frame)) {
        if (clipFrames) {
          const view = frameDocument(frame)?.defaultView;
          if (!view) throw new Error('The frame changed while measuring the target.');
          width = Math.min(x + width, view.innerWidth) - Math.max(0, x);
          height = Math.min(y + height, view.innerHeight) - Math.max(0, y);
          x = Math.max(0, x);
          y = Math.max(0, y);
        }
        const metrics = frameMetrics(frame);
        x = x * metrics.sx + metrics.x;
        y = y * metrics.sy + metrics.y;
        width *= metrics.sx;
        height *= metrics.sy;
      }
      return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
    };
    const deepActiveElement = () => {
      let active = document.activeElement;
      for (let depth = 0; active && depth < 24; depth++) {
        const next = active.shadowRoot?.activeElement || (active.localName === 'iframe' && frameDocument(active)?.activeElement);
        if (!next || active === next) break;
        active = next;
      }
      return active;
    };
    const buildSelector = (element) => {
      if (!isKind(element, 'Element')) return null;
      if (element.id) return '#' + CSS.escape(element.id);

      const tokens = [
        ['data-testid', element.getAttribute('data-testid')],
        ['data-test', element.getAttribute('data-test')],
        ['data-id', element.getAttribute('data-id')],
        ['name', element.getAttribute('name')],
        ['aria-label', element.getAttribute('aria-label')],
        ['aria-labelledby', element.getAttribute('aria-labelledby')],
        ['placeholder', element.getAttribute('placeholder')],
        ['title', element.getAttribute('title')],
      ].filter((entry) => entry[1]);

      if (tokens.length > 0) {
        const [attribute, value] = tokens[0];
        return element.tagName.toLowerCase() + '[' + attribute + '="' + CSS.escape(value) + '"]';
      }

      const path = [];
      let node = element;
      while (isKind(node, 'Element') && path.length < 6) {
        let segment = node.tagName.toLowerCase();
        if (segment === 'html' || segment === 'body') {
          path.unshift(segment);
          break;
        }
        const parent = node.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
          if (siblings.length > 1) {
            segment += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
          }
        }
        path.unshift(segment);
        node = parent;
      }
      return path.join(' > ');
    };

    // Cloning a row also copies its data attributes. Bind each snapshot ref
    // to the original node so a replacement cannot inherit a pending click.
    const nodeRefs = window.__worldbaseNodeRefs ??= new WeakMap();
    const refFor = (element) => {
      if (!isKind(element, 'Element')) return null;
      let ref = nodeRefs.get(element);
      if (ref && element.getAttribute('data-worldbase-ref') === ref) return ref;
      const next = Number(window.__worldbaseRefSeq || 0) + 1;
      window.__worldbaseRefSeq = Number.isFinite(next) && next > 0 ? next : 1;
      ref = 'e' + window.__worldbaseRefSeq;
      nodeRefs.set(element, ref);
      element.setAttribute('data-worldbase-ref', ref);
      return ref;
    };

    const frameInfo = element => {
      const frame = containingFrame(element);
      return frame ? { frame: buildSelector(frame) } : {};
    };
    const protectedInRoot = (element) => {
      if (!element || !isKind(element, 'Element')) return true;
      const field = element.closest('input, textarea, select, [contenteditable], [role="textbox"]');
      if (element.closest('[hidden],[aria-hidden="true"],[inert],script,style,noscript,template,iframe,object,embed')) return true;
      if (!field) return false;
      const label = [field.name, field.id, field.autocomplete, field.getAttribute('aria-label'), field.getAttribute('placeholder')].join(' ');
      return field.matches('input[type="password"],input[type="hidden"],input[type="file"]') ||
        /password|passcode|secret|token|one.time.code|otp|cc.number|cc.csc|credit.card|api.key|验证码|密码|口令|密钥/i.test(label);
    };
    const protectedField = element => {
      if (protectedInRoot(element)) return true;
      for (let host = ownerBoundary(element); host; host = ownerBoundary(host)) {
        if (host.localName === 'iframe') {
          if (!frameDocument(host) || host.closest('[hidden],[inert],[aria-hidden="true"]')) return true;
        } else if (protectedInRoot(host)) return true;
      }
      return false;
    };
    const publicTarget = element => {
      if (protectedField(element) || !isElementVisible(element) ||
          (element.closest('label')?.control && protectedField(element.closest('label').control)) ||
          (element.closest('a[href],area[href]') && !['https:', 'http:'].includes(element.closest('a[href],area[href]').protocol))) {
        throw new Error('Protected or hidden page target.');
      }
      return element;
    };
    const readableText = element => {
      if (!element || protectedField(element)) return '';
      let text = String(element.innerText || '');
      for (const field of element.querySelectorAll('textarea, [contenteditable], [role="textbox"], [hidden], [aria-hidden="true"]')) {
        if (protectedField(field) && field.innerText) text = text.replaceAll(field.innerText, '[redacted]');
      }
      return text;
    };

    const searchRoots = (frameSelector) => {
      const roots = [];
      let visited = 0;
      const collect = (root, depth) => {
        if (depth > 24 || roots.length >= 128) throw new Error('Page has too many nested browsing contexts.');
        roots.push(root);
        for (const node of root.querySelectorAll('*')) {
          if (++visited > 150000) throw new Error('Page is too large for nested target resolution.');
          if (node.shadowRoot && !protectedField(node) && isElementVisible(node)) {
            collect(node.shadowRoot, depth + 1);
          }
          if (node.localName === 'iframe' && !node.closest('[hidden],[inert],[aria-hidden="true"]') && isElementVisible(node)) {
            const child = frameDocument(node);
            if (child) collect(child, depth + 1);
          }
        }
      };
      collect(document, 0);
      if (!frameSelector) return roots;
      const frames = roots.flatMap(root => Array.from(root.querySelectorAll(frameSelector)))
        .filter(node => node.localName === 'iframe' && isElementVisible(node));
      if (!frames.length) return [];
      if (frames.length !== 1) throw new Error('Specify one visible same-origin iframe.');
      const child = frameDocument(frames[0]);
      if (!child || !roots.includes(child)) throw new Error('The iframe is inaccessible or cross-origin.');
      return roots.filter(root => root === child || root.ownerDocument === child);
    };
    const queryDeep = (selector, frame, roots = searchRoots(frame)) =>
      roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
    const pageTextAcrossFrames = (frame, roots = searchRoots(frame)) => roots
      .flatMap(root => root.body ? [root.body] : Array.from(root.children || []))
      .map(readableText).filter(Boolean).join('\\n');
    const resolveTarget = (target) => {
      if (target && target.ref) {
        const byRef = queryDeep('[data-worldbase-ref="' + CSS.escape(String(target.ref)) + '"]', target.frame)
          .find(node => nodeRefs.get(node) === target.ref);
        if (byRef) return publicTarget(byRef);
        throw new Error('Element not found for ref: ' + target.ref + '. The page may have re-rendered; take a new snapshot.');
      }
      if (target && target.selector) {
        const matches = searchRoots(target.frame).map(root => root.querySelector(target.selector)).filter(Boolean);
        if (matches.length > 1) throw new Error('Multiple matching documents. Use a ref.');
        const bySelector = matches[0];
        if (bySelector) return publicTarget(bySelector);
        throw new Error('Element not found for selector: ' + target.selector);
      }
      throw new Error('A selector or ref is required for this action');
    };

    const accessibleName = (element) => {
      const ariaLabel = normalizeText(element.getAttribute('aria-label'));
      if (ariaLabel) return ariaLabel;
      const labelledBy = element.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy.split(/\\s+/)
          .map((id) => readableText(rootOf(element).getElementById(id)))
          .join(' ');
        if (normalizeText(text)) return normalizeText(text);
      }
      if (element.id) {
        const label = rootOf(element).querySelector('label[for="' + CSS.escape(element.id) + '"]');
        if (label) return normalizeText(readableText(label));
      }
      if (element.labels && element.labels.length) {
        const label = normalizeText(Array.from(element.labels, readableText).join(' '));
        if (label) return label;
      }
      if (element.getAttribute('placeholder')) return normalizeText(element.getAttribute('placeholder'));
      if (element.getAttribute('title')) return normalizeText(element.getAttribute('title'));
      if (isKind(element, 'HTMLSelectElement') && element.selectedOptions && element.selectedOptions[0]) {
        return normalizeText(element.selectedOptions[0].textContent || element.selectedOptions[0].value || '');
      }
      if (isKind(element, 'HTMLInputElement') && ['button', 'submit', 'reset'].includes((element.type || '').toLowerCase())) {
        if (element.value) return normalizeText(element.value);
      }
      if (isKind(element, 'HTMLImageElement') && element.alt) return normalizeText(element.alt);
      return normalizeText(readableText(element) || element.getAttribute('value') || '');
    };

    const inferredRole = (element) => {
      const explicit = element.getAttribute('role');
      if (explicit) return explicit;
      if (element.isContentEditable) return 'textbox';
      const tag = element.tagName.toLowerCase();
      if (tag === 'a' || tag === 'area') return element.hasAttribute('href') ? 'link' : null;
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'select') return element.multiple ? 'listbox' : 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'option') return 'option';
      if (tag === 'input') {
        const type = (element.getAttribute('type') || 'text').toLowerCase();
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
        if (type === 'search') return 'searchbox';
        if (type === 'number') return 'spinbutton';
        if (type === 'range') return 'slider';
        if (type === 'file') return 'button';
        return 'textbox';
      }
      return null;
    };

    const isDisabled = (element) => element.matches(':disabled') || Boolean(element.closest('[aria-disabled="true"]'))
      || (isKind(element, 'HTMLLabelElement') && Boolean(element.control?.matches(':disabled')));

    const isElementVisible = (element) => {
      if (typeof element.checkVisibility === 'function') {
        try {
          if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        } catch {
          // Older Chromium builds only accept the no-argument form.
        }
      }
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = (element.ownerDocument?.defaultView || globalThis).getComputedStyle(element);
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity || 1) > 0;
    };

    const elementBounds = (element) => {
      const rect = viewportRect(element);
      return {
        x: Math.round(rect.x * 100) / 100,
        y: Math.round(rect.y * 100) / 100,
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
      };
    };

    const elementHref = (element) => {
      if (isKind(element, 'HTMLAnchorElement') || isKind(element, 'HTMLAreaElement')) {
        return element.href || null;
      }
      const href = element.getAttribute('href');
      return href ? String(href) : null;
    };

  `;

// Only observe until a target is ready. Never replay an input, click or key
// after dispatch. Fields in a batch share this short readiness budget.
const PAGE_ACTION_HELPERS = `
    ${PAGE_SCRIPT_HELPERS}
    const readyDeadline = Date.now() + 2500;
    const controlPoint = element => {
      const rect = viewportRect(element);
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    };
    const actionTarget = (target) => {
      const role = normalizeText(target.role).toLowerCase();
      const name = normalizeText(target.name).toLowerCase();
      const selector = target.ref
        ? '[data-worldbase-ref="' + CSS.escape(String(target.ref)) + '"]'
        : target.selector || (name && interactiveSelector);
      if (!selector) throw new Error('A selector, ref or exact accessible name is required.');
      const candidates = queryDeep(selector, target.frame)
        .filter(node => !target.ref || nodeRefs.get(node) === target.ref);
      if (target.ref && !candidates.length) {
        throw new Error('Element not found for ref: ' + target.ref + '. Read the updated page before acting.');
      }
      let match = null;
      for (const element of candidates) {
        // Combined locators must all identify the same control. Never fall
        // back to a different element if a reference is stale.
        if (target.ref && target.selector && !element.matches(target.selector)) continue;
        if (protectedField(element) || !isElementVisible(element)) continue;
        if (role && (inferredRole(element) || '').toLowerCase() !== role) continue;
        if (name && accessibleName(element).toLowerCase() !== name) continue;
        if (match) throw new Error('Multiple visible targets match. Use find and specify one ref.');
        match = publicTarget(element);
      }
      return match;
    };

    const selectOption = (element, target) => {
      const options = Array.from(element.options);
      const value = target.type === 'batch_input' ? target.text : target.value;
      let matches;
      if (typeof value === 'string') {
        matches = options.filter(option => option.value === value);
      } else if (typeof target.label === 'string') {
        matches = options.filter(option => normalizeText(option.label) === normalizeText(target.label));
        if (!matches.length) matches = options.filter(option => option.value === target.label);
      } else if (Number.isInteger(target.index) && target.index >= 0) {
        return options[target.index];
      } else {
        throw new Error('Use an option value, label or zero-based index.');
      }
      if (matches.length > 1) throw new Error('Multiple matching options. Specify an option index.');
      return matches[0];
    };

    const hitAt = (x, y) => {
      if (!(x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)) {
        throw new Error('Pointer coordinates must be inside the page viewport.');
      }
      let root = document;
      for (let depth = 0; depth <= 24; depth++) {
        const element = root.elementFromPoint(x, y);
        if (!element) return null;
        if (element.localName === 'iframe') {
          const child = frameDocument(element);
          if (!child) throw new Error('Cannot target an inaccessible or cross-origin frame.');
          const metrics = frameMetrics(element);
          x = (x - metrics.x) / metrics.sx;
          y = (y - metrics.y) / metrics.sy;
          root = child;
        } else if (element.shadowRoot && element.shadowRoot.elementFromPoint(x, y) !== element) {
          root = element.shadowRoot;
        } else return publicTarget(element);
      }
      throw new Error('Too many nested browsing contexts.');
    };
    const hitMatches = (element, hit) => {
      for (let node = hit; node; node = rootOf(node).host) {
        if (element.contains(node)) return true;
      }
      return false;
    };
    const readyTarget = async (target) => {
      let scrolled = null;
      let reason = 'The target did not become ready in time.';
      while (true) {
        checkActive();
        const element = actionTarget(target);
        if (!element) reason = 'No visible, unprotected target matched.';
        else if (isDisabled(element) && target.type !== 'hover') reason = 'The target is disabled.';
        else if (['input', 'batch_input', 'select'].includes(target.type) &&
            (element.readOnly || element.getAttribute('aria-readonly') === 'true')) reason = 'The field is read-only.';
        else if (target.type === 'select' || (target.type === 'batch_input' && isKind(element, 'HTMLSelectElement'))) {
          if (!isKind(element, 'HTMLSelectElement')) throw new Error('Selected element is not a <select>.');
          const option = selectOption(element, target);
          if (option && !option.matches(':disabled')) return { element, option };
          reason = 'The requested option is absent or disabled.';
        } else if (['click', 'hover', 'drag'].includes(target.type)) {
          if (target.type !== 'drag' && scrolled !== element) {
            scrolled = element;
            element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            await Promise.race([
              new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
              pause(250),
            ]);
            checkActive();
            // Scrolling may mount a different row in a virtualized list.
            if (Date.now() < readyDeadline) continue;
            throw new Error('The target did not stabilize after scrolling.');
          }
          const rect = viewportRect(element, true);
          const left = Math.max(0, rect.left);
          const top = Math.max(0, rect.top);
          const width = Math.min(innerWidth, rect.right) - left;
          const height = Math.min(innerHeight, rect.bottom) - top;
          // A sticky bar can cover the middle of an otherwise usable control.
          // Only accept exposed points that still hit this exact target.
          if (width > 0 && height > 0) {
            for (const [dx, dy] of [[.5, .5], [.5, .2], [.5, .8], [.2, .5], [.8, .5]]) {
              const x = left + width * dx;
              const y = top + height * dy;
              const hit = hitAt(x, y);
              if (hit && hitMatches(element, hit)) return { element, point: { x, y } };
            }
          }
          reason = 'The target is covered or outside the viewport.';
        } else return { element };
        // One missing field may use the entire shared wait budget. Still
        // inspect each later field once and fill it if it is ready now.
        const remaining = readyDeadline - Date.now();
        if (remaining <= 0) throw new Error(reason + ' Read the current page to inspect the target.');
        await pause(Math.min(75, remaining));
      }
    };
`;

async function captureAutomationSnapshot(): Promise<BrowserAutomationSnapshot> {
  return await withTimeout(executeInPage<BrowserAutomationSnapshot>(`
    ${PAGE_SCRIPT_HELPERS}

    const findLabel = (element) => {
      const id = element.id;
      if (id) {
        const label = rootOf(element).querySelector('label[for="' + CSS.escape(id) + '"]');
        if (label) return normalizeText(readableText(label));
      }
      let parent = element.parentElement;
      for (let i = 0; i < 3 && parent; i++) {
        if (parent.tagName.toLowerCase() === 'label') return normalizeText(readableText(parent));
        parent = parent.parentElement;
      }
      const ariaLabelledBy = element.getAttribute('aria-labelledby');
      if (ariaLabelledBy) {
        const labelEl = rootOf(element).getElementById(ariaLabelledBy);
        if (labelEl) return normalizeText(readableText(labelEl));
      }
      return null;
    };

    const roots = searchRoots();
    const interactiveElements = queryDeep(interactiveSelector, undefined, roots)
      .filter(element => !protectedField(element) && isElementVisible(element))
      .slice(0, ${SNAPSHOT_INTERACTIVE_ELEMENT_LIMIT})
      .map((element) => {
        const tag = element.tagName.toLowerCase();
        const type = isKind(element, 'HTMLInputElement')
          ? (element.getAttribute('type') || 'text')
          : isKind(element, 'HTMLButtonElement')
            ? (element.getAttribute('type') || 'button')
            : element.isContentEditable
              ? 'contenteditable'
              : null;
        const ariaChecked = element.getAttribute('aria-checked');
        return {
          ref: refFor(element),
          ...frameInfo(element),
          selector: buildSelector(element),
          tag,
          text: normalizeText(
            readableText(element) || element.getAttribute('value') || element.getAttribute('placeholder') || element.getAttribute('aria-label')
          ).slice(0, ${SNAPSHOT_ELEMENT_TEXT_LIMIT}),
          role: inferredRole(element),
          name: accessibleName(element).slice(0, ${SNAPSHOT_ELEMENT_TEXT_LIMIT}),
          type,
          value: isKind(element, 'HTMLInputElement') || isKind(element, 'HTMLTextAreaElement') || isKind(element, 'HTMLSelectElement')
            ? String(element.value || '').slice(0, 2000)
            : element.isContentEditable
              ? normalizeText(readableText(element)).slice(0, 2000)
              : null,
          href: elementHref(element),
          placeholder: element.getAttribute('placeholder') || null,
          title: element.getAttribute('title') || null,
          checked: isKind(element, 'HTMLInputElement') && (type === 'checkbox' || type === 'radio')
            ? Boolean(element.checked)
            : ariaChecked === 'true'
              ? true
              : ariaChecked === 'false'
                ? false
                : null,
          disabled: isDisabled(element),
          visible: isElementVisible(element),
          bounds: elementBounds(element),
        };
      })
      .filter((entry) => Boolean(entry.selector));

    const formFieldSelectors = 'input:not([type="hidden"]), textarea, select, [contenteditable]:not([contenteditable="false"])';
    const formFields = queryDeep(formFieldSelectors, undefined, roots)
      .filter(element => !protectedField(element) && isElementVisible(element))
      .slice(0, ${SNAPSHOT_FORM_FIELD_LIMIT})
      .map((element) => {
        const tag = element.tagName.toLowerCase();
        const type = element.getAttribute('type') || (tag === 'select' ? 'select' : element.isContentEditable ? 'contenteditable' : null);
        const field = {
          ref: refFor(element),
          ...frameInfo(element),
          selector: buildSelector(element),
          tag,
          type,
          name: element.getAttribute('name') || null,
          label: findLabel(element) || accessibleName(element),
          placeholder: element.getAttribute('placeholder') || null,
          value: '',
        };
        if (isKind(element, 'HTMLInputElement') || isKind(element, 'HTMLTextAreaElement')) {
          field.value = String(element.value || '').slice(0, 2000);
        } else if (isKind(element, 'HTMLSelectElement')) {
          field.value = String(element.value || '').slice(0, 2000);
          field.options = Array.from(element.options).slice(0, 200).map((opt) => ({
            value: opt.value,
            label: normalizeText(opt.textContent || opt.value || ''),
          }));
        } else {
          field.value = normalizeText(readableText(element)).slice(0, 2000);
        }
        return field;
      })
      .filter((entry) => Boolean(entry.selector));

    const rawText = normalizeText(pageTextAcrossFrames(undefined, roots));
    const textPreview = rawText.slice(0, ${SNAPSHOT_TEXT_PREVIEW_LIMIT});

    return {
      url: location.href,
      title: document.title,
      origin: location.origin || null,
      textPreview,
      fullTextAvailable: rawText.length <= ${SNAPSHOT_TEXT_PREVIEW_LIMIT},
      interactiveElements,
      formFields,
      capturedAt: Date.now(),
    };
  `), PAGE_CAPTURE_TIMEOUT_MS, "Page snapshot");
}

const ARTICLE_TEXT_LIMIT = 24000;
/** Non-content chrome excluded from reading-mode extraction. */
const ARTICLE_SKIP_TAGS = 'nav, header, footer, aside, script, style, noscript, form, template, iframe, svg, button, select, input, textarea';

/**
 * Reading-mode extraction: pick the densest content container and serialize
 * its headings/paragraphs/lists as markdown-ish text. Skips navigation,
 * headers/footers, asides, and forms so retrieval gets the article, not the
 * page chrome.
 */
async function captureArticleSnapshot(): Promise<BrowserAutomationArticle> {
  return await withTimeout(executeInPage<BrowserAutomationArticle>(`
    ${PAGE_SCRIPT_HELPERS}
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();

    const containerScore = (element) => {
      const copy = element.cloneNode(true);
      copy.querySelectorAll('${ARTICLE_SKIP_TAGS}').forEach((node) => node.remove());
      let score = 0;
      copy.querySelectorAll('p, li, blockquote, article, section, td, th, pre, h1, h2, h3, h4, h5, h6').forEach((node) => {
        score += normalize(node.textContent || '').length;
      });
      const linkLength = Array.from(copy.querySelectorAll('a')).reduce(
        (sum, anchor) => sum + normalize(anchor.textContent || '').length,
        0
      );
      const totalLength = Math.max(1, normalize(copy.textContent || '').length);
      return score * (1 - Math.min(0.9, linkLength / totalLength));
    };

    const textLengthOf = (element) => normalize(element.innerText || element.textContent || '').length;
    const bodyTextLength = document.body ? textLengthOf(document.body) : 0;
    let best = null;
    let bestScore = -1;
    const consider = (candidate, weight) => {
      const length = textLengthOf(candidate);
      if (length < 200) return;
      const score = containerScore(candidate) * weight;
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    };

    const semanticMinimum = Math.min(400, Math.max(200, bodyTextLength * 0.15));
    for (const candidate of Array.from(document.querySelectorAll('article, main, [role="main"], .markdown-body, .entry-content, .post, .article'))) {
      if (textLengthOf(candidate) < semanticMinimum) continue;
      consider(candidate, 1 + Math.min(0.5, textLengthOf(candidate) / Math.max(1, bodyTextLength)));
    }
    if (!best) {
      for (const candidate of Array.from(document.querySelectorAll('article, main, [role="main"], .markdown-body, .entry-content, .post, .article, #content, .content, .post-content, .article-content, [itemprop="articleBody"]'))) {
        consider(candidate, 1);
      }
    }
    if (!best) best = document.body || document.documentElement;

    if (!best) {
      return {
        url: location.href,
        title: document.title,
        origin: location.origin || null,
        text: '',
        wordCount: 0,
        truncated: false,
        capturedAt: Date.now(),
      };
    }

    const blockTags = new Set([
      'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset', 'figcaption',
      'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main',
      'nav', 'ol', 'p', 'pre', 'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul'
    ]);
    const isBlockElement = (element) => {
      if (blockTags.has(element.tagName.toLowerCase())) return true;
      const display = getComputedStyle(element).display;
      return display === 'block' || display === 'list-item' || display === 'flex' || display === 'grid'
        || display === 'table' || display.startsWith('table-');
    };
    const hasBlockChild = (element) => Array.from(element.children).some(isBlockElement);

    const LIMIT = ${ARTICLE_TEXT_LIMIT};
    const lines = [];
    let totalChars = 0;
    let overflow = false;
    const pushLine = (line) => {
      if (!line) return;
      if (totalChars >= LIMIT) {
        overflow = true;
        return;
      }
      lines.push(line);
      totalChars += line.length + 2;
    };

    const pushBlock = (element) => {
      if (protectedField(element) || !isElementVisible(element)) return;
      if (element.closest('${ARTICLE_SKIP_TAGS}')) return;
      const tag = element.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        pushLine('#'.repeat(level) + ' ' + normalize(readableText(element)));
        return;
      }
      if (tag === 'li') {
        pushLine('- ' + normalize(readableText(element)));
        return;
      }
      if (tag === 'pre') {
        const text = (readableText(element) || '').replace(/\\n+$/, '');
        if (text.trim()) pushLine('\\n\`\`\`\\n' + text + '\\n\`\`\`\\n');
        return;
      }
      if (tag === 'br') return;
      if (['p', 'blockquote', 'dd', 'dt', 'figcaption', 'td', 'th'].includes(tag)) {
        pushLine(normalize(readableText(element)));
        return;
      }
      if (!hasBlockChild(element)) {
        const text = normalize(readableText(element));
        if (text) pushLine(text);
        return;
      }
      const directText = Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => normalize(node.textContent || ''))
        .filter(Boolean)
        .join(' ');
      if (directText) pushLine(directText);
      for (const child of element.children) {
        pushBlock(child);
        if (totalChars >= LIMIT) {
          overflow = true;
          break;
        }
      }
    };

    for (const child of best.children) {
      pushBlock(child);
      if (totalChars >= LIMIT) {
        overflow = true;
        break;
      }
    }

    let text = lines.join('\\n\\n');
    if (!text && document.body) {
      text = String(readableText(document.body))
        .replace(/\\r\\n?/g, '\\n')
        .replace(/[ \\t]+/g, ' ')
        .replace(/\\n{3,}/g, '\\n\\n')
        .trim();
    }
    const truncated = overflow || text.length > LIMIT;
    if (text.length > LIMIT) text = text.slice(0, LIMIT);

    return {
      url: location.href,
      title: document.title,
      origin: location.origin || null,
      text,
      wordCount: text ? text.split(/\\s+/).filter(Boolean).length : 0,
      truncated,
      capturedAt: Date.now(),
    };
  `), PAGE_CAPTURE_TIMEOUT_MS, "Article extraction");
}

async function captureSearchResults(): Promise<BrowserAutomationSearchResults> {
  const webview = webviewRef.value;
  const pageUrl = (webview ? readWebviewUrl(webview) : undefined) || currentUrl.value;
  const preset = findSearchExtractPreset(pageUrl);
  return await withTimeout(executeInPage<BrowserAutomationSearchResults>(`
    ${PAGE_SCRIPT_HELPERS}

    const preset = payload.preset;
    const limit = Math.max(1, Math.min(Number(payload.limit) || 30, 60));
    const results = [];
    const seen = new Set();
    const isGoogleHost = (host) => /(^|\\.)google\\.[a-z]{2,3}(\\.[a-z]{2})?$/.test(host);

    const unwrapResultUrl = (raw) => {
      if (!raw || !String(raw).trim() || String(raw).trim().startsWith('#')) return '';
      let parsed;
      try {
        parsed = new URL(String(raw || ''), location.href);
      } catch {
        return '';
      }
      if (isGoogleHost(parsed.hostname.toLowerCase()) && parsed.pathname === '/url') {
        const target = parsed.searchParams.get('q') || parsed.searchParams.get('url');
        if (target) {
          try { return new URL(target, location.href).href; } catch { /* keep the redirect URL */ }
        }
      }
      const host = parsed.hostname.toLowerCase();
      const belongsTo = (domain) => host === domain || host.endsWith('.' + domain);
      if (belongsTo('duckduckgo.com') && parsed.pathname.startsWith('/l/')) {
        const target = parsed.searchParams.get('uddg');
        if (target) {
          try { return new URL(target, location.href).href; } catch { /* keep the redirect URL */ }
        }
      }
      if (belongsTo('bing.com') && parsed.pathname === '/ck/a') {
        const target = parsed.searchParams.get('u');
        if (target) {
          if (/^https?:/i.test(target)) return target;
          if (target.startsWith('a1')) {
            try {
              const base64 = target.slice(2).replace(/-/g, '+').replace(/_/g, '/');
              const decoded = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
              if (/^https?:/i.test(decoded)) return decoded;
            } catch { /* keep the redirect URL */ }
          }
        }
      }
      return parsed.href;
    };

    const pushResult = (title, url, snippet) => {
      const cleanTitle = normalizeText(title);
      const cleanUrl = unwrapResultUrl(url);
      if (!cleanTitle || !cleanUrl || !/^https?:/i.test(cleanUrl)) return;
      const key = cleanUrl.replace(/#.*$/, '');
      if (seen.has(key)) return;
      seen.add(key);
      results.push({
        rank: results.length + 1,
        title: cleanTitle.slice(0, 240),
        url: cleanUrl,
        snippet: normalizeText(snippet).slice(0, 400),
      });
    };

    const pickLinkNode = (container, titleNode) => {
      if (titleNode) {
        if (titleNode instanceof HTMLAnchorElement && titleNode.href) return titleNode;
        const closest = titleNode.closest('a[href]');
        if (closest) return closest;
        const nested = titleNode.querySelector('a[href]');
        if (nested) return nested;
      }
      return preset.linkSelectors
        .map((candidate) => container.querySelector(candidate))
        .find(Boolean) || null;
    };

    if (preset) {
      for (const selector of preset.resultSelectors) {
        for (const container of Array.from(document.querySelectorAll(selector))) {
          const titleNode = preset.titleSelectors
            .map((candidate) => container.querySelector(candidate))
            .find(Boolean);
          const linkNode = pickLinkNode(container, titleNode);
          const snippetNode = preset.snippetSelectors
            .map((candidate) => container.querySelector(candidate))
            .find(Boolean);
          const title = titleNode
            ? normalizeText(titleNode.getAttribute('aria-label') || readableText(titleNode))
            : '';
          const directUrl = preset.id === 'so360' ? linkNode?.getAttribute('data-mdurl') : '';
          const url = directUrl || (linkNode instanceof HTMLAnchorElement
            ? (linkNode.href || linkNode.getAttribute('href') || '')
            : (linkNode?.getAttribute('href') || ''));
          const snippet = snippetNode ? normalizeText(readableText(snippetNode)) : '';
          pushResult(title, url, snippet);
          if (results.length >= limit) break;
        }
        if (results.length >= limit) break;
      }
    }

    if (results.length === 0) {
      const anchors = Array.from(document.querySelectorAll('a[href]'))
        .filter((anchor) => {
          if (anchor.closest('nav, header, footer, aside, form')) return false;
          const href = String(anchor.href || '');
          if (!/^https?:/i.test(href) || href.startsWith(location.origin + '/search')) return false;
          const heading = anchor.querySelector('h1, h2, h3, h4');
          return Boolean(heading) || normalizeText(anchor.textContent || '').length >= 24;
        });
      for (const anchor of anchors) {
        const heading = anchor.querySelector('h1, h2, h3, h4');
        const container = anchor.closest('li, article, section, div') || anchor.parentElement;
        if (protectedField(anchor) || !isElementVisible(anchor)) continue;
        const text = normalizeText(readableText(anchor));
        const containerText = container && container !== anchor ? normalizeText(readableText(container)) : '';
        const snippet = containerText && containerText !== text
          ? (containerText.startsWith(text) ? containerText.slice(text.length) : containerText).trim().slice(0, 400)
          : '';
        pushResult(heading ? readableText(heading) : text, anchor.href, snippet);
        if (results.length >= limit) break;
      }
    }

    return {
      url: location.href,
      title: document.title,
      origin: location.origin || null,
      results,
      capturedAt: Date.now(),
    };
  `, { preset, limit: 30 }), PAGE_CAPTURE_TIMEOUT_MS, "Search results capture");
}

/**
 * Installs read-only diagnostics hooks in the current page context. The
 * browser's own events capture console output; this captures uncaught errors
 * and fetch/XHR traffic that never reaches the console.
 */
function diagnosticsDocumentKey(): string {
  const webview = webviewRef.value;
  const url = webview ? readWebviewUrl(webview) : undefined;
  return `${diagnosticsNavigationId}:${url || currentUrl.value}`;
}

async function installDiagnosticsHooks(): Promise<void> {
  const webview = webviewRef.value;
  const executeJavaScript = webview?.executeJavaScript;
  if (!executeJavaScript) return;

  const key = diagnosticsDocumentKey();
  if (diagnosticsHookInstall?.key === key) {
    return await diagnosticsHookInstall.promise;
  }

  const promise = (async () => {
    try {
      await executeJavaScript(
        `(() => {
          const MAX = ${MAX_DIAGNOSTICS_ENTRIES};
          let state = window.__worldbaseDiagnostics;
          const legacyState = Boolean(state && typeof state.version !== 'number');
          if (state && state.installedVersion >= 2) return true;
          if (!state) {
            state = { version: 2, installedVersion: 0, errors: [], network: [], clearedAt: 0 };
            window.__worldbaseDiagnostics = state;
          } else {
            if (!Array.isArray(state.errors)) state.errors = [];
            if (!Array.isArray(state.network)) state.network = [];
            if (typeof state.clearedAt !== 'number') state.clearedAt = 0;
          }
          const push = (list, entry) => {
            list.push(entry);
            if (list.length > MAX) list.splice(0, list.length - MAX);
          };
          const recordNetwork = (entry) => push(state.network, entry);
          if (legacyState || state.listenersInstalled) {
            state.listenersInstalled = true;
          } else {
            state.listenersInstalled = true;
            window.addEventListener('error', (event) => {
              const target = event.target;
              const tag = target && target !== window && target.tagName ? String(target.tagName).toLowerCase() : '';
              if (tag === 'img' || tag === 'script' || tag === 'link' || tag === 'video' || tag === 'audio' || tag === 'source' || tag === 'iframe') {
                const source = String(target.currentSrc || target.src || target.href || '');
                push(state.errors, {
                  kind: 'load',
                  message: ('Resource failed to load: ' + tag + (source ? ' ' + source : '')).slice(0, 4000),
                  source: source ? source.slice(0, 2000) : null,
                  timestamp: Date.now(),
                });
                return;
              }
              push(state.errors, {
                kind: 'error',
                message: String(event.message || (event.error && event.error.message) || 'Unknown error').slice(0, 4000),
                source: event.filename ? String(event.filename).slice(0, 2000) : null,
                line: typeof event.lineno === 'number' ? event.lineno : null,
                column: typeof event.colno === 'number' ? event.colno : null,
                stack: event.error && event.error.stack ? String(event.error.stack).slice(0, 8000) : null,
                timestamp: Date.now(),
              });
            }, true);
            window.addEventListener('unhandledrejection', (event) => {
              const reason = event.reason;
              push(state.errors, {
                kind: 'unhandledrejection',
                message: String((reason && reason.message) || reason || 'Unhandled rejection').slice(0, 4000),
                stack: reason && reason.stack ? String(reason.stack).slice(0, 8000) : null,
                timestamp: Date.now(),
              });
            });
          }
          if (!legacyState && !state.fetchHooked && typeof window.fetch === 'function') {
            state.fetchHooked = true;
            const originalFetch = window.fetch;
            window.fetch = function (...args) {
              const startedAt = performance.now();
              const input = args[0];
              const url = typeof input === 'string' ? input : (input && input.url) || '';
              const method = String((args[1] && args[1].method) || (input && input.method) || 'GET');
              return originalFetch.apply(this, args).then((response) => {
                recordNetwork({
                  url: String(response.url || url),
                  method,
                  status: response.status,
                  ok: response.ok,
                  type: 'fetch',
                  durationMs: Math.round(performance.now() - startedAt),
                  transferSize: null,
                  error: null,
                  timestamp: Date.now(),
                });
                return response;
              }).catch((error) => {
                recordNetwork({
                  url: String(url),
                  method,
                  status: null,
                  ok: false,
                  type: 'fetch',
                  durationMs: Math.round(performance.now() - startedAt),
                  transferSize: null,
                  error: String(error),
                  timestamp: Date.now(),
                });
                throw error;
              });
            };
          } else if (legacyState) {
            state.fetchHooked = true;
          }
          if (!legacyState && !state.xhrHooked && window.XMLHttpRequest) {
            state.xhrHooked = true;
            const OriginalXHR = window.XMLHttpRequest;
            const originalOpen = OriginalXHR.prototype.open;
            const originalSend = OriginalXHR.prototype.send;
            OriginalXHR.prototype.open = function (method, url, ...rest) {
              this.__worldbaseRequest = { method: String(method || 'GET'), url: String(url || '') };
              return originalOpen.call(this, method, url, ...rest);
            };
            OriginalXHR.prototype.send = function (...args) {
              const startedAt = performance.now();
              this.addEventListener('loadend', () => {
                const request = this.__worldbaseRequest || { method: 'GET', url: '' };
                recordNetwork({
                  url: String(request.url),
                  method: String(request.method),
                  status: this.status || null,
                  ok: this.status >= 200 && this.status < 400,
                  type: 'xhr',
                  durationMs: Math.round(performance.now() - startedAt),
                  transferSize: null,
                  error: this.status === 0 ? (this.statusText || 'Request failed or was blocked') : null,
                  timestamp: Date.now(),
                });
              });
              return originalSend.apply(this, args);
            };
          } else if (legacyState) {
            state.xhrHooked = true;
          }
          state.version = 2;
          state.installedVersion = 2;
          return true;
        })()`,
        true,
      );
    } catch {
      // Diagnostics are best-effort: a page that blocks injection still has
      // console/load events from the webview itself.
    }
  })();

  const record = { key, promise };
  diagnosticsHookInstall = record;
  try {
    await promise;
  } finally {
    if (diagnosticsHookInstall === record) diagnosticsHookInstall = null;
  }
}

async function captureDiagnostics(options: { clear?: boolean } = {}): Promise<BrowserAutomationDiagnostics> {
  const webview = webviewRef.value;
  if (!webview) {
    throw new Error("Browser diagnostics are unavailable for this page surface.");
  }

  try {
    await withTimeout(installDiagnosticsHooks(), DIAGNOSTICS_HOOK_TIMEOUT_MS, "Page diagnostics hook install");
  } catch {}

  let captured: {
    page: Omit<BrowserAutomationDiagnostics, "console" | "errors" | "network" | "canGoBack" | "canGoForward" | "capturedAt">;
    errors: BrowserAutomationPageError[];
    network: BrowserAutomationNetworkEntry[];
    resources: BrowserAutomationNetworkEntry[];
  } | null = null;
  let captureError: Error | null = null;

  try {
    captured = await withTimeout(executeInPage<{
      page: Omit<BrowserAutomationDiagnostics, "console" | "errors" | "network" | "canGoBack" | "canGoForward" | "capturedAt">;
      errors: BrowserAutomationPageError[];
      network: BrowserAutomationNetworkEntry[];
      resources: BrowserAutomationNetworkEntry[];
    }>(`
      ${PAGE_SCRIPT_HELPERS}

      const diagnostics = window.__worldbaseDiagnostics || { errors: [], network: [], clearedAt: 0 };
      const clearedAt = Number(diagnostics.clearedAt) || 0;
      const resources = [
        ...(performance.getEntriesByType('navigation') || []),
        ...(performance.getEntriesByType('resource') || []),
      ]
        .sort((left, right) => left.startTime - right.startTime)
        .slice(-${MAX_DIAGNOSTICS_ENTRIES})
        .map((entry) => ({
          url: String(entry.name || ''),
          method: null,
          status: null,
          ok: null,
          type: String(entry.initiatorType || entry.entryType || 'resource'),
          durationMs: Math.round(Number(entry.duration) || 0),
          transferSize: typeof entry.transferSize === 'number' ? entry.transferSize : null,
          error: null,
          timestamp: Math.round(performance.timeOrigin + (Number(entry.startTime) || 0)),
        }))
        .filter((entry) => entry.url && !entry.url.startsWith('data:') && !entry.url.startsWith('blob:') && entry.timestamp >= clearedAt);

      const documentElement = document.documentElement;
      const body = document.body;
      const result = {
        page: {
          url: location.href,
          title: document.title,
          origin: location.origin || null,
          readyState: document.readyState,
          visibilityState: document.visibilityState,
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight,
            devicePixelRatio: window.devicePixelRatio || 1,
          },
          scroll: {
            x: Math.round(window.scrollX),
            y: Math.round(window.scrollY),
            width: Math.max(documentElement ? documentElement.scrollWidth : 0, body ? body.scrollWidth : 0),
            height: Math.max(documentElement ? documentElement.scrollHeight : 0, body ? body.scrollHeight : 0),
          },
          historyLength: window.history.length,
          userAgent: navigator.userAgent,
        },
        errors: Array.isArray(diagnostics.errors) ? diagnostics.errors.slice(-${MAX_DIAGNOSTICS_ENTRIES}) : [],
        network: Array.isArray(diagnostics.network) ? diagnostics.network.slice(-${MAX_DIAGNOSTICS_ENTRIES}) : [],
        resources,
      };

      if (payload && payload.clear) {
        diagnostics.errors.length = 0;
        diagnostics.network.length = 0;
        diagnostics.clearedAt = Date.now();
      }

      return result;
    `, { clear: Boolean(options.clear) }), PAGE_CAPTURE_TIMEOUT_MS, "Page diagnostics");
  } catch (error) {
    captureError = error instanceof Error ? error : new Error(String(error));
  }

  let nativeNetwork: BrowserAutomationNetworkEntry[] = [];
  const webContentsId = getWebContentsId();
  const getNetworkLog = window.electronAPI?.getBrowserPageNetworkLog;
  if (webContentsId && getNetworkLog) {
    try {
      nativeNetwork = await getNetworkLog(webContentsId, MAX_DIAGNOSTICS_ENTRIES) || [];
    } catch {}
  }
  if (diagnosticsNetworkClearedAt > 0) {
    nativeNetwork = nativeNetwork.filter(entry => entry.timestamp > diagnosticsNetworkClearedAt);
  }

  const pageUrl = captured?.page.url || readWebviewUrl(webview) || currentUrl.value;
  let pageOrigin: string | null = null;
  try { pageOrigin = pageUrl ? new URL(pageUrl).origin : null; } catch { pageOrigin = null; }

  const page = captured?.page || {
    url: pageUrl,
    title: currentTitle.value,
    origin: pageOrigin,
    readyState: "unavailable",
    visibilityState: "unknown",
    viewport: { width: 0, height: 0, devicePixelRatio: window.devicePixelRatio || 1 },
    scroll: { x: 0, y: 0, width: 0, height: 0 },
    historyLength: 0,
    userAgent: navigator.userAgent,
  };

  const canGoBack = (() => {
    try { return Boolean(webview.canGoBack?.()); } catch { return false; }
  })();
  const canGoForward = (() => {
    try { return Boolean(webview.canGoForward?.()); } catch { return false; }
  })();

  const network = mergeDiagnosticsNetwork([
    ...nativeNetwork,
    ...(captured?.network || []),
    ...(captured?.resources || []),
  ]);

  const runtimeErrors: BrowserAutomationPageError[] = captured?.errors || [];
  if (captureError) {
    runtimeErrors.push({
      kind: "error",
      message: `Page diagnostics could not be collected: ${captureError.message}`,
      timestamp: Date.now(),
    });
  }

  const result: BrowserAutomationDiagnostics = {
    ...page,
    canGoBack,
    canGoForward,
    console: dedupeConsoleEntries([...consoleBuffer]),
    errors: dedupeDiagnosticsErrors([...pageErrorBuffer, ...runtimeErrors]).slice(-MAX_DIAGNOSTICS_ENTRIES),
    network,
    capturedAt: Date.now(),
  };

  if (options.clear) {
    diagnosticsNetworkClearedAt = Date.now();
    consoleBuffer.length = 0;
    pageErrorBuffer.length = 0;
  }

  return result;
}


function dedupeConsoleEntries (entries: BrowserAutomationConsoleEntry[]): BrowserAutomationConsoleEntry[] {
  const seen = new Set<string>();
  const deduped = entries.filter((entry) => {
    const key = `${entry.level}|${entry.timestamp}|${entry.message}|${entry.source || ""}|${entry.line ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return deduped.slice(-MAX_DIAGNOSTICS_ENTRIES);
}

function mergeDiagnosticsNetwork (entries: BrowserAutomationNetworkEntry[]): BrowserAutomationNetworkEntry[] {
  const sorted = [...entries].sort((left, right) => right.timestamp - left.timestamp);
  const kept: BrowserAutomationNetworkEntry[] = [];

  for (const entry of sorted) {
    const duplicateIndex = kept.findIndex((candidate) => {
      if (candidate.url !== entry.url) return false;
      const sameRequest = candidate.method === entry.method
        && (candidate.status ?? null) === (entry.status ?? null)
        && Math.abs(candidate.timestamp - entry.timestamp) < 1500;
      if (sameRequest) return true;
      const resourceOverlap = isResourceLikeEntry(candidate) || isResourceLikeEntry(entry);
      if (!resourceOverlap) return false;
      return Math.abs(candidate.timestamp - entry.timestamp) < Math.max(2000, (candidate.durationMs || 0) + 1000);
    });
    if (duplicateIndex >= 0) {
      const current = kept[duplicateIndex];
      const preferred = isResourceLikeEntry(current) && !isResourceLikeEntry(entry) ? entry : current;
      const fallback = preferred === current ? entry : current;
      kept[duplicateIndex] = {
        ...fallback,
        ...preferred,
        durationMs: preferred.durationMs ?? fallback.durationMs ?? null,
        transferSize: preferred.transferSize ?? fallback.transferSize ?? null,
      };
      continue;
    }
    kept.push(entry);
  }

  return kept.slice(0, MAX_DIAGNOSTICS_ENTRIES);
}

function isResourceLikeEntry (entry: BrowserAutomationNetworkEntry): boolean {
  return entry.method == null && entry.status == null;
}

function dedupeDiagnosticsErrors (entries: BrowserAutomationPageError[]): BrowserAutomationPageError[] {
  const byKey = new Map<string, BrowserAutomationPageError>();
  for (const entry of entries) {
    const key = `${entry.kind}|${entry.message}|${entry.source || ""}|${entry.line ?? ""}|${entry.column ?? ""}`;
    byKey.set(key, entry);
  }
  return [...byKey.values()].sort((left, right) => left.timestamp - right.timestamp);
}

function normalizeScreenshotQuality(value?: number): number {
  return Math.max(10, Math.min(Math.round(Number(value) || 80), 100));
}

function normalizeScreenshotTimeout(value?: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return SCREENSHOT_DEFAULT_TIMEOUT_MS;
  return Math.max(SCREENSHOT_MIN_TIMEOUT_MS, Math.min(Math.round(numeric), SCREENSHOT_MAX_TIMEOUT_MS));
}

const SCREENSHOT_MAX_HEIGHT = 16000;
const SCREENSHOT_MAX_PIXELS = 25_000_000;

function screenshotExceedsCaps(width: number, height: number, maxWidth: number): boolean {
  return width > maxWidth
    || height > SCREENSHOT_MAX_HEIGHT
    || width * height > SCREENSHOT_MAX_PIXELS;
}

async function renderScreenshotDataUrl(
  dataUrl: string,
  maxWidth: number,
  format: "png" | "jpeg",
  quality: number,
  allowFormatConversion: boolean,
): Promise<{ dataUrl: string; width: number; height: number } | null> {
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = dataUrl;
    await withTimeout(image.decode(), SCREENSHOT_RENDER_TIMEOUT_MS, "Screenshot image decode");
    const naturalWidth = image.naturalWidth || image.width;
    const naturalHeight = image.naturalHeight || image.height;
    if (!naturalWidth || !naturalHeight) return null;
    const scale = Math.min(
      1,
      maxWidth / naturalWidth,
      SCREENSHOT_MAX_HEIGHT / naturalHeight,
      Math.sqrt(SCREENSHOT_MAX_PIXELS / (naturalWidth * naturalHeight)),
    );
    const width = Math.max(1, Math.floor(naturalWidth * scale));
    const height = Math.max(1, Math.floor(naturalHeight * scale));
    const needsFormatConversion = allowFormatConversion && format === "jpeg";
    if (width >= naturalWidth && height >= naturalHeight && !needsFormatConversion) return null;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    if (format === "jpeg") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(image, 0, 0, width, height);
    return {
      dataUrl: canvas.toDataURL(format === "jpeg" ? "image/jpeg" : "image/png", quality / 100),
      width,
      height,
    };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw error;
    return null;
  }
}

async function captureScreenshotAttempt(options: {
  fullPage?: boolean;
  maxWidth?: number;
  format?: "png" | "jpeg";
  quality?: number;
  timeoutMs?: number;
} = {}): Promise<BrowserAutomationScreenshot> {
  const webview = webviewRef.value;
  if (!webview) {
    throw new Error("Page screenshots are unavailable for this page surface.");
  }

  const maxWidth = Math.max(320, Math.min(Number(options.maxWidth) || 1280, 4096));
  const format = options.format === "jpeg" ? "jpeg" : "png";
  const quality = normalizeScreenshotQuality(options.quality);
  const title = currentTitle.value;
  const url = readWebviewUrl(webview) || currentUrl.value;
  const fullPage = Boolean(options.fullPage);
  const defaultTimeoutMs = fullPage ? SCREENSHOT_FULL_PAGE_TIMEOUT_MS : SCREENSHOT_VIEWPORT_TIMEOUT_MS;
  const timeoutMs = normalizeScreenshotTimeout(options.timeoutMs ?? defaultTimeoutMs);
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const webContentsId = getWebContentsId();
  const captureBridge = window.electronAPI?.captureBrowserPageScreenshot;
  let note: string | undefined;

  if (webContentsId && captureBridge) {
    try {
      const shot = await withTimeout(captureBridge({
        webContentsId,
        fullPage,
        format,
        quality,
        timeoutMs,
      }), remainingMs(), fullPage ? "Full-page screenshot" : "Page screenshot");
      if (shot?.dataUrl) {
        let dataUrl = shot.dataUrl;
        let width = shot.width;
        let height = shot.height;
        const scaled = screenshotExceedsCaps(width, height, maxWidth)
          ? await renderScreenshotDataUrl(dataUrl, maxWidth, format, quality, false)
          : null;
        if (scaled) {
          dataUrl = scaled.dataUrl;
          width = scaled.width;
          height = scaled.height;
        }
        const scalingNote = screenshotExceedsCaps(width, height, maxWidth)
          ? `${shot.fullPage ? "Full-page" : "Viewport"} screenshot is ${width}x${height}px; it exceeded the ${maxWidth}px width, ${SCREENSHOT_MAX_HEIGHT}px height, or ${SCREENSHOT_MAX_PIXELS}px pixel cap and could not be scaled further.`
          : undefined;
        return {
          url,
          title,
          dataUrl,
          width,
          height,
          fullPage: shot.fullPage,
          ...(shot.note || scalingNote ? { note: [shot.note, scalingNote].filter(Boolean).join(" ") } : {}),
          capturedAt: Date.now(),
        };
      }
      note = `${fullPage ? "Full-page" : "Viewport"} capture returned no image; used the browser view fallback.`;
    } catch (error) {
      note = `${fullPage ? "Full-page" : "Viewport"} capture failed (${error instanceof Error ? error.message : String(error)}); used the browser view fallback.`;
    }
  } else if (fullPage) {
    note = "Full-page capture is unavailable for this page surface; returned the visible viewport instead.";
  }

  if (!webview.capturePage) {
    throw new Error("This browser surface does not support screenshots.");
  }

  let image = await withTimeout(webview.capturePage(), remainingMs(), "Page screenshot");
  let size = image.getSize();
  let dataUrl = image.toDataURL();
  const converted = screenshotExceedsCaps(size.width, size.height, maxWidth) || format === "jpeg"
    ? await renderScreenshotDataUrl(dataUrl, maxWidth, format, quality, true)
    : null;
  if (converted) {
    dataUrl = converted.dataUrl;
    size = { width: converted.width, height: converted.height };
  } else if (screenshotExceedsCaps(size.width, size.height, maxWidth)) {
    note = [note, `Viewport screenshot is ${size.width}x${size.height}px; it exceeded the ${maxWidth}px width, ${SCREENSHOT_MAX_HEIGHT}px height, or ${SCREENSHOT_MAX_PIXELS}px pixel cap and could not be scaled further.`]
      .filter(Boolean)
      .join(" ");
  }

  return {
    url,
    title,
    dataUrl,
    width: size.width,
    height: size.height,
    fullPage: false,
    ...(note ? { note } : {}),
    capturedAt: Date.now(),
  };
}

async function captureScreenshot(options: {
  fullPage?: boolean;
  maxWidth?: number;
  format?: "png" | "jpeg";
  quality?: number;
  timeoutMs?: number;
} = {}): Promise<BrowserAutomationScreenshot> {
  const target = requirePageTarget(getWebContentsId(), getURL(), window.location.origin);
  const checkTarget = () => assertPageTarget(target, requirePageTarget(getWebContentsId(), getURL(), window.location.origin));
  // Skip image capture where visible secret controls could be sent as pixels.
  const sensitive = await withTimeout(executeInPage<boolean>(`
    ${PAGE_SCRIPT_HELPERS}
    return queryDeep('input,textarea,[contenteditable],[role="textbox"]')
      .some(el => protectedField(el) && isElementVisible(el) && Boolean(el.value || el.innerText));
  `), PAGE_CAPTURE_TIMEOUT_MS, 'check screenshot');
  if (sensitive) throw new Error('Screenshot unavailable while protected fields are populated.');
  const defaultTimeoutMs = options.fullPage ? SCREENSHOT_FULL_PAGE_TIMEOUT_MS : SCREENSHOT_VIEWPORT_TIMEOUT_MS;
  const timeoutMs = normalizeScreenshotTimeout(options.timeoutMs ?? defaultTimeoutMs);
  checkTarget();
  const result = await withTimeout(
    captureScreenshotAttempt({ ...options, timeoutMs }),
    timeoutMs + 250,
    options.fullPage ? "Full-page screenshot" : "Page screenshot",
  );
  checkTarget();
  return result;
}

interface WebviewLoadWaiter {
  promise: Promise<void>;
  cancel: () => void;
  fail: (error: Error) => void;
}

function waitForWebviewLoad(webview: WebviewLikeElement, timeoutMs = 15000, signal?: AbortSignal): WebviewLoadWaiter {
  let settled = false;
  let timer: number | null = null;
  let pollTimer: number | null = null;
  let resolvePromise: (() => void) | null = null;
  let rejectPromise: ((error: Error) => void) | null = null;
  const initialUrl = readWebviewUrl(webview) || "";
  let sawLoading = false;
  try { sawLoading = Boolean(webview.isLoading?.()); } catch { sawLoading = false; }

  const abort = () => settle(signal?.reason);
  const cleanup = () => {
    signal?.removeEventListener("abort", abort);
    webview.removeEventListener("did-start-loading", onStart as EventListener);
    webview.removeEventListener("did-stop-loading", onStop as EventListener);
    webview.removeEventListener("did-navigate-in-page", onNavigateInPage as EventListener);
    webview.removeEventListener("did-fail-load", onFail as EventListener);
    if (timer != null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (pollTimer != null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const settle = (error?: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    if (error) rejectPromise?.(error);
    else resolvePromise?.();
  };

  const onStart = () => {
    sawLoading = true;
  };
  const onStop = () => settle();
  const onNavigateInPage = () => {
    window.setTimeout(() => {
      if (settled) return;
      let loading = false;
      try { loading = Boolean(webview.isLoading?.()); } catch { loading = false; }
      if (!loading) settle();
    }, 80);
  };
  const onFail = (event: Event) => {
    const payload = event as Event & {
      errorCode?: number;
      errorDescription?: string;
      validatedURL?: string;
      isMainFrame?: boolean;
    };
    if (payload.isMainFrame === false) return;
    const errorCode = Number(payload.errorCode);
    if (errorCode === -3) return;
    const description = payload.errorDescription || `Navigation failed (${payload.errorCode ?? "unknown"})`;
    settle(new Error(payload.validatedURL ? `${description}: ${payload.validatedURL}` : description));
  };

  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  signal?.addEventListener("abort", abort, { once: true });
  webview.addEventListener("did-start-loading", onStart as EventListener);
  webview.addEventListener("did-stop-loading", onStop as EventListener);
  webview.addEventListener("did-navigate-in-page", onNavigateInPage as EventListener);
  webview.addEventListener("did-fail-load", onFail as EventListener);

  const effectiveTimeout = Math.max(1000, Math.min(Number(timeoutMs) || 15000, 25000));
  timer = window.setTimeout(() => {
    settle(new Error(`Timed out after ${effectiveTimeout}ms waiting for the page to finish loading.`));
  }, effectiveTimeout);

  pollTimer = window.setInterval(() => {
    if (settled) return;
    let loading = false;
    try { loading = Boolean(webview.isLoading?.()); } catch { loading = false; }
    if (loading) {
      sawLoading = true;
      return;
    }
    if (sawLoading) {
      settle();
      return;
    }
    const currentUrlValue = readWebviewUrl(webview);
    if (currentUrlValue && currentUrlValue !== initialUrl) settle();
  }, 120);

  return {
    promise,
    cancel: () => settle(),
    fail: (error: Error) => settle(error),
  };
}

const NAVIGATION_GRACE_MS = 450;

interface NavigationOutcome {
  navigated: boolean;
  url?: string;
  timedOut?: boolean;
  error?: string;
}

interface NavigationWatcher {
  start: () => Promise<NavigationOutcome>;
  cancel: () => void;
}

type NavigationAwareActionResult = BrowserAutomationActionResult & {
  navigated?: boolean;
  navigationTimedOut?: boolean;
};

function watchForNavigation(webview: WebviewLikeElement, timeoutMs = 15000, signal?: AbortSignal): NavigationWatcher {
  const initialUrl = readWebviewUrl(webview) || "";
  let started = false;
  let finished = false;
  let navigated = false;
  let startedAt = 0;
  let pollTimer: number | null = null;
  let timeoutTimer: number | null = null;
  let resolveOutcome: ((outcome: NavigationOutcome) => void) | null = null;
  const effectiveTimeout = Math.max(1000, Math.min(Number(timeoutMs) || 15000, 25000));

  const currentUrl = () => readWebviewUrl(webview) || initialUrl;
  const isLoadingNow = () => {
    try { return Boolean(webview.isLoading?.()); } catch { return false; }
  };

  const cleanup = () => {
    signal?.removeEventListener("abort", cancel);
    webview.removeEventListener("did-start-navigation", onStartNavigation as EventListener);
    webview.removeEventListener("did-navigate", onNavigate as EventListener);
    webview.removeEventListener("did-navigate-in-page", onInPageNavigate as EventListener);
    webview.removeEventListener("did-stop-loading", onStop as EventListener);
    webview.removeEventListener("did-fail-load", onFail as EventListener);
    if (pollTimer != null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (timeoutTimer != null) {
      window.clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };

  const finish = (outcome: NavigationOutcome) => {
    if (finished) return;
    finished = true;
    cleanup();
    resolveOutcome?.(outcome);
  };

  const evaluate = () => {
    if (!started || finished) return;
    const url = currentUrl();
    if (url && url !== initialUrl) navigated = true;
    if (navigated && !isLoadingNow()) {
      finish({ navigated: true, url });
      return;
    }
    if (!navigated && Date.now() - startedAt >= NAVIGATION_GRACE_MS) {
      finish({ navigated: false, url });
    }
  };

  const onStartNavigation = (event: Event) => {
    const payload = event as Event & { isMainFrame?: boolean };
    if (payload.isMainFrame === false) return;
    navigated = true;
  };
  const onNavigate = () => {
    navigated = true;
  };
  const onInPageNavigate = () => {
    navigated = true;
    evaluate();
  };
  const onStop = () => evaluate();
  const onFail = (event: Event) => {
    const payload = event as Event & {
      errorCode?: number;
      errorDescription?: string;
      validatedURL?: string;
      isMainFrame?: boolean;
    };
    if (payload.isMainFrame === false) return;
    if (Number(payload.errorCode) === -3) return;
    navigated = true;
    finish({
      navigated: true,
      url: payload.validatedURL || currentUrl(),
      error: payload.errorDescription || `Navigation failed (${payload.errorCode ?? "unknown"})`,
    });
  };

  const promise = new Promise<NavigationOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const start = () => {
    if (!started) {
      started = true;
      startedAt = Date.now();
      evaluate();
      if (!finished) {
        pollTimer = window.setInterval(evaluate, 80);
        timeoutTimer = window.setTimeout(() => {
          finish({ navigated, url: currentUrl(), timedOut: navigated });
        }, effectiveTimeout);
      }
    }
    return promise;
  };

  const cancel = () => {
    finish({ navigated: false, url: currentUrl() });
  };

  signal?.addEventListener("abort", cancel, { once: true });
  webview.addEventListener("did-start-navigation", onStartNavigation as EventListener);
  webview.addEventListener("did-navigate", onNavigate as EventListener);
  webview.addEventListener("did-navigate-in-page", onInPageNavigate as EventListener);
  webview.addEventListener("did-stop-loading", onStop as EventListener);
  webview.addEventListener("did-fail-load", onFail as EventListener);

  return { start, cancel };
}

function withNavigationOutcome(
  result: BrowserAutomationActionResult,
  outcome: NavigationOutcome,
): NavigationAwareActionResult {
  const notes: string[] = [];
  if (outcome.timedOut) notes.push("Navigation was detected but did not finish within the action timeout.");
  if (outcome.error) notes.push(`Navigation failed: ${outcome.error}`);
  return {
    ...result,
    navigated: outcome.navigated,
    ...(outcome.timedOut ? { navigationTimedOut: true } : {}),
    ...(outcome.url ? { url: outcome.url } : {}),
    ...(result.note || notes.length
      ? { note: [result.note, ...notes].filter(Boolean).join(" ") }
      : {}),
  };
}

interface NavigationWaitTarget {
  state?: "load" | "domcontentloaded";
  url?: string;
  selector?: string;
  ref?: string;
  text?: string | string[];
}

function waitTextValues(value: string | string[] | undefined): string[] {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  return values.map(text => String(text || "")).filter(Boolean);
}

const PAGE_WAIT_CONTEXT_ERROR_PATTERN = /context destroyed|Execution context was destroyed|Script failed to execute|GUEST_VIEW_MANAGER_CALL|Cannot find context|Cannot access contents/i;
const PAGE_WAIT_CONDITION_TIMEOUT_PATTERN = /wait_for timed out after/i;

function isWaitContextError(error: unknown): boolean {
  const rawMessage = pageExecutionRawMessage(error);
  if (PAGE_WAIT_CONDITION_TIMEOUT_PATTERN.test(rawMessage)) return false;
  return PAGE_WAIT_CONTEXT_ERROR_PATTERN.test(rawMessage);
}

function describeWaitCondition(condition: NavigationWaitTarget): string {
  const parts: string[] = [];
  if (condition.selector) parts.push(`selector="${condition.selector}"`);
  if (condition.ref) parts.push(`ref="${condition.ref}"`);
  const texts = waitTextValues(condition.text);
  if (texts.length === 1) parts.push(`text="${texts[0]}"`);
  else if (texts.length > 1) parts.push(`text matches one of ["${texts.join('", "')}"]`);
  if (condition.url) parts.push(`url contains "${condition.url}"`);
  if (condition.state) parts.push(`state="${condition.state}"`);
  return parts.length > 0 ? parts.join(" + ") : "the page";
}

async function readWaitPageSummary(webview: WebviewLikeElement): Promise<{ url: string; title: string; text: string }> {
  const fallbackUrl = readWebviewUrl(webview) || currentUrl.value;
  try {
    const summary = await withTimeout(executeInPage<{ url?: string; title?: string; text?: string }>(`
      ${PAGE_SCRIPT_HELPERS}
      const pageText = String(readableText(document.body))
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, ${PAGE_WAIT_TEXT_PREVIEW_LIMIT});
      return {
        url: location.href,
        title: document.title || '',
        text: pageText,
      };
    `), PAGE_WAIT_SUMMARY_TIMEOUT_MS, "Page wait summary");
    return {
      url: summary?.url || fallbackUrl,
      title: summary?.title || currentTitle.value,
      text: String(summary?.text || "").slice(0, PAGE_WAIT_TEXT_PREVIEW_LIMIT),
    };
  } catch {
    return { url: fallbackUrl, title: currentTitle.value, text: "" };
  }
}

async function buildWaitTimeoutError(
  webview: WebviewLikeElement,
  condition: NavigationWaitTarget,
  timeoutMs: number,
): Promise<Error> {
  const summary = await readWaitPageSummary(webview);
  const title = summary.title.replace(/\s+/g, " ").trim();
  const preview = summary.text ? `, page text starts: "${summary.text}"` : "";
  return new Error(
    `wait_for timed out after ${timeoutMs}ms waiting for ${describeWaitCondition(condition)} (url=${summary.url}, title=${title}${preview})`,
  );
}

async function waitForWebviewIdle(webview: WebviewLikeElement, deadline: number, signal?: AbortSignal): Promise<void> {
  while (Date.now() < deadline) {
    let loading = false;
    try { loading = Boolean(webview.isLoading?.()); } catch { loading = false; }
    if (!loading) return;
    await interruptibleDelay(Math.min(PAGE_WAIT_RETRY_DELAY_MS, Math.max(1, deadline - Date.now())), signal);
  }
}

async function waitForNavigationCondition(
  webview: WebviewLikeElement,
  target: NavigationWaitTarget,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const effectiveTimeout = Math.max(100, Math.min(Number(timeoutMs) || 10000, PAGE_WAIT_TIMEOUT_MAX_MS));
  const check = () => {
    if (target.url) {
      const url = readWebviewUrl(webview);
      if (!url || !url.includes(target.url)) return false;
    }
    if (target.state) {
      let loading = false;
      try { loading = Boolean(webview.isLoading?.()); } catch { loading = false; }
      if (loading) return false;
    }
    return true;
  };

  if (check()) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let pollTimer: number | null = null;
    let timeoutTimer: number | null = null;
    const abort = () => finish(signal?.reason);
    const cleanup = () => {
      signal?.removeEventListener("abort", abort);
      webview.removeEventListener("did-start-loading", evaluate as EventListener);
      webview.removeEventListener("did-stop-loading", evaluate as EventListener);
      webview.removeEventListener("did-navigate", evaluate as EventListener);
      webview.removeEventListener("did-navigate-in-page", evaluate as EventListener);
      webview.removeEventListener("did-fail-load", onFail as EventListener);
      if (pollTimer != null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer != null) {
        window.clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const evaluate = () => {
      if (check()) finish();
    };
    const onFail = (event: Event) => {
      const payload = event as Event & {
        errorCode?: number;
        errorDescription?: string;
        isMainFrame?: boolean;
      };
      if (payload.isMainFrame === false) return;
      if (Number(payload.errorCode) === -3) return;
      if (target.state) {
        finish(new Error(payload.errorDescription || `Page load failed (${payload.errorCode ?? "unknown"})`));
        return;
      }
      evaluate();
    };

    signal?.addEventListener("abort", abort, { once: true });
    webview.addEventListener("did-start-loading", evaluate as EventListener);
    webview.addEventListener("did-stop-loading", evaluate as EventListener);
    webview.addEventListener("did-navigate", evaluate as EventListener);
    webview.addEventListener("did-navigate-in-page", evaluate as EventListener);
    webview.addEventListener("did-fail-load", onFail as EventListener);
    pollTimer = window.setInterval(evaluate, 120);
    timeoutTimer = window.setTimeout(() => {
      cleanup();
      void buildWaitTimeoutError(webview, target, effectiveTimeout).then(
        (error) => finish(error),
        () => finish(new Error(`wait_for timed out after ${effectiveTimeout}ms waiting for ${describeWaitCondition(target)}`)),
      );
    }, effectiveTimeout);
    evaluate();
  });
}

async function waitForPageCondition(
  action: Extract<BrowserAutomationAction, { type: "wait_for" }>,
  timeoutMs: number,
  reportTimeoutMs = timeoutMs,
  signal?: AbortSignal,
): Promise<BrowserAutomationActionResult> {
  return await executeInPage<BrowserAutomationActionResult>(`
    ${PAGE_SCRIPT_HELPERS}
    const startedAt = Date.now();
    const timeoutMs = Math.max(100, Math.min(Number(payload.timeoutMs) || 10000, ${PAGE_WAIT_TIMEOUT_MAX_MS}));
    const matches = () => {
      const selector = payload.ref ? '[data-worldbase-ref="' + CSS.escape(String(payload.ref)) + '"]' : payload.selector;
      const roots = searchRoots(payload.frame);
      if (selector && !queryDeep(selector, payload.frame, roots)
        .some(node => (!payload.ref || nodeRefs.get(node) === payload.ref) && !protectedField(node))) return false;
      const texts = waitTextValues(payload.text);
      if (texts.length > 0) {
        const haystack = pageTextAcrossFrames(payload.frame, roots);
        if (!texts.some((text) => haystack.includes(text))) return false;
      }
      return true;
    };
    while (!matches()) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(waitTimeoutMessage(payload, timeoutMs));
      }
      await pause(120);
    }
    return { ok: true, type: payload.type, timeoutMs: Date.now() - startedAt, url: location.href };
  `, { ...action, timeoutMs, reportTimeoutMs }, signal);
}

async function runWaitForAction(
  webview: WebviewLikeElement,
  action: Extract<BrowserAutomationAction, { type: "wait_for" }>,
  signal?: AbortSignal,
): Promise<BrowserAutomationActionResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(100, Math.min(Number(action.timeoutMs) || 10000, PAGE_WAIT_TIMEOUT_MAX_MS));
  if (action.state || action.url) {
    await waitForNavigationCondition(webview, action, timeoutMs, signal);
    signal?.throwIfAborted();
  }
  const elapsed = Date.now() - startedAt;
  if (!action.selector && !action.ref && waitTextValues(action.text).length === 0) {
    return { ok: true, type: "wait_for", timeoutMs: elapsed, url: readWebviewUrl(webview) };
  }
  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(100, deadline - Date.now());
    try {
      const result = await waitForPageCondition(action, remaining, timeoutMs, signal);
      return { ...result, timeoutMs: Date.now() - startedAt };
    } catch (error) {
      signal?.throwIfAborted();
      if (!isWaitContextError(error)) throw error;
      if (Date.now() >= deadline) break;
      await interruptibleDelay(Math.min(PAGE_WAIT_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())), signal);
      await waitForWebviewIdle(webview, deadline, signal);
    }
  }
  throw await buildWaitTimeoutError(webview, action, timeoutMs);
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    // Hidden or throttled host windows (e.g. background page hosts) never
    // produce animation frames, which used to hang emulate/reset viewport
    // settling and, through it, the per-tab automation queue. Race the frame
    // callback with a short timer so the wait settles either way; the Vue
    // nextTick flush before it already applied the layout changes.
    let settled = false;
    let fallbackTimer: number | null = null;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (fallbackTimer != null) window.clearTimeout(fallbackTimer);
      resolve();
    };
    fallbackTimer = window.setTimeout(settle, 32);
    window.requestAnimationFrame(settle);
  });
}

async function measurePageViewport(): Promise<{ width: number; height: number } | null> {
  try {
    return await executeInPage<{ width: number; height: number }>(`
      return {
        width: Math.max(0, Math.round(window.innerWidth)),
        height: Math.max(0, Math.round(window.innerHeight)),
      };
    `);
  } catch {
    return null;
  }
}

async function applyAgentViewport(width?: number, height?: number, reset = false, signal?: AbortSignal): Promise<{ width?: number; height?: number }> {
  const measuredBefore = await measurePageViewport();
  signal?.throwIfAborted();

  if (reset) {
    agentViewport.value = null;
    await nextTick();
    await nextAnimationFrame();
    await nextAnimationFrame();
    return (await measurePageViewport()) || measuredBefore || {};
  }

  const hasWidth = typeof width === "number" && Number.isFinite(width) && width > 0;
  const hasHeight = typeof height === "number" && Number.isFinite(height) && height > 0;
  if (!hasWidth && !hasHeight) {
    return measuredBefore || agentViewport.value || {};
  }

  const base = measuredBefore || agentViewport.value || { width: 1280, height: 800 };
  const next = {
    width: Math.round(Math.max(320, Math.min(hasWidth ? width : base.width, 4096))),
    height: Math.round(Math.max(240, Math.min(hasHeight ? height : base.height, 4096))),
  };
  agentViewport.value = next;
  await nextTick();
  await nextAnimationFrame();
  await nextAnimationFrame();
  return (await measurePageViewport()) || next;
}

function toElectronModifiers(modifiers?: string[]): Array<"alt" | "control" | "meta" | "shift"> {
  const normalized = new Set<"alt" | "control" | "meta" | "shift">();
  for (const modifier of modifiers || []) {
    const value = modifier.toLowerCase();
    if (value === "alt" || value === "option") normalized.add("alt");
    else if (value === "control" || value === "ctrl") normalized.add("control");
    else if (value === "meta" || value === "cmd" || value === "command") normalized.add("meta");
    else if (value === "shift") normalized.add("shift");
  }
  return [...normalized];
}

function normalizeElectronKey(key: string): string {
  if (key === "Space" || key === "space" || key === " ") return "Space";
  if (key === "Esc") return "Escape";
  if (key === "Return") return "Enter";
  if (key.startsWith("Arrow")) return key.slice("Arrow".length);
  return key;
}

function electronCharForKey(key: string, shift: boolean): string | null {
  if (key === "Space" || key === "space" || key === " ") return " ";
  if (Array.from(key).length !== 1) return null;
  if (shift && /^[a-z]$/.test(key)) return key.toUpperCase();
  return key;
}

function applyBackgroundHostMediaPolicy(webview: WebviewLikeElement): void {
  if (!props.backgroundHost) return;
  try {
    webview.setAudioMuted?.(true);
  } catch {}
}

function resolveHostColorScheme(): "light" | "dark" {
  const appliedTheme = document.documentElement.dataset.theme;
  if (appliedTheme === "light" || appliedTheme === "dark") return appliedTheme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

let lastAppliedPageThemeKey = "";

async function syncPageThemeToGuest(webview = webviewRef.value): Promise<void> {
  if (!webview || typeof webview.getWebContentsId !== "function") return;

  let webContentsId: number;
  try {
    webContentsId = webview.getWebContentsId();
  } catch {
    return;
  }
  if (!webContentsId) return;

  const colorScheme = resolveHostColorScheme();
  const themeKey = `${webContentsId}:${colorScheme}`;
  if (themeKey === lastAppliedPageThemeKey) return;
  lastAppliedPageThemeKey = themeKey;

  try {
    await window.electronAPI?.setBrowserPageTheme?.({
      webContentsId,
      colorScheme,
      // Chromium auto-dark is the fallback for sites that only ship a light
      // theme. Sites with native dark styles still use prefers-color-scheme.
      autoDarkMode: colorScheme === "dark",
    });
  } catch (error) {
    if (lastAppliedPageThemeKey === themeKey) lastAppliedPageThemeKey = "";
    console.warn("[browser-webview] failed to sync page theme", { appId: props.appId, error });
  }
}

function focusWebviewForInput(webview: WebviewLikeElement): void {
  if (props.backgroundHost) return;
  try {
    webview.focus({ preventScroll: true });
  } catch {
    try { webview.focus(); } catch { /* best effort */ }
  }
}

function webviewZoomFactor(webview: WebviewLikeElement): number {
  try {
    const factor = webview.getZoomFactor?.();
    return typeof factor === "number" && Number.isFinite(factor) && factor > 0 ? factor : 1;
  } catch {
    return 1;
  }
}

async function sendRealKey(
  webview: WebviewLikeElement,
  key: string,
  modifiers?: string[],
  signal?: AbortSignal,
): Promise<void> {
  if (!webview.sendInputEvent) throw new Error("Real keyboard input is unavailable on this page surface.");
  const keyCode = normalizeElectronKey(key);
  const electronModifiers = toElectronModifiers(modifiers);
  const hasCommandModifier = electronModifiers.includes("control")
    || electronModifiers.includes("meta")
    || electronModifiers.includes("alt");
  const char = hasCommandModifier ? null : electronCharForKey(key, electronModifiers.includes("shift"));
  await webview.sendInputEvent({ type: "keyDown", keyCode, modifiers: electronModifiers });
  try {
    signal?.throwIfAborted();
    if (char) await webview.sendInputEvent({ type: "char", keyCode: char, modifiers: electronModifiers });
  } finally {
    await webview.sendInputEvent({ type: "keyUp", keyCode, modifiers: electronModifiers });
  }
}

type SelectNavigationKey = "ArrowUp" | "ArrowDown" | "Home" | "End";

interface FocusedSelectState {
  value: string;
  selectedIndex: number;
  optionCount: number;
}

function selectNavigationKeyFor(key: string): SelectNavigationKey | null {
  const normalized = key.trim().toLowerCase();
  if (normalized === "arrowup" || normalized === "up") return "ArrowUp";
  if (normalized === "arrowdown" || normalized === "down") return "ArrowDown";
  if (normalized === "home") return "Home";
  if (normalized === "end") return "End";
  return null;
}

type PointerAction = Extract<BrowserAutomationAction, { type: "click" | "hover" | "drag" }>;
function reportTypingPosition(webview: WebviewLikeElement, point: GuestPoint) {
  const zoom = webviewZoomFactor(webview);
  showAutomationPointer({ x: point.x * zoom, y: point.y * zoom }, "type");
}
interface PreparedPoint extends GuestPoint { hitRef: string }
interface PointerPlan { start: PreparedPoint; end?: PreparedPoint }

async function prepareRealTarget(
  target: PointerAction,
  zoom: number,
  signal?: AbortSignal,
  previous?: PointerPlan,
): Promise<PointerPlan> {
  return await executeInPage<PointerPlan>(`
    ${PAGE_ACTION_HELPERS}
    const { target, previous, zoom } = payload;
    const pointFor = async (control, expected) => {
      const point = expected || (control.x !== undefined
        ? control : (await readyTarget(control)).point);
      checkActive();
      // Check precisely the pixel that will be sent to Electron.
      const x = Math.round(point.x * zoom) / zoom;
      const y = Math.round(point.y * zoom) / zoom;
      const hit = hitAt(x, y);
      if (!hit || (control.type !== 'hover' && isDisabled(hit))) throw new Error('The pointer target is disabled or outside the page.');
      if (control.x === undefined) {
        const element = actionTarget(control);
        if (!element || !hitMatches(element, hit) || (isDisabled(element) && control.type !== 'hover')) {
          throw new Error('The pointer target moved. Read the page before trying again.');
        }
      }
      const hitRef = refFor(hit);
      if (expected && expected.hitRef !== hitRef) throw new Error('The pointer target changed after hover.');
      return { x, y, hitRef };
    };
    const start = await pointFor(target, previous?.start);
    if (target.type !== 'drag') return { start };
    const end = await pointFor({
      type: 'drag', x: target.toX, y: target.toY, frame: target.frame,
      ref: target.toRef, selector: target.toSelector, role: target.toRole, name: target.toName,
    }, previous?.end);
    return { start, end };
  `, { target, zoom, previous }, signal);
}

async function dispatchRealPointerAction(
  webview: WebviewLikeElement,
  action: PointerAction,
  plan: PointerPlan,
  zoom: number,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<BrowserAutomationActionResult> {
  focusWebviewForInput(webview);
  await dispatchGuestPointer(webview, {
    ...plan, zoom, type: action.type, signal, assertCurrent,
    durationMs: action.type === "drag" ? action.durationMs : undefined,
    report: showAutomationPointer,
    confirmTarget: async () => {
      await withTimeout(prepareRealTarget(action, zoom, signal, plan), PAGE_ACTION_TIMEOUT_MS, "Confirm pointer target");
      if (webviewZoomFactor(webview) !== zoom) throw new Error("The page zoom changed during the action.");
    },
  });
  return { ok: true, type: action.type, selector: action.selector, ref: action.ref };
}

const MAX_ACTION_DEPTH = 4;

interface SerializedPageValue {
  result: unknown;
  resultType: string;
}

async function readPageProperty(script: string, timeoutMs?: number): Promise<SerializedPageValue> {
  const expression = pageReadExpression(script);
  return await withTimeout(executeInPage<SerializedPageValue>(`
    ${PAGE_SCRIPT_HELPERS}
    let result;
    switch (payload.expression) {
      case 'document.title': result = document.title; break;
      case 'location.origin': result = location.origin; break;
      case 'location.pathname': result = location.pathname; break;
      case 'document.body.innerText': result = readableText(document.body).slice(0, 60000); break;
      case 'document.readyState': result = document.readyState; break;
      case 'window.scrollY': result = window.scrollY; break;
      case 'window.scrollX': result = window.scrollX; break;
      case 'document.links.length': result = document.links.length; break;
      case 'document.forms.length': result = document.forms.length; break;
      default: throw new Error('Unsupported page property.');
    }
    return { result, resultType: typeof result };
  `, { expression }), Math.max(1000, Math.min(Number(timeoutMs) || 10000, PAGE_WAIT_TIMEOUT_MAX_MS)), 'evaluate');
}

function canWebviewGo(webview: WebviewLikeElement, direction: "back" | "forward"): boolean {
  try {
    return direction === "back" ? Boolean(webview.canGoBack?.()) : Boolean(webview.canGoForward?.());
  } catch {
    return false;
  }
}

const EMULATION_VIEWPORT_MIN = 320;
const EMULATION_VIEWPORT_MAX = 4096;
const EMULATION_SCALE_MIN = 0.5;
const EMULATION_SCALE_MAX = 4;

function normalizeEmulationDimension(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) {
    return Math.round(Math.max(EMULATION_VIEWPORT_MIN, Math.min(fallback, EMULATION_VIEWPORT_MAX)));
  }
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }
  if (value < EMULATION_VIEWPORT_MIN || value > EMULATION_VIEWPORT_MAX) {
    throw new Error(`${label} must be between ${EMULATION_VIEWPORT_MIN} and ${EMULATION_VIEWPORT_MAX} CSS pixels.`);
  }
  return Math.round(value);
}

function normalizeEmulationScale(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < EMULATION_SCALE_MIN || value > EMULATION_SCALE_MAX) {
    throw new Error(`Emulated device scale factor must be between ${EMULATION_SCALE_MIN} and ${EMULATION_SCALE_MAX}.`);
  }
  return value;
}

function normalizeEmulationMobile(value: boolean | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error("Emulated mobile flag must be a boolean.");
  return value;
}

async function runEmulationAction(action: BrowserAutomationEmulateAction & { signal?: AbortSignal }): Promise<BrowserAutomationActionResult> {
  // Honor the action-level timeout end to end: the main-process CDP commands
  // are bounded per command, but renderer-side viewport settling and page
  // measurement must share the same deadline instead of outliving the budget
  // (which previously surfaced as the fixed 50s queue timeout).
  const timeoutMs = Math.max(100, Math.min(Number(action.timeoutMs) || 10000, 60000));
  return await withTimeout(runEmulationActionWithinBudget(action), timeoutMs, "Emulate action");
}

async function runEmulationActionWithinBudget(action: BrowserAutomationEmulateAction & { signal?: AbortSignal }): Promise<BrowserAutomationActionResult> {
  const emulate = window.electronAPI?.emulateBrowserPage;
  if (!emulate) {
    throw new Error("Page emulation is unavailable: the emulateBrowserPage IPC bridge is missing.");
  }
  const webContentsId = getWebContentsId();
  if (webContentsId == null) {
    throw new Error("Page emulation is unavailable before the browser page finishes attaching.");
  }

  if (action.reset === true) {
    const result = await emulate({ webContentsId, reset: true, timeoutMs: action.timeoutMs });
    action.signal?.throwIfAborted();
    const size = await applyAgentViewport(undefined, undefined, true, action.signal);
    return {
      ok: true,
      type: "emulate",
      ...(size.width != null ? { width: size.width } : {}),
      ...(size.height != null ? { height: size.height } : {}),
      emulated: result.emulated,
    };
  }


  if (action.media !== undefined && action.media !== "screen" && action.media !== "print") {
    throw new Error(`Unsupported emulated media type: ${String(action.media)}.`);
  }
  if (
    action.colorScheme !== undefined &&
    action.colorScheme !== "light" &&
    action.colorScheme !== "dark" &&
    action.colorScheme !== "no-preference"
  ) {
    throw new Error(`Unsupported emulated color scheme: ${String(action.colorScheme)}.`);
  }
  if (
    action.reducedMotion !== undefined &&
    action.reducedMotion !== "reduce" &&
    action.reducedMotion !== "no-preference"
  ) {
    throw new Error(`Unsupported emulated reduced-motion value: ${String(action.reducedMotion)}.`);
  }
  if (action.userAgent !== undefined && (typeof action.userAgent !== "string" || !action.userAgent.trim())) {
    throw new Error("Emulated user agent must be a non-empty string.");
  }

  const current = await emulate({ webContentsId });
  const currentViewport = current.emulated?.viewport;
  const hasViewportFields = action.width !== undefined
    || action.height !== undefined
    || action.deviceScaleFactor !== undefined
    || action.mobile !== undefined;

  let viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    mobile: boolean;
  } | undefined;

  if (hasViewportFields) {
    const measured = action.width === undefined || action.height === undefined
      ? await measurePageViewport()
      : null;
    const baseWidth = currentViewport?.width ?? agentViewport.value?.width ?? measured?.width ?? 1280;
    const baseHeight = currentViewport?.height ?? agentViewport.value?.height ?? measured?.height ?? 800;
    viewport = {
      width: normalizeEmulationDimension(action.width, baseWidth, "Emulated viewport width"),
      height: normalizeEmulationDimension(action.height, baseHeight, "Emulated viewport height"),
      deviceScaleFactor: normalizeEmulationScale(action.deviceScaleFactor, currentViewport?.deviceScaleFactor ?? 1),
      mobile: normalizeEmulationMobile(action.mobile, currentViewport?.mobile ?? false),
    };
  }

  const hasOverrides = action.media !== undefined
    || action.colorScheme !== undefined
    || action.reducedMotion !== undefined
    || action.userAgent !== undefined
    || viewport !== undefined;

  if (!hasOverrides) {
    const size = currentViewport ?? agentViewport.value ?? await measurePageViewport();
    return {
      ok: true,
      type: "emulate",
      ...(size?.width != null ? { width: size.width } : {}),
      ...(size?.height != null ? { height: size.height } : {}),
      emulated: current.emulated,
    };
  }

  action.signal?.throwIfAborted();
  const result = await emulate({
    webContentsId,
    ...(action.media !== undefined ? { media: action.media } : {}),
    ...(action.colorScheme !== undefined ? { colorScheme: action.colorScheme } : {}),
    ...(action.reducedMotion !== undefined ? { reducedMotion: action.reducedMotion } : {}),
    ...(action.userAgent !== undefined ? { userAgent: action.userAgent } : {}),
    ...(viewport ? { viewport } : {}),
    ...(action.timeoutMs !== undefined ? { timeoutMs: action.timeoutMs } : {}),
  });


  const size = viewport
    ? await applyAgentViewport(viewport.width, viewport.height, false, action.signal)
    : currentViewport ?? agentViewport.value ?? await measurePageViewport();
  const emulatedViewport = result.emulated?.viewport;

  return {
    ok: true,
    type: "emulate",
    ...(emulatedViewport?.width != null ? { width: emulatedViewport.width } : size?.width != null ? { width: size.width } : {}),
    ...(emulatedViewport?.height != null ? { height: emulatedViewport.height } : size?.height != null ? { height: size.height } : {}),
    emulated: result.emulated,
  };
}

async function runAutomationAction(
  action: BrowserAutomationAction,
  signal?: AbortSignal,
  onBatchStep?: (completed: number) => void,
): Promise<BrowserAutomationActionResult> {
  signal?.throwIfAborted();
  assertPageAction(action);
  const target = requirePageTarget(getWebContentsId(), getURL(), window.location.origin);
  const lifetime = new AbortController();
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const current = () => {
    active.throwIfAborted();
    assertPageTarget(target, requirePageTarget(getWebContentsId(), getURL(), window.location.origin));
  };
  try {
    const result = await runAutomationActionInternal(action, 0, current, active, onBatchStep);
    active.throwIfAborted();
    return result;
  } finally {
    // Also stop guest-side work if a shorter action timeout won the race.
    lifetime.abort();
  }
}

async function runAutomationActionInternal(
  action: BrowserAutomationAction,
  depth: number,
  assertCurrent: () => void,
  signal?: AbortSignal,
  onBatchStep?: (completed: number) => void,
): Promise<BrowserAutomationActionResult> {
  assertCurrent();
  const webview = webviewRef.value;
  if (!webview) {
    throw new Error("Browser automation is unavailable for this page surface.");
  }
  if (depth > MAX_ACTION_DEPTH) {
    throw new Error(`Batch actions are nested too deeply (max ${MAX_ACTION_DEPTH}).`);
  }

  if (action.type === "batch") {
    const results: BrowserAutomationActionResult[] = [];
    for (const [index, step] of action.actions.entries()) {
      try {
        const result = await runAutomationActionInternal(step, depth + 1, assertCurrent, signal);
        signal?.throwIfAborted();
        results.push(result);
        const navigationTimedOut = (result as NavigationAwareActionResult).navigationTimedOut === true;
        if (result.ok === false || navigationTimedOut) {
          return {
            ok: false,
            type: "batch",
            completed: index,
            results,
            error: result.error
              || (navigationTimedOut
                ? `Batch step ${index + 1} triggered a navigation that did not finish.`
                : `Batch step ${index + 1} failed.`),
          };
        }
        // Report only completed top-level steps. A later cancellation may
        // settle the outer request before this batch can return a result.
        onBatchStep?.(index + 1);
      } catch (error) {
        return {
          ok: false,
          type: "batch",
          completed: index,
          results,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return { ok: true, type: "batch", completed: results.length, results };
  }

  if (action.type === "wait") {
    const timeoutMs = Math.max(0, Math.min(Number(action.timeoutMs) || 0, PAGE_WAIT_TIMEOUT_MAX_MS));
    await interruptibleDelay(timeoutMs, signal);
    return { ok: true, type: "wait", timeoutMs };
  }

  if (action.type === "wait_for") {
    return await runWaitForAction(webview, action, signal);
  }

  if (action.type === "evaluate") {
    const serialized = await readPageProperty(action.script, action.timeoutMs);
    return {
      ok: true,
      type: "evaluate",
      result: serialized.result,
      resultType: serialized.resultType,
    };
  }

  if (action.type === "navigate") {
    const target = normalizeWebUrlInput(action.url);
    if (!target) throw new Error(`Invalid page URL: ${action.url}`);
    const waiter = waitForWebviewLoad(webview, action.timeoutMs ?? 15000, signal);
    currentUrl.value = target;
    addressInput.value = target;
    emitStateChange();
    try {
      if (typeof webview.loadURL === "function") {
        const loadResult = webview.loadURL(target);
        if (loadResult && typeof loadResult.catch === "function") {
          loadResult.catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            if (/ERR_ABORTED|\(-3\)/.test(message)) return;
            waiter.fail(error instanceof Error ? error : new Error(String(error)));
          });
        }
      } else {
        webview.src = target;
      }
      await waiter.promise;
      signal?.throwIfAborted();
    } catch (error) {
      waiter.cancel();
      syncFromWebview();
      throw error;
    }
    syncFromWebview();
    return { ok: true, type: action.type, url: readWebviewUrl(webview) || target };
  }

  if (action.type === "reload") {
    const waiter = waitForWebviewLoad(webview, action.timeoutMs ?? 15000, signal);
    try {
      if (action.ignoreCache && typeof webview.reloadIgnoringCache === "function") {
        webview.reloadIgnoringCache();
      } else if (typeof webview.reload === "function") {
        webview.reload();
      } else {
        loadUrlInWebview(currentUrl.value);
      }
      await waiter.promise;
      signal?.throwIfAborted();
    } catch (error) {
      waiter.cancel();
      syncFromWebview();
      throw error;
    }
    syncFromWebview();
    return { ok: true, type: action.type, url: readWebviewUrl(webview) };
  }

  if (action.type === "back" || action.type === "forward") {
    if (!canWebviewGo(webview, action.type)) {
      throw new Error(`Cannot go ${action.type}: no ${action.type} history entry is available.`);
    }
    const waiter = waitForWebviewLoad(webview, action.timeoutMs ?? 15000, signal);
    try {
      if (action.type === "back") webview.goBack?.();
      else webview.goForward?.();
      await waiter.promise;
      signal?.throwIfAborted();
    } catch (error) {
      waiter.cancel();
      syncFromWebview();
      throw error;
    }
    syncFromWebview();
    return { ok: true, type: action.type, url: readWebviewUrl(webview) };
  }

  if (action.type === "resize") {
    const size = await applyAgentViewport(action.width, action.height, action.reset, signal);
    return { ok: true, type: action.type, width: size.width, height: size.height };
  }

  if (action.type === "emulate") {
    return await runEmulationAction({ ...action, signal });
  }

  let fallbackNote: string | undefined;

  if (action.type === "click" || action.type === "hover" || action.type === "drag") {
    if (webview.sendInputEvent) {
      const zoom = webviewZoomFactor(webview);
      const plan = await withTimeout(prepareRealTarget(action, zoom, signal), PAGE_ACTION_TIMEOUT_MS, `${action.type} action`);
      assertCurrent();
      if (action.type === "hover") {
        return await dispatchRealPointerAction(webview, action, plan, zoom, assertCurrent, signal);
      }
      const navigation = watchForNavigation(webview, 15000, signal);
      try {
        const result = await dispatchRealPointerAction(webview, action, plan, zoom, assertCurrent, signal);
        const outcome = await navigation.start();
        return withNavigationOutcome(result, outcome);
      } catch (error) {
        navigation.cancel();
        throw error;
      }
    }
    if (action.type === "drag" || (action.type === "click" && action.x !== undefined)) {
      throw new Error("Real pointer input is unavailable on this page surface.");
    }
    fallbackNote = "Used synthetic DOM events because native pointer input is unavailable on this page surface.";
  }

  if (action.type === "press_key") {
    if (!action.key) throw new Error("press_key requires a non-empty key.");
    const webContentsId = getWebContentsId();
    const origin = requirePageTarget(webContentsId, getURL(), window.location.origin).origin;
    const dispatchKey = window.electronAPI?.dispatchBrowserPageKey;
    if ((webContentsId && dispatchKey) || webview.sendInputEvent) {
      focusWebviewForInput(webview);
      const position = await withTimeout(executeInPage<GuestPoint>(`
        ${PAGE_ACTION_HELPERS}
        const targeted = payload.selector || payload.ref || payload.name;
        const element = targeted ? (await readyTarget(payload)).element : deepActiveElement();
        checkActive();
        if (!targeted && payload.frame && !searchRoots(payload.frame).includes(rootOf(element))) throw new Error('Focus is outside the requested frame.');
        if (protectedField(element)) throw new Error('Protected page field.');
        if (targeted) element.focus({ preventScroll: true });
        if (deepActiveElement() !== element || protectedField(element)) throw new Error('Page focus changed.');
        return controlPoint(element);
      `, action, signal), PAGE_ACTION_TIMEOUT_MS, "press_key target");
      reportTypingPosition(webview, position);
      assertCurrent();
    }
    if (webContentsId && dispatchKey) {
      const selectKey = selectNavigationKeyFor(action.key);
      let selectState: FocusedSelectState | null = null;
      if (selectKey) {
        try {
          selectState = await withTimeout(executeInPage<FocusedSelectState | null>(`
            ${PAGE_SCRIPT_HELPERS}
            const select = deepActiveElement();
            if (!isKind(select, 'HTMLSelectElement')) {
              try { delete window.__worldbaseSelectNavigationTarget; } catch {}
              return null;
            }
            try { window.__worldbaseSelectNavigationTarget = select; } catch {}
            return {
              value: select.value,
              selectedIndex: select.selectedIndex,
              optionCount: select.options.length,
            };
          `, undefined, signal), PAGE_ACTION_TIMEOUT_MS, "press_key select state");
        } catch {}
      }
      const navigation = watchForNavigation(webview, 15000, signal);
      try {
        let dispatchError: unknown = null;
        assertCurrent();
        try {
          await dispatchKey({ webContentsId, origin, key: action.key, modifiers: action.modifiers });
        } catch (error) {
          dispatchError = error;
        }
        let selectFallbackHandled = false;
        if (selectKey && selectState) {
          assertCurrent();
          try {
            const fallback = await withTimeout(executeInPage<{ handled: boolean; applied: boolean }>(`
              ${PAGE_SCRIPT_HELPERS}
              const select = window.__worldbaseSelectNavigationTarget;
              const before = payload.before;
              const active = deepActiveElement();
              const clearTarget = () => {
                try { delete window.__worldbaseSelectNavigationTarget; } catch {}
              };
              if (!select || active !== select || !select.isConnected || protectedField(select) || isDisabled(select)) {
                clearTarget();
                return { handled: false, applied: false };
              }
              if (select.value !== before.value || select.selectedIndex !== before.selectedIndex) {
                clearTarget();
                return { handled: true, applied: false };
              }
              const optionCount = select.options.length;
              if (optionCount === 0) {
                clearTarget();
                return { handled: true, applied: false };
              }
              const direction = payload.key === 'Home' || payload.key === 'ArrowDown' ? 1 : -1;
              let nextIndex = payload.key === 'Home' ? 0 : payload.key === 'End' ? optionCount - 1 : before.selectedIndex + direction;
              while (select.options[nextIndex]?.matches(':disabled')) nextIndex += direction;
              if (!select.options[nextIndex] || nextIndex === select.selectedIndex) {
                clearTarget();
                return { handled: true, applied: false };
              }
              select.selectedIndex = nextIndex;
              const view = select.ownerDocument.defaultView;
              select.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
              select.dispatchEvent(new view.Event('change', { bubbles: true }));
              clearTarget();
              return { handled: true, applied: true };
            `, { key: selectKey, before: selectState }, signal), PAGE_ACTION_TIMEOUT_MS, "press_key select fallback");
            selectFallbackHandled = Boolean(fallback?.handled);
          } catch {}
        }
        if (dispatchError && !selectFallbackHandled) throw dispatchError;
        const outcome = await navigation.start();
        return withNavigationOutcome(
          {
            ok: true,
            type: action.type,
            selector: action.selector,
            ref: action.ref,
            key: action.key,
            ...(dispatchError && selectFallbackHandled
              ? { note: `Native key dispatch failed; applied the focused select fallback (${dispatchError instanceof Error ? dispatchError.message : String(dispatchError)}).` }
              : {}),
          },
          outcome,
        );
      } catch (error) {
        navigation.cancel();
        throw error;
      }
    }
    if (webview.sendInputEvent) {
      const navigation = watchForNavigation(webview, 15000, signal);
      try {
        assertCurrent();
        await sendRealKey(webview, action.key, action.modifiers, signal);
        const outcome = await navigation.start();
        return withNavigationOutcome(
          { ok: true, type: action.type, selector: action.selector, ref: action.ref, key: action.key },
          outcome,
        );
      } catch (error) {
        navigation.cancel();
        throw error;
      }
    }
    fallbackNote = "Used synthetic keyboard events because native keyboard input is unavailable on this page surface.";
  }

  const navigation = action.type === "click" || action.type === "press_key"
    ? watchForNavigation(webview, 15000, signal)
    : null;
  let result: BrowserAutomationActionResult;
  try {
    const pageAction = executeInPage<BrowserAutomationActionResult & { position?: GuestPoint }>(`
    ${PAGE_ACTION_HELPERS}

    const setNativeValue = (element, value) => {
      const prototype = Object.getPrototypeOf(element);
      const prototypeDescriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, 'value') : null;
      const ownDescriptor = Object.getOwnPropertyDescriptor(element, 'value');
      const descriptor = prototypeDescriptor && prototypeDescriptor.set ? prototypeDescriptor : ownDescriptor;
      if (descriptor && descriptor.set) descriptor.set.call(element, value);
      else element.value = value;
    };

    // A page can redirect focus or lock a field synchronously from focus
    // and beforeinput. Both operations must finish before we write anything.
    const checkEditable = element => {
      checkActive();
      if (!element.isConnected || deepActiveElement() !== element || protectedField(element) ||
          !isElementVisible(element) || isDisabled(element) || element.readOnly ||
          element.getAttribute('aria-readonly') === 'true') {
        throw new Error('The field changed while editing. Read the current page.');
      }
    };
    const editEvent = (element, eventName, data, inputType) => {
      const view = element.ownerDocument.defaultView;
      return element.dispatchEvent(new view.InputEvent(eventName, {
        bubbles: true, composed: true, cancelable: eventName === 'beforeinput', data, inputType,
      }));
    };
    const beforeEdit = (element, data, inputType) => {
      checkEditable(element);
      if (!editEvent(element, 'beforeinput', data, inputType)) {
        throw new Error('The page prevented this edit.');
      }
      checkEditable(element);
    };

    const setContentEditableValue = (element, text, append) => {
      element.focus();
      checkEditable(element);
      const selection = rootOf(element).getSelection?.() || element.ownerDocument.defaultView.getSelection();
      if (!selection) throw new Error('The page did not expose a text selection.');
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element);
      if (append) range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      beforeEdit(element, text, 'insertText');
      if (!element.isContentEditable || !element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) {
        throw new Error('The selection changed while editing.');
      }
      let inserted = false;
      try {
        inserted = element.ownerDocument.execCommand('insertText', false, text);
      } catch {
        inserted = false;
      }
      if (!inserted) {
        checkEditable(element);
        if (append) element.append(text);
        else element.textContent = text;
        editEvent(element, 'input', text, 'insertText');
      }
      return String(element.textContent || '').length;
    };

    const setInputValue = (element, text, append) => {
      checkActive();
      if (element.isContentEditable) {
        return setContentEditableValue(element, text, append);
      }
      if (!(isKind(element, 'HTMLInputElement') || isKind(element, 'HTMLTextAreaElement'))) {
        throw new Error('Selected element does not accept text input.');
      }
      if (['checkbox', 'radio', 'submit', 'reset', 'button', 'image'].includes(element.type)) {
        throw new Error('Use click for this control instead of text input.');
      }
      const originalType = element.type;
      const nextValue = append ? ((element.value || '') + text) : text;
      // Validate native formats (date, number, etc.) without clearing the
      // live field when Chromium would silently coerce an invalid value.
      const probe = element.cloneNode(false);
      probe.value = nextValue;
      if (nextValue && !probe.value) throw new Error('Invalid value for this field type.');
      element.focus();
      const inputType = nextValue ? 'insertText' : 'deleteContentBackward';
      const data = nextValue ? text : null;
      beforeEdit(element, data, inputType);
      if (element.type !== originalType) throw new Error('The field type changed while editing.');
      setNativeValue(element, nextValue);
      editEvent(element, 'input', data, inputType);
      const view = element.ownerDocument.defaultView;
      element.dispatchEvent(new view.Event('change', { bubbles: true }));
      return element.value.length;
    };

    const setSelectValue = (element, option) => {
      checkActive();
      const view = element.ownerDocument.defaultView;
      element.selectedIndex = option.index;
      element.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
      element.dispatchEvent(new view.Event('change', { bubbles: true }));
    };

    const dispatchMouseEvent = (element, type) => {
      const rect = element.getBoundingClientRect();
      const clientX = rect.x + rect.width / 2;
      const clientY = rect.y + rect.height / 2;
      const view = element.ownerDocument.defaultView;
      const base = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view,
        clientX: clientX,
        clientY: clientY,
        screenX: view.screenX + clientX,
        screenY: view.screenY + clientY,
        button: 0,
        buttons: type === 'mousedown' || type === 'pointerdown' ? 1 : 0,
      };
      if (type.startsWith('pointer')) {
        element.dispatchEvent(new view.PointerEvent(type, {
          ...base,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }));
      } else {
        element.dispatchEvent(new view.MouseEvent(type, {
          ...base,
          detail: type === 'click' ? 1 : 0,
        }));
      }
    };

    const dispatchSyntheticClick = (element) => {
      if (typeof element.focus === 'function') element.focus({ preventScroll: true });
      dispatchMouseEvent(element, 'pointerover');
      dispatchMouseEvent(element, 'pointerenter');
      dispatchMouseEvent(element, 'pointermove');
      dispatchMouseEvent(element, 'pointerdown');
      dispatchMouseEvent(element, 'mousedown');
      dispatchMouseEvent(element, 'pointerup');
      dispatchMouseEvent(element, 'mouseup');
      // Chromium handles checkbox/radio activation and input/change on click.
      dispatchMouseEvent(element, 'click');
    };

    const dispatchSyntheticHover = (element) => {
      dispatchMouseEvent(element, 'pointerover');
      dispatchMouseEvent(element, 'pointerenter');
      dispatchMouseEvent(element, 'pointermove');
      dispatchMouseEvent(element, 'mouseover');
      dispatchMouseEvent(element, 'mouseenter');
      dispatchMouseEvent(element, 'mousemove');
    };

    const keyModifierState = (modifiers) => {
      const values = new Set((modifiers || []).map((value) => String(value).toLowerCase()));
      return {
        altKey: values.has('alt') || values.has('option'),
        ctrlKey: values.has('control') || values.has('ctrl'),
        metaKey: values.has('meta') || values.has('cmd') || values.has('command'),
        shiftKey: values.has('shift'),
      };
    };

    const keyCharacter = (key, shiftKey) => {
      if (key === 'Space' || key === 'space' || key === ' ') return ' ';
      if (Array.from(key).length !== 1) return null;
      return shiftKey && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
    };

    const dispatchSyntheticKey = (target, key, modifiers) => {
      checkActive();
      if (!target) throw new Error('press_key requires a focused element.');
      const normalizedKey = key === 'Space' || key === 'space' ? ' ' : key === 'Esc' ? 'Escape' : key === 'Return' ? 'Enter' : key;
      const modifierState = keyModifierState(modifiers);
      const singleChar = Array.from(normalizedKey).length === 1;
      const code = normalizedKey === ' ' ? 'Space' : singleChar
        ? (/[a-zA-Z]/.test(normalizedKey) ? 'Key' + normalizedKey.toUpperCase() : /[0-9]/.test(normalizedKey) ? 'Digit' + normalizedKey : normalizedKey)
        : normalizedKey;
      const view = target.ownerDocument.defaultView;
      const init = {
        key: normalizedKey,
        code: code,
        bubbles: true,
        cancelable: true,
        composed: true,
        view,
        ...modifierState,
      };
      const proceed = target.dispatchEvent(new view.KeyboardEvent('keydown', init));
      const keypressProceed = proceed && (!(singleChar || normalizedKey === 'Enter') ||
        target.dispatchEvent(new view.KeyboardEvent('keypress', init)));
      const printable = !modifierState.ctrlKey && !modifierState.metaKey && !modifierState.altKey;
      const char = printable ? keyCharacter(normalizedKey, modifierState.shiftKey) : null;

      if (proceed && keypressProceed && printable) {
        if (target.isContentEditable) {
          checkEditable(target);
          try {
            if (normalizedKey === 'Backspace') target.ownerDocument.execCommand('delete');
            else if (normalizedKey === 'Delete') target.ownerDocument.execCommand('forwardDelete');
            else if (normalizedKey === 'Enter') target.ownerDocument.execCommand('insertLineBreak');
            else if (char) target.ownerDocument.execCommand('insertText', false, char);
          } catch {
            // Best-effort: the synthetic key events still reached listeners.
          }
        } else if (isKind(target, 'HTMLInputElement') || isKind(target, 'HTMLTextAreaElement')) {
          const start = target.selectionStart ?? target.value.length;
          const end = target.selectionEnd ?? start;
          let nextValue = null;
          let nextCaret = start;
          let inputType = 'insertText';
          if (normalizedKey === 'Backspace') {
            const from = start === end ? Math.max(0, start - 1) : start;
            nextValue = target.value.slice(0, from) + target.value.slice(end);
            nextCaret = from;
            inputType = 'deleteContentBackward';
          } else if (normalizedKey === 'Delete') {
            const to = start === end ? Math.min(target.value.length, end + 1) : end;
            nextValue = target.value.slice(0, start) + target.value.slice(to);
            nextCaret = start;
            inputType = 'deleteContentForward';
          } else if (normalizedKey === 'Enter' && isKind(target, 'HTMLTextAreaElement')) {
            nextValue = target.value.slice(0, start) + '\\n' + target.value.slice(end);
            nextCaret = start + 1;
            inputType = 'insertLineBreak';
          } else if (char) {
            nextValue = target.value.slice(0, start) + char + target.value.slice(end);
            nextCaret = start + char.length;
          }
          if (nextValue !== null) {
            checkEditable(target);
            if (editEvent(target, 'beforeinput', char, inputType)) {
              checkEditable(target);
              setNativeValue(target, nextValue);
              if (target.selectionStart !== null) target.setSelectionRange?.(nextCaret, nextCaret);
              editEvent(target, 'input', char, inputType);
            }
          }
        }
      }

      target.dispatchEvent(new view.KeyboardEvent('keyup', init));
      return { key: normalizedKey };
    };

    switch (payload?.type) {
      case 'click': {
        const { element } = await readyTarget(payload);
        dispatchSyntheticClick(element);
        return { ok: true, type: payload.type, selector: payload.selector, ref: payload.ref };
      }

      case 'input': {
        const { element } = await readyTarget(payload);
        const textLength = setInputValue(element, payload.text, Boolean(payload.append));
        return { ok: true, type: payload.type, selector: payload.selector, ref: payload.ref, textLength, position: controlPoint(element) };
      }

      case 'select': {
        const { element, option } = await readyTarget(payload);
        setSelectValue(element, option);
        return { ok: true, type: payload.type, selector: payload.selector, ref: payload.ref, position: controlPoint(element) };
      }

      case 'batch_input': {
        if (!Array.isArray(payload.fields) || !payload.fields.length) {
          throw new Error('batch_input requires a non-empty fields array');
        }
        const skipped = [];
        let firstError, position;
        for (const [index, field] of payload.fields.entries()) {
          try {
            const { element, option } = await readyTarget({ ...field, type: 'batch_input' });
            if (option) {
              setSelectValue(element, option);
            } else {
              setInputValue(element, field.text, Boolean(field.append));
            }
            position = controlPoint(element);
          } catch (error) {
            checkActive();
            if (!skipped.length) firstError = error.message;
            skipped.push(index + 1);
          }
        }
        const filled = payload.fields.length - skipped.length;
        if (skipped.length) {
          return {
            ok: false, type: payload.type, filled, skipped: skipped.length,
            error: 'Filled ' + filled + ' field(s). Skipped field number(s): ' + skipped.join(', ') +
              '. ' + firstError + ' Check only the skipped fields before submitting. Do not refill completed fields.',
          };
        }
        return { ok: true, type: payload.type, filled, skipped: 0, position };
      }

      case 'extract': {
        let text = '';
        if ((payload.selector && String(payload.selector).trim()) || payload.ref) {
          const element = resolveTarget(payload);
          text = normalizeReadableText(readableText(element));
        } else {
          text = normalizeReadableText(pageTextAcrossFrames(payload.frame));
        }
        const offset = Math.max(0, Number(payload.offset) || 0);
        const rawMaxChars = typeof payload.maxChars === 'number' ? payload.maxChars : null;
        const limit = rawMaxChars === 0 ? 1000000 : rawMaxChars !== null && rawMaxChars > 0 ? Math.min(rawMaxChars, 200000) : 60000;
        const slice = text.slice(offset, offset + limit);
        const truncated = offset + slice.length < text.length;
        return {
          ok: true,
          type: payload.type,
          selector: payload.selector,
          ref: payload.ref,
          text: slice,
          offset,
          truncated,
          totalLength: text.length
        };
      }

      case 'hover': {
        const { element } = await readyTarget(payload);
        dispatchSyntheticHover(element);
        return { ok: true, type: payload.type, selector: payload.selector, ref: payload.ref };
      }

      case 'focus': {
        const { element } = await readyTarget(payload);
        element.focus({ preventScroll: true });
        if (deepActiveElement() !== element) throw new Error('Page focus changed.');
        return { ok: true, type: payload.type, selector: payload.selector, ref: payload.ref };
      }

      case 'press_key': {
        if (!payload.key) throw new Error('press_key requires a non-empty key.');
        const target = (payload.selector || payload.ref || payload.name) ? (await readyTarget(payload)).element : (deepActiveElement() || document.body);
        if (protectedField(target)) throw new Error('Protected page field.');
        if (payload.frame && !searchRoots(payload.frame).includes(rootOf(target))) throw new Error('Focus is outside the requested frame.');
        target.focus?.();
        if (deepActiveElement() !== target || protectedField(target)) throw new Error('Page focus changed.');
        const keyResult = dispatchSyntheticKey(target, payload.key, payload.modifiers);
        return { ok: true, type: payload.type, selector: payload.selector, ref: payload.ref, key: keyResult.key };
      }

      case 'scroll': {
        const targeted = payload.selector || payload.ref || payload.name;
        const scroller = targeted ? (await readyTarget(payload)).element
          : payload.frame ? searchRoots(payload.frame)[0]?.defaultView : window;
        checkActive();
        if (!scroller?.scrollTo) throw new Error('The requested scroll target was not found.');
        const top = Number(payload.top) || 0;
        const left = payload.left ?? (targeted ? scroller.scrollLeft : scroller.scrollX);
        // Even on pages using smooth CSS scrolling, report the final clamped
        // position before a following batch step measures or clicks a target.
        scroller.scrollTo({ top, left, behavior: 'instant' });
        return {
          ok: true, type: payload.type, ref: payload.ref, selector: payload.selector,
          top: targeted ? scroller.scrollTop : scroller.scrollY,
          left: targeted ? scroller.scrollLeft : scroller.scrollX,
        };
      }

      case 'find': {
        const limit = Math.max(1, Math.min(Number(payload.limit) || 20, 50));
        const nodes = queryDeep(payload.selector || interactiveSelector, payload.frame);
        const role = payload.role ? String(payload.role).toLowerCase() : '';
        const name = payload.name ? String(payload.name).toLowerCase() : '';
        const text = payload.text ? String(payload.text).toLowerCase() : '';
        const matches = [];
        for (const element of nodes) {
          if (protectedField(element) || !isElementVisible(element)) continue;
          if (role && String(inferredRole(element) || '').toLowerCase() !== role) continue;
          if (name && !accessibleName(element).toLowerCase().includes(name)) continue;
          if (text && !normalizeText(readableText(element) || element.getAttribute('value') || '').toLowerCase().includes(text)) continue;
          if (!isElementVisible(element)) continue;
          const tag = element.tagName.toLowerCase();
          const ariaChecked = element.getAttribute('aria-checked');
          matches.push({
            ref: refFor(element),
            ...frameInfo(element),
            selector: buildSelector(element),
            tag,
            text: normalizeText(readableText(element) || element.getAttribute('value') || '').slice(0, 240),
            role: inferredRole(element),
            name: accessibleName(element).slice(0, 240),
            type: isKind(element, 'HTMLInputElement')
              ? (element.getAttribute('type') || 'text')
              : isKind(element, 'HTMLButtonElement')
                ? (element.getAttribute('type') || 'button')
                : element.isContentEditable ? 'contenteditable' : null,
            value: isKind(element, 'HTMLInputElement') || isKind(element, 'HTMLTextAreaElement') || isKind(element, 'HTMLSelectElement')
              ? String(element.value || '').slice(0, 2000)
              : element.isContentEditable
                ? normalizeText(readableText(element)).slice(0, 2000)
                : null,
            href: elementHref(element),
            placeholder: element.getAttribute('placeholder') || null,
            title: element.getAttribute('title') || null,
            checked: isKind(element, 'HTMLInputElement') && (element.type === 'checkbox' || element.type === 'radio')
              ? Boolean(element.checked)
              : ariaChecked === 'true' ? true : ariaChecked === 'false' ? false : null,
            disabled: isDisabled(element),
            visible: true,
            bounds: elementBounds(element),
          });
          if (matches.length >= limit) break;
        }
        return { ok: true, type: payload.type, matches };
      }

      default:
        throw new Error('Unsupported browser automation action.');
    }
  `, action, signal);
    const { position, ...outcome } = await withTimeout(pageAction, PAGE_ACTION_TIMEOUT_MS, `${action.type} action`);
    signal?.throwIfAborted();
    if (position) reportTypingPosition(webview, position);
    result = outcome;
  } catch (error) {
    navigation?.cancel();
    throw error;
  }

  if (navigation) {
    const outcome = await navigation.start();
    const withOutcome = withNavigationOutcome(result, outcome);
    return fallbackNote
      ? { ...withOutcome, note: [withOutcome.note, fallbackNote].filter(Boolean).join(" ") }
      : withOutcome;
  }

  return fallbackNote ? { ...result, note: fallbackNote } : result;
}

function readWebviewUrl (webview: WebviewLikeElement): string | undefined {
  try {
    return webview.getURL() || undefined;
  } catch {
    return undefined;
  }
}

function reloadPage() {
  if (watchOnly.value) return;
  if (failedPage.value) {
    loadUrlInWebview(failedPage.value.url);
    return;
  }
  const webview = webviewRef.value;
  if (!webview) return;
  try {
    if (typeof webview.reload === "function") {
      webview.reload();
      return;
    }
  } catch {
    // Fall through to a URL reload when the webview is mid-navigation.
  }
  loadUrlInWebview(currentUrl.value);
}

const PAGE_CONTEXT_MENU_WIDTH = 200;
const PAGE_CONTEXT_MENU_ITEM_HEIGHT = 32;

/**
 * Collects the live selection and the element under the right-click point.
 * Falls back to the (possibly truncated) selectionText carried by the guest
 * context-menu params when the page is mid-navigation.
 */
async function capturePageContextAtPoint(
  x: number,
  y: number,
): Promise<{ selectionText: string; elementInfo: BrowserContextElementInfo | null }> {
  return await executeInPage<{ selectionText: string; elementInfo: BrowserContextElementInfo | null }>(`
    ${PAGE_SCRIPT_HELPERS}

    let selectionText = '';
    try {
      selectionText = String(window.getSelection() || '');
    } catch {
      selectionText = '';
    }

    let pointElement = null;
    try {
      pointElement = document.elementFromPoint(payload.x, payload.y) || null;
    } catch {
      pointElement = null;
    }

    // Climb a few levels so a click on a short inline node picks up the
    // surrounding text-bearing block instead of a one-word <span>.
    let target = pointElement;
    for (let i = 0; i < 3 && target && target.parentElement; i++) {
      const tag = target.tagName ? target.tagName.toLowerCase() : '';
      if (tag === 'body' || tag === 'html') break;
      const textLength = normalizeText(target.innerText || '').length;
      if (textLength >= 40) break;
      const parent = target.parentElement;
      if (normalizeText(parent.innerText || '').length <= textLength) break;
      target = parent;
    }

    let elementInfo = null;
    if (target && target instanceof Element) {
      const tag = target.tagName ? target.tagName.toLowerCase() : '';
      if (tag !== 'html' && tag !== 'body') {
        elementInfo = {
          selector: buildSelector(target) || '',
          tag,
          text: normalizeText(target.innerText || '').slice(0, ${PAGE_CONTEXT_TEXT_LIMIT}),
        };
      }
    }

    return {
      selectionText: normalizeText(selectionText).slice(0, ${PAGE_CONTEXT_TEXT_LIMIT}),
      elementInfo,
    };
  `, { x, y });
}

function estimatePageContextMenuHeight(): number {
  let items = 1; // the fixed AI-operate entry
  if (pageContextMenu.hasSelection) items += 2;
  else if (pageContextMenu.hasElement) items += 1;
  if (pageContextMenu.hasLink) items += 1;
  return items * PAGE_CONTEXT_MENU_ITEM_HEIGHT + 12;
}

async function handleBrowserPageContextMenu(payload: BrowserPageContextMenuPayload): Promise<void> {
  const webview = webviewRef.value;
  if (!canInteract.value || !webview || typeof webview.getWebContentsId !== "function") return;

  let ownGuestId: number | null = null;
  try {
    ownGuestId = webview.getWebContentsId();
  } catch {
    return;
  }
  if (ownGuestId !== payload.webContentsId) return;

  hideAllContextMenus();
  const menuVersion = pageContextMenuVersion;
  const params = payload.params;
  let selectionText = params.selectionText || "";
  let element: BrowserContextElementInfo | null = null;
  try {
    const captured = await capturePageContextAtPoint(params.x, params.y);
    if (captured.selectionText) selectionText = captured.selectionText;
    element = captured.elementInfo;
  } catch {
    // The guest is navigating; keep whatever the params carried.
  }
  if (menuVersion !== pageContextMenuVersion || !canInteract.value || !webview.isConnected || webview !== webviewRef.value) return;

  pageContextSnapshot = {
    selectionText,
    element,
    linkURL: params.linkURL || "",
  };

  pageContextMenu.copied = false;
  pageContextMenu.hasSelection = selectionText.trim().length > 0;
  pageContextMenu.hasElement = !pageContextMenu.hasSelection && Boolean(element?.text);
  pageContextMenu.hasLink = Boolean(params.linkURL);

  const rect = webview.getBoundingClientRect();
  const menuHeight = estimatePageContextMenuHeight();
  pageContextMenu.x = Math.max(
    8,
    Math.min(rect.left + params.x, window.innerWidth - PAGE_CONTEXT_MENU_WIDTH - 8),
  );
  pageContextMenu.y = Math.max(
    8,
    Math.min(rect.top + params.y, window.innerHeight - menuHeight - 8),
  );
  pageContextMenu.visible = true;
}

function hidePageContextMenu() {
  pageContextMenuVersion++;
  pageContextMenu.visible = false;
  pageContextMenu.copied = false;
  pageContextSnapshot = null;
  if (pageContextMenuResetTimer != null) {
    window.clearTimeout(pageContextMenuResetTimer);
    pageContextMenuResetTimer = null;
  }
}

async function copyPageContextText(text: string | undefined) {
  if (!canInteract.value || !pageContextMenu.visible || !text) return;
  const menuVersion = pageContextMenuVersion;
  try {
    await writeTextToClipboard(text);
  } catch {
    if (menuVersion === pageContextMenuVersion) hidePageContextMenu();
    return;
  }
  if (menuVersion !== pageContextMenuVersion) return;
  pageContextMenu.copied = true;
  if (pageContextMenuResetTimer != null) window.clearTimeout(pageContextMenuResetTimer);
  pageContextMenuResetTimer = window.setTimeout(hidePageContextMenu, 650);
}

function copyPageSelection() {
  return copyPageContextText(pageContextSnapshot?.selectionText);
}

function copyPageLink() {
  return copyPageContextText(pageContextSnapshot?.linkURL);
}

function addPageContentToContext() {
  const snapshot = pageContextSnapshot;
  if (!canInteract.value || !pageContextMenu.visible || !snapshot) return;
  hidePageContextMenu();

  if (snapshot.selectionText.trim()) {
    emit("contextAdd", {
      kind: "selection",
      url: currentUrl.value,
      title: currentTitle.value,
      text: snapshot.selectionText,
    });
    return;
  }
  if (snapshot.element?.text) {
    emit("contextAdd", {
      kind: "element",
      url: currentUrl.value,
      title: currentTitle.value,
      text: snapshot.element.text,
      selector: snapshot.element.selector || undefined,
      tag: snapshot.element.tag || undefined,
    });
  }
}

function requestAiOperate() {
  if (!canInteract.value) return;
  hidePageContextMenu();
  emit("aiOperateRequest");
}

defineExpose({
  captureAutomationSnapshot,
  captureArticleSnapshot,
  captureSearchResults,
  captureScreenshot,
  captureDiagnostics,
  runAutomationAction,
  getWebContentsId,
  getDocumentVersion: () => documentVersion,
  getLoadFailure: () => failedPage.value && (failedPage.value.crashed ? "renderer_crashed" : failedPage.value.code || "load_failed"),
  getURL,
  isLoading,
  canSuspend,
  waitForReady,
  reload: reloadPage,
  copyUrl,
});

/** Guest webContents id of the embedded page, or null before it attaches. */
function getWebContentsId(): number | null {
  const webview = webviewRef.value;
  if (!webview || typeof webview.getWebContentsId !== "function") return null;
  try {
    return webview.getWebContentsId();
  } catch {
    return null;
  }
}

/** Current guest URL, or null before the webview attaches. */
function getURL(): string | null {
  const webview = webviewRef.value;
  if (!webview || typeof webview.getURL !== "function") return null;
  try {
    return webview.getURL() || null;
  } catch {
    return null;
  }
}

/** Whether the guest main frame is currently loading. */
function isLoading(): boolean {
  const webview = webviewRef.value;
  if (!webview || typeof webview.isLoading !== "function") return false;
  try {
    return Boolean(webview.isLoading());
  } catch {
    return false;
  }
}

/** Asked only for hidden idle guests under memory pressure. Nothing from a
 * form crosses the guest boundary, including which part blocked suspension. */
async function canSuspend(): Promise<boolean> {
  if (!props.backgroundHost || props.interactive || props.manualControl || loadingPage.value) return false;
  return withTimeout(executeInPage<boolean>(`
    const roots = [document];
    const edited = window.__worldbaseEditedFields;
    if (!edited) return false;
    let visited = 0;
    for (const root of roots) {
      if (roots.length > 128) return false;
      for (const el of root.querySelectorAll('*')) {
        if (++visited > 100000) return false;
        if (el.shadowRoot) roots.push(el.shadowRoot);
        if (el.localName === 'iframe' || el.localName === 'frame') {
          if (!el.contentDocument) return false;
          roots.push(el.contentDocument);
        }
        if (edited.has(el)) return false;
        if (el.localName === 'input') {
          if (el.type === 'hidden' || el.type === 'button' || el.type === 'submit' || el.type === 'reset') continue;
          if (el.type === 'password' || el.autocomplete === 'one-time-code' || el.autocomplete === 'username') return false;
          if (el.type === 'file') {
            if (el.files?.length) return false;
          } else if (el.type === 'checkbox' || el.type === 'radio') {
            if (el.checked !== el.defaultChecked) return false;
          } else if (el.value !== el.defaultValue) return false;
        } else if (el.localName === 'textarea' && el.value !== el.defaultValue) return false;
        else if (el.localName === 'select') {
          const options = Array.from(el.options);
          if (!el.multiple && !options.some(o => o.defaultSelected)) {
            if (el.selectedIndex > 0) return false;
          } else if (options.some(o => o.selected !== o.defaultSelected)) return false;
        } else if (el.isContentEditable || el.getAttribute('role') === 'textbox') return false;
      }
    }
    return document.readyState === 'complete';
  `), 500, "Check background page");
}

/** Resolves once the guest is no longer loading (or rejects on timeout). */
async function waitForReady(timeoutMs = 15000): Promise<void> {
  const effectiveTimeout = Math.max(100, Math.min(Number(timeoutMs) || 15000, 25000));
  const deadline = Date.now() + effectiveTimeout;
  if (!webviewRef.value) {
    throw new Error("Browser readiness is unavailable before the page surface attaches.");
  }
  while (isLoading()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${effectiveTimeout}ms waiting for the page to become ready.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function emitStateChange() {
  const webview = webviewRef.value;
  navigationBackAvailable.value = Boolean(webview && canWebviewGo(webview, "back"));
  navigationForwardAvailable.value = Boolean(webview && canWebviewGo(webview, "forward"));
  emit("stateChange", {
    appId: props.appId,
    url: currentUrl.value,
    title: currentTitle.value,
    icon: currentIcon.value,
  });
}

function emitShellContextMenu(event: MouseEvent) {
  if (!canInteract.value) return;
  hideAllContextMenus();
  console.info("[browser-webview] shell-contextmenu", {
    appId: props.appId,
    x: event.clientX,
    y: event.clientY,
    url: currentUrl.value,
    title: currentTitle.value,
  });
  emit("contextMenu", {
    appId: props.appId,
    x: event.clientX,
    y: event.clientY,
  });
}

function syncFromWebview() {
  const webview = webviewRef.value;
  if (!webview) return;

  try {
    const nextUrl = webview.getURL();
    if (nextUrl && !nextUrl.startsWith("chrome-error:")) {
      currentUrl.value = nextUrl;
      syncAddressInput();
    }
  } catch {
    // Ignore transient URL access failures while the webview is navigating.
  }

  emitStateChange();
}

function attachWebviewListeners() {
  const webview = webviewRef.value;
  if (!webview) return () => {};
  applyBackgroundHostMediaPolicy(webview);

  const handleTitleUpdated = (event: Event) => {
    const payload = event as Event & { title?: string };
    currentTitle.value =
      payload.title?.trim() || currentTitle.value || currentUrl.value;
    emitStateChange();
  };

  const handleFaviconUpdated = (event: Event) => {
    const payload = event as Event & { favicons?: string[] };
    currentIcon.value = payload.favicons?.[0] || currentIcon.value;
    emitStateChange();
  };

  const handleNavigation = (event: Event) => {
    const payload = event as Event & { isMainFrame?: boolean; url?: string };
    if (payload.isMainFrame === false) return;
    if (event.type === "did-navigate") documentVersion++;
    if (event.type === "did-stop-loading") {
      loadingPage.value = false;
      pendingAddress.value = "";
      if (props.backgroundHost) emit("loadSettled");
    } else if (!payload.url?.startsWith("chrome-error:")) {
      navigationSerial++;
      pendingAddress.value = "";
    }
    syncFromWebview();
  };

  const handleFind = (event: Event) => {
    finder.receive((event as Event & { result?: Parameters<typeof finder.receive>[0] }).result);
  };

  const handleStartLoading = () => { loadingPage.value = true; };

  const handleDidFinishLoad = () => {
    console.info("[browser-webview] did-finish-load", {
      appId: props.appId,
      url: currentUrl.value,
      title: currentTitle.value,
    });
    syncFromWebview();
  };

  const handleDomReady = () => {
    syncZoom();
    applyBackgroundHostMediaPolicy(webview);
    void syncPageThemeToGuest(webview);
    // Controlled fields can update their own defaultValue on each edit.
    // Remember only element identities, never field contents.
    if (props.backgroundHost) {
      void webview.executeJavaScript?.(`(() => {
        if (window.__worldbaseEditedFields) return;
        const edited = window.__worldbaseEditedFields = new WeakSet();
        const mark = event => edited.add(event.composedPath()[0]);
        window.addEventListener('input', mark, true);
        window.addEventListener('change', mark, true);
        window.addEventListener('reset', event => {
          const form = event.target;
          queueMicrotask(() => {
            if (!event.defaultPrevented && form?.elements) {
              for (const field of form.elements) edited.delete(field);
            }
          });
        }, true);
      })()`, false).catch(() => {});
    }
    void installDiagnosticsHooks();
  };

  const handleDidStartNavigation = (event: Event) => {
    const payload = event as Event & { isMainFrame?: boolean; isInPlace?: boolean; url?: string };
    if (payload.isMainFrame === false) return;
    if (!payload.isInPlace) hideAllContextMenus();
    if ((!props.hideBar || props.backgroundHost) && !payload.isInPlace && !payload.url?.startsWith("chrome-error:")) {
      failedPage.value = null;
      pendingAddress.value = (payload.url && normalizeWebUrlInput(payload.url)) || pendingAddress.value;
      closeTool();
      syncAddressInput();
    }
    diagnosticsNavigationId += 1;
    consoleBuffer.length = 0;
    pageErrorBuffer.length = 0;
  };

  const handleConsoleMessage = (event: Event) => {
    const payload = event as Event & {
      level?: number | string;
      message?: string;
      line?: number;
      sourceId?: string;
    };
    const level = String(payload.level ?? "info");
    const normalizedLevel: BrowserAutomationConsoleEntry["level"] =
      level === "error" || level === "3"
        ? "error"
        : level === "warning" || level === "warn" || level === "2"
          ? "warning"
          : level === "debug" || level === "0"
            ? "debug"
            : "info";
    consoleBuffer.push({
      level: normalizedLevel,
      message: String(payload.message ?? "").slice(0, 4000),
      source: payload.sourceId ? String(payload.sourceId).slice(0, 2000) : null,
      line: typeof payload.line === "number" ? payload.line : null,
      timestamp: Date.now(),
    });
    if (consoleBuffer.length > MAX_DIAGNOSTICS_ENTRIES) {
      consoleBuffer.splice(0, consoleBuffer.length - MAX_DIAGNOSTICS_ENTRIES);
    }
  };

  const handleDidFailLoad = (event: Event) => {
    const payload = event as Event & {
      errorCode?: number;
      errorDescription?: string;
      validatedURL?: string;
      isMainFrame?: boolean;
    };

    console.warn("[browser-webview] did-fail-load", {
      appId: props.appId,
      url: payload.validatedURL || currentUrl.value,
      errorCode: payload.errorCode,
      errorDescription: payload.errorDescription,
      isMainFrame: payload.isMainFrame,
    });

    if (payload.isMainFrame === false) return;
    if (Number(payload.errorCode) === -3) return;
    const attempted = payload.validatedURL && normalizeWebUrlInput(payload.validatedURL);
    showLoadFailure(attempted || pendingAddress.value || currentUrl.value, payload.errorDescription);
    pageErrorBuffer.push({
      kind: "load",
      message: String(payload.errorDescription || `Page load failed (${payload.errorCode ?? "unknown"})`).slice(0, 4000),
      source: payload.validatedURL || currentUrl.value,
      timestamp: Date.now(),
    });
    if (pageErrorBuffer.length > MAX_DIAGNOSTICS_ENTRIES) {
      pageErrorBuffer.splice(0, pageErrorBuffer.length - MAX_DIAGNOSTICS_ENTRIES);
    }
  };

  const handleRenderProcessGone = (event: Event) => {
    const payload = event as Event & { details?: { reason?: string; exitCode?: number } };
    showLoadFailure(pendingAddress.value || currentUrl.value, null, true);
    pageErrorBuffer.push({
      kind: "crash",
      message: `Renderer process exited (${payload.details?.reason || "unknown"}, code ${payload.details?.exitCode ?? "?"})`,
      timestamp: Date.now(),
    });
    if (pageErrorBuffer.length > MAX_DIAGNOSTICS_ENTRIES) {
      pageErrorBuffer.splice(0, pageErrorBuffer.length - MAX_DIAGNOSTICS_ENTRIES);
    }
  };

  webview.addEventListener("did-start-loading", handleStartLoading);
  webview.addEventListener("found-in-page", handleFind);
  webview.addEventListener("focus", syncZoom);
  webview.addEventListener(
    "page-title-updated",
    handleTitleUpdated as EventListener,
  );
  webview.addEventListener(
    "page-favicon-updated",
    handleFaviconUpdated as EventListener,
  );
  webview.addEventListener(
    "did-start-navigation",
    handleDidStartNavigation as EventListener,
  );
  webview.addEventListener("did-navigate", handleNavigation as EventListener);
  webview.addEventListener(
    "did-navigate-in-page",
    handleNavigation as EventListener,
  );
  webview.addEventListener(
    "did-stop-loading",
    handleNavigation as EventListener,
  );
  webview.addEventListener(
    "did-finish-load",
    handleDidFinishLoad as EventListener,
  );
  webview.addEventListener("did-fail-load", handleDidFailLoad as EventListener);
  webview.addEventListener("dom-ready", handleDomReady as EventListener);
  webview.addEventListener("console-message", handleConsoleMessage as EventListener);
  webview.addEventListener("render-process-gone", handleRenderProcessGone as EventListener);

  return () => {
    webview.removeEventListener("did-start-loading", handleStartLoading);
    webview.removeEventListener("found-in-page", handleFind);
    webview.removeEventListener("focus", syncZoom);
    webview.removeEventListener(
      "page-title-updated",
      handleTitleUpdated as EventListener,
    );
    webview.removeEventListener(
      "page-favicon-updated",
      handleFaviconUpdated as EventListener,
    );
    webview.removeEventListener(
      "did-start-navigation",
      handleDidStartNavigation as EventListener,
    );
    webview.removeEventListener(
      "did-navigate",
      handleNavigation as EventListener,
    );
    webview.removeEventListener(
      "did-navigate-in-page",
      handleNavigation as EventListener,
    );
    webview.removeEventListener(
      "did-stop-loading",
      handleNavigation as EventListener,
    );
    webview.removeEventListener(
      "did-finish-load",
      handleDidFinishLoad as EventListener,
    );
    webview.removeEventListener(
      "did-fail-load",
      handleDidFailLoad as EventListener,
    );
    webview.removeEventListener("dom-ready", handleDomReady as EventListener);
    webview.removeEventListener("console-message", handleConsoleMessage as EventListener);
    webview.removeEventListener("render-process-gone", handleRenderProcessGone as EventListener);
  };
}

let detachListeners: (() => void) | null = null;
let hostThemeObserver: MutationObserver | null = null;
let stopSystemThemeWatcher: (() => void) | null = null;

watch(
  () => props.url,
  async (nextUrl) => {
    if (nextUrl === currentUrl.value || nextUrl === pendingAddress.value) return;
    currentUrl.value = nextUrl;
    syncAddressInput(nextUrl);
    await nextTick();
    const webview = webviewRef.value;
    if (!webview) return;
    try {
      const activeUrl = webview.getURL();
      if (activeUrl !== nextUrl) {
        loadUrlInWebview(nextUrl);
      }
    } catch {
      loadUrlInWebview(nextUrl);
    }
  },
  { flush: "post" },
);

watch(
  () => props.title,
  (nextTitle) => {
    if (nextTitle.trim()) currentTitle.value = nextTitle;
  },
);

watch(
  () => props.icon,
  (nextIcon) => {
    currentIcon.value = nextIcon;
  },
);

function hideAllContextMenus() {
  hideAddressContextMenu();
  hidePageContextMenu();
}

onActivated(() => { tabActive.value = true; });
onDeactivated(() => { tabActive.value = false; });
watch(canInteract, (active) => {
  if (active) return;
  if (props.backgroundHost) {
    // Relinquish keyboard focus as well as mouse input when leaving manual
    // control. A focused Electron guest can outlive the toolbar transition.
    if (document.activeElement === webviewRef.value) webviewRef.value?.blur();
    addressInputRef.value?.blur();
    findInput.value?.blur();
  }
  hideAllContextMenus();
  closeTool();
  handleAddressBlur();
}, { flush: "sync" });

onMounted(async () => {
  document.addEventListener("click", hideAllContextMenus);
  window.addEventListener("blur", hideAllContextMenus);
  browserPageContextMenuCleanup = window.electronAPI?.onBrowserPageContextMenu?.((payload) => {
    void handleBrowserPageContextMenu(payload);
  }) || null;
  hostThemeObserver = new MutationObserver(() => {
    void syncPageThemeToGuest();
  });
  hostThemeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  stopSystemThemeWatcher = watchSystemThemeChange(() => {
    void syncPageThemeToGuest();
  });
  await nextTick();
  detachListeners = attachWebviewListeners();
  void syncPageThemeToGuest();
  emitStateChange();
});

onUnmounted(() => {
  clearTimeout(noticeTimeout);
  clearTimeout(pointerTimer);
  finder.clear();
  navigationSerial++;
  document.removeEventListener("click", hideAllContextMenus);
  window.removeEventListener("blur", hideAllContextMenus);
  browserPageContextMenuCleanup?.();
  browserPageContextMenuCleanup = null;
  hostThemeObserver?.disconnect();
  hostThemeObserver = null;
  stopSystemThemeWatcher?.();
  stopSystemThemeWatcher = null;
  hideAddressContextMenu();
  hidePageContextMenu();
  detachListeners?.();
});
</script>

<template>
  <div
    class="browser-view-shell"
    :class="{ 'browser-view-observing': watchOnly }"
    :inert="!canInteract"
    @keydown="toolbarShortcut"
    @contextmenu.prevent="emitShellContextMenu($event)"
  >
    <div
      v-if="!props.hideBar"
      v-show="!compactHome"
      class="browser-view-bar"
      @contextmenu.prevent="emitShellContextMenu($event)"
    >
      <div class="browser-view-navigation">
        <UiButton v-if="props.closable" variant="ghost" size="icon-sm" class="browser-view-close" :title="t('appShell.browserClose')" :aria-label="t('appShell.browserClose')" @click="emit('close')"><UiIcon name="x" /></UiButton>
        <UiButton variant="ghost" size="icon-sm" class="browser-view-back" :disabled="watchOnly || !navigationBackAvailable" :title="t('appShell.browserBack')" :aria-label="t('appShell.browserBack')" @click="navigateHistory('back')"><UiIcon name="arrow-left" /></UiButton>
        <UiButton variant="ghost" size="icon-sm" class="browser-view-forward" :disabled="watchOnly || !navigationForwardAvailable" :title="t('appShell.browserForward')" :aria-label="t('appShell.browserForward')" @click="navigateHistory('forward')"><UiIcon name="arrow-right" /></UiButton>
        <UiButton v-if="loadingPage" variant="ghost" size="icon-sm" class="browser-view-stop" :disabled="watchOnly" :title="t('chatUi.browserUiStop')" :aria-label="t('chatUi.browserUiStop')" @click="stopLoading"><X /></UiButton>
        <UiButton v-else variant="ghost" size="icon-sm" class="browser-view-reload" :disabled="watchOnly" :title="t('appShell.browserReload')" :aria-label="t('appShell.browserReload')" @click="reloadPage"><UiIcon name="refresh" /></UiButton>
      </div>
      <span v-if="currentTitle" class="browser-view-title" :title="currentTitle">{{ currentTitle }}</span>
      <form class="browser-view-address-form" @submit.prevent="submitAddress">
        <span class="browser-view-icon-wrap" aria-hidden="true">
          <CircleAlert v-if="invalidAddress || failedPage" class="browser-view-warning" />
          <img v-else-if="resolvedIcon.kind === 'image'" :src="resolvedIcon.value" alt="" class="browser-view-icon-img" @error="currentIcon = undefined" />
          <UiIconText v-else-if="resolvedIcon.value.startsWith('svg:') || resolvedIcon.value.length <= 2" :text="resolvedIcon.value" />
          <Globe v-else />
        </span>
        <UiInput as-child><input
          ref="addressInputRef" v-model="addressInput"
          class="browser-view-url-input"
          :readonly="watchOnly"
          type="text" spellcheck="false" autocomplete="off" autocapitalize="off"
          :title="addressInput" :placeholder="t('chatUi.browserUiAddress')"
          :aria-label="t('chatUi.browserUiAddress')" :aria-invalid="invalidAddress"
          @input="invalidAddress = false" @focus="handleAddressFocus" @blur="handleAddressBlur"
          @keydown.esc.prevent.stop="cancelAddressEdit" @contextmenu.prevent.stop="openAddressContextMenu"
        /></UiInput>
        <UiButton
          v-if="isAddressInputFocused" type="submit" variant="ghost" size="icon-xs" class="address-action"
          :title="t('chatUi.browserUiGo')" :aria-label="t('chatUi.browserUiGo')" @mousedown.prevent
        ><ArrowRight /></UiButton>
        <UiButton
          v-else type="button" variant="ghost" size="icon-xs" class="address-action"
          :disabled="watchOnly || !addressInput" :title="t('chatUi.copyLink')" :aria-label="t('chatUi.copyLink')" @click="copyUrl"
        ><Check v-if="notice === t('chatUi.copied')" /><Copy v-else /></UiButton>
      </form>
      <div class="browser-view-tools">
        <UiButton
          ref="findButton" variant="ghost" size="icon-xs" class="browser-find-toggle"
          :aria-expanded="activeTool === 'find'" :title="t('chatUi.browserUiFind')" :aria-label="t('chatUi.browserUiFind')"
          :disabled="watchOnly || !!failedPage" @click="toggleTool('find')"
        ><Search /></UiButton>
        <UiButton
          variant="ghost" size="xs" class="browser-zoom-toggle"
          :aria-expanded="activeTool === 'zoom'" :title="t('chatUi.browserUiZoom')" :aria-label="t('chatUi.browserUiZoom') + ' ' + zoomPercent + '%'"
          :disabled="watchOnly || !!failedPage" @click="toggleTool('zoom')"
        >{{ zoomPercent }}% <ChevronDown /></UiButton>
        <UiButton
          v-if="chatContextActions" variant="ghost" size="icon-xs" class="browser-ai"
          :title="t('chatUi.letAiOperatePage')" :aria-label="t('chatUi.letAiOperatePage')" @click="requestAiOperate"
        ><UiIcon name="sparkles" /></UiButton>
      </div>
      <div v-if="loadingPage" class="browser-load-track" role="progressbar" :aria-label="t('common.loading')"></div>
    </div>
    <div v-if="!hideBar && invalidAddress" class="browser-address-warning" role="alert">{{ t('chatUi.browserUiInvalid') }}</div>
    <div v-if="!hideBar && activeTool" class="browser-tool-row">
      <template v-if="activeTool === 'find'">
        <UiInput as-child class="browser-find-field">
          <input
            ref="findInput" v-model="findQuery" :placeholder="t('chatUi.browserUiFind')" :aria-label="t('chatUi.browserUiFind')"
            spellcheck="false" autocomplete="off"
            @keydown.enter="findOnEnter"
          />
        </UiInput>
        <span role="status" class="browser-find-total">
          <template v-if="finder.state.failed">{{ t('chatUi.browserUiUnavailable') }}</template>
          <template v-else-if="finder.state.text">{{ finder.state.pending ? '…' : finder.state.active + ' / ' + finder.state.total }}</template>
        </span>
        <UiButton variant="ghost" size="icon-xs" class="browser-find-prev" :title="t('chatUi.browserUiPrevious')" :aria-label="t('chatUi.browserUiPrevious')" :disabled="!finder.state.total" @click="finder.search(false)"><ChevronUp /></UiButton>
        <UiButton variant="ghost" size="icon-xs" class="browser-find-next" :title="t('chatUi.browserUiNext')" :aria-label="t('chatUi.browserUiNext')" :disabled="!finder.state.total" @click="finder.search()"><ChevronDown /></UiButton>
      </template>
      <template v-else>
        <span class="browser-zoom-label">{{ t('chatUi.browserUiZoom') }}</span>
        <UiButton variant="ghost" size="icon-xs" class="browser-zoom-out" :disabled="zoomPercent <= 50" :title="t('chatUi.browserUiZoomOut')" :aria-label="t('chatUi.browserUiZoomOut')" @click="changeZoom(-1)"><Minus /></UiButton>
        <span class="browser-zoom-value" role="status">{{ zoomPercent }}%</span>
        <UiButton variant="ghost" size="icon-xs" class="browser-zoom-in" :disabled="zoomPercent >= 300" :title="t('chatUi.browserUiZoomIn')" :aria-label="t('chatUi.browserUiZoomIn')" @click="changeZoom(1)"><Plus /></UiButton>
        <UiButton variant="secondary" size="xs" class="browser-zoom-reset" :disabled="zoomPercent === 100" @click="changeZoom(0)">{{ t('chatUi.browserUiReset') }}</UiButton>
      </template>
      <UiButton variant="ghost" size="icon-xs" class="browser-tool-close" :title="t('common.close')" :aria-label="t('common.close')" @click="closeTool"><X /></UiButton>
    </div>
    <div v-if="!hideBar && notice" class="browser-notice" role="status">{{ notice }}</div>
    <div class="browser-view-stage" :aria-busy="loadingPage">
      <div v-if="failedPage && (!hideBar || (backgroundHost && interactive))" class="browser-failure" role="alert">
        <CircleAlert aria-hidden="true" />
        <strong>{{ t(failedPage.crashed ? 'chatUi.browserUiCrashed' : 'chatUi.browserUiLoadFailed') }}</strong>
        <span v-if="!failedPage.crashed">{{ t('chatUi.browserUiRetryHint') }}</span>
        <code v-if="failedPage.code">{{ failedPage.code }}</code>
        <div v-if="!watchOnly" class="browser-recovery">
          <UiButton v-if="!hideBar" variant="secondary" size="sm" @click="focusAddress">{{ t('chatUi.browserUiAddress') }}</UiButton>
          <UiButton variant="default" size="sm" class="browser-retry" @click="reloadPage"><UiIcon name="refresh" />{{ t('common.retry') }}</UiButton>
        </div>
        <span v-else>{{ t('chatUi.botPages.recoverHint') }}</span>
      </div>
      <webview
        ref="webviewRef"
        class="browser-view-webview"
        :inert="watchOnly || !!failedPage"
        :style="agentViewport ? { width: `${agentViewport.width}px`, height: `${agentViewport.height}px`, flex: '0 0 auto' } : undefined"
        :src="initialSrc"
        partition="persist:the-world-browser"
        :allowpopups="props.allowPopups === false ? undefined : ''"
        :webpreferences="props.backgroundHost ? 'backgroundThrottling=no,disableDialogs=yes' : 'backgroundThrottling=no'"
        @contextmenu.stop
      ></webview>
      <div
        v-if="automationPointer && !failedPage"
        class="browser-automation-pointer"
        :class="{ 'flip-x': automationPointer.flipX, 'flip-y': automationPointer.flipY }"
        aria-hidden="true"
        :data-phase="automationPointer.phase"
        :style="{ transform: `translate3d(${automationPointer.x}px, ${automationPointer.y}px, 0)` }"
      >
        <i v-if="['click', 'up', 'type'].includes(automationPointer.phase)" :key="automationPointer.serial" />
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" stroke="white" stroke-width="1.8" stroke-linejoin="round">
          <path d="M2 2 21 10.7 12.6 12.6 10.7 21Z" />
        </svg>
        <span>AI</span>
      </div>
    </div>
    <Teleport to="body">
      <UiFloatingSurface v-if="canInteract && addressContextMenu.visible"><div

        class="browser-address-context-menu"
        :style="{ left: `${addressContextMenu.x}px`, top: `${addressContextMenu.y}px` }"
        @mousedown.prevent.stop
        @click.stop
        @contextmenu.prevent
      >
        <UiButton variant="ghost" size="sm" class="browser-address-context-action" type="button" @click.stop="copyAddressInputText">
          <UiIconText :text="addressContextMenu.copied ? t('chatUi.copied') : t('common.copy')" />
        </UiButton>
        <UiButton variant="ghost" size="sm" class="browser-address-context-action" type="button" @click.stop="pasteAddressInputText">
          {{ t('common.paste') }}
        </UiButton>
        <UiButton variant="ghost" size="sm" class="browser-address-context-action" type="button" @click.stop="selectAddressInputText">
          {{ t('common.selectAll') }}
        </UiButton>
      </div></UiFloatingSurface>
      <UiFloatingSurface v-if="canInteract && pageContextMenu.visible"><div

        class="browser-page-context-menu"
        :style="{ left: `${pageContextMenu.x}px`, top: `${pageContextMenu.y}px`, minWidth: `${PAGE_CONTEXT_MENU_WIDTH}px` }"
        @mousedown.prevent.stop
        @click.stop
        @contextmenu.prevent
      >
        <UiButton variant="ghost" size="sm"
          v-if="pageContextMenu.hasSelection"
          class="browser-address-context-action"
          type="button"
          @click.stop="copyPageSelection"
        >
          <UiIconText :text="pageContextMenu.copied ? t('chatUi.copied') : t('common.copy')" />
        </UiButton>
        <UiButton variant="ghost" size="sm"
          v-if="chatContextActions && pageContextMenu.hasSelection"
          class="browser-address-context-action"
          type="button"
          @click.stop="addPageContentToContext"
        >
          {{ t('chatUi.addToContext') }}
        </UiButton>
        <UiButton variant="ghost" size="sm"
          v-else-if="chatContextActions && pageContextMenu.hasElement"
          class="browser-address-context-action"
          type="button"
          @click.stop="addPageContentToContext"
        >
          {{ t('chatUi.addElementToContext') }}
        </UiButton>
        <UiButton variant="ghost" size="sm"
          v-if="pageContextMenu.hasLink"
          class="browser-address-context-action"
          type="button"
          @click.stop="copyPageLink"
        >
          <UiIconText :text="pageContextMenu.copied ? t('chatUi.copied') : t('chatUi.copyLink')" />
        </UiButton>
        <div v-if="chatContextActions" class="browser-page-context-divider"></div>
        <UiButton v-if="chatContextActions" variant="ghost" size="sm" class="browser-address-context-action" type="button" @click.stop="requestAiOperate"> <UiIcon name="sparkles" /> {{ t('chatUi.letAiOperatePage') }}
        </UiButton>
      </div></UiFloatingSurface>
    </Teleport>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.browser-view-shell {
  @apply relative flex flex-col min-h-0 min-w-0 h-full w-full;
  container: browser-host / inline-size;
  background: var(--app-main-surface);
}
.browser-view-observing,
.browser-view-observing .browser-view-webview {
  pointer-events: none;
}

.browser-view-bar, .browser-tool-row {
  @apply relative flex items-center shrink-0;
  padding: 7px 10px;
  gap: 7px;
  border-bottom: 1px solid var(--app-border);
  background: var(--app-panel);
  -webkit-app-region: no-drag;
}

.browser-view-navigation, .browser-view-tools { @apply flex items-center shrink-0 gap-0.5; }
.browser-view-navigation button { width: 28px; height: 28px; padding: 0; }
.browser-view-navigation button:disabled { opacity: .35; }
.browser-view-navigation .browser-view-close { margin-right: 4px; }
.browser-view-navigation :deep(svg), .browser-view-tools :deep(svg), .browser-tool-row :deep(svg) {
  width: 15px;
  height: 15px;
}
.browser-view-title {
  @apply min-w-0 truncate text-ui-caption font-semibold;
  max-width: 16%;
  color: var(--app-text-strong);
}
.browser-view-tools [aria-expanded="true"] { background: var(--app-panel-subtle); color: var(--app-text); }
.browser-zoom-toggle { @apply tabular-nums; padding-inline: 6px; gap: 2px; }
.browser-zoom-toggle :deep(svg) { width: 12px; height: 12px; }
.browser-ai { color: var(--ui-accent-ink); }

.browser-view-address-form { @apply relative flex flex-1 items-center m-0 min-w-0; }
.browser-view-url-input {
  @apply min-w-0 w-full text-ui-caption;
  height: 32px;
  padding: 6px 32px;
  border-radius: var(--ui-radius-sm);
}
.browser-view-url-input:focus { outline: 1px solid color-mix(in srgb, var(--ui-focus) 70%, transparent); outline-offset: 0; }
.browser-view-icon-wrap {
  @apply inline-flex items-center justify-center overflow-hidden absolute pointer-events-none;
  left: 10px;
  width: 15px;
  height: 15px;
  color: var(--app-text-muted);
}
.browser-view-icon-img { width: 100%; height: 100%; object-fit: contain; }
.browser-view-icon-wrap :deep(svg), .address-action :deep(svg) { width: 14px; height: 14px; }
.address-action { position: absolute; right: 2px; }
.browser-view-warning, .browser-address-warning { color: var(--app-danger); }
.browser-address-warning { @apply text-ui-caption px-3 py-1.5; background: var(--app-panel); }
.browser-load-track {
  position: absolute;
  inset: auto 0 -1px;
  height: 2px;
  overflow: hidden;
  z-index: 1;
}
.browser-load-track::after {
  content: "";
  display: block;
  width: 45%;
  height: 100%;
  background: linear-gradient(90deg, transparent, var(--app-accent) 72%, transparent);
  animation: loading-page 1.1s ease-in-out infinite;
}
@keyframes loading-page { from { transform: translateX(-100%); } to { transform: translateX(225%); } }
@media (prefers-reduced-motion: reduce) { .browser-load-track::after { animation: none; width: 100%; } }

.browser-tool-row {
  @apply text-ui-caption text-muted-foreground justify-end tabular-nums;
  gap: 4px;
}
.browser-find-field { height: 28px; min-width: 60px; max-width: 330px; flex: 1; }
.browser-find-total { @apply px-1; min-width: 38px; text-align: center; }
.browser-zoom-value { min-width: 43px; text-align: center; color: var(--app-text); }
.browser-zoom-label { margin-right: 6px; }
.browser-tool-close { margin-left: 4px; }
.browser-notice {
  @apply absolute text-ui-caption text-foreground rounded-[var(--ui-radius-control)] px-3 py-1.5;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  background: var(--app-panel-strong);
  box-shadow: var(--ui-shadow-floating);
  pointer-events: none;
  z-index: 3;
}
.browser-failure {
  @apply absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-ui-body text-muted-foreground text-center;
  z-index: 1;
  overflow: auto;
  background: var(--app-main-surface);
}
.browser-failure > svg { width: 32px; height: 32px; margin-bottom: 4px; }
.browser-failure > strong { @apply text-ui-section text-foreground; }
.browser-failure > code { @apply text-ui-caption; overflow-wrap: anywhere; }
.browser-recovery { @apply flex flex-wrap justify-center gap-2 mt-2; }

@container browser-host (max-width: 760px) {
  .browser-view-title { display: none; }
}
@container browser-host (max-width: 540px) {
  .browser-view-bar { padding-inline: 6px; gap: 4px; }
  .browser-view-tools, .browser-view-navigation { gap: 0; }
  .browser-zoom-toggle :deep(svg) { display: none; }
}
@container browser-host (max-width: 405px) {
  .browser-view-bar { flex-wrap: wrap; padding: 5px 8px 7px; }
  .browser-view-tools { margin-left: auto; }
  .browser-view-address-form { order: 3; flex-basis: 100%; }
  .browser-tool-row { gap: 1px; padding-inline: 6px; }
  .browser-zoom-label { display: none; }
}

.browser-address-context-menu {
  position: fixed;
  z-index: 5000;
  min-width: 120px;
  padding: 4px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-strong)];
}

.browser-address-context-action {
  width: 100%;
  @apply cursor-pointer;
}

.browser-page-context-menu {
  position: fixed;
  z-index: 5000;
  min-width: 120px;
  padding: 4px;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-strong)];
}

.browser-page-context-divider {
  height: 1px;
  margin: 4px 8px;
  @apply [background:var(--app-border-strong)];
}

.browser-view-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  overflow: auto;
  @apply [background:var(--app-main-surface)];
}

.browser-view-webview {
  flex: 1;
  width: 100%;
  height: 100%;
  border: none;
  @apply [background:var(--app-main-surface)];
}
.browser-automation-pointer {
  position: absolute;
  z-index: 2;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  pointer-events: none;
  color: #1463eb;
  transition: transform 130ms cubic-bezier(.2, .7, .3, 1);
}
.browser-automation-pointer.flip-x { --pointer-x: -1; }
.browser-automation-pointer.flip-y { --pointer-y: -1; }
.browser-automation-pointer svg {
  position: absolute;
  inset: -2px auto auto -2px;
  max-width: none;
  transform-origin: 2px 2px;
  transform: scale(var(--pointer-x, 1), var(--pointer-y, 1));
  filter: drop-shadow(0 1px 2px rgb(0 0 0 / 32%));
}
.browser-automation-pointer span {
  position: absolute;
  top: 15px;
  left: 15px;
  padding: 0 6px;
  color: white;
  background: #1463eb;
  border: 1px solid rgb(255 255 255 / 90%);
  border-radius: 10px;
  box-shadow: 0 1px 4px rgb(10 42 103 / 28%);
  font: 700 10px / 16px system-ui, sans-serif;
  letter-spacing: .3px;
}
.browser-automation-pointer.flip-x span { right: 15px; left: auto; }
.browser-automation-pointer.flip-y span { bottom: 15px; top: auto; }
.browser-automation-pointer:is([data-phase="click"], [data-phase="up"]) svg {
  animation: browser-pointer-press 240ms ease-out;
}
.browser-automation-pointer[data-phase="drag"] { transition: transform 16ms linear; }
.browser-automation-pointer i {
  position: absolute;
  inset: -15px;
  border: 2px solid currentColor;
  border-radius: 50%;
  animation: browser-pointer-pulse .45s ease-out 65ms both;
}
@keyframes browser-pointer-press {
  0%, 100% { scale: 1; }
  42% { scale: .76; }
}
@keyframes browser-pointer-pulse {
  from { opacity: .95; transform: scale(.35); }
  to { opacity: 0; transform: scale(1.25); }
}
@media (prefers-reduced-motion: reduce) {
  .browser-automation-pointer { transition: none !important; }
  .browser-automation-pointer :is(svg, i) { animation: none !important; }
}
</style>

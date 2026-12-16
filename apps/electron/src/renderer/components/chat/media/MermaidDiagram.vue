<script lang="ts">
import { createSharedComposable, useMutationObserver } from '@vueuse/core'
import { ref } from 'vue'
import { currentMermaidTheme, type MermaidRender } from '../mermaid'

const useMermaidTheme = createSharedComposable(() => {
  const theme = ref(currentMermaidTheme())
  if (typeof document !== 'undefined') {
    useMutationObserver(document.documentElement, () => { theme.value = currentMermaidTheme() },
      { attributes: true, attributeFilter: ['data-theme'] })
  }
  return theme
})

// Each rendered SVG carries internal ids (markers, gradients, scoped <style>) derived
// from its root diagram id. When the same cached diagram is injected into more than one
// place at once (e.g. an inline copy plus the preview dialog), duplicate ids in the DOM
// collide. Rewrite the baked id to a fresh per-instance value on every injection.
let mermaidInstanceSeq = 0

function namespaceMermaid(render: MermaidRender): string {
  return render.svg.replaceAll(render.id, `${render.id}-i${mermaidInstanceSeq++}`)
}
</script>

<script setup lang="ts">
import { Maximize2 } from '@lucide/vue'
import languageIcons from '../code-language-icons.json'
import UiButton from '../../ui/button/Button.vue'
import { watch, nextTick } from "vue";
import { useI18n } from "vue-i18n";
import { getCachedMermaid, renderMermaid } from "../mermaid";

const props = withDefaults(
  defineProps<{
    code: string;
    mode?: "inline" | "preview";
    previewable?: boolean;
  }>(),
  {
    mode: "inline",
    previewable: false,
  },
);

const emit = defineEmits<{
  (e: "openPreview"): void;
  (e: "rendered", size: {width: number; height: number}): void;
}>();

function canOpenPreview(): boolean {
  return props.previewable && props.mode === "inline";
}

function openPreview(): void {
  if (!canOpenPreview()) return;
  emit("openPreview");
}

const theme = useMermaidTheme();
const drawing = ref<HTMLElement | null>(null);
const svgMarkup = ref("");
watch(svgMarkup, async () => {
  await nextTick();
  const box = drawing.value?.querySelector('svg')?.viewBox.baseVal;
  if (box && box.width > 0 && box.height > 0) emit('rendered', {width:box.width,height:box.height});
});
const renderError = ref("");
const isRendering = ref(false);
const { t } = useI18n();

watch([() => props.code, theme], async ([source, activeTheme], _, onCleanup) => {
  const code = source.trim();
  renderError.value = "";

  if (!code) {
    svgMarkup.value = "";
    isRendering.value = false;
    renderError.value = t("chatUi.mermaidEmpty");
    return;
  }

  // Cache hit: paint at the final height synchronously so a recycled row never
  // resizes after the virtual list has measured it.
  const cached = getCachedMermaid(code, activeTheme);
  if (cached) {
    svgMarkup.value = namespaceMermaid(cached);
    isRendering.value = false;
    return;
  }

  svgMarkup.value = "";
  isRendering.value = true;
  const controller = new AbortController();
  const { signal } = controller;
  onCleanup(() => controller.abort());
  try {
    const render = await renderMermaid(code, activeTheme, signal);
    if (signal.aborted) return;
    svgMarkup.value = namespaceMermaid(render);
  } catch (error) {
    if (signal.aborted) return;
    renderError.value =
      error instanceof Error ? error.message : t("chatUi.mermaidRenderFailed");
  } finally {
    if (!signal.aborted) isRendering.value = false;
  }
}, { immediate: true });
</script>

<template>
  <div
    class="mermaid-diagram"
    :class="[props.mode, { clickable: canOpenPreview() }]"
    @click="openPreview"
  >
    <div class="mermaid-diagram-header" v-if="props.mode === 'inline'">
      <div class="mermaid-diagram-meta">
        <span class="mermaid-diagram-badge"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path v-for="(path,index) in languageIcons.mermaid" :key="index" :d="path" /></svg>Mermaid</span>

      </div>
      <UiButton variant="ghost" size="icon-xs"
        v-if="props.previewable && props.mode === 'inline'"
        class="mermaid-diagram-action"
        data-export-ignore="true"
        type="button"
        :aria-label="$t('chatUi.expand')"
        :title="$t('chatUi.expand')"
        @click.stop="emit('openPreview')"
      >
        <Maximize2 :size="15" :stroke-width="1.8" aria-hidden="true" />
      </UiButton>
    </div>

    <div
      class="mermaid-diagram-canvas"
      :class="{ preview: props.mode === 'preview' }"
    >
      <div
        v-if="svgMarkup"
        ref="drawing"
        class="mermaid-diagram-svg"
        v-html="svgMarkup"
      ></div>
      <div v-else-if="isRendering" class="mermaid-diagram-placeholder">
        {{ $t('chatUi.generatingDiagram') }}
      </div>
      <div v-else class="mermaid-diagram-error">
        <strong>{{ $t('chatUi.diagramRenderFailed') }}</strong>
        <span>{{ renderError }}</span>
        <pre>{{ props.code }}</pre>
      </div>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.mermaid-diagram {
  display: block;
  width: 100%; min-width: 0;
  border: 1px solid color-mix(in srgb,var(--app-text-muted) 18%,transparent);
  border-radius: var(--ui-radius-panel);
  corner-shape: var(--ui-corner-shape, superellipse(1.5));
  background: color-mix(in srgb,var(--app-text-muted) 6%,transparent);
  overflow: hidden;
}
.mermaid-diagram-header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 18px 4px; border-bottom:0; }
.mermaid-diagram-meta { display:flex; align-items:center; gap:8px; }
.mermaid-diagram-badge { display:inline-flex; align-items:center; gap:8px; color:var(--app-text-strong); font-family:var(--font-ui); font-size:13px; font-weight:650; }
.mermaid-diagram-badge svg { width:14px; height:14px; flex:0 0 14px; }
.mermaid-diagram-action { width:28px; height:28px; min-height:0; padding:0; }
.mermaid-diagram-action :deep(svg) { width:15px; height:15px; }
.mermaid-diagram-canvas { padding:6px 18px 12px; overflow:auto; }
.mermaid-diagram.clickable { cursor:zoom-in; }
.mermaid-diagram-svg { display:flex; align-items:center; justify-content:center; min-width:0; }
.mermaid-diagram.inline .mermaid-diagram-svg :deep(svg) { display:block; width:auto; max-width:100%; height:auto; max-height:340px; }
.mermaid-diagram.preview { width:100%; height:100%; min-width:0; max-width:none; overflow:visible; border:0; border-radius:0; background:transparent; }
.mermaid-diagram.preview .mermaid-diagram-canvas { width:100%; height:100%; padding:0; overflow:visible; }
.mermaid-diagram.preview .mermaid-diagram-svg { width:100%; height:100%; }
.mermaid-diagram.preview .mermaid-diagram-svg :deep(svg) { display:block; width:100%; height:100%; max-width:none !important; }
.mermaid-diagram-placeholder,.mermaid-diagram-error { min-height:120px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:10px; color:var(--app-text-muted); font-size:13px; }
.mermaid-diagram-error pre { width:100%; overflow:auto; white-space:pre-wrap; font-size:12px; }
@media(max-width:600px) { .mermaid-diagram-header {padding:8px 12px 4px;} .mermaid-diagram-canvas {padding:6px 12px 10px;} .mermaid-diagram.inline .mermaid-diagram-svg :deep(svg) {max-height:280px;} }
</style>

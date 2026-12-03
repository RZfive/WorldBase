<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { getCachedMermaid, renderMermaid, type MermaidRender } from "../mermaid";

// Each rendered SVG carries internal ids (markers, gradients, scoped <style>) derived
// from its root diagram id. When the same cached diagram is injected into more than one
// place at once (e.g. an inline copy plus the preview dialog), duplicate ids in the DOM
// collide. Rewrite the baked id to a fresh per-instance value on every injection.
let mermaidInstanceSeq = 0;

function namespaceMermaid(render: MermaidRender): string {
  const unique = `${render.id}-i${mermaidInstanceSeq++}`;
  return render.svg.split(render.id).join(unique);
}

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
}>();

function canOpenPreview(): boolean {
  return props.previewable && props.mode === "inline";
}

function openPreview(): void {
  if (!canOpenPreview()) return;
  emit("openPreview");
}

const svgMarkup = ref("");
const renderError = ref("");
const isRendering = ref(false);
const { t } = useI18n();

async function renderDiagram() {
  const code = props.code.trim();
  renderError.value = "";

  if (!code) {
    svgMarkup.value = "";
    isRendering.value = false;
    renderError.value = t("chatUi.mermaidEmpty");
    return;
  }

  // Cache hit: paint at the final height synchronously so a recycled row never
  // resizes after the virtual list has measured it.
  const cached = getCachedMermaid(code);
  if (cached) {
    svgMarkup.value = namespaceMermaid(cached);
    isRendering.value = false;
    return;
  }

  svgMarkup.value = "";
  isRendering.value = true;
  try {
    const render = await renderMermaid(code);
    if (props.code.trim() !== code) return;
    svgMarkup.value = namespaceMermaid(render);
  } catch (error) {
    if (props.code.trim() !== code) return;
    renderError.value =
      error instanceof Error ? error.message : t("chatUi.mermaidRenderFailed");
  } finally {
    if (props.code.trim() === code) isRendering.value = false;
  }
}

watch(
  () => props.code,
  () => {
    void renderDiagram();
  },
  { immediate: true },
);
</script>

<template>
  <div
    class="mermaid-diagram"
    :class="[props.mode, { clickable: canOpenPreview() }]"
    @click="openPreview"
  >
    <div class="mermaid-diagram-header" v-if="props.mode === 'inline'">
      <div class="mermaid-diagram-meta">
        <span class="mermaid-diagram-badge">Mermaid</span>
        <span v-if="props.previewable" class="mermaid-diagram-hint">{{ $t('chatUi.clickToExpand') }}</span>
      </div>
      <UiButton variant="ghost" size="sm"
        v-if="props.previewable && props.mode === 'inline'"
        class="mermaid-diagram-action"
        data-export-ignore="true"
        type="button"
        @click.stop="emit('openPreview')"
      >
        {{ $t('chatUi.expand') }}
      </UiButton>
    </div>

    <div
      class="mermaid-diagram-canvas"
      :class="{ preview: props.mode === 'preview' }"
    >
      <div
        v-if="svgMarkup"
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
  width: 100%;
  @apply rounded-[var(--ui-radius-dialog)];
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel)];
  overflow: hidden;
}

.mermaid-diagram.preview {
  /* Fits the 1440px preview dialog while leaving room for its body padding. */
  min-width: min(1320px, calc(100vw - 140px));
  width: max-content;
  max-width: none;
  border: none;
  background: transparent;
  overflow: visible;
}

.mermaid-diagram-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--app-border);
  background: linear-gradient(
    180deg,
    var(--app-panel),
    var(--app-panel-subtle)
  );
}

.mermaid-diagram-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.mermaid-diagram-badge {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  @apply rounded-[999px] [background:var(--app-accent-soft)]; corner-shape: round;
  border: 1px solid var(--app-accent-glow);
  @apply text-(--app-text-strong) text-[length:0.76rem] font-bold;
  letter-spacing: 0.03em;
}

.mermaid-diagram-hint {
  @apply text-[length:0.78rem] text-muted-foreground;
}

.mermaid-diagram-action {
  @apply cursor-pointer;
  transition:
    border-color 0.16s ease,
    background 0.16s ease;
}

.mermaid-diagram-canvas {
  padding: 16px;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 0.72),
    rgba(244, 247, 255, 0.96)
  );
  overflow-x: auto;
}

.mermaid-diagram.clickable {
  cursor: zoom-in;
}

.mermaid-diagram-canvas.preview {
  overflow: visible;
  min-width: 0;
  padding: 20px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)];
  /* Mermaid renders with the light "neutral" theme regardless of app theme, so
     the diagram keeps its own light surface instead of inheriting the canvas. */
  background: #fdfdff;
}

.mermaid-diagram-placeholder,
.mermaid-diagram-error {
  min-height: 180px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  @apply text-muted-foreground text-center;
}

.mermaid-diagram-error strong {
  @apply text-(--app-text-strong);
}

.mermaid-diagram-error pre {
  margin: 0;
  width: 100%;
  max-width: 100%;
  overflow: auto;
  padding: 12px;
  @apply rounded-md;
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)] text-foreground text-left text-[length:0.8rem];
  line-height: 1.55;
}

.mermaid-diagram-svg {
  display: flex;
  justify-content: center;
  align-items: flex-start;
  min-width: fit-content;
}

.mermaid-diagram.inline .mermaid-diagram-svg :deep(svg) {
  display: block;
  width: min(100%, 960px);
  height: auto;
}

.mermaid-diagram.preview .mermaid-diagram-svg :deep(svg) {
  display: block;
  width: auto;
  height: auto;
  max-width: none;
}

@media (max-width: 860px) {
  .mermaid-diagram.preview {
    min-width: min(720px, calc(100vw - 72px));
  }

  .mermaid-diagram-header {
    align-items: flex-start;
    flex-direction: column;
  }
}
</style>

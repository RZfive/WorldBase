<script setup lang="ts">
import { nextTick, onMounted, ref, useId, watch } from "vue";
import { useResizeObserver } from "@vueuse/core";
import UiButton from "../ui/button/Button.vue";
import UiIcon from "../ui/icon/UiIcon.vue";
import { generalSections as sections, type GeneralSectionId } from "./settings-navigation";

const props = defineProps<{
  activeSectionId?: GeneralSectionId;
  sectionSummaries: Record<GeneralSectionId, string>;
  sectionHint: (id: GeneralSectionId) => string;
  updateAvailable: boolean;
}>();
const emit = defineEmits<{ select: [id: GeneralSectionId | undefined] }>();
const listRef = ref<HTMLElement | null>(null);
const expanding = ref<HTMLElement | null>(null);
const sectionPrefix = useId();
const sectionGroups = [...new Set(sections.map(item => item.group))].map(group => ({
  key: group, items: sections.filter(item => item.group === group),
}));

watch(() => props.activeSectionId, () => { void nextTick(revealSection); });
onMounted(() => { void nextTick(revealSection); });
// Follow the opening panel only while it grows. Later content changes (or a
// manual scroll inside a long section) must not pull the user back to its top.
useResizeObserver(expanding, revealSection);

function finishExpansion(panel: Element) {
  if (expanding.value !== panel) return;
  expanding.value = null;
  revealSection();
}

function revealSection() {
  const list = listRef.value;
  if (!list || !props.activeSectionId) return;
  const row = list.querySelector<HTMLElement>(".gs-entry.is-open");
  if (!row) return;
  const box = row.getBoundingClientRect();
  const view = list.getBoundingClientRect();
  const toTop = box.top - view.top - 4;
  const overflow = Math.max(0, box.bottom - view.bottom + 4);
  // Scroll just enough to reveal the detail, keeping its button visible.
  list.scrollTop += Math.min(toTop, overflow);
}

function toggleSection(id: GeneralSectionId) {
  if (props.activeSectionId !== id) return emit("select", id);
  emit("select", undefined);
}

function navigateSection(event: KeyboardEvent, id: GeneralSectionId) {
  if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
  if (event.key === "Escape" && props.activeSectionId === id) {
    event.preventDefault();
    event.stopPropagation();
    toggleSection(id);
    return;
  }
  const index = sections.findIndex(item => item.id === id);
  const target: Record<string, number> = {
    Home: 0, End: sections.length - 1,
    ArrowUp: index - 1, ArrowDown: index + 1,
    ArrowLeft: index - 1, ArrowRight: index + 1,
  };
  if (!Object.hasOwn(target, event.key)) return;
  event.preventDefault();
  const next = sections[(target[event.key] + sections.length) % sections.length];
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") emit("select", next.id);
  listRef.value?.querySelector<HTMLElement>(`[data-section="${next.id}"]`)?.focus();
}

</script>

<template>
  <div ref="listRef" class="gs-nav-list">
    <section v-for="group in sectionGroups" :key="group.key" class="gs-group" :data-group="group.key">
      <h3 class="gs-group-title">{{ $t('settings.general.groups.' + group.key) }}</h3>
      <div class="gs-group-body">
        <div v-for="item in group.items" :key="item.id" class="gs-entry"
          :class="{ 'is-open': activeSectionId === item.id }">
          <UiButton variant="ghost" size="row" type="button"
            :id="sectionPrefix + '-button-' + item.id"
            :data-section="item.id" class="gs-nav-item"
            :class="{ active: activeSectionId === item.id }"
            :aria-expanded="activeSectionId === item.id"
            :aria-controls="sectionPrefix + '-panel-' + item.id"
            :aria-description="sectionHint(item.id)" :title="sectionHint(item.id)"
            @click="toggleSection(item.id)" @keydown="navigateSection($event, item.id)">
            <span class="gs-nav-icon" aria-hidden="true">
              <span v-if="item.id === 'font'" class="gs-type-icon">Aa</span>
              <UiIcon v-else :name="item.icon" />
            </span>
            <span class="gs-nav-label">{{ $t('settings.general.' + item.id + '.navLabel') }}</span>
            <span v-if="item.id === 'about' && updateAvailable" class="gs-update-dot" aria-hidden="true" />
            <span class="gs-nav-summary" aria-hidden="true">{{ sectionSummaries[item.id] }}</span>
            <UiIcon class="gs-chevron" name="chevron-right" aria-hidden="true" />
          </UiButton>
          <div :id="sectionPrefix + '-panel-' + item.id" :aria-labelledby="sectionPrefix + '-button-' + item.id"
            role="region" :inert="activeSectionId !== item.id">
            <Transition name="gs-expand" @before-enter="expanding = $event as HTMLElement"
              @after-enter="finishExpansion" @enter-cancelled="finishExpansion">
              <div v-if="activeSectionId === item.id" class="gs-disclosure">
                <div class="gs-detail"><slot /></div>
              </div>
            </Transition>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.gs-nav-list {
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
  scrollbar-gutter: stable;
  padding: 2px 4px 28px;
  margin-inline: -4px var(--settings-scroll-offset);
  scroll-padding: 6px;
}

.gs-group {
  --group-color: var(--ui-accent-ink);
}

.gs-group + .gs-group { margin-top: 22px; }
.gs-group[data-group="controls"] { --group-color: color-mix(in srgb, var(--app-success) 78%, var(--ui-ink)); }
.gs-group[data-group="application"] { --group-color: var(--ui-muted); }

.gs-group-title {
  margin: 0 0 8px 4px;
  @apply text-ui-caption font-semibold text-ui-muted;
}

.gs-group-body {
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-panel);
  background: var(--ui-surface);
  padding: 4px;
}

.gs-entry { position: relative; }
.gs-entry + .gs-entry::before {
  content: "";
  position: absolute;
  inset: 0 14px auto 52px;
  height: 1px;
  background: var(--ui-stroke);
  pointer-events: none;
}

.gs-nav-item {
  width: 100%;
  min-height: 48px;
  padding: 9px 12px;
  gap: 12px;
  color: var(--ui-ink);
  border-radius: var(--ui-radius-control);
}

.gs-nav-item:hover { background: color-mix(in srgb, var(--ui-field) 70%, transparent); }
.gs-nav-item.active { background: color-mix(in srgb, var(--ui-accent-ink) 8%, transparent); }
.gs-nav-item.active .gs-nav-label { color: var(--ui-accent-ink); }
.gs-nav-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 28px;
  height: 28px;
  color: var(--group-color);
  background: color-mix(in srgb, var(--group-color) 10%, transparent);
  border-radius: 9px;
}
.gs-nav-item.active .gs-nav-icon { background: var(--ui-primary); color: white; }
.gs-type-icon { font-weight: 600; letter-spacing: -0.04em; }
.gs-nav-label { min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.gs-nav-summary {
  min-width: 0;
  flex: 0 1 auto;
  max-width: 55%;
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  @apply text-ui-caption text-ui-muted;
}

.gs-chevron {
  color: var(--ui-muted);
  opacity: 0.65;
}
.gs-nav-item.active .gs-chevron { transform: rotate(90deg); color: var(--ui-accent-ink); opacity: 1; }
.gs-update-dot {
  @apply size-2 shrink-0 rounded-full;
  margin-left: -4px;
  background: var(--app-success);
}

.gs-detail { min-width: 0; padding: 16px 14px; }
@media (prefers-reduced-motion: no-preference) {
  .gs-nav-icon, .gs-nav-label { transition: color 150ms ease, background-color 150ms ease; }
  .gs-chevron { transition: transform 200ms var(--ease-out), color 150ms ease, opacity 150ms ease; }
  .gs-expand-enter-active, .gs-expand-leave-active {
    display: grid;
    grid-template-rows: minmax(0, 1fr);
    overflow: clip;
    transition: grid-template-rows 210ms cubic-bezier(.22, .7, .22, 1), opacity 160ms ease;
  }
  .gs-expand-enter-from, .gs-expand-leave-to {
    grid-template-rows: minmax(0, 0fr);
    opacity: 0;
  }
}
@container general (max-width: 500px) {
  .gs-nav-item { gap: 9px; padding-inline: 8px; }
  .gs-group + .gs-group { margin-top: 16px; }
  .gs-detail { padding: 14px 6px 10px; }
  .gs-entry + .gs-entry::before { left: 45px; }
  .gs-nav-summary { max-width: 48%; }
}
@container general (max-width: 330px) {
  .gs-nav-item { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 2px 9px; }
  .gs-nav-icon { grid-row: 1 / 3; }
  .gs-nav-label, .gs-nav-summary { grid-column: 2; max-width: 100%; margin: 0; }
  .gs-chevron { grid-area: 1 / 3 / 3 / 4; }
  .gs-update-dot { position: absolute; left: 36px; top: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .gs-nav-item { transition: none; }
}
</style>

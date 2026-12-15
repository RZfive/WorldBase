<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiIconText from './UiIconText.vue'
import WorkbenchGlyph from './WorkbenchGlyph.vue'
import { applicationMark } from '../../../utils/project-icon'
import { normalizeUiIcon } from '../../../lib/ui-icons'

const props = withDefaults(defineProps<{
  appId?: string
  type?: string
  icon?: string
  size?: number
}>(), { size: 64 })

const mark = computed(() => applicationMark(props.appId, props.type, props.icon))
const glyph = computed(() => normalizeUiIcon(mark.value.glyph))
const failed = ref(false)
watch(() => mark.value.image, () => { failed.value = false })
</script>

<template>
  <span
    class="application-mark" :class="{ compact: size <= 26 }"
    :data-symbol="glyph" :style="{ '--mark-size': size + 'px' }" aria-hidden="true"
  >
    <img
      v-if="mark.image && !failed" :key="mark.image" :src="mark.image" alt=""
      draggable="false" referrerpolicy="no-referrer" @error="failed = true"
    >
    <WorkbenchGlyph v-else-if="glyph === 'modules' || glyph === 'studio'" :name="glyph" />
    <UiIconText v-else :text="glyph" />
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.application-mark {
  @apply inline-flex shrink-0 items-center justify-center overflow-hidden select-none;
  --mark-tone: #4b61d2;
  width: var(--mark-size);
  height: var(--mark-size);
  font-size: calc(var(--mark-size) * .57);
  line-height: 1;
  border-radius: 25%;
  corner-shape: superellipse(1.3);
  color: #fff;
  background: linear-gradient(152deg, color-mix(in srgb, var(--mark-tone) 77%, white), var(--mark-tone) 70%, color-mix(in srgb, var(--mark-tone) 85%, black));
  box-shadow: inset 0 1px 1px #ffffff3b, inset 0 0 0 1px #15254114, 0 2px 4px #10234314;
}
.application-mark > svg { width: 1em; height: 1em; }
.application-mark :deep(.ui-icon-text) { display: inline-flex; align-items: center; }
.application-mark.compact { font-size: calc(var(--mark-size) * .7); box-shadow: inset 0 0 0 1px #13234312; }
.application-mark.compact :deep(svg) { stroke-width: 2.1; }
.application-mark:has(img) { background: transparent; box-shadow: none; }
.application-mark > img { @apply size-full object-contain; }
.application-mark:is([data-symbol=studio], [data-symbol="svg:palette"], [data-symbol="svg:image"], [data-symbol="svg:wand"]) { --mark-tone: #8150d2; }
.application-mark:is([data-symbol="svg:globe"], [data-symbol="svg:document"], [data-symbol="svg:link"]) { --mark-tone: #2473d8; }
.application-mark:is([data-symbol="svg:database"], [data-symbol="svg:table"], [data-symbol="svg:plug"]) { --mark-tone: #008675; }
.application-mark:is([data-symbol="svg:rocket"], [data-symbol="svg:target"], [data-symbol="svg:flag"]) { --mark-tone: #cd4b41; }
.application-mark:is([data-symbol="svg:folder"], [data-symbol="svg:zap"], [data-symbol="svg:package"]) { --mark-tone: #bc6121; }
.application-mark:is([data-symbol="svg:laptop"], [data-symbol="svg:settings"], [data-symbol="svg:code"]) { --mark-tone: #425674; }
</style>

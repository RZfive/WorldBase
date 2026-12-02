<script setup lang="ts">
import UiIconText from '../icon/UiIconText.vue'
import {
  onMounted,
  onUpdated,
  onBeforeUnmount,
  ref,
  shallowRef,
  useAttrs,
  useId,
} from "vue";
import { Primitive } from "reka-ui";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../select";
import { cn } from "../../../lib/utils";

defineOptions({ inheritAttrs: false });
const props = defineProps<{ class?: string }>();
const attrs = useAttrs();
const controlId = useId();
const native = shallowRef<HTMLSelectElement>();
const host = shallowRef<InstanceType<typeof Primitive>>();
const options = ref<{ index: string; label: string; disabled: boolean }[]>([]);
const selected = ref("");
const disabled = ref(false);
const originalClass = ref("");
const originalStyle = ref("");
const label = ref<string>();
const triggerId = ref<string>();
let observer: MutationObserver | undefined;
let labels: { element: HTMLLabelElement; original: string }[] = [];

function sync() {
  const element = native.value;
  if (!element) return;
  const next = Array.from(element.options, (option, index) => ({
    index: String(index),
    label: option.label,
    disabled:
      option.disabled ||
      Boolean((option.parentElement as HTMLOptGroupElement)?.disabled),
  }));
  if (JSON.stringify(next) !== JSON.stringify(options.value))
    options.value = next;
  selected.value = String(element.selectedIndex);
  disabled.value = element.disabled;
  originalClass.value = element.className;
  originalStyle.value = element.getAttribute("style") || "";
  label.value =
    element.getAttribute("aria-label") ||
    labels
      .map((item) => {
        const copy = item.element.cloneNode(true) as HTMLLabelElement;
        copy
          .querySelectorAll("select, input, textarea, button, [data-slot]")
          .forEach((node) => node.remove());
        return copy.textContent?.trim();
      })
      .filter(Boolean)
      .join(" ") ||
    element.getAttribute("title") ||
    undefined;
}
function onFormReset() {
  queueMicrotask(sync);
}
function choose(value: unknown) {
  const element = native.value;
  if (!element || element.disabled) return;
  const index = Number(value);
  if (
    index < 0 ||
    index >= element.options.length ||
    element.options[index].disabled
  )
    return;
  element.selectedIndex = index;
  // Dispatch through the retained native element so Vue modifiers, object-valued
  // options, change handlers, and existing DOM refs all keep their contract.
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  sync();
}
onMounted(() => {
  const element = host.value?.$el as HTMLSelectElement;
  if (!(element instanceof HTMLSelectElement)) return;
  native.value = element;
  triggerId.value = element.id
    ? `${element.id}-trigger`
    : `select-${controlId}`;
  labels = Array.from(element.labels || [], (label) => ({
    element: label,
    original: label.htmlFor,
  }));
  if (triggerId.value)
    for (const item of labels) item.element.htmlFor = triggerId.value;
  element.dataset.enhanced = "";
  element.tabIndex = -1;
  element.setAttribute("aria-hidden", "true");
  sync();
  observer = new MutationObserver(sync);
  observer.observe(element, {
    attributes: true,
    childList: true,
    subtree: true,
    characterData: true,
  });
  element.addEventListener("change", sync);
  element.form?.addEventListener("reset", onFormReset);
});
onUpdated(sync);
onBeforeUnmount(() => {
  observer?.disconnect();
  native.value?.removeEventListener("change", sync);
  native.value?.form?.removeEventListener("reset", onFormReset);
  for (const item of labels) item.element.htmlFor = item.original;
});
</script>

<template>
  <Primitive ref="host" as-child v-bind="attrs" data-slot="native-select"
    ><slot
  /></Primitive>
  <Select
    :model-value="selected"
    :disabled="disabled"
    @update:model-value="choose"
  >
    <SelectTrigger
      :id="triggerId"
      :aria-label="label"
      :class="cn(originalClass, props.class)"
      :style="originalStyle"
      data-native-select-trigger
    >
      <SelectValue><UiIconText :text="options.find((option) => option.index === selected)?.label || '\u00a0'" /></SelectValue>
    </SelectTrigger>
    <SelectContent>
      <SelectItem
        v-for="option in options"
        :key="option.index"
        :value="option.index"
        :disabled="option.disabled"
        ><UiIconText :text="option.label || '\u00a0'" /></SelectItem
      >
    </SelectContent>
  </Select>
</template>

<style>
select[data-slot="native-select"][data-enhanced] {
  display: none !important;
}
</style>

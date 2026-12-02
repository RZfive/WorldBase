<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import Button from "../../src/renderer/components/ui/button/Button.vue";
import Input from "../../src/renderer/components/ui/input/Input.vue";
import Textarea from "../../src/renderer/components/ui/textarea/Textarea.vue";
import NativeSelect from "../../src/renderer/components/ui/native-select/NativeSelect.vue";
import DialogFrame from "../../src/renderer/components/ui/dialog/DialogFrame.vue";
import DialogSurface from "../../src/renderer/components/ui/dialog/DialogSurface.vue";
import FloatingSurface from "../../src/renderer/components/ui/popover/FloatingSurface.vue";

const text = ref("start");
const amount = ref(0);
const notes = ref("");
const checked = ref(false);
const radio = ref("a");
const options = ref([{ id: 1 }, { id: 2 }]);
const selected = ref(options.value[0]);
const selectDisabled = ref(false);
const inputRef = ref<HTMLInputElement | null>(null);
const buttonRef = ref<HTMLButtonElement | null>(null);
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const fileRef = ref<HTMLInputElement | null>(null);
const modal = ref(false);
const floatingOpen = ref(false);
const floatingValue = ref("");
const clicks = ref(0);
const submits = ref(0);
const nativeTarget = ref(false);

const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};
const event = (type: string) => new Event(type, { bubbles: true });
function onEnabledClick(event: MouseEvent) {
  clicks.value++;
  nativeTarget.value = event.target instanceof HTMLButtonElement;
}
const settled = async () => {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 60));
};

onMounted(() => {
  const api = {
    async controls() {
      assert(
        inputRef.value instanceof HTMLInputElement,
        "input ref stays native",
      );
      assert(
        buttonRef.value instanceof HTMLButtonElement,
        "button ref stays native",
      );
      assert(
        textareaRef.value instanceof HTMLTextAreaElement,
        "textarea ref stays native",
      );
      assert(
        fileRef.value instanceof HTMLInputElement &&
          fileRef.value.type === "file",
        "file input stays native",
      );
      assert(
        inputRef.value!.parentElement!.id === "field-row",
        "as-child adds no DOM wrapper",
      );
      inputRef.value!.value = "  changed  ";
      inputRef.value!.dispatchEvent(event("input"));
      await nextTick();
      assert(text.value === "changed", "native v-model.trim is preserved");
      const number = document.querySelector<HTMLInputElement>("#number")!;
      number.value = "42";
      number.dispatchEvent(event("input"));
      await nextTick();
      assert(
        amount.value === 42 && typeof amount.value === "number",
        "native v-model.number is preserved",
      );
      inputRef.value!.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      inputRef.value!.value = "输入法";
      inputRef.value!.dispatchEvent(event("input"));
      await nextTick();
      assert(
        text.value === "changed",
        "IME does not publish unfinished composition",
      );
      inputRef.value!.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true }),
      );
      await nextTick();
      assert(text.value === "输入法", "IME commits completed composition");
      textareaRef.value!.value = "two\nlines";
      textareaRef.value!.dispatchEvent(event("input"));
      await nextTick();
      assert(notes.value === "two\nlines", "textarea v-model is preserved");
      const select = document.querySelector<HTMLSelectElement>("#select")!;
      select.selectedIndex = 1;
      select.dispatchEvent(event("change"));
      await nextTick();
      assert(
        selected.value.id === 2,
        "native select keeps object-valued options",
      );
      document.querySelector<HTMLInputElement>("#checkbox")!.click();
      document.querySelector<HTMLInputElement>("#radio-b")!.click();
      await nextTick();
      assert(
        checked.value && radio.value === "b",
        "native checkbox and radio models are preserved",
      );
      document.querySelector<HTMLButtonElement>("#enabled")!.click();
      document.querySelector<HTMLButtonElement>("#disabled")!.click();
      assert(
        clicks.value === 1 && nativeTarget.value,
        `button click target and disabled behavior are preserved (clicks=${clicks.value}, target=${nativeTarget.value})`,
      );
      document.querySelector<HTMLButtonElement>("#submit")!.click();
      assert(submits.value === 1, "native form submit is preserved");
      const keys = [
        "fontFamily",
        "fontSize",
        "fontWeight",
        "lineHeight",
        "padding",
        "borderRadius",
        "backgroundColor",
        "color",
        "height",
        "width",
      ] as const;
      for (const theme of ["light", "dark"]) {
        document.documentElement.dataset.theme = theme;
        await settled();
        const before = getComputedStyle(document.querySelector("#baseline")!);
        const after = getComputedStyle(document.querySelector("#composed")!);
        for (const key of keys)
          assert(
            before[key] === after[key],
            `${theme}: composed control preserves ${key}: ${before[key]} / ${after[key]}`,
          );
      }
      return {
        refs: true,
        modifiers: true,
        ime: true,
        textarea: true,
        select: true,
        checkbox: true,
        radio: true,
        buttons: true,
        form: true,
        themeParity: true,
      };
    },
    selectState: () => selected.value.id,
    setSelection: (id: number) => { selected.value = options.value.find(option => option.id === id)! },
    disableSelection: (value: boolean) => { selectDisabled.value = value },
    addSelection: () => { options.value.push({id: 3}) },
    async openDialog() {
      const opener = document.querySelector<HTMLButtonElement>("#opener")!;
      opener.focus();
      opener.click();
      await settled();
      const content = document.querySelector<HTMLElement>("#dialog")!;
      assert(
        content.contains(document.activeElement),
        "dialog auto-focuses content",
      );
      assert(
        content.getAttribute("role") === "dialog",
        "dialog has accessible role",
      );
      const labelId = content.getAttribute("aria-labelledby")!;
      assert(
        document.getElementById(labelId)?.textContent === "Contract dialog",
        `dialog has accessible title: ${labelId} / ${document.getElementById(labelId)?.textContent} / ${content.outerHTML.slice(0, 400)}`,
      );
      document.querySelector<HTMLButtonElement>("#last")!.focus();
      return true;
    },
    checkTab() {
      assert(
        document.activeElement?.id === "first",
        "Tab loops within the dialog",
      );
      return true;
    },
    async openFloating() {
      floatingOpen.value = true;
      await settled();
      document.querySelector<HTMLInputElement>("#floating-input")!.focus();
      await settled();
      assert(
        document.activeElement?.id === "floating-input",
        "teleported search receives focus inside modal",
      );
      return true;
    },
    async closeFloating() {
      assert(
        floatingValue.value === "nested search",
        "teleported search accepts text inside modal",
      );
      document.querySelector<HTMLButtonElement>("#floating-close")!.click();
      await settled();
      assert(
        document.querySelector("#dialog")!.contains(document.activeElement),
        "closing floating surface returns focus to modal",
      );
      return true;
    },
    async checkClosed() {
      await settled();
      assert(
        !modal.value && !document.querySelector("#dialog"),
        "dialog closes",
      );
      assert(
        document.activeElement?.id === "opener",
        "dialog restores focus to its opener",
      );
      return true;
    },
    async legacyEscape() {
      legacy.value = true;
      legacyOpen.value = true;
      await settled();
      return true;
    },
    async checkLegacyEscape() {
      await settled();
      assert(
        legacyOpen.value,
        "legacy dialog keeps its owner-controlled Escape policy",
      );
      legacyOpen.value = false;
      await settled();
      return true;
    },
  };
  (window as Window & { __uiTest?: typeof api }).__uiTest = api;
});
const legacy = ref(false);
const legacyOpen = ref(false);
</script>

<template>
  <main>
    <div id="field-row">
      <Input as-child><input ref="inputRef" v-model.trim="text" /></Input>
    </div>
    <Input as-child
      ><input id="number" v-model.number="amount" type="number"
    /></Input>
    <Textarea as-child><textarea ref="textareaRef" v-model="notes" /></Textarea>
    <Input as-child><input ref="fileRef" type="file" hidden /></Input>
    <NativeSelect as-child
      ><select id="select" v-model="selected" :disabled="selectDisabled">
        <option v-for="option in options" :key="option.id" :value="option">
          {{ option.id }}
        </option>
      </select></NativeSelect
    >
    <Input as-child
      ><input id="checkbox" v-model="checked" type="checkbox"
    /></Input>
    <Input as-child
      ><input v-model="radio" type="radio" value="a" name="test-radio"
    /></Input>
    <Input as-child
      ><input
        id="radio-b"
        v-model="radio"
        type="radio"
        value="b"
        name="test-radio"
    /></Input>
    <Button id="enabled" variant="custom" @click="onEnabledClick"
      >Enabled</Button
    >
    <Button id="disabled" variant="custom" disabled @click="clicks++"
      >Disabled</Button
    >
    <Button as-child variant="custom"
      ><button ref="buttonRef">Native ref</button></Button
    >
    <form @submit.prevent="submits++">
      <Button id="submit" variant="custom" type="submit">Submit</Button>
    </form>
    <button id="baseline" class="existing-control">Same</button>
    <Button id="composed" variant="custom" class="existing-control"
      >Same</Button
    >
    <Button id="opener" @click="modal = true">Open dialog</Button>
    <DialogFrame :open="modal" @close="modal = false">
      <template #title>Contract dialog</template>
      <div v-if="modal" class="test-overlay" @click.self="modal = false">
        <DialogSurface
          ><section id="dialog" class="test-dialog">
            <Button id="first">First</Button
            ><Input aria-label="Dialog input" /><Button
              id="last"
              @click="modal = false"
              >Close</Button
            >
          </section></DialogSurface
        >
      </div>
      <Teleport to="body"
        ><FloatingSurface v-if="floatingOpen"
          ><div id="floating-panel" class="test-floating">
            <Input as-child
              ><input id="floating-input" v-model="floatingValue" /></Input
            ><Button id="floating-close" @click="floatingOpen = false"
              >Close search</Button
            >
          </div></FloatingSurface
        ></Teleport
      >
    </DialogFrame>
    <DialogFrame
      v-if="legacy"
      :open="legacyOpen"
      :escape-dismiss="false"
      @close="legacyOpen = false"
    >
      <template #title>Legacy dialog</template>
      <div v-if="legacyOpen" class="test-overlay">
        <DialogSurface
          ><section class="test-dialog">
            <Button>Owner-controlled dialog</Button>
          </section></DialogSurface
        >
      </div>
    </DialogFrame>
  </main>
</template>

<style scoped>
.existing-control {
  padding: 8px 14px;
  border: 1px solid var(--app-border);
  border-radius: 10px;
  background: var(--app-panel-muted);
  color: var(--app-text);
  font-size: 13px;
}
.test-overlay {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #0004;
}
.test-dialog {
  display: flex;
  gap: 8px;
  padding: 24px;
  background: var(--app-panel);
}
.test-floating {
  position: fixed;
  left: 500px;
  top: 500px;
  z-index: 10;
  padding: 16px;
  background: var(--app-panel);
}
</style>

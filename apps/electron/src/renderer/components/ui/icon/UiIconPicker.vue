<script setup lang="ts">
import { usePageInteraction } from "../page-interaction";
import { computed, ref } from 'vue'
import { PopoverRoot, PopoverTrigger, PopoverPortal, PopoverContent } from 'reka-ui'
import { ChevronDownIcon as LucideChevronDownIcon } from '@lucide/vue'
import { superellipseIcon } from '../../../lib/superellipse-icon'
const ChevronDownIcon = superellipseIcon(LucideChevronDownIcon)
import UiButton from '../button/Button.vue'
import UiInput from '../input/Input.vue'
import UiIcon from './UiIcon.vue'
import UiIconText from './UiIconText.vue'
import { UI_ICON_CHOICES, normalizeUiIcon } from '../../../lib/ui-icons'
import { isImageIconSource } from '../../../utils/project-icon'
const props = defineProps<{ modelValue: string; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
const open = ref(false)
const selected = computed(() => normalizeUiIcon(props.modelValue))
function choose(name: string) { emit('update:modelValue', `svg:${name}`); open.value = false }
const interactive = usePageInteraction();
</script>
<template>
  <PopoverRoot v-model:open="open">
    <PopoverTrigger as-child>
      <UiButton variant="secondary" size="sm" class="ui-icon-picker-trigger" :disabled="disabled" :aria-label="$t('launchpad.icon')" type="button">
        <img v-if="isImageIconSource(modelValue)" :src="modelValue" alt="" />
        <UiIconText v-else :text="selected || 'svg:package'" />
        <ChevronDownIcon class="size-3.5" />
      </UiButton>
    </PopoverTrigger>
    <PopoverPortal v-if="interactive">
      <PopoverContent class="ui-icon-picker-content" :side-offset="6" align="start">
        <div class="ui-icon-picker-grid">
          <UiButton v-for="name in UI_ICON_CHOICES" :key="name" variant="ghost" size="icon-sm" type="button" :aria-label="name" :aria-pressed="selected === `svg:${name}`" :class="{ selected: selected === `svg:${name}` }" @click="choose(name)"><UiIcon :name="name" /></UiButton>
        </div>
        <UiInput :model-value="isImageIconSource(modelValue) ? modelValue : ''" :aria-label="$t('launchpad.iconPlaceholder')" :placeholder="$t('launchpad.iconPlaceholder')" @update:model-value="value => emit('update:modelValue', String(value))" />
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
<style>
.ui-icon-picker-trigger {min-width:66px;gap:12px;}
.ui-icon-picker-trigger img {width:20px;height:20px;object-fit:contain;border-radius: var(--ui-radius-xs);}
.ui-icon-picker-content {width:280px;padding:12px;border-radius: var(--ui-radius-panel);background:var(--ui-floating);color:var(--ui-ink);box-shadow:var(--ui-shadow-floating);z-index:12000;}
.ui-icon-picker-grid {display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;margin-bottom:12px;}
.ui-icon-picker-grid > button {width:100%;height:36px;font-size:20px;}
.ui-icon-picker-grid > button.selected {background:var(--ui-field);color:var(--ui-accent-ink);}
</style>

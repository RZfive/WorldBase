<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import LightAppSurface from '../../lightapps/LightAppSurface.vue'
import { authorLightApp, openLightApp } from '../../lightapps/links'
import { usePageInteraction } from '../../ui/page-interaction'
import type { WorkspaceTabInstance } from '../tab-registry'

const props = defineProps<{ tab: WorkspaceTabInstance }>()
const { t } = useI18n()
const interactive = usePageInteraction()
const appId = String(props.tab.state?.appId ?? '')
const context = props.tab.state?.context
defineExpose({
  expandApp: () => openLightApp(appId, context),
  editApp: () => authorLightApp(t('lightAppUi.editPrompt', { id: appId }))
})
</script>

<template>
  <div class="h-full min-h-0 flex-1 overflow-auto">
    <LightAppSurface v-if="interactive && appId" :app-id="appId" :context="context" />
  </div>
</template>

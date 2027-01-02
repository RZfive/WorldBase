<script setup lang="ts">
import { onMounted, ref } from 'vue'
import UiSwitch from '../ui/switch/Switch.vue'
import UiButton from '../ui/button/Button.vue'
import { computerUseEnabled, computerUsePermissions as permissionState } from "../../utils/computer-use-permissions";
import ComputerUsePermissionDialog from "../ComputerUsePermissionDialog.vue";

const { status: computerUsePermissions, grantedCount, checking } = permissionState;
const computerPermissionDialogOpen = ref(false);
const enableAfterGrant = ref(false);

onMounted(() => {
  void permissionState.initialize()
})

async function setComputerUse(enabled: boolean) {
  if (enabled && !(await permissionState.refresh())?.granted) {
    enableAfterGrant.value = true;
    computerPermissionDialogOpen.value = true;
    return;
  }
  computerUseEnabled.value = enabled;
}
</script>

<template>
  <div class="computer-settings">
    <h2 class="gs-header ui-window-drag">{{ $t('settings.general.execution.computerUseTitle') }}</h2>
    <section class="control">
      <div>
        <h3>{{ $t('settings.general.execution.computerUseDefault') }}</h3>
        <p id="computer-use-hint">{{ $t('settings.general.execution.computerUseHint') }}</p>
      </div>
      <UiSwitch class="gs-computer-switch" aria-describedby="computer-use-hint" :model-value="computerUseEnabled"
        :aria-label="$t('settings.general.execution.computerUseTitle')"
        :disabled="checking && !computerUseEnabled"
        @update:model-value="setComputerUse" />
    </section>
    <section v-if="!computerUsePermissions || computerUsePermissions.platform === 'darwin'" class="control">
      <div>
        <h3>{{ $t('settings.general.execution.systemPermissions') }}</h3>
        <p v-if="computerUsePermissions" role="status">
          {{ computerUsePermissions.inactive?.length ? $t('computerPermissions.inactive') : $t('computerPermissions.progress', { count: grantedCount }) }}
        </p>
      </div>
      <UiButton variant="secondary" size="sm" type="button" class="gs-permission-btn" aria-haspopup="dialog"
        @click="enableAfterGrant = false; computerPermissionDialogOpen = true">
        {{ $t(computerUsePermissions?.granted === false && !computerUsePermissions.inactive?.length ? 'settings.general.execution.computerUseGrant' : 'computerPermissions.manage') }}
      </UiButton>
    </section>
    <ComputerUsePermissionDialog v-if="computerPermissionDialogOpen" :allow-enable="enableAfterGrant"
      @enable="computerUseEnabled = true" @close="computerPermissionDialogOpen = false" />
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.computer-settings {
  height: 100%;
  overflow: auto;
  padding: 20px clamp(14px, 3vw, 24px);
}
h2 { @apply text-ui-title font-semibold; }
.control {
  @apply flex items-center justify-between gap-4 p-4 bg-ui-surface rounded-[var(--ui-radius-panel)];
  margin-top: 14px;
  border: 1px solid var(--ui-stroke);
}
h3 { @apply text-ui-body font-semibold; }
p { @apply mt-1 text-ui-caption text-ui-muted; overflow-wrap: anywhere; }
@container settings-content (max-width: 360px) {
  .control { flex-wrap: wrap; }
}
</style>

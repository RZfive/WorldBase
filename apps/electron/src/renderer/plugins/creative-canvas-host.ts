import type { CanvasHost, CanvasServices } from '@worldbase/creative-canvas/host-ui'
import ProviderModelDropdown from '../components/chat/layout/ProviderModelDropdown.vue'
import UiButton from '../components/ui/button/Button.vue'
import UiButtonGroup from '../components/ui/button-group/ButtonGroup.vue'
import UiDialogFrame from '../components/ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../components/ui/dialog/DialogSurface.vue'
import UiFloatingSurface from '../components/ui/popover/FloatingSurface.vue'
import UiIcon from '../components/ui/icon/UiIcon.vue'
import UiIconText from '../components/ui/icon/UiIconText.vue'
import UiInput from '../components/ui/input/Input.vue'
import UiNativeSelect from '../components/ui/native-select/NativeSelect.vue'
import UiNumberStepper from '../components/ui/number-stepper/NumberStepper.vue'
import UiPopover from '../components/ui/popover/Popover.vue'
import UiPopoverContent from '../components/ui/popover/PopoverContent.vue'
import UiPopoverTrigger from '../components/ui/popover/PopoverTrigger.vue'
import UiScrollArea from '../components/ui/scroll-area/ScrollArea.vue'
import UiTextarea from '../components/ui/textarea/Textarea.vue'

export function createCreativeCanvasHost (api: Partial<Window['electronAPI']> | undefined): CanvasHost {
  const services: Partial<CanvasServices> = {
    quickAsk: api?.quickAsk,
    generateStudioImage: api?.generateStudioImage,
    submitCreativeCanvasVideo: api?.submitCreativeCanvasVideo,
    listCreativeCanvasVideos: api?.listCreativeCanvasVideos,
    retryCreativeCanvasVideo: api?.retryCreativeCanvasVideo,
    generateCreativeCanvasAudio: api?.generateCreativeCanvasAudio,
    listCreativeCanvasAudio: api?.listCreativeCanvasAudio,
    saveImageToFile: api?.saveImageToFile,
    queryImageLibrary: api?.queryImageLibrary,
    getImageLibraryData: api?.getImageLibraryData,
    deleteImageLibrary: api?.deleteImageLibrary,
    setImageLibraryFolder: api?.setImageLibraryFolder,
    setImageLibraryTags: api?.setImageLibraryTags,
    listImageLibraryFolders: api?.listImageLibraryFolders,
    createImageLibraryFolder: api?.createImageLibraryFolder,
    exportImageLibraryFolder: api?.exportImageLibraryFolder,
    exportSelectedLibraryImages: api?.exportSelectedLibraryImages,
    renameImageLibraryFolder: api?.renameImageLibraryFolder,
    deleteImageLibraryFolder: api?.deleteImageLibraryFolder,
    onImageLibraryChanged: api?.onImageLibraryChanged,
    optimizeImagePrompt: api?.optimizeImagePrompt,
    drainPendingStudioImageTasks: api?.drainPendingStudioImageTasks,
    loadStudioImageTasks: api?.loadStudioImageTasks,
    saveStudioImageTasks: api?.saveStudioImageTasks,
    onStudioImageTasksAdded: api?.onStudioImageTasksAdded,
  }
  if (api?.getProviders) {
    const getProviders = api.getProviders
    services.getProviders = async () => {
      const { activeProviderId, enabledProviderIds, providers } = await getProviders()
      return {
        activeProviderId,
        enabledProviderIds,
        providers: providers.map(({ id, name, models, activeModel, modelCapabilities }) => ({
          id, name, models, activeModel, modelCapabilities,
        })),
      }
    }
  }
  return {
    ui: {
      ProviderModelDropdown, UiButton, UiButtonGroup, UiDialogFrame, UiDialogSurface,
      UiFloatingSurface, UiIcon, UiIconText, UiInput, UiNativeSelect, UiNumberStepper,
      UiPopover, UiPopoverContent, UiPopoverTrigger, UiScrollArea, UiTextarea,
    },
    services,
  }
}

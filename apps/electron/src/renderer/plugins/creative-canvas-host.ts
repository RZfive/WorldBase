import type { CanvasHost, CanvasProvidersConfig, CanvasServices } from '@worldbase/creative-canvas/host-ui'
import { composerReasoning } from '../components/chat/panel/provider-utils'
import ChatInput from '../components/chat/layout/ChatInput.vue'
import ProviderModelDropdown from '../components/chat/layout/ProviderModelDropdown.vue'
import UiButton from '../components/ui/button/Button.vue'
import UiButtonGroup from '../components/ui/button-group/ButtonGroup.vue'
import UiCollapsible from '../components/ui/collapsible/Collapsible.vue'
import UiCollapsibleContent from '../components/ui/collapsible/CollapsibleContent.vue'
import UiCollapsibleTrigger from '../components/ui/collapsible/CollapsibleTrigger.vue'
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
import UiRadio from '../components/ui/radio/Radio.vue'
import UiScrollArea from '../components/ui/scroll-area/ScrollArea.vue'
import UiTextarea from '../components/ui/textarea/Textarea.vue'
import CanvasTranscriptTurn from './CreativeCanvasTranscriptTurn.vue'
import CanvasAgentAttention from './CreativeCanvasAgentAttention.vue'

// Initial reads and live updates must expose the same credential-free fields.
function canvasProviders ({ activeProviderId, enabledProviderIds, providers }: AIProvidersConfig): CanvasProvidersConfig {
  return {
    activeProviderId,
    enabledProviderIds,
    providers: providers.map(provider => {
      const { id, name, models, activeModel, baseUrl, apiProtocol, detectedApiProtocol, modelCapabilities, videoAdapter, audioAdapter, temperature } = provider
      return {
        id, name, models, activeModel, baseUrl, apiProtocol, detectedApiProtocol, modelCapabilities, videoAdapter, audioAdapter, temperature,
        modelTuning: Object.fromEntries(Object.keys(modelCapabilities ?? {}).map(model => [model, composerReasoning(provider, model)])),
      }
    }),
  }
}

export function createCreativeCanvasHost (api: Partial<Window['electronAPI']> | undefined): CanvasHost {
  const services: Partial<CanvasServices> = {
    requestCanvasText: api?.requestCanvasText,
    runCreativeCanvasAgent: api?.runCreativeCanvasAgent,
    stopCreativeCanvasAgent: api?.stopCreativeCanvasAgent,
    generateStudioImage: api?.generateStudioImage,
    submitCreativeCanvasVideo: api?.submitCreativeCanvasVideo,
    listCreativeCanvasVideos: api?.listCreativeCanvasVideos,
    retryCreativeCanvasVideo: api?.retryCreativeCanvasVideo,
    retryCreativeCanvasAudio: api?.retryCreativeCanvasAudio,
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
  const { getProviders, onProvidersChanged } = api ?? {}
  if (getProviders) services.getProviders = async () => canvasProviders(await getProviders())
  if (onProvidersChanged) services.onProvidersChanged = callback => onProvidersChanged(config => callback(canvasProviders(config)))
  return {
    ui: {
      CanvasAgentAttention, CanvasTranscriptTurn, ChatInput, ProviderModelDropdown, UiButton, UiButtonGroup, UiCollapsible, UiCollapsibleContent,
      UiCollapsibleTrigger, UiDialogFrame, UiDialogSurface,
      UiFloatingSurface, UiIcon, UiIconText, UiInput, UiNativeSelect, UiNumberStepper,
      UiPopover, UiPopoverContent, UiPopoverTrigger, UiRadio, UiScrollArea, UiTextarea,
    },
    services,
  }
}

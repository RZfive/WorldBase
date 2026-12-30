import { nextTick } from 'vue'
import { deliverCanvas, readCanvas, type StudioImageQueue } from '@worldbase/creative-canvas/host-ui'

export function installCanvasBridge (api: Partial<Window['electronAPI']> | undefined, openStudio: () => void, imageQueue?: StudioImageQueue) {
  if (!api?.onCanvasDelivery) return () => {}
  return api.onCanvasDelivery(async (operation, claim) => {
    if (!await claim()) return { error: 'Canvas request cancelled.' }
    if (operation.action === 'list' || operation.action === 'status') {
      return readCanvas(operation, {
        listCreativeCanvasAudio: api.listCreativeCanvasAudio,
        listCreativeCanvasVideos: api.listCreativeCanvasVideos,
        // Running jobs can be absent from the persisted checkpoint.
        loadStudioImageTasks: imageQueue?.tasksLoaded.value ? async () => imageQueue.tasks.value : api.loadStudioImageTasks,
      })
    }
    openStudio()
    // The synchronous Studio plugin registers the workbench on its first mount.
    await nextTick()
    return deliverCanvas(operation)
  })
}

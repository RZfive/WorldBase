import { createApp, defineComponent, h, ref } from 'vue'
import { createI18n } from 'vue-i18n'
import { canvasHostKey } from '../../../../packages/creative-canvas/src/host-ui.ts'
import CreativeCanvasDirector from '../../../../packages/creative-canvas/src/ui/CreativeCanvasDirector.vue'

const initialPose = { position: [5, 4, 7], target: [0, 0.6, 0], fov: 42 }
const endPose = { position: [3, 3, 5], target: [0, 0.6, 0], fov: 36 }
const initialState = JSON.stringify({
  objects: [{ id: 'preview_asset', kind: 'box', position: [0, 0, 0] }],
  pose: initialPose,
  duration: 0.5,
  keyframes: [
    { time: 0, pose: initialPose, objects: { preview_asset: [0, 0, 0] } },
    { time: 0.5, pose: endPose, objects: { preview_asset: [1, 0, 0] } },
  ],
})

const testState = window.__directorMediaTest = {
  captureCount: 0,
  capturedBlob: null as Blob | null,
  capturedState: '',
  captureTracks: [] as MediaStreamTrack[],
  revokedUrls: [] as string[],
  directions: [] as string[],
  suggestion: 'invalid',
  assignments: [] as Array<{ frame: 'start' | 'end'; state: string; image: Blob }>,
}
const originalCaptureStream = HTMLCanvasElement.prototype.captureStream
HTMLCanvasElement.prototype.captureStream = function (...args) {
  const stream = originalCaptureStream.apply(this, args)
  testState.captureTracks = stream.getTracks()
  return stream
}
const originalRevokeObjectURL = URL.revokeObjectURL.bind(URL)
URL.revokeObjectURL = url => {
  testState.revokedUrls.push(url)
  originalRevokeObjectURL(url)
}

const UiButton = defineComponent({
  props: { variant: String, size: String, asChild: Boolean },
  inheritAttrs: false,
  setup (_props, { attrs, slots }) {
    if (_props.asChild) return () => slots.default?.()
    return () => h('button', { ...attrs, type: attrs.type ?? 'button' }, slots.default?.())
  },
})

const UiDialogFrame = defineComponent({ setup (_props, { slots }) { return () => slots.default?.() } })
const UiDialogSurface = defineComponent({ setup (_props, { slots }) { return () => slots.default?.() } })
const UiInput = defineComponent({ setup (_props, { slots }) { return () => slots.default?.() } })
const UiNativeSelect = defineComponent({ setup (_props, { slots }) { return () => slots.default?.() } })
const host = { ui: { UiButton, UiDialogFrame, UiDialogSurface, UiInput, UiTextarea: UiInput, UiNativeSelect }, services: {} }
const visible = ref(true)
const app = createApp({
  setup () {
    return () => visible.value
      ? h(CreativeCanvasDirector, {
        initialState,
        shotTitle: 'Opening shot',
        shotPrompt: 'Follow the lead across the street.',
        languageModel: 'Test model',
        askAI: async (_instruction: string, input: string) => {
          testState.directions.push(input)
          return testState.suggestion
        },
        onAssignFrame: (image: Blob, state: string, frame: 'start' | 'end') => {
          testState.assignments.push({ image, state, frame })
        },
        onClose: () => { visible.value = false },
        onCaptureVideo: (video: Blob, state: string) => {
          testState.captureCount += 1
          testState.capturedBlob = video
          testState.capturedState = state
        },
      })
      : h('p', { role: 'status' }, 'Director closed')
  },
})

app.use(createI18n({ legacy: false, locale: 'en' }))
app.provide(canvasHostKey, host)
app.mount('#app')
window.__directorMediaTestReady = true

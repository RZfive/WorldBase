import { computed, nextTick, ref, shallowRef, watch, type Ref } from 'vue'

// The preview HTML is replaced when switching between source and draft.
// Observe only the live surface and keep the navigator outside its zoom area.
export function useOfficeLayout (surface: Ref<HTMLElement | null>, viewport: Ref<HTMLElement | null>, zoom: Ref<number>) {
  const kind = computed(() => surface.value?.dataset.previewKind)
  const width = ref(0)
  const height = ref(0)
  const workspaceWidth = ref(0)
  const selectedIndex = ref(0)
  const sections = shallowRef<HTMLElement[]>([])
  const navPreference = ref<boolean>()
  const compact = computed(() => workspaceWidth.value < 650)
  const canNavigate = computed(() => sections.value.length > 0)
  const navVisible = computed(() => canNavigate.value && (navPreference.value ??
    workspaceWidth.value >= (kind.value === 'slides' ? 650 : 1000)))
  let lastSheet = ''
  const ratio = ref(16 / 9)
  const showRuler = ref(true)
  const slideWidth = computed(() => Math.max(110, Math.floor(Math.min(
    width.value - (width.value < 500 ? 24 : 60),
    (height.value - 44) * ratio.value
  ) * zoom.value)))
  const layoutStyle = computed(() => ({
    '--office-scale': zoom.value,
    '--office-view-width': width.value + 'px',
    '--office-stage-height': height.value + 'px',
    '--office-slide-width': slideWidth.value + 'px'
  }))

  function navigate (target: number, fromPanel = false) {
    const section = sections.value[target]
    const root = viewport.value
    if (!section || !root) return
    selectedIndex.value = target
    if (fromPanel && compact.value) navPreference.value = false
    const bounds = section.getBoundingClientRect()
    root.scrollTop += bounds.top - root.getBoundingClientRect().top - (kind.value === 'slides' ? 0 : 36)
  }

  function step (delta: number) {
    navigate(selectedIndex.value + delta)
  }

  function keydown (event: KeyboardEvent) {
    if (event.target !== viewport.value || kind.value !== 'slides' || event.metaKey || event.ctrlKey || event.altKey) return
    if (['ArrowRight', 'PageDown'].includes(event.key)) step(1)
    else if (['ArrowLeft', 'PageUp'].includes(event.key)) step(-1)
    else return
    event.preventDefault()
  }

  watch([surface, viewport], ([el, root], _, cleanup) => {
    sections.value = []
    if (!root || !el) return
    const isDeck = el.dataset.previewKind === 'slides'
    const workspace = root.closest('.document-file-tab') ?? root
    const scroller = root
    if (el.dataset.previewKind === 'workbook') {
      // The source and the reviewed copy have different radio IDs. Match
      // the current sheet by name, even if a draft has reordered sheets.
      const radios = Array.from(el.querySelectorAll<HTMLInputElement>('.wb-xlsx-radio'))
      const previous = radios.find(radio => radio.getAttribute('aria-label') === lastSheet)
      if (previous && lastSheet) previous.checked = true
      cleanup(() => {
        lastSheet = radios.find(radio => radio.checked)?.getAttribute('aria-label') ?? ''
      })
      return
    }
    if (isDeck) {
      const aspect = el.querySelector<HTMLElement>('.wb-pptx-canvas')?.style.aspectRatio
      const [w, h] = (aspect || '16/9').split('/').map(Number)
      ratio.value = w > 0 && h > 0 ? w / h : 16 / 9
    }
    if (isDeck || el.dataset.previewKind === 'word') {
      sections.value = Array.from(el.querySelectorAll<HTMLElement>(isDeck ? '[data-office-slide]' : 'h1,h2,h3,h4,h5,h6'))
    }
    selectedIndex.value = Math.min(selectedIndex.value, Math.max(0, sections.value.length - 1))
    let frame = 0
    let resizeFrame = 0
    function track () {
      if (frame || !sections.value.length) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (!scroller.clientHeight) return
        const threshold = scroller.getBoundingClientRect().top + (isDeck ? scroller.clientHeight / 2 : 48)
        let low = 0
        let high = sections.value.length
        while (low < high) {
          const mid = (low + high) >> 1
          if (sections.value[mid].getBoundingClientRect().top <= threshold) low = mid + 1
          else high = mid
        }
        selectedIndex.value = Math.max(0, low - 1)
      })
    }
    function measure () {
      if (!scroller.clientWidth || !scroller.clientHeight) return
      workspaceWidth.value = workspace.clientWidth
      width.value = scroller.clientWidth
      height.value = scroller.clientHeight
      if (isDeck) {
        const index = selectedIndex.value
        void nextTick(() => { if (el === surface.value) navigate(index) })
      } else track()
    }
    // A responsive navigator changes the viewport width. Defer reads until
    // the next frame to avoid resizing a target in its own observer callback.
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame)
      resizeFrame = requestAnimationFrame(measure)
    })
    resize.observe(root)
    resize.observe(workspace)
    root.addEventListener('scroll', track, { passive: true })
    measure()
    cleanup(() => {
      resize.disconnect()
      root.removeEventListener('scroll', track)
      cancelAnimationFrame(frame)
      cancelAnimationFrame(resizeFrame)
    })
  }, { flush: 'post' })

  return {
    kind, selectedIndex, sections, navVisible, canNavigate, compact, layoutStyle, showRuler, navigate, step, keydown,
    setNav: (visible: boolean) => { navPreference.value = visible }
  }
}

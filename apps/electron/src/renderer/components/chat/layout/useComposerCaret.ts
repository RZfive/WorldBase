import { onUnmounted, ref, watch, type Ref } from 'vue'

// Keep native selection and IME behavior; only paint a wider insertion caret.
export function useComposerCaret(textarea: Ref<HTMLTextAreaElement | null>, focused: Ref<boolean>) {
  const caret = ref<{ x: number; y: number; revision: number } | null>(null)
  const composing = ref(false)
  let frame = 0
  let mirror: HTMLDivElement | null = null
  let signature = ''
  let revision = 0

  function update() {
    frame = 0
    const field = textarea.value
    if (!field || !focused.value) { caret.value = null; return }
    if (composing.value || field.selectionStart !== field.selectionEnd || !document.hasFocus()) {
      caret.value = null
      signature = ''
    } else {
      const style = getComputedStyle(field)
      const next = [field.value, field.selectionStart, field.clientWidth, field.clientHeight,
        field.scrollTop, field.scrollLeft, style.font, style.letterSpacing, style.paddingLeft].join('|')
      if (signature !== next) {
        signature = next
        if (!mirror) {
          mirror = document.createElement('div')
          mirror.setAttribute('aria-hidden', 'true')
          field.parentElement?.appendChild(mirror)
        }
        Object.assign(mirror.style, {
          position: 'fixed', left: '-10000px', top: '0', visibility: 'hidden',
          pointerEvents: 'none', boxSizing: 'border-box', width: `${field.clientWidth}px`,
          font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
          padding: style.padding, tabSize: style.tabSize, direction: style.direction,
          whiteSpace: field.wrap === 'off' ? 'pre' : 'pre-wrap', overflowWrap: 'break-word',
        })
        const marker = document.createElement('span')
        marker.textContent = '\u200b'
        mirror.replaceChildren(document.createTextNode(field.value.slice(0, field.selectionStart)),
          marker, document.createTextNode(field.value.slice(field.selectionStart)))
        const origin = mirror.getBoundingClientRect()
        const point = marker.getBoundingClientRect()
        caret.value = {
          x: field.offsetLeft + point.left - origin.left - field.scrollLeft,
          y: field.offsetTop + point.top - origin.top - field.scrollTop,
          revision: ++revision,
        }
      }
    }
    frame = window.requestAnimationFrame(update)
  }

  watch(focused, active => {
    window.cancelAnimationFrame(frame)
    signature = ''
    if (active) frame = window.requestAnimationFrame(update)
    else caret.value = null
  })
  onUnmounted(() => { window.cancelAnimationFrame(frame); mirror?.remove() })
  return { caret, composing }
}

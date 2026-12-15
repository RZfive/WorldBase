import { nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch, type Ref } from 'vue'
import { MAX_TEXT_MATCHES, searchOffsets } from './text-document-model.js'

// CSS highlights leave Markdown markup, code blocks and native selection intact.
function previewMatches (root: HTMLElement, query: string): Range[] {
  const ranges: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest('svg, .katex-mathml, [aria-hidden="true"]')) continue
    for (const offset of searchOffsets(node.nodeValue || '', query, MAX_TEXT_MATCHES - ranges.length)) {
      const range = new Range()
      range.setStart(node, offset)
      range.setEnd(node, offset + query.length)
      ranges.push(range)
    }
    if (ranges.length >= MAX_TEXT_MATCHES) break
  }
  return ranges
}

export function revealSourceMatch (editor: HTMLTextAreaElement, start: number, end: number) {
  // A textarea has no Range geometry. A hidden copy reproduces wrapped lines,
  // including tabs and non-Latin text, without modifying the native undo stack.
  const probe = editor.cloneNode(false) as HTMLTextAreaElement
  probe.value = editor.value.slice(0, end)
  Object.assign(probe.style, {
    position: 'absolute', visibility: 'hidden', width: editor.clientWidth + 'px',
    height: '0px', minHeight: '0px', overflow: 'hidden'
  })
  editor.after(probe)
  const top = probe.scrollHeight - parseFloat(getComputedStyle(editor).paddingBottom)
  probe.remove()
  editor.scrollTop = top - editor.clientHeight / 2
  editor.setSelectionRange(start, end)
}

export function useTextDocumentFind (
  body: Ref<string>,
  editor: Ref<HTMLTextAreaElement | undefined>,
  preview: Ref<HTMLElement | undefined>,
  editing: Ref<boolean>
) {
  const findInput = ref<HTMLInputElement>()
  const findOpen = ref(false)
  const query = ref('')
  const matches = shallowRef<Array<Range | number>>([])
  const current = ref(0)
  let all: Highlight | undefined
  let active: Highlight | undefined
  let visible = true

  function clear () {
    if (all && CSS.highlights.get('text-doc-find') === all) CSS.highlights.delete('text-doc-find')
    if (active && CSS.highlights.get('text-doc-current') === active) CSS.highlights.delete('text-doc-current')
    all = active = undefined
    matches.value = []
    current.value = 0
  }

  function move (delta: number, focus = true) {
    const count = matches.value.length
    if (!count) return
    current.value = (current.value + delta + count) % count
    const target = matches.value[current.value]
    if (typeof target === 'number') {
      if (!editor.value) return
      if (focus) editor.value.focus({ preventScroll: true })
      revealSourceMatch(editor.value, target, target + query.value.length)
    } else if (preview.value) {
      active = new Highlight(target)
      active.priority = 1
      CSS.highlights.set('text-doc-current', active)
      const root = preview.value
      const bounds = target.getBoundingClientRect()
      const base = root.getBoundingClientRect()
      root.scrollTop += bounds.top - base.top - (root.clientHeight - bounds.height) / 2
      if (bounds.left < base.left || bounds.right > base.right) {
        root.scrollLeft += bounds.left - base.left - (root.clientWidth - bounds.width) / 2
      }
    }
  }

  function refresh () {
    clear()
    if (!visible || !findOpen.value || !query.value) return
    if (editing.value) {
      matches.value = searchOffsets(body.value, query.value)
    } else if (preview.value) {
      const ranges = previewMatches(preview.value, query.value)
      matches.value = ranges
      all = new Highlight(...ranges)
      CSS.highlights.set('text-doc-find', all)
    }
    move(0, false)
  }

  function toggleFind (open = !findOpen.value) {
    findOpen.value = open
    void nextTick(() => {
      if (open) {
        findInput.value?.focus()
        findInput.value?.select()
      } else {
        const target = editing.value ? editor.value : preview.value
        target?.focus({ preventScroll: true })
      }
    })
  }

  watch([query, findOpen, editing, preview], refresh, { flush: 'post' })
  watch(body, () => {
    // Do not move the caret away from the user's edit while the find bar is up.
    if (!findOpen.value || !query.value) return
    if (!editing.value) return refresh()
    matches.value = searchOffsets(body.value, query.value)
    const cursor = editor.value?.selectionStart ?? 0
    current.value = matches.value.filter(item => typeof item === 'number' && item <= cursor).length
    current.value = Math.max(0, current.value - 1)
  }, { flush: 'post' })
  onDeactivated(() => { visible = false; clear() })
  onActivated(() => { visible = true; refresh() })
  onBeforeUnmount(clear)

  return { findInput, findOpen, query, current, matches, move, toggleFind }
}

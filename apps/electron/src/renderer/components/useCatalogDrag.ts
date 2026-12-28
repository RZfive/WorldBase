import { ref } from 'vue'

export interface CatalogMove {
  from: string
  to: string
  side: 'before' | 'after'
}

/** One instance per list. Only a drag started in this list can move its rows. */
export function useCatalogDrag (onMove: (move: CatalogMove) => void) {
  const dragging = ref<string | null>(null)
  const hint = ref<CatalogMove | null>(null)
  let source: HTMLElement | null = null

  function reset () {
    source = null
    dragging.value = null
    hint.value = null
  }

  function target (event: DragEvent, to: string): CatalogMove | null {
    const from = dragging.value
    if (!source || from === null || from === to) return null
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const offset = event.clientY - rect.top - rect.height / 2
    // Dropping in the middle of the next/previous row should swap the pair.
    const after = Math.abs(offset) <= 2 ? source.getBoundingClientRect().top < rect.top : offset > 0
    return { from, to, side: after ? 'after' : 'before' }
  }

  function row (id: string, enabled: boolean) {
    if (!enabled) return { draggable: false, onDragend: reset }
    return {
      draggable: true,
      'data-dragging': dragging.value === id ? 'true' : undefined,
      'data-drop-side': hint.value?.to === id ? hint.value.side : undefined,
      onPointerdown (event: PointerEvent) {
        // Let native fields select text and operate controls inside an editable row.
        const field = (event.target as Element).closest('input, textarea, select, [contenteditable], [role="switch"], [role="combobox"]')
        ;(event.currentTarget as HTMLElement).draggable = !field
      },
      onDragstart (event: DragEvent) {
        if (event.target !== event.currentTarget || event.defaultPrevented) return
        source = event.currentTarget as HTMLElement
        dragging.value = id
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('application/x-worldbase-catalog-row', 'move')
        }
      },
      onDragover (event: DragEvent) {
        if (!source) return
        event.preventDefault()
        event.stopPropagation()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        const next = target(event, id)
        if (hint.value?.to !== next?.to || hint.value?.side !== next?.side) hint.value = next
      },
      onDragleave (event: DragEvent) {
        if (hint.value?.to === id && !(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) hint.value = null
      },
      onDrop (event: DragEvent) {
        if (!source) return
        event.preventDefault()
        event.stopPropagation()
        const move = target(event, id)
        reset()
        if (move) onMove(move)
      },
      onDragend: reset
    }
  }

  return { row, dragging, reset }
}

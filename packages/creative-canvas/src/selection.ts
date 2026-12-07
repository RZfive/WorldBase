import type { CanvasNode } from './document.ts'

export function expandCanvasSelection (nodes: readonly CanvasNode[], ids: readonly string[]): string[] {
  const picked = new Set(ids)
  const groups = new Set(nodes.flatMap(node => picked.has(node.id) && node.groupId ? [node.groupId] : []))
  return nodes.filter(node => picked.has(node.id) || (node.groupId && groups.has(node.groupId))).map(node => node.id)
}

export function toggleCanvasSelection (nodes: readonly CanvasNode[], ids: readonly string[], id: string): string[] {
  const targets = new Set(expandCanvasSelection(nodes, [id]))
  return ids.includes(id)
    ? ids.filter(item => !targets.has(item))
    : expandCanvasSelection(nodes, [...ids, id])
}

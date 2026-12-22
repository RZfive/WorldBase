import { desktopGroup, type DesktopActivity } from '../../shared/desktop-notifications.js'

const order = ['attention', 'unread', 'running'] as const

/** Reserve one slot for each other nonempty section before filling this one. */
export function activitySections (rows: DesktopActivity[], expanded: boolean) {
  const groups = order.map(key => ({ key, items: rows.filter(row => desktopGroup(row) === key) }))
    .filter(group => group.items.length)
  let remaining = 5
  return groups.map(({ key, items }, index) => {
    const count = items.length
    const limit = expanded ? count : Math.min(count, 3, remaining - (groups.length - index - 1))
    remaining -= limit
    return { key, count, items: items.slice(0, limit) }
  })
}

export function activityTime (row: DesktopActivity, now: number, chinese: boolean): string {
  if (row.startedAt && desktopGroup(row) === 'running') {
    const seconds = Math.floor(Math.max(0, now - row.startedAt) / 1000)
    const hours = Math.floor(seconds / 3600)
    const pad = (num: number) => String(num).padStart(2, '0')
    return (hours ? hours + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60)
  }
  if (!row.updatedAt) return ''
  const minutes = Math.floor((now - row.updatedAt) / 60000)
  if (minutes < 1) return chinese ? '刚刚' : 'Now'
  if (minutes < 60) return minutes + (chinese ? ' 分钟前' : 'm ago')
  if (minutes < 1440) return Math.floor(minutes / 60) + (chinese ? ' 小时前' : 'h ago')
  return Math.floor(minutes / 1440) + (chinese ? ' 天前' : 'd ago')
}

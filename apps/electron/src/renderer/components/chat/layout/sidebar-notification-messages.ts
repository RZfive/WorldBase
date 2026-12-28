import type { ActivityFilter } from './conversation-activity'
import type { NotificationKind } from './sidebar-notifications'

interface NotificationLabels {
  title: string
  settings: string
  filter: Record<ActivityFilter, string>
  reset: string
  tabs: Record<ActivityFilter, string>
  empty: Record<ActivityFilter, string>
  kinds: Record<NotificationKind, string>
  source: Record<'agent' | 'group' | 'goal' | 'conversation' | 'online' | 'lan' | 'account', string>
  request: string
  invite: string
  message: string
  result: string
  control: string
  more: string
  justNow: string
}

const zh: NotificationLabels = {
  title: '通知', settings: '通知设置',
  filter: { attention: '在侧栏筛选待确认', unread: '在侧栏筛选未读', running: '在侧栏筛选进行中' },
  reset: '清除侧栏筛选',
  tabs: { attention: '重要', unread: '未读', running: '进行中' },
  empty: { attention: '暂无重要通知', unread: '没有未读消息', running: '暂无进行中的任务' },
  kinds: {
    auth: '待确认', password: '需要密码', ask: '待回复', intervention: '需要你处理', reviewing: '自动审核中',
    join: '入群申请', invite: '群邀请', mention: '提到我', failed: '执行失败', partial: '未全部完成',
    device: '设备连接申请', browser: '网页登录申请', control: '网页控制申请', delegation: '任务待确认',
    unread: '未读消息', running: '进行中'
  },
  source: { agent: 'Agent', group: '群聊', goal: 'Bot', conversation: '对话', online: '在线群', lan: '局域网群', account: '账号与设备' },
  request: '查看请求', invite: '查看邀请', message: '定位到消息', result: '查看结果',
  control: '网页请求控制这台电脑', more: '显示更多', justNow: '刚刚'
}

const en: NotificationLabels = {
  title: 'Notifications', settings: 'Notification settings',
  filter: { attention: 'Show pending requests in sidebar', unread: 'Show unread in sidebar', running: 'Show running in sidebar' },
  reset: 'Clear sidebar filter',
  tabs: { attention: 'Important', unread: 'Unread', running: 'Running' },
  empty: { attention: 'No important notifications', unread: 'No unread messages', running: 'No tasks running' },
  kinds: {
    auth: 'Needs approval', password: 'Password needed', ask: 'Needs a reply', intervention: 'Needs input',
    reviewing: 'Automatic review', join: 'Join request', invite: 'Group invitation', mention: 'Mentioned you',
    failed: 'Task failed', partial: 'Partially completed', device: 'Device request', browser: 'Web sign-in',
    control: 'Web control request', delegation: 'Task approval', unread: 'Unread messages', running: 'Running'
  },
  source: { agent: 'Agent', group: 'Group', goal: 'Bot', conversation: 'Chat', online: 'Online group', lan: 'LAN group', account: 'Account and devices' },
  request: 'View request', invite: 'View invitation', message: 'Go to message', result: 'View result',
  control: 'A browser wants to control this computer', more: 'Show more', justNow: 'Just now'
}

export const notificationMessages = { zh, en }

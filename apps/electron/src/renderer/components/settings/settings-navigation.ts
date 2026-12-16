import type { UiIconName } from '../../lib/ui-icons'

interface SettingPage {
  id: string
  label: string
  icon: UiIconName
  terms: string
}

// Search only this static index, never the user's settings, credentials or chat data.
export const settingsGroups = [
  {
    label: 'settings.navigation.preferences',
    pages: [
      { id: 'general', label: 'settings.nav.general', icon: 'settings', terms: '通用设置 general preferences' },
      { id: 'daily-suggestions', label: 'settings.nav.dailySuggestions', icon: 'sparkles', terms: '每日推荐 建议 探索 首页 新对话 空白页 daily picks suggestions discovery' }
    ]
  },
  {
    label: 'settings.navigation.intelligence',
    pages: [
      { id: 'providers', label: 'settings.nav.providers', icon: 'layers', terms: '模型服务 供应商 提供商 密钥 接口 定价 预算 推理 思考 嵌入 model provider api key base url pricing budget reasoning embedding' },
      { id: 'agent-workspace', label: 'settings.nav.agentWorkspace', icon: 'bot', terms: 'agent 工作台 智能体 助手 新建 角色 模板 提示词 agent workspace assistant template prompt' },
      { id: 'memory', label: 'settings.nav.memory', icon: 'brain', terms: '记忆 语义 向量 索引 整理 memory semantic index embedding' },
      { id: 'skills', label: 'settings.nav.skills', icon: 'puzzle', terms: '技能 安装技能 导入技能 技能包 文件夹 skill zip folder install' },
      { id: 'mcp', label: 'settings.nav.mcp', icon: 'plug', terms: 'mcp 管理 服务器 工具 资源 server tools resources stdio sse' },
      { id: 'applications', label: 'settings.nav.applications', icon: 'box', terms: '应用能力 插件 授权 审计 application access permissions plugins audit' }
    ]
  },
  {
    label: 'settings.navigation.collaboration',
    pages: [
      { id: 'group-chats', label: 'settings.nav.groupChats', icon: 'users', terms: '群组 群聊 成员 协作 本机 agent 讨论组 group chats room members local agents cli' },
      { id: 'im-bindings', label: 'settings.nav.imBindings', icon: 'message', terms: 'IM 绑定 频道 消息 渠道 连接器 机器人 自动回复 回调 飞书 微信 企业微信 im bindings chat channel connector webhook feishu wechat wecom slack telegram discord bot' }
    ]
  },
  {
    label: 'settings.navigation.data',
    pages: [
      { id: 'usage', label: 'settings.nav.usage', icon: 'table', terms: '用量统计 费用 消耗 成本 调用 命中率 token usage cost statistics' },
      { id: 'storage', label: 'settings.nav.storage', icon: 'folder', terms: '存储管理 空间 本地数据 占用 清缓存 清理缓存 应用卸载 删除对话 storage disk space clear cache uninstall conversations' },
      { id: 'database', label: 'settings.nav.database', icon: 'database', terms: '数据设置 数据库总览 项目 表结构 database sqlite table schema' }
    ]
  },
  {
    label: 'settings.navigation.system',
    pages: [
      { id: 'logs', label: 'settings.nav.logs', icon: 'document', terms: '日志中心 调试 报错 错误 请求 工具调用 ai logs debugging errors requests' },
      { id: 'processes', label: 'settings.nav.processes', icon: 'laptop', terms: '进程管理 内存 端口 停止 后台 cpu process memory port' },
      { id: 'about', label: 'settings.nav.about', icon: 'info', terms: '关于 更新 版本 下载 升级 开源 about updates version download github' }
    ]
  }
] as const satisfies ReadonlyArray<{ label: string; pages: readonly SettingPage[] }>

const generalSections = [
  { id: 'appearance', terms: '外观 显示设置 主题 颜色 浅色 深色 暗色 夜间 appearance theme dark light mode' },
  { id: 'font', terms: '聊天字体 字号 大小 font size text' },
  { id: 'language', terms: '语言 中文 英文 language english chinese locale' },
  { id: 'execution', terms: '执行 通知 权限 任务完成提醒 授权 电脑操作 电脑使用 操作电脑 录屏 屏幕录制 辅助功能 notifications permissions computer use screen recording accessibility' },
  { id: 'transfer', terms: '配置迁移 导入 导出 加密 备份 transfer import export backup' }
] as const

export type GeneralSectionId = typeof generalSections[number]['id']
export type CategoryId = typeof settingsGroups[number]['pages'][number]['id']
export interface SettingsDestination {
  id: CategoryId
  section?: GeneralSectionId
}

export const settingsPages = settingsGroups.flatMap(group => [...group.pages])

export function isSettingsCategory (id: string): id is CategoryId {
  return settingsPages.some(page => page.id === id)
}

interface NavigationItem extends SettingsDestination {
  key: string
  label: string
  icon: UiIconName
}

function normalize (value: string) {
  return value.normalize('NFKC').trim().toLowerCase()
}

export function filterSettings (query: string, translate: (key: string) => string) {
  const words = normalize(query).split(/\s+/).filter(Boolean)
  const matches = (text: string) => {
    const value = normalize(text)
    // Short product names such as IM should not match unrelated words like "import".
    return words.every(word => word === 'im' || word === 'ai'
      ? value.split(/[^a-z0-9]+/).includes(word)
      : value.includes(word))
  }
  return settingsGroups.map(group => {
    const label = translate(group.label)
    const items: NavigationItem[] = []
    for (const page of group.pages) {
      const title = translate(page.label)
      const index = [label, title, page.terms].join(' ')
      if (matches(index)) {
        items.push({ id: page.id, key: page.id, label: title, icon: page.icon })
      } else if (page.id === 'general') {
        for (const section of generalSections) {
          const name = translate('settings.general.' + section.id + '.navLabel')
          if (matches([index, name, section.terms].join(' '))) {
            items.push({ id: page.id, section: section.id, key: page.id + '-' + section.id, label: name, icon: page.icon })
          }
        }
      }
    }
    return { key: group.label, label, items }
  }).filter(group => group.items.length > 0)
}

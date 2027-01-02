import type { UiIconName } from '../../lib/ui-icons'
import { showAccountModels } from '../../../shared/connect'

interface SettingPage {
  id: string
  label: string
  icon: UiIconName
  terms: string
}

// One home per destination. Common settings stay visible without opening a group.
// Only static labels and aliases are searchable, never credentials, values or chat data.
export const settingsGroups = [
  {
    key: 'common', icon: 'settings',
    pages: [
      { id: 'connect', label: 'connect.userSettings', icon: 'user', terms: '个人设置 用户设置 我的账号 账号与主机 账户 登录 注册 设备 授权 绑定设备 主机 设置同步 同步设置 密钥同步 account profile sign in login register devices host key sync sync settings' + (showAccountModels ? ' 订阅 subscription' : '') },
      { id: 'general', label: 'settings.nav.general', icon: 'settings', terms: '通用设置 偏好设置 general preferences' },
      { id: 'providers', label: 'settings.nav.providers', icon: 'layers', terms: '模型服务 供应商 提供商 密钥 接口 定价 预算 推理 思考 嵌入 换模型 添加模型 画布 画图 文生图 图生图 绘图 生成图片 图片生成 图片编辑 文生视频 图生视频 视频生成 生成视频 配音 语音合成 ai model provider api key apikey base url pricing budget reasoning embedding image video audio tts' },
      { id: 'agent-workspace', label: 'settings.nav.agentWorkspace', icon: 'bot', terms: 'agent 工作台 智能体 助手 新建 角色 模板 提示词 ai agent workspace assistant template prompt' }
    ]
  },
  {
    key: 'preferences', icon: 'sparkles',
    pages: [
      { id: 'tasks', label: 'settings.general.execution.navLabel', icon: 'bell', terms: '任务 执行 任务与权限 通知与权限 通知 任务完成提醒 角标 菜单栏 系统托盘 常驻 后台 快速对话 快捷键 暂停提醒 dock badge tray menu bar quick chat shortcut 子智能体 子任务 协作 分派 并行上限 并发上限 subagents sub-agent delegate parallel concurrency notifications tasks task completion' },
      { id: 'daily-suggestions', label: 'settings.nav.dailySuggestions', icon: 'sparkles', terms: '每日推荐 关闭推荐 建议 探索 首页 新对话 空白页 daily picks suggestions discovery' },
      { id: 'memory', label: 'settings.nav.memory', icon: 'brain', terms: '记忆 语义 向量 索引 整理 memory semantic index embedding' }
    ]
  },
  {
    key: 'intelligence', icon: 'puzzle',
    pages: [
      { id: 'skills', label: 'settings.nav.skills', icon: 'puzzle', terms: '技能 安装技能 导入技能 技能包 文件夹 远程 skill zip folder install mcp' },
      { id: 'plugins', label: 'settings.nav.plugins', icon: 'package', terms: '插件 供应商插件 lua 自定义协议 接口接入 plugin plugins lua provider protocol script' },
      { id: 'mcp', label: 'settings.nav.mcp', icon: 'plug', terms: 'mcp 管理 服务器 工具 资源 提示词 远程技能 server tools resources prompts skills stdio sse' },
      { id: 'computer-use', label: 'settings.general.execution.computerUseTitle', icon: 'laptop', terms: '授权 电脑操作 电脑使用 操作电脑 录屏 屏幕录制 辅助功能 权限 鼠标 虚拟鼠标 AI 指针 移动轨迹 点击高亮 键盘 computer use desktop control permissions screen recording accessibility mouse AI pointer cursor trail click highlight' },
      { id: 'applications', label: 'settings.nav.applications', icon: 'box', terms: '应用能力 授权 审计 应用权限 application access permissions audit' }
    ]
  },
  {
    key: 'collaboration', icon: 'users',
    pages: [
      { id: 'group-chats', label: 'settings.nav.groupChats', icon: 'users', terms: '群组 群聊 建群 成员 协作 本机 agent 讨论组 group chats room members local agents cli' },
      { id: 'im-bindings', label: 'settings.nav.imBindings', icon: 'message', terms: 'IM 绑定 频道 消息 渠道 连接器 机器人 自动回复 回调 飞书 微信 企业微信 im bindings chat channel connector webhook feishu wechat wecom slack telegram discord bot' }
    ]
  },
  {
    key: 'data', icon: 'folder',
    pages: [
      { id: 'usage', label: 'settings.nav.usage', icon: 'table', terms: '用量统计 账单 花费 费用 消耗 成本 调用 命中率 token usage cost billing statistics' },
      { id: 'storage', label: 'settings.nav.storage', icon: 'folder', terms: '存储管理 磁盘空间 占空间 清理空间 释放空间 本地数据 占用 清缓存 清理缓存 应用卸载 卸载应用 删除对话 storage disk space clear cache uninstall conversations' },
      { id: 'database', label: 'settings.nav.database', icon: 'database', terms: '数据设置 数据库管理 数据库总览 本机数据表 项目库 轻应用数据 源码 表结构 database app.sqlite lightapps lightapp_bundles light apps project table schema' }
    ]
  },
  {
    key: 'system', icon: 'wrench',
    pages: [
      { id: 'logs', label: 'settings.nav.logs', icon: 'document', terms: '日志中心 调试 报错 错误 请求 工具调用 ai logs debugging errors requests' },
      { id: 'processes', label: 'settings.nav.processes', icon: 'laptop', terms: '进程管理 内存 端口 停止 后台 cpu process memory port' }
    ]
  }
] as const satisfies ReadonlyArray<{ key: string; icon: UiIconName; pages: readonly SettingPage[] }>

export const generalSections = [
  { id: 'appearance', group: 'display', icon: 'palette', terms: '外观 显示设置 换主题 主题配色 主题色 颜色 星球蓝 瓷白石墨 暖纸陶红 玉白松墨 明暗模式 浅色 深色模式 暗色模式 夜间模式 亮色 护眼 appearance theme color palette planet blue porcelain terracotta jade pine dark light mode' },
  { id: 'font', group: 'display', icon: 'pencil', terms: '聊天字体 换字体 字号 字太小 字太大 字体大小 font size text' },
  { id: 'language', group: 'display', icon: 'globe', terms: '语言 中文 英文 英语 language english chinese locale' },
  { id: 'privacy', group: 'controls', icon: 'shield', terms: '隐私保护 敏感信息 自动脱敏 脱敏开关 脱敏模式 脱敏字段 数据脱敏 最近脱敏 脱敏记录 脱敏历史 privacy recent redactions automatic masking sensitive data pii' },
  { id: 'transfer', group: 'application', icon: 'arrow-up-from-line', terms: '配置迁移 导入配置 导出配置 加密 备份 transfer import export backup' },
  { id: 'cli', group: 'application', icon: 'code', terms: '命令行 终端 安装命令行 安装CLI 卸载CLI worldbase CLI TUI PATH command line terminal shell install uninstall' },
  { id: 'about', group: 'application', icon: 'info', terms: '关于与更新 关于和更新 检查更新 版本 下载 升级 开源 更新内容 about & updates check for updates version download github release notes' }
] as const

export type GeneralSectionId = typeof generalSections[number]['id']
export type CategoryId = typeof settingsGroups[number]['pages'][number]['id']
export interface SettingsDestination {
  id: CategoryId
  section?: GeneralSectionId
  accountTab?: 'models'
}

export const settingsPages = settingsGroups.flatMap(group => [...group.pages])
export const expandableGroups = settingsGroups.filter(group => group.key !== 'common')

export function isSettingsCategory (id: string): id is CategoryId {
  return settingsPages.some(page => page.id === id)
}

export function settingsDestination (id: string): SettingsDestination | undefined {
  // Keep bookmarks and window requests from before About moved into General.
  if (id === 'about' || id === 'general-about') return { id: 'general', section: 'about' }
  if (showAccountModels && id === 'connect-models') return { id: 'connect', accountTab: 'models' }
  if (id === 'general-execution') return { id: 'tasks' }
  if (id === 'general-cli') return { id: 'general', section: 'cli' }
  if (isSettingsCategory(id)) return { id }
}

interface SearchResult extends SettingsDestination {
  key: string
  label: string
  path: string
  icon: UiIconName
  rank: number
}

function normalize (value: string) {
  return value.normalize('NFKC').trim().toLowerCase()
}

export function searchSettings (query: string, translate: (key: string) => string): SearchResult[] {
  const text = normalize(query)
  if (!text) return []
  const words = text.replace(/^(?:我想|我要|如何|怎么)(?=\S)/, '')
    .replace(/^(?:调大|调小|调整|更换|切换到?|设置|修改|查看|关闭|打开|开启|启用|停用)(?=[\u4e00-\u9fff])/, '')
    .split(/\s+/)
  // Match short product names as words so "IM" doesn't also match "image" or "import".
  function matches (source: string) {
    const value = normalize(source)
    return words.every(word => word === 'im' || word === 'ai'
      ? value.split(/[^a-z0-9]+/).includes(word)
      : value.includes(word))
  }

  const results: SearchResult[] = []
  for (const group of settingsGroups) {
    const path = translate('settings.navigation.' + group.key)
    for (const page of group.pages) {
      const label = translate(page.label)
      const own = label + ' ' + page.terms
      if (matches(path + ' ' + own)) {
        const rank = normalize(label) === text ? 0 : matches(label) ? 1 : matches(own) ? 2 : 3
        results.push({ id: page.id, key: page.id, label, icon: page.icon, path, rank })
      } else if (page.id === 'general') {
        for (const section of generalSections) {
          const name = translate('settings.general.' + section.id + '.navLabel')
          if (matches([own, name, section.terms].join(' '))) {
            results.push({
              id: page.id, section: section.id, key: page.id + '-' + section.id, label: name,
              icon: section.icon, path: label, rank: normalize(name) === text ? 0 : matches(name) ? 1 : 2
            })
          }
        }
      }
    }
  }
  return results.sort((a, b) => a.rank - b.rank)
}

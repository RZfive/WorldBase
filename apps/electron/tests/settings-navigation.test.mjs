import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { messages } from '../src/locales/index.ts'
import { expandableGroups, generalSections, isSettingsCategory, settingsDestination, searchSettings, settingsGroups, settingsPages } from '../src/renderer/components/settings/settings-navigation.ts'

const fallbacks = {
  'settings.nav.plugins': { 'zh-CN': '插件', 'en-US': 'Plugins' }
}
const translate = locale => key => key.split('.').reduce((obj, part) => obj?.[part], messages[locale]) ?? fallbacks[key]?.[locale]
const zh = translate('zh-CN')
const en = translate('en-US')

test('four direct links and five expandable groups retain every original settings destination once', () => {
  assert.deepEqual(settingsGroups[0].pages.map(item => item.id), ['connect', 'general', 'providers', 'agent-workspace'])
  assert.equal(expandableGroups.length, 5)
  const ids = settingsPages.map(page => page.id)
  assert.deepEqual(ids.sort(), [
    'connect', 'general', 'tasks', 'computer-use', 'daily-suggestions', 'providers', 'agent-workspace', 'memory', 'skills', 'plugins', 'mcp', 'applications',
    'group-chats', 'im-bindings', 'usage', 'storage', 'database', 'logs', 'processes',
  ].sort())
  assert.equal(isSettingsCategory('other'), false)
  for (const t of [zh, en]) {
    for (const group of expandableGroups) assert.ok(t('settings.navigation.preview.' + group.key))
    for (const page of settingsPages) {
      assert.ok(isSettingsCategory(page.id))
      const [match] = searchSettings(t(page.label), t)
      assert.equal(match.id, page.id)
      assert.ok(match.path)
    }
  }
})

test('search understands tasks, words from either locale, and deep links into general settings', () => {
  for (const [query, target] of Object.entries({
    绑定设备: 'connect', 'sign in': 'connect', 设置同步: 'connect', 'sync settings': 'connect', 订阅: undefined, 账号: 'connect',
    画图: 'providers', 换模型: 'providers', 生视频: 'providers', apikey: 'providers', 'API key': 'providers',
    账单: 'usage', 清理空间: 'storage', 'clear cache': 'storage', 检查更新: 'general-about', 关于和更新: 'general-about', 'check for updates': 'general-about', 报错: 'logs',
    数据库管理: 'database', 轻应用数据: 'database', 'app.sqlite': 'database', lightapp_bundles: 'database',
    调大字体: 'general-font', 'font size': 'general-font', 字太小: 'general-font', 切换语言: 'general-language',
    我想画图: 'providers', 图生视频: 'providers', 'ai model': 'providers', 如何切换到深色模式: 'general-appearance',
    子智能体: 'tasks', 并行上限: 'tasks', 'Subagents': 'tasks',
    屏幕录制: 'computer-use', 'computer use': 'computer-use', 操作电脑: 'computer-use', 关闭通知: 'tasks', 'Dark mode': 'general-appearance',
    虚拟鼠标: 'computer-use', 指针: 'computer-use', 点击高亮: 'computer-use', 'AI pointer': 'computer-use',
    脱敏: 'general-privacy', 隐私保护: 'general-privacy', redaction: 'general-privacy', Privacy: 'general-privacy',
    导出配置: 'general-transfer', '  ＭＣＰ  ': 'mcp', 'new message unknown': undefined,
    命令行: 'general-cli', '安装 CLI': 'general-cli', CLI: 'general-cli', 终端: 'general-cli',
    'install worldbase': 'general-cli', 'command line': 'general-cli', PATH: 'general-cli',
  })) {
    for (const t of [zh, en]) assert.equal(searchSettings(query, t)[0]?.key, target, query)
  }
  assert.deepEqual(searchSettings('IM', zh).map(item => item.id), ['im-bindings'])
  assert.equal(searchSettings('屏幕录制', zh)[0].path, '工具与扩展')
  assert.equal(searchSettings('记忆', zh)[0].id, 'memory')
  assert.deepEqual(searchSettings(' ', zh), [])
  assert.ok(!generalSections.some(item => item.id === 'execution'))
  assert.deepEqual(settingsDestination('computer-use'), { id: 'computer-use' })
  assert.deepEqual(settingsDestination('general-execution'), { id: 'tasks' })
  assert.deepEqual(settingsDestination('general-cli'), { id: 'general', section: 'cli' })
})

test('plugins live under intelligence, own plugin searches, and applications no longer claim them', () => {
  const intelligence = settingsGroups.find(group => group.key === 'intelligence')
  const plugins = intelligence.pages.find(page => page.id === 'plugins')
  assert.ok(plugins)
  assert.equal(plugins.label, 'settings.nav.plugins')
  assert.equal(plugins.icon, 'package')
  assert.ok(isSettingsCategory('plugins'))
  const applications = intelligence.pages.find(page => page.id === 'applications')
  assert.ok(applications)
  assert.doesNotMatch(applications.terms, /插件|plugins?/i)
  assert.deepEqual(searchSettings('插件', zh).map(item => item.id), ['plugins'])
  assert.deepEqual(searchSettings('Plugins', en).map(item => item.id), ['plugins'])
  for (const [query, translate] of [
    ['插件', zh], ['供应商插件', zh], ['自定义协议', zh], ['lua', zh], ['lua', en],
    ['Plugins', en], ['plugin', en], ['provider protocol', en], ['应用能力', zh],
  ]) {
    const expected = query === '应用能力' ? 'applications' : 'plugins'
    assert.equal(searchSettings(query, translate)[0]?.id, expected, query)
  }
  assert.match(searchSettings('插件', zh)[0].label, /插件/)
})

test('About has one home in General, including release notes search and legacy deep links', () => {
  assert.equal(isSettingsCategory('about'), false)
  assert.equal(generalSections.filter(section => section.id === 'about').length, 1)
  for (const key of ['about', 'general-about']) {
    assert.deepEqual(settingsDestination(key), { id: 'general', section: 'about' })
  }
  assert.equal(settingsDestination('connect-models'), undefined)
  assert.deepEqual(settingsDestination('providers'), { id: 'providers' })
  assert.equal(settingsDestination('unknown'), undefined)
  for (const t of [zh, en]) {
    for (const query of ['版本', '关于与更新', 'release notes', 'GitHub', 'About & Updates']) {
      const [target] = searchSettings(query, t)
      assert.equal(target.section, 'about', query)
      assert.equal(target.path, t('settings.nav.general'))
      assert.equal(target.label, t('settings.general.about.navLabel'))
    }
  }
})

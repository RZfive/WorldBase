import type { ToolFactKey } from '../../shared/tool-run-details'

const facts = {
  target: '{count}', path: '{count}', project: '项目 {count}', scope: '范围 {count}', filter: '筛选 {count}',
  pattern: '匹配 {count}', range: '区间 {count}', mode: '模式 {count}', action: '{count}', format: '格式 {count}',
  model: '模型 {count}', limit: '上限 {count}', items: '{count} 项', fields: '{count} 个字段', characters: '{count} 个字符',
  server: '服务 {count}', agent: 'Agent {count}', task: '任务 {count}', query: '{count}', operation: '操作 {count}',
  sheet: '工作表 {count}', lines: '{count} 行', files: '{count} 个文件', matches: '{count} 个匹配',
  rows: '{count} 行', columns: '{count} 列', sheets: '{count} 张工作表', slides: '{count} 张幻灯片', pages: '{count} 页',
  changes: '{count} 处变更', tools: '{count} 个工具', messages: '{count} 条消息', errors: '{count} 个错误',
  warnings: '{count} 个警告', truncated: '内容已截断', httpStatus: 'HTTP {count}', bytes: '{count} 字节',
  totalLines: '文件共 {count} 行', port: '端口 {count}', nextRunAt: '下次运行 {count}',
  state: '{count}', host: '{count}'
} satisfies Record<ToolFactKey, string>

export default {
  facts,
  mediaId: '媒体 ID {id}', fetchedAt: '抓取于 {time}',
  operation: {
    click: '点击', hover: '悬停', focus: '聚焦', input: '输入', fill: '填写', select: '选择',
    batch_input: '批量填写', extract: '提取', evaluate: '执行脚本', press_key: '按键',
    scroll: '滚动', wait: '等待', navigate: '访问', interactive: '可交互元素', article: '文章正文',
    diagnostics: '运行诊断', text: '页面文本', list: '查看列表', activate: '切换到', close: '关闭'
  },
  state: {
    verified: '已回读核对', unverified: '写入结果待复核',
    queued: '已排队', running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消',
    pending: '等待中', ready: '已就绪', stopped: '已停止', applied: '已应用', posted: '已发布',
    stored: '已保存', deleted: '已删除', unchanged: '无变化'
  },
  coding: '编程', chat: '对话', document: '文档', root: '根目录',
  userMemory: '个人记忆', projectMemory: '项目记忆', agentMemory: 'Agent 记忆',
  target: '操作对象', input: '参数', output: '结果', history: '执行过程', callId: '调用 ID',
  noDetails: '这次调用没有记录参数或返回内容。',
  showContent: '查看抓取内容', nextLine: '可从第 {count} 行继续',
  attempts: '共 {count} 次相同的失败，以下为首次记录。'
}

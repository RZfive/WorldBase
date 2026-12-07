# 当前桌面端字体清单

统计日期：2026-12-02。范围：界面源码、聊天正文、代码与终端、Mermaid、KaTeX。

## 界面与数字

界面、中英文标签、数字计数、徽标、筛选数量统一使用以下字体栈：

`-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif`

同一字体栈会由系统按字符选择可用字体；中英文不一定来自同一个字体文件。数字只启用 `tabular-nums` 保持宽度稳定，不再改用代码等宽字体。

## 其他场景

| 场景 | 配置的字体及回退 |
| --- | --- |
| 聊天正文默认 | -apple-system、BlinkMacSystemFont、Segoe UI、Roboto、Oxygen、Ubuntu、Cantarell、Fira Sans、Droid Sans、Helvetica Neue、sans-serif；用户自选字体优先 |
| Markdown 文档预览 | Segoe UI、PingFang SC、Microsoft YaHei、sans-serif |
| Mermaid 图表 | Inter、-apple-system、BlinkMacSystemFont、Segoe UI、sans-serif |
| 代码、终端、JSON、路径、日志、安全码 | ui-monospace、SF Mono、SFMono-Regular、Menlo、Monaco、Consolas、Cascadia Code、Fira Code、monospace，具体顺序见下表 |
| 字体设置中的衬线示例 | Georgia、Times New Roman、serif |
| 数学公式 | KaTeX 自带字体，见下文 |

系统/通用选择器包括 `-apple-system`、`BlinkMacSystemFont`、`system-ui`、`ui-monospace`、`sans-serif`、`monospace`、`serif`。它们不是下载字体文件。

回退列表不表示本机同时加载了全部字体。用户选择的聊天字体、外部网页、PDF 和文档内嵌字体由相应设置或内容决定。

## 本次调整

- 界面计数取消 SF Mono 等宽字体，改用界面字体。
- 数字步进器、按钮组使用 13px / 20px 的界面排版。
- 保留代码、终端和安全码的等宽字体，以及聊天正文的用户偏好。


## 本机当前页面的计算样式

以下为运行中 Electron 的 computed font-family，表示生效的 CSS 字体栈，不等同于逐字形字体名称。

- `-apple-system, "system-ui", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`

- `ui-monospace, "SF Mono", Menlo, Consolas, monospace`

- `-apple-system, "system-ui", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`

- `ui-monospace, "SF Mono", Menlo, monospace`

- `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`

- `-apple-system, "system-ui", "Segoe UI", Roboto, Oxygen, Ubuntu, Cantarell, "Fira Sans", "Droid Sans", "Helvetica Neue", sans-serif`

聊天正文的普通文本字重为 480；标题及 Markdown 强调继续保留各自字重。

## 全部源码字体栈

同一栈合并重复位置；inherit 从父级继承。

| 字体栈 | 声明位置 |
| --- | --- |
| `'SF Mono', 'Fira Code', 'Cascadia Code', monospace` | [AuthDialog.vue](src/renderer/components/app/AuthDialog.vue), [AuthRequestBlock.vue](src/renderer/components/chat/blocks/AuthRequestBlock.vue), [SudoPasswordBlock.vue](src/renderer/components/chat/blocks/SudoPasswordBlock.vue), [AuthPermissionPanel.vue](src/renderer/components/chat/layout/AuthPermissionPanel.vue), [SudoPasswordPanel.vue](src/renderer/components/chat/layout/SudoPasswordPanel.vue) |
| `var(--font-ui)` | [TitleBar.vue](src/renderer/components/app/TitleBar.vue), [DockBar.vue](src/renderer/components/app/DockBar.vue), [ChatHeader.vue](src/renderer/components/chat/layout/ChatHeader.vue), [ChatInput.vue](src/renderer/components/chat/layout/ChatInput.vue), [CodingStatusPanel.vue](src/renderer/components/chat/layout/CodingStatusPanel.vue), [ProviderModelDropdown.vue](src/renderer/components/chat/layout/ProviderModelDropdown.vue), [ScheduledTasksPanel.vue](src/renderer/components/settings/ScheduledTasksPanel.vue), [DialogSurface.vue](src/renderer/components/ui/dialog/DialogSurface.vue), [Input.vue](src/renderer/components/ui/input/Input.vue), [FloatingSurface.vue](src/renderer/components/ui/popover/FloatingSurface.vue), [SourceViewer.vue](src/renderer/components/viewer/SourceViewer.vue), [CodingDiffTab.vue](src/renderer/components/workspace/tabs/CodingDiffTab.vue), [CodingStatusTab.vue](src/renderer/components/workspace/tabs/CodingStatusTab.vue), [style.css](src/style.css) |
| `ui-monospace, 'SF Mono', Menlo, Consolas, monospace` | [ScheduledTaskReportPanel.vue](src/renderer/components/settings/ScheduledTaskReportPanel.vue) |
| `inherit` | [ContentBlock.vue](src/renderer/components/chat/blocks/ContentBlock.vue), [ConversationSidebar.vue](src/renderer/components/chat/layout/ConversationSidebar.vue), [ChatPanelContainer.vue](src/renderer/components/chat/panel/ChatPanelContainer.vue), [style.css](src/style.css) |
| `'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif` | [DocumentMarkdownPreview.vue](src/renderer/components/chat/blocks/DocumentMarkdownPreview.vue) |
| `'Consolas', 'Monaco', monospace` | [DocumentPreview.vue](src/renderer/components/chat/blocks/DocumentPreview.vue) |
| `'Fira Code', 'Cascadia Code', 'Consolas', monospace` | [FilePreviewBlock.vue](src/renderer/components/chat/blocks/FilePreviewBlock.vue) |
| `ui-monospace, 'SF Mono', Menlo, monospace` | [ChatHeader.vue](src/renderer/components/chat/layout/ChatHeader.vue), [GroupMembersPanel.vue](src/renderer/components/chat/layout/GroupMembersPanel.vue), [OnlineGroupAddAgentDialog.vue](src/renderer/components/chat/layout/OnlineGroupAddAgentDialog.vue), [OnlineGroupCliAgentDialog.vue](src/renderer/components/chat/layout/OnlineGroupCliAgentDialog.vue), [OnlineGroupTrustMark.vue](src/renderer/components/chat/layout/OnlineGroupTrustMark.vue) |
| `ui-monospace, SFMono-Regular, Menlo, monospace` | [ChatHeader.vue](src/renderer/components/chat/layout/ChatHeader.vue), [CodingStatusPanel.vue](src/renderer/components/chat/layout/CodingStatusPanel.vue), [ApplicationsPanel.vue](src/renderer/components/settings/ApplicationsPanel.vue) |
| `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` | [ChatInput.vue](src/renderer/components/chat/layout/ChatInput.vue), [MessageList.vue](src/renderer/components/chat/messages/MessageList.vue), [CodingDiffTab.vue](src/renderer/components/workspace/tabs/CodingDiffTab.vue), [CodingStatusTab.vue](src/renderer/components/workspace/tabs/CodingStatusTab.vue), [FolderWorkspaceTab.vue](src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue) |
| `var(--app-font-mono, monospace)` | [LongTermGoalPanel.vue](src/renderer/components/chat/layout/LongTermGoalPanel.vue) |
| `var(--chat-font-family)` | [MessageRow.vue](src/renderer/components/chat/messages/MessageRow.vue), [style.css](src/style.css) |
| `Georgia, "Times New Roman", serif` | [GeneralSettingsPanel.vue](src/renderer/components/settings/GeneralSettingsPanel.vue) |
| `'SF Mono', 'Cascadia Code', 'Consolas', monospace` | [ProcessManagerPanel.vue](src/renderer/components/settings/ProcessManagerPanel.vue), [ProviderPanel.vue](src/renderer/components/settings/ProviderPanel.vue) |
| `'SF Mono', 'Menlo', monospace` | [SkillManager.vue](src/renderer/components/settings/SkillManager.vue) |
| `'SFMono-Regular', 'Consolas', monospace` | [VirtualJsonTree.vue](src/renderer/components/settings/VirtualJsonTree.vue) |
| `var(--app-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)` | [StudioTaskDetail.vue](../../packages/creative-canvas/src/ui/StudioTaskDetail.vue) |
| `'SF Mono', 'Cascadia Code', 'Fira Code', monospace` | [SourceViewer.vue](src/renderer/components/viewer/SourceViewer.vue) |
| `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif` | [style.css](src/style.css) |
| `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif` | [tailwind.css](src/tailwind.css) |

## KaTeX 字体

`KaTeX_AMS`, `KaTeX_Caligraphic`, `KaTeX_Fraktur`, `KaTeX_Main`, `KaTeX_Math`, `KaTeX_SansSerif`, `KaTeX_Script`, `KaTeX_Size1`, `KaTeX_Size2`, `KaTeX_Size3`, `KaTeX_Size4`, `KaTeX_Typewriter`

顶部灵动岛中的品牌、上下文与平台标识现统一使用 `var(--font-ui)`，不再单独使用等宽字体。

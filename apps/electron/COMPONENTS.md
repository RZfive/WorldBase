# 桌面端 Vue 组件清单

统计日期：2026-12-02。范围：`apps/electron/src/**/*.vue`。每个 `.vue` 文件计一个组件；不计 barrel exports、工具函数、composables、测试 fixture 和 Flutter 移动端。

## 总览

**当前共 189 个组件文件：115 个原有业务组件、73 个共享 UI 组件、1 个开发工作台。** 初次接入时的 124 个文件为原有业务 115 + 基础 UI 9；本次增加了共享交互组件与工作台。

| 模块 | 组件文件数 | 位置 |
| --- | ---: | --- |
| 应用入口 | 1 | [src/App.vue](src/App.vue) |
| 应用外壳 | 6 | [src/renderer/components/app](src/renderer/components/app) |
| 聊天 | 63 | [src/renderer/components/chat](src/renderer/components/chat) |
| 设置与管理 | 24 | [src/renderer/components/settings](src/renderer/components/settings) |
| 应用启动台 | 6 | [src/renderer/components/launchpad](src/renderer/components/launchpad) |
| 工作区 | 8 | [src/renderer/components/workspace](src/renderer/components/workspace) |
| 图像工作室 | 6 | [创作画布插件](../../packages/creative-canvas/src/ui) |
| 源码查看 | 1 | [src/renderer/components/viewer](src/renderer/components/viewer) |
| 共享 UI 基础组件 | 73 | [src/renderer/components/ui](src/renderer/components/ui) |
| 开发组件工作台 | 1 | [src/renderer/components/ui/catalog](src/renderer/components/ui/catalog) |
| **合计** | **189** | |

## 重构覆盖

| 项目 | 覆盖 |
| --- | ---: |
| 原有业务组件 | 115 |
| 业务组件中使用 Tailwind 的独立样式 | 113 / 113 |
| 业务 Button / NumberStepper / Switch | 567 / 1 / 5 处 |
| 共享 Input / Checkbox / Radio | 112 / 30 / 6 处 |
| 共享 Textarea 组合 | 19 处 |
| 共享 NativeSelect 组合 | 34 处 |
| 共用 DialogFrame / DialogSurface | 15 处 |
| 共用 FloatingSurface | 15 处 |

- 原有控件总计 **775 处**，均通过共享组件输出；保留 DOM ref 的 5 处按钮使用 `as-child`。
- ChatPanel 是属性与事件转发层，SidebarIcon 是现有 SVG 图标封装；两者没有独立样式和表单控件，保留原职责。
- 业务页面已启用扁平外观；保留业务行为、原生输入引用与专用内容渲染。
- 原有 native `<dialog>`、抽屉及其状态逻辑仍由对应业务组件管理；共享弹窗层不取代这些不同的生命周期。
- 复核命令：`pnpm check:ui`。浏览器交互回归：`pnpm test:ui`。

## 共享 UI 类别

基础层共 22 类：Button、ButtonGroup、NumberStepper、Input、Textarea、Select、NativeSelect、FormField、Radio、Checkbox、Switch、Card、Badge、Separator、Skeleton、ScrollArea、Dialog、AlertDialog、Popover、Tooltip、Tabs、Collapsible。新增界面直接组合这些组件；业务界面使用新外观，as-child 保留原生输入、事件和引用；覆盖扫描禁止业务按钮使用 custom。

组件工作台：[http://127.0.0.1:5173/preview-ui.html](http://127.0.0.1:5173/preview-ui.html)。用法与验证见 [UI.md](UI.md)。

## 完整清单

行数包含 script、template、style、注释和空行，表示文件体量，不直接表示逻辑复杂度。共享层列出所有子组件，避免将 Card、Dialog 等一个组件族误计为一个文件。

### 应用入口（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [App](src/App.vue) | 应用根容器，协调主视图、项目窗口和工作区 | 3,117 |

### 应用外壳（6）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [AuthDialog](src/renderer/components/app/AuthDialog.vue) | 工具执行授权弹窗与请求队列 | 233 |
| [BrowserWebView](src/renderer/components/app/BrowserWebView.vue) | 内嵌浏览器，包含导航、页面读取和自动化接口 | 4,166 |
| [DockBar](src/renderer/components/app/DockBar.vue) | 主导航 Dock、运行中应用与固定入口 | 541 |
| [FloatingTaskBubble](src/renderer/components/app/FloatingTaskBubble.vue) | 后台任务悬浮入口与状态 | 187 |
| [ProjectWindowShell](src/renderer/components/app/ProjectWindowShell.vue) | 独立项目窗口外壳 | 254 |
| [TitleBar](src/renderer/components/app/TitleBar.vue) | 窗口标题栏与窗口操作 | 330 |

### 聊天入口（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ChatPanel](src/renderer/components/chat/ChatPanel.vue) | 聊天入口包装，加载聊天容器 | 29 |

### 聊天编排（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ChatPanelContainer](src/renderer/components/chat/panel/ChatPanelContainer.vue) | 聊天状态、消息流、权限和工作区编排 | 3,135 |

### 聊天布局与交互（29）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [AskUserPanel](src/renderer/components/chat/layout/AskUserPanel.vue) | AI 向用户提问和收集回答 | 541 |
| [AuthPermissionPanel](src/renderer/components/chat/layout/AuthPermissionPanel.vue) | 当前待处理的操作授权面板 | 298 |
| [ChatHeader](src/renderer/components/chat/layout/ChatHeader.vue) | 会话顶部标题、状态与操作 | 1,341 |
| [ChatInput](src/renderer/components/chat/layout/ChatInput.vue) | 聊天输入、附件、模型与执行选项 | 1,967 |
| [CodingStatusPanel](src/renderer/components/chat/layout/CodingStatusPanel.vue) | 编程任务状态面板 | 653 |
| [ConversationOrganizeDialog](src/renderer/components/chat/layout/ConversationOrganizeDialog.vue) | 会话整理弹窗 | 373 |
| [ConversationSidebar](src/renderer/components/chat/layout/ConversationSidebar.vue) | 会话侧栏与列表组织 | 1,446 |
| [ConversationSidebarFolder](src/renderer/components/chat/layout/ConversationSidebarFolder.vue) | 会话文件夹，含展开、重命名和拖放 | 537 |
| [ConversationSidebarItemCard](src/renderer/components/chat/layout/ConversationSidebarItemCard.vue) | 单个会话条目卡片 | 521 |
| [GoalConversationDialog](src/renderer/components/chat/layout/GoalConversationDialog.vue) | 长期目标关联会话弹窗 | 324 |
| [GoalCreationConfirmCard](src/renderer/components/chat/layout/GoalCreationConfirmCard.vue) | 长期目标创建提案确认卡片 | 118 |
| [GroupMembersPanel](src/renderer/components/chat/layout/GroupMembersPanel.vue) | 群组成员与 Agent 展示、管理 | 776 |
| [LocalGroupSettingsDialog](src/renderer/components/chat/layout/LocalGroupSettingsDialog.vue) | 本地群组设置 | 738 |
| [LongTermGoalPanel](src/renderer/components/chat/layout/LongTermGoalPanel.vue) | 长期目标列表、详情与操作 | 1,983 |
| [OnlineGroupAddAgentDialog](src/renderer/components/chat/layout/OnlineGroupAddAgentDialog.vue) | 向在线群组添加 Agent | 703 |
| [OnlineGroupCliAgentDialog](src/renderer/components/chat/layout/OnlineGroupCliAgentDialog.vue) | 在线群组 CLI Agent 配置 | 379 |
| [OnlineGroupProfileDialog](src/renderer/components/chat/layout/OnlineGroupProfileDialog.vue) | 在线群组资料编辑 | 391 |
| [OnlineGroupSettingsDialog](src/renderer/components/chat/layout/OnlineGroupSettingsDialog.vue) | 在线群组设置 | 473 |
| [OnlineGroupTrustMark](src/renderer/components/chat/layout/OnlineGroupTrustMark.vue) | 在线群组信任状态标记 | 214 |
| [OnlineGroupsDialog](src/renderer/components/chat/layout/OnlineGroupsDialog.vue) | 在线群组发现、加入和管理 | 1,513 |
| [OnlineIdentityCard](src/renderer/components/chat/layout/OnlineIdentityCard.vue) | 身份名片、头像、角色与在线状态 | 320 |
| [OnlineIdentityFields](src/renderer/components/chat/layout/OnlineIdentityFields.vue) | 身份资料编辑字段 | 212 |
| [PinnedTodoPanel](src/renderer/components/chat/layout/PinnedTodoPanel.vue) | 固定待办面板 | 426 |
| [ProviderDropdown](src/renderer/components/chat/layout/ProviderDropdown.vue) | 供应商选择下拉 | 250 |
| [ProviderModelDropdown](src/renderer/components/chat/layout/ProviderModelDropdown.vue) | 供应商及模型选择下拉 | 822 |
| [QuickAskPopover](src/renderer/components/chat/layout/QuickAskPopover.vue) | 选中文本后的快捷追问浮层 | 363 |
| [RoomLocalAgentDialog](src/renderer/components/chat/layout/RoomLocalAgentDialog.vue) | 邀请本地 Agent 加入群组 | 314 |
| [SidebarIcon](src/renderer/components/chat/layout/SidebarIcon.vue) | 侧栏图标封装 | 63 |
| [SudoPasswordPanel](src/renderer/components/chat/layout/SudoPasswordPanel.vue) | 当前待处理的 sudo 密码面板 | 335 |

### 消息列表与编辑（5）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [EmptyStateSuggestions](src/renderer/components/chat/messages/EmptyStateSuggestions.vue) | 聊天空状态、推荐任务与功能引导 | 1,001 |
| [MessageEditBox](src/renderer/components/chat/messages/MessageEditBox.vue) | 消息编辑输入框 | 128 |
| [MessageList](src/renderer/components/chat/messages/MessageList.vue) | 聊天消息列表与滚动管理 | 953 |
| [MessageRow](src/renderer/components/chat/messages/MessageRow.vue) | 单条消息及关联操作 | 483 |
| [QuestionOutline](src/renderer/components/chat/messages/QuestionOutline.vue) | 问题/消息大纲导航 | 514 |

### 消息内容块（24）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [AttachmentBlock](src/renderer/components/chat/blocks/AttachmentBlock.vue) | 消息附件展示 | 74 |
| [AuthRequestBlock](src/renderer/components/chat/blocks/AuthRequestBlock.vue) | 消息中的执行授权请求与处理状态 | 216 |
| [ContentBlock](src/renderer/components/chat/blocks/ContentBlock.vue) | 消息正文与富文本内容渲染 | 1,292 |
| [DocumentHtmlPreview](src/renderer/components/chat/blocks/DocumentHtmlPreview.vue) | HTML 文档预览 | 180 |
| [DocumentMarkdownPreview](src/renderer/components/chat/blocks/DocumentMarkdownPreview.vue) | Markdown 文档预览 | 159 |
| [DocumentPdfPreview](src/renderer/components/chat/blocks/DocumentPdfPreview.vue) | PDF 文档预览与选区 | 293 |
| [DocumentPreview](src/renderer/components/chat/blocks/DocumentPreview.vue) | 结构化文档节点预览 | 321 |
| [DocumentRenderHost](src/renderer/components/chat/blocks/DocumentRenderHost.vue) | 按实际渲染产物分发文档预览器 | 244 |
| [ErrorBlock](src/renderer/components/chat/blocks/ErrorBlock.vue) | 消息错误状态展示 | 44 |
| [ExecutionDisclosure](src/renderer/components/chat/blocks/ExecutionDisclosure.vue) | 可折叠的执行摘要与详情容器 | 198 |
| [FilePreviewBlock](src/renderer/components/chat/blocks/FilePreviewBlock.vue) | 工具相关文件预览入口 | 126 |
| [GroupDirectReplyBlock](src/renderer/components/chat/blocks/GroupDirectReplyBlock.vue) | 群组直接回复展示 | 61 |
| [GroupPeerMessageBlock](src/renderer/components/chat/blocks/GroupPeerMessageBlock.vue) | 群组成员间消息展示 | 119 |
| [GroupProgressBlock](src/renderer/components/chat/blocks/GroupProgressBlock.vue) | 群组执行进度展示 | 330 |
| [GroupUserInjectionBlock](src/renderer/components/chat/blocks/GroupUserInjectionBlock.vue) | 群组执行中的用户补充消息 | 61 |
| [OnlineGroupAttachmentBlock](src/renderer/components/chat/blocks/OnlineGroupAttachmentBlock.vue) | 在线群组附件展示 | 101 |
| [OnlineGroupDelegationBlock](src/renderer/components/chat/blocks/OnlineGroupDelegationBlock.vue) | 在线群组任务委派展示 | 159 |
| [SudoPasswordBlock](src/renderer/components/chat/blocks/SudoPasswordBlock.vue) | 消息中的 sudo 密码请求与状态 | 250 |
| [ThinkingBlock](src/renderer/components/chat/blocks/ThinkingBlock.vue) | 思考过程展示与折叠 | 570 |
| [ToolGroupBlock](src/renderer/components/chat/blocks/ToolGroupBlock.vue) | 工具调用分组展示 | 347 |
| [ToolRunBlock](src/renderer/components/chat/blocks/ToolRunBlock.vue) | 单次工具调用展示 | 263 |
| [WebFetchBlock](src/renderer/components/chat/blocks/WebFetchBlock.vue) | 网页抓取结果展示 | 122 |
| [WebSearchBlock](src/renderer/components/chat/blocks/WebSearchBlock.vue) | 网页搜索结果展示 | 142 |
| [WorkActivityTicker](src/renderer/components/chat/blocks/WorkActivityTicker.vue) | 工作活动摘要，溢出时滚动展示 | 273 |

### 媒体与图表（3）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ImageLightbox](src/renderer/components/chat/media/ImageLightbox.vue) | 图片灯箱与查看操作 | 483 |
| [MermaidDiagram](src/renderer/components/chat/media/MermaidDiagram.vue) | Mermaid 图表渲染 | 280 |
| [MermaidPreviewDialog](src/renderer/components/chat/media/MermaidPreviewDialog.vue) | Mermaid 图表放大预览 | 277 |

### 设置与管理（24）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [AISettings](src/renderer/components/settings/AISettings.vue) | 设置入口，组织分类导航与面板 | 203 |
| [AboutUpdatesPanel](src/renderer/components/settings/AboutUpdatesPanel.vue) | 应用信息、版本和更新 | 602 |
| [AgentWorkspacePanel](src/renderer/components/settings/AgentWorkspacePanel.vue) | Agent、群组与绑定关系管理 | 1,402 |
| [AppearancePanel](src/renderer/components/settings/AppearancePanel.vue) | 深色、浅色和跟随系统主题设置 | 238 |
| [ApplicationsPanel](src/renderer/components/settings/ApplicationsPanel.vue) | 应用能力、授权与调用审计管理 | 981 |
| [ConfigTransferPanel](src/renderer/components/settings/ConfigTransferPanel.vue) | 应用配置导入导出 | 179 |
| [CostSettingsPanel](src/renderer/components/settings/CostSettingsPanel.vue) | 模型价格与预算配置 | 369 |
| [DailySuggestionsPanel](src/renderer/components/settings/DailySuggestionsPanel.vue) | 每日推荐设置与结果管理 | 1,590 |
| [DatabaseViewer](src/renderer/components/settings/DatabaseViewer.vue) | 本地数据库查看 | 411 |
| [EffortLevelSelect](src/renderer/components/settings/EffortLevelSelect.vue) | 推理强度自定义多选下拉 | 454 |
| [ExecutionPanel](src/renderer/components/settings/ExecutionPanel.vue) | AI 执行偏好与完成通知设置 | 178 |
| [GeneralSettingsPanel](src/renderer/components/settings/GeneralSettingsPanel.vue) | 通用设置主面板 | 2,031 |
| [LogCenterPanel](src/renderer/components/settings/LogCenterPanel.vue) | 日志中心 | 441 |
| [MCPSettingsPanel](src/renderer/components/settings/MCPSettingsPanel.vue) | MCP 服务配置与连接管理 | 1,495 |
| [MemorySettingsPanel](src/renderer/components/settings/MemorySettingsPanel.vue) | 记忆条目、压缩与嵌入配置 | 2,581 |
| [MultiSelectDropdown](src/renderer/components/settings/MultiSelectDropdown.vue) | 自定义多选下拉控件 | 506 |
| [ProcessManagerPanel](src/renderer/components/settings/ProcessManagerPanel.vue) | 进程查看与管理 | 699 |
| [ProviderPanel](src/renderer/components/settings/ProviderPanel.vue) | 模型供应商、模型和协议配置 | 2,991 |
| [ScheduledTaskReportPanel](src/renderer/components/settings/ScheduledTaskReportPanel.vue) | 自动化任务执行报告 | 675 |
| [ScheduledTasksPanel](src/renderer/components/settings/ScheduledTasksPanel.vue) | 自动化任务、计划与运行管理 | 5,017 |
| [SkillManager](src/renderer/components/settings/SkillManager.vue) | 技能管理 | 367 |
| [SystemStatusPanel](src/renderer/components/settings/SystemStatusPanel.vue) | 系统状态展示 | 363 |
| [UsagePanel](src/renderer/components/settings/UsagePanel.vue) | 模型调用、Token 和用量统计 | 839 |
| [VirtualJsonTree](src/renderer/components/settings/VirtualJsonTree.vue) | 虚拟化 JSON 树展示 | 502 |

### 应用启动台（6）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ConfirmDialog](src/renderer/components/launchpad/ConfirmDialog.vue) | 启动台确认弹窗 | 76 |
| [ContextMenu](src/renderer/components/launchpad/ContextMenu.vue) | 启动台右键菜单 | 192 |
| [FolderBubble](src/renderer/components/launchpad/FolderBubble.vue) | 启动台文件夹展开与内容展示 | 133 |
| [Launchpad](src/renderer/components/launchpad/Launchpad.vue) | 应用启动台主界面 | 1,734 |
| [LaunchpadGrid](src/renderer/components/launchpad/LaunchpadGrid.vue) | 应用图标网格 | 136 |
| [ProjectAppearanceDialog](src/renderer/components/launchpad/ProjectAppearanceDialog.vue) | 项目名称、图标等外观配置 | 341 |

### 工作区容器（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [WorkspacePanel](src/renderer/components/workspace/WorkspacePanel.vue) | 工作区容器、标签栏、尺寸与操作管理 | 882 |

### 工作区标签页（7）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [BrowserWorkspaceTab](src/renderer/components/workspace/tabs/BrowserWorkspaceTab.vue) | 工作区浏览器标签页 | 138 |
| [CodingDiffTab](src/renderer/components/workspace/tabs/CodingDiffTab.vue) | 代码变更差异标签页 | 907 |
| [CodingStatusTab](src/renderer/components/workspace/tabs/CodingStatusTab.vue) | 编程任务状态与执行详情标签页 | 1,172 |
| [DocumentFileTab](src/renderer/components/workspace/tabs/DocumentFileTab.vue) | 文档查看、编辑与关联操作标签页 | 1,361 |
| [FolderWorkspaceTab](src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue) | 文件夹浏览、文件选择与文件操作标签页 | 1,835 |
| [ProjectAppWorkspaceTab](src/renderer/components/workspace/tabs/ProjectAppWorkspaceTab.vue) | 项目应用运行与预览标签页 | 309 |
| [TerminalWorkspaceTab](src/renderer/components/workspace/tabs/TerminalWorkspaceTab.vue) | 终端标签页与终端交互 | 267 |

### 图像工作室（6）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ImageLibraryPanel](../../packages/creative-canvas/src/ui/ImageLibraryPanel.vue) | 图片素材库管理 | 1,617 |
| [ImagePreview](../../packages/creative-canvas/src/ui/ImagePreview.vue) | 图片预览 | 370 |
| [ImageStudio](../../packages/creative-canvas/src/ui/ImageStudio.vue) | 图像工作室主界面 | 1,322 |
| [PromptOptimizeDialog](../../packages/creative-canvas/src/ui/PromptOptimizeDialog.vue) | 图像提示词优化弹窗 | 291 |
| [StudioTaskDetail](../../packages/creative-canvas/src/ui/StudioTaskDetail.vue) | 图像任务详情 | 301 |
| [StudioTaskQueue](../../packages/creative-canvas/src/ui/StudioTaskQueue.vue) | 图像任务队列 | 229 |

### 源码查看（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [SourceViewer](src/renderer/components/viewer/SourceViewer.vue) | 项目源码查看 | 387 |

### 共享 UI / alert-dialog（9）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [AlertDialog](src/renderer/components/ui/alert-dialog/AlertDialog.vue) | shadcn-vue alert-dialog 组合部件：AlertDialog | 19 |
| [AlertDialogAction](src/renderer/components/ui/alert-dialog/AlertDialogAction.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogAction | 23 |
| [AlertDialogCancel](src/renderer/components/ui/alert-dialog/AlertDialogCancel.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogCancel | 25 |
| [AlertDialogContent](src/renderer/components/ui/alert-dialog/AlertDialogContent.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogContent | 46 |
| [AlertDialogDescription](src/renderer/components/ui/alert-dialog/AlertDialogDescription.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogDescription | 28 |
| [AlertDialogFooter](src/renderer/components/ui/alert-dialog/AlertDialogFooter.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogFooter | 19 |
| [AlertDialogHeader](src/renderer/components/ui/alert-dialog/AlertDialogHeader.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogHeader | 17 |
| [AlertDialogTitle](src/renderer/components/ui/alert-dialog/AlertDialogTitle.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogTitle | 23 |
| [AlertDialogTrigger](src/renderer/components/ui/alert-dialog/AlertDialogTrigger.vue) | shadcn-vue alert-dialog 组合部件：AlertDialogTrigger | 12 |

### 共享 UI / badge（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Badge](src/renderer/components/ui/badge/Badge.vue) | shadcn-vue badge 组合部件：Badge | 28 |

### 共享 UI / button（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Button](src/renderer/components/ui/button/Button.vue) | shadcn 按钮原语与变体 | 32 |

### 共享 UI / button-group（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ButtonGroup](src/renderer/components/ui/button-group/ButtonGroup.vue) | 统一连接/分段/纵向按钮组，提供 xs/sm/default 尺寸 | 31 |

### 共享 UI / card（7）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Card](src/renderer/components/ui/card/Card.vue) | shadcn 卡片容器 | 22 |
| [CardAction](src/renderer/components/ui/card/CardAction.vue) | 卡片操作区 | 22 |
| [CardContent](src/renderer/components/ui/card/CardContent.vue) | 卡片主体内容区 | 14 |
| [CardDescription](src/renderer/components/ui/card/CardDescription.vue) | 卡片描述 | 22 |
| [CardFooter](src/renderer/components/ui/card/CardFooter.vue) | 卡片底部区域 | 19 |
| [CardHeader](src/renderer/components/ui/card/CardHeader.vue) | 卡片头部区域 | 22 |
| [CardTitle](src/renderer/components/ui/card/CardTitle.vue) | 卡片标题 | 22 |

### 共享 UI / catalog（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ComponentCatalog](src/renderer/components/ui/catalog/ComponentCatalog.vue) | 开发用组件工作台：主题、基础控件、交互与业务组件搜索 | 391 |

### 共享 UI / checkbox（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Checkbox](src/renderer/components/ui/checkbox/Checkbox.vue) | shadcn-vue checkbox 组合部件：Checkbox | 82 |

### 共享 UI / collapsible（3）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Collapsible](src/renderer/components/ui/collapsible/Collapsible.vue) | shadcn-vue collapsible 组合部件：Collapsible | 19 |
| [CollapsibleContent](src/renderer/components/ui/collapsible/CollapsibleContent.vue) | shadcn-vue collapsible 组合部件：CollapsibleContent | 12 |
| [CollapsibleTrigger](src/renderer/components/ui/collapsible/CollapsibleTrigger.vue) | shadcn-vue collapsible 组合部件：CollapsibleTrigger | 12 |

### 共享 UI / dialog（12）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Dialog](src/renderer/components/ui/dialog/Dialog.vue) | shadcn-vue dialog 组合部件：Dialog | 15 |
| [DialogClose](src/renderer/components/ui/dialog/DialogClose.vue) | shadcn-vue dialog 组合部件：DialogClose | 12 |
| [DialogContent](src/renderer/components/ui/dialog/DialogContent.vue) | shadcn-vue dialog 组合部件：DialogContent | 62 |
| [DialogDescription](src/renderer/components/ui/dialog/DialogDescription.vue) | shadcn-vue dialog 组合部件：DialogDescription | 30 |
| [DialogFooter](src/renderer/components/ui/dialog/DialogFooter.vue) | shadcn-vue dialog 组合部件：DialogFooter | 30 |
| [DialogFrame](src/renderer/components/ui/dialog/DialogFrame.vue) | 客制化弹窗上下文、标题关联、Escape 策略与焦点归还 | 50 |
| [DialogHeader](src/renderer/components/ui/dialog/DialogHeader.vue) | shadcn-vue dialog 组合部件：DialogHeader | 17 |
| [DialogOverlay](src/renderer/components/ui/dialog/DialogOverlay.vue) | shadcn-vue dialog 组合部件：DialogOverlay | 28 |
| [DialogScrollContent](src/renderer/components/ui/dialog/DialogScrollContent.vue) | shadcn-vue dialog 组合部件：DialogScrollContent | 66 |
| [DialogSurface](src/renderer/components/ui/dialog/DialogSurface.vue) | 客制化 Reka 弹窗焦点层，组合到原有 DOM 表面 | 49 |
| [DialogTitle](src/renderer/components/ui/dialog/DialogTitle.vue) | shadcn-vue dialog 组合部件：DialogTitle | 30 |
| [DialogTrigger](src/renderer/components/ui/dialog/DialogTrigger.vue) | shadcn-vue dialog 组合部件：DialogTrigger | 12 |

### 共享 UI / field（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [FormField](src/renderer/components/ui/field/FormField.vue) | 统一标签关联和字段间距 | 20 |

### 共享 UI / input（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Input](src/renderer/components/ui/input/Input.vue) | shadcn 单行输入框，支持 v-model | 84 |

### 共享 UI / native-select（4）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [NativeSelect](src/renderer/components/ui/native-select/NativeSelect.vue) | shadcn-vue native-select 组合部件：NativeSelect | 55 |
| [NativeSelectOptGroup](src/renderer/components/ui/native-select/NativeSelectOptGroup.vue) | shadcn-vue native-select 组合部件：NativeSelectOptGroup | 15 |
| [NativeSelectOption](src/renderer/components/ui/native-select/NativeSelectOption.vue) | shadcn-vue native-select 组合部件：NativeSelectOption | 15 |
| [SelectControl](src/renderer/components/ui/native-select/SelectControl.vue) | 原生 select 数据桥接与 shadcn 可见菜单 | 160 |

### 共享 UI / number-stepper（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [NumberStepper](src/renderer/components/ui/number-stepper/NumberStepper.vue) | 带边界与禁用状态的数字步进组合 | 29 |

### 共享 UI / popover（5）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [FloatingSurface](src/renderer/components/ui/popover/FloatingSurface.vue) | 客制化浮层焦点栈，支持弹窗内传送到 body 的搜索与选择面板 | 35 |
| [Popover](src/renderer/components/ui/popover/Popover.vue) | shadcn-vue popover 组合部件：Popover | 15 |
| [PopoverAnchor](src/renderer/components/ui/popover/PopoverAnchor.vue) | shadcn-vue popover 组合部件：PopoverAnchor | 12 |
| [PopoverContent](src/renderer/components/ui/popover/PopoverContent.vue) | shadcn-vue popover 组合部件：PopoverContent | 43 |
| [PopoverTrigger](src/renderer/components/ui/popover/PopoverTrigger.vue) | shadcn-vue popover 组合部件：PopoverTrigger | 12 |

### 共享 UI / radio（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Radio](src/renderer/components/ui/radio/Radio.vue) | 保留原生契约的统一外观单选框 | 36 |

### 共享 UI / scroll-area（2）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [ScrollArea](src/renderer/components/ui/scroll-area/ScrollArea.vue) | shadcn-vue scroll-area 组合部件：ScrollArea | 31 |
| [ScrollBar](src/renderer/components/ui/scroll-area/ScrollBar.vue) | shadcn-vue scroll-area 组合部件：ScrollBar | 38 |

### 共享 UI / select（11）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Select](src/renderer/components/ui/select/Select.vue) | shadcn-vue select 组合部件：Select | 15 |
| [SelectContent](src/renderer/components/ui/select/SelectContent.vue) | shadcn-vue select 组合部件：SelectContent | 62 |
| [SelectGroup](src/renderer/components/ui/select/SelectGroup.vue) | shadcn-vue select 组合部件：SelectGroup | 12 |
| [SelectItem](src/renderer/components/ui/select/SelectItem.vue) | shadcn-vue select 组合部件：SelectItem | 46 |
| [SelectItemText](src/renderer/components/ui/select/SelectItemText.vue) | shadcn-vue select 组合部件：SelectItemText | 12 |
| [SelectLabel](src/renderer/components/ui/select/SelectLabel.vue) | shadcn-vue select 组合部件：SelectLabel | 19 |
| [SelectScrollDownButton](src/renderer/components/ui/select/SelectScrollDownButton.vue) | shadcn-vue select 组合部件：SelectScrollDownButton | 30 |
| [SelectScrollUpButton](src/renderer/components/ui/select/SelectScrollUpButton.vue) | shadcn-vue select 组合部件：SelectScrollUpButton | 30 |
| [SelectSeparator](src/renderer/components/ui/select/SelectSeparator.vue) | shadcn-vue select 组合部件：SelectSeparator | 21 |
| [SelectTrigger](src/renderer/components/ui/select/SelectTrigger.vue) | shadcn-vue select 组合部件：SelectTrigger | 42 |
| [SelectValue](src/renderer/components/ui/select/SelectValue.vue) | shadcn-vue select 组合部件：SelectValue | 12 |

### 共享 UI / separator（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Separator](src/renderer/components/ui/separator/Separator.vue) | shadcn-vue separator 组合部件：Separator | 30 |

### 共享 UI / skeleton（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Skeleton](src/renderer/components/ui/skeleton/Skeleton.vue) | shadcn-vue skeleton 组合部件：Skeleton | 22 |

### 共享 UI / switch（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Switch](src/renderer/components/ui/switch/Switch.vue) | shadcn-vue switch 组合部件：Switch | 42 |

### 共享 UI / tabs（4）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Tabs](src/renderer/components/ui/tabs/Tabs.vue) | shadcn-vue tabs 组合部件：Tabs | 26 |
| [TabsContent](src/renderer/components/ui/tabs/TabsContent.vue) | shadcn-vue tabs 组合部件：TabsContent | 23 |
| [TabsList](src/renderer/components/ui/tabs/TabsList.vue) | shadcn-vue tabs 组合部件：TabsList | 28 |
| [TabsTrigger](src/renderer/components/ui/tabs/TabsTrigger.vue) | shadcn-vue tabs 组合部件：TabsTrigger | 31 |

### 共享 UI / textarea（1）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Textarea](src/renderer/components/ui/textarea/Textarea.vue) | shadcn-vue textarea 组合部件：Textarea | 42 |

### 共享 UI / tooltip（4）

| 组件 | 用途 | 行数 |
| --- | --- | ---: |
| [Tooltip](src/renderer/components/ui/tooltip/Tooltip.vue) | shadcn-vue tooltip 组合部件：Tooltip | 15 |
| [TooltipContent](src/renderer/components/ui/tooltip/TooltipContent.vue) | shadcn-vue tooltip 组合部件：TooltipContent | 49 |
| [TooltipProvider](src/renderer/components/ui/tooltip/TooltipProvider.vue) | shadcn-vue tooltip 组合部件：TooltipProvider | 14 |
| [TooltipTrigger](src/renderer/components/ui/tooltip/TooltipTrigger.vue) | shadcn-vue tooltip 组合部件：TooltipTrigger | 12 |

## 体量最大的业务组件

| 组件 | 行数 |
| --- | ---: |
| [ScheduledTasksPanel](src/renderer/components/settings/ScheduledTasksPanel.vue) | 5,017 |
| [BrowserWebView](src/renderer/components/app/BrowserWebView.vue) | 4,166 |
| [ChatPanelContainer](src/renderer/components/chat/panel/ChatPanelContainer.vue) | 3,135 |
| [App](src/App.vue) | 3,117 |
| [ProviderPanel](src/renderer/components/settings/ProviderPanel.vue) | 2,991 |
| [MemorySettingsPanel](src/renderer/components/settings/MemorySettingsPanel.vue) | 2,581 |
| [GeneralSettingsPanel](src/renderer/components/settings/GeneralSettingsPanel.vue) | 2,031 |
| [LongTermGoalPanel](src/renderer/components/chat/layout/LongTermGoalPanel.vue) | 1,983 |
| [ChatInput](src/renderer/components/chat/layout/ChatInput.vue) | 1,967 |
| [FolderWorkspaceTab](src/renderer/components/workspace/tabs/FolderWorkspaceTab.vue) | 1,835 |

NumberStepper 的一个业务实例内部输出两个 Button；按钮总渲染数为 569。

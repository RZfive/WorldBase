# UI 重构验证

日期：2026-12-02。分支：`codex/ui-updates`。原始 HEAD：`67e5556`。

## 本次范围

- 115 个原有业务组件；全部 113 个独立样式接入 Tailwind。
- 775 处按钮/表单控件；15 处弹窗；15 处浮层。
- 统一扁平配色、控件、字号和间距，保留原生输入行为和业务状态，提供 20 类共享 UI 及开发组件工作台。
- 组件完整清单见 [COMPONENTS.md](COMPONENTS.md)，使用说明见 [UI.md](UI.md)。

## 通过的检查

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 静态组件覆盖 | `pnpm --dir apps/electron check:ui` | 全部业务控件经共享层组合，113 个样式组件通过 |
| TypeScript / Vue 类型 | `pnpm --dir apps/electron typecheck` | 通过 |
| 生产渲染层构建 | `pnpm --dir apps/electron build` | 通过 |
| 项目主业务回归 | 根目录 `pnpm electron:test` | 351 项通过 |
| 真实 Electron UI | `pnpm --dir apps/electron test:ui` | 下列交互契约通过 |

真实浏览器检查使用独立隐藏窗口，不操作正在使用的应用窗口：

- 原生 Input、Textarea、Button 和文件输入的 DOM 引用；组合模式不额外创建 DOM 容器。
- `v-model.trim`、`v-model.number`、输入法 composition、Textarea、对象值 option、checkbox/radio。
- 按钮原生事件目标、禁用状态和表单 submit。
- 深浅色下兼容控件与原生基线的字体、颜色、尺寸、内边距、圆角一致性。
- 弹窗标题关联、焦点进入、Tab 循环、Escape、遮罩点击关闭与焦点归还。
- 弹窗中的 Teleport 搜索浮层可获得焦点、接收文本、关闭并归还焦点。
- 旧弹窗可以保留业务自行处理的 Escape 规则。
- 组件工作台的主题、Switch、Tabs、组件搜索和标准 shadcn Dialog。

这些检查覆盖关键交互与样本外观一致性，不等于逐屏逐像素截图对比。

## 额外全量单测扫描

额外运行 `tests/` 中 58 个常规 Node 测试文件，排除需要专门 Electron Node 启动器的
`image-library-mirror.test.mjs` 及宿主构建专项 `hot-bootstrap.test.mjs`：

- 共 605 项：594 通过、7 失败、1 取消、3 跳过。
- 失败/取消涉及下列现有测试。在临时目录展开原始 HEAD `67e5556` 的源码及测试，
  使用同一已安装依赖重新执行，复现了相应失败或无法完成的等待。
- 本次未修改这些测试及其业务模块；未将其计为 UI 回归通过项。

| 现有测试 | 结果与原始 HEAD 复核 |
| --- | --- |
| [conversation-grouping.test.mjs](tests/conversation-grouping.test.mjs) | 两项失败，在原始 HEAD 复现 |
| [probe-daily-suggestions.test.mjs](tests/probe-daily-suggestions.test.mjs) | 原始 HEAD 可复现 A、E、G 三项失败。2026-12-23 已修复换卡重复、失败重试覆盖现有卡片的问题，并补齐关闭推荐用例的首日数据。这组测试已纳入 `pnpm test:daily-suggestions`。 |
| [tool-run-summary.test.mjs](tests/tool-run-summary.test.mjs) | bare arguments 用例失败，在原始 HEAD 复现 |
| [workspace-tab-control.test.mjs](tests/workspace-tab-control.test.mjs) | 内置 coding 注册的源码匹配失败，在原始 HEAD 复现 |
| [user-question-cancel.test.mjs](tests/user-question-cancel.test.mjs) | 等待用户回答的用例无法完成；全量扫描超时，原始 HEAD 同样未完成 |

## 测试适配

[online-groups.test.mjs](tests/online-groups.test.mjs) 的旧 CSS 字面断言已适配对应的 Tailwind 语义类。
该文件使用简化 host tree 检查群组文字与操作，因此只替身掉依赖真实 DOM 的弹窗/浮层焦点层。
焦点、关闭和 Teleport 的真实行为由独立 Electron UI 测试覆盖。

## 扁平基础组件优化

组件工作台的基础控件已改为扁平色块风格。卡片、按钮、输入框去除边框及阴影，
浮层采用弱边界与轻阴影；键盘焦点保留 2px 清晰轮廓。原生系统下拉菜单改为 shadcn Select。
业务页面已启用这些共享视觉，原生输入与关闭策略保留。

- 构建、类型检查、独立 Electron UI 检查通过。
- 新增检查：两主题下的无边框/无阴影样式、色差分层、自绘 Select 的鼠标选择、方向键/End/Enter、Escape 与焦点归还。
- 实测普通输入文字对比度：浅色 12.44、深色 10.93；占位符：浅色 4.80、深色 5.76；选中项：浅色 12.36、深色 10.68。
- 页面截图在菜单开启动画结束后采集，已检查深浅色表现。

## 字体和间距复核

真实浏览器断言确认自定义字号不被颜色类覆盖，测量字号/行高/字重/字距。
表单标签间距 8px、字段间距 20px、卡片内边距 24px、标题说明间距 6px、内容区间距 20px。
按钮测量实际 padding，Checkbox 测量方框 18px、勾线 12px、居中留白 3px、文字距离 10px；
同时检查外扩点击范围和点击标签文字均能正确切换状态。

## 全量启用业务组件新外观

- 569 个 Button 明确指定视觉变体，5 个旧开关改用共享 Switch；112 个 Input、30 个 Checkbox、6 个 Radio、19 个 Textarea 应用新外观。
- 全部 34 个业务 select 使用 shadcn 菜单；保留底层原生元素作为对象/数字 v-model、change 回调和 ref 的桥接。浏览器实际点击选项验证对象值保持，并验证外部 v-model 更新、禁用状态与动态选项同步。
- 移除旧控件外观覆盖，业务色阶映射到 `ui-*`；弱化分隔与装饰，统一表单标签和正文层级。
- 真实业务挂载测试：设置导航、通知开关保存、执行页 checkbox 保存、供应商字段、协议 Select 选择、两种主题的字段底色与确认弹窗。
- 保留代码行号的文本行高、系统窗口几何、终端/文档/聊天内容的专用渲染及用户字体偏好。
- `online-groups` 简化 host tree 新增替身 SelectControl；真实下拉交互由 Electron 浏览器测试承担。
- 源码型外观断言同步到共享 Input、明确 Button 变体和弹窗内轮廓焦点；业务行为断言保留。

## 叠放推荐卡片回归

修复推荐手牌误用透明 ghost 按钮造成底层文字穿透的问题；普通、配置引导、启用提示及展开卡片统一使用 card 变体。
真实浏览器以 9 张叠放卡片检查深浅主题、悬停/焦点抬升和展开后的不透明底色（alpha=255）、208×148px 几何、内容无溢出及点击选择事件。
类型检查、渲染层构建、Electron UI 和每日推荐 35 项测试通过。

## 组合控件和页面细化

真实浏览器挂载侧栏、聊天输入、绘图、自动化任务与在线群组页面，检查：

- xs 操作组 26px 高、20px 图标按钮，删除 hover 鲜红且保留事件；分段组边距、数字步进边界与切换状态。
- 搜索容器 36px 高，输入透明且处于容器内，输入和清空正常。
- 输入区不绘制内层高亮，发送按钮 36px，禁用与发送状态正常。
- 工作区入口位于标题栏，展开后图标/提示改变，输入栏不重复渲染入口。
- 分区标题及容器 hover 均保持透明，避免浮动条与子按钮重叠高亮。
- 任务页计数字体为界面字体；模型选择和区块无额外边框层。
- 群组弹层双主题、无渐变身份卡、色差内容区、可用视口内布局及关闭流程。

本轮字体配置和本机计算样式清单见 [FONT-REPORT.md](FONT-REPORT.md)。

## 最新桌面外观回归

主窗口移除顶部刘海，保留竖排窗口控制及穿透区域。工作区抽屉在隔离浏览器逐帧检查宽度：展开/收起存在连续中间帧，聊天边界和工具栏同步移动，消息文本采用最终排版宽度。聊天正文 480 字重与灰色混合；输入框底色 78%、10px 模糊，无额外顶部留白。

自动化、绘制及设置内容使用统一灰蓝底色；自动化任务工作台为浅色内嵌面板，四边 12px 间距与 16px 圆角，浅深主题均测量通过。实际 Electron 只读截图确认会话侧栏收起后的左上圆角与顶部渐隐同时可见。附件按钮检查 36px 点击区、18px 图标、键盘打开文件选择器和选中文件后清空原生控件。

双格便当盒回归：检查概览归入左侧，顶部模型选择/新建及左下重复引导移除；左右顶部和底部对齐、间距 12px、外边距 16px、圆角 16px，浅深主题通过。`pnpm test:ui --screenshots`、`pnpm typecheck`、`pnpm build` 均通过。

全局超椭圆回归：真实 Electron 检查 `CSS.supports`，常规按钮和输入框为 14px 连续圆角，便当盒为 22px；红绿灯和单选控件保持 `round`。浅深主题截图、键盘及指针交互、菜单与弹窗焦点、窗口拖动区域与控件排除规则均通过现有界面回归。类型检查、组件覆盖、SVG 图标扫描、Electron 测试及前端构建通过。开发服务器对主界面、全局样式与反向圆角 SVG 均返回 200。

输入框回归新增：三态尺寸、上方内容位置稳定、附件连续移动、正文滚动内边距、2px 主题色光标及选区/IME 原生回退；发送后清空并进入生成态时缩回短输入框，发送/停止按钮在短状态仍保留于输入框内右侧，停止事件正常。独立 Electron 高对比文字截图验证 Header 渐变模糊，前景控件保持清晰。


### Online group regression coverage

Validated immediate composer release, concurrent drafts, optimistic/server reconciliation, individual delivery errors, authenticated read receipts, image previews, reply cancellation, human bubbles, Agent icon actions, and absence of group outlines/quote actions. Scroll checks cover send, reconciliation, image growth, and preserving manual upward scrolling. Header checks cover 44px height, compact member headings, progressive masks, and an actual running Electron window after removing the app-root rounded clip.

Renderer styles hot-reload. The new preload and Rust receipt protocol require restarting Electron; remote peers also need the updated receipt protocol for read acknowledgements.


Sent bubble regression: verified in-place scale from the bottom right, absence of flight overlays, immediate draft release, completion cleanup, independent consecutive sends, interruption without hidden messages, and reduced-motion fallback. Online sends collapse the composer only when the next draft is still empty.


Unified bubble regression: personal and group views use MessageBubble with identical bounce keyframes. Tests verify sorted incoming insertion, same DOM node and animation surviving a complete timeline reconciliation, no replay on receipt updates, and deterministic online content block identities.


Discovery layout regression covers a populated list with one scrolling viewport, fixed status actions, full-width peer cards in both themes, selected peers carried into the create dialog, required-name validation, and Escape closing only the create dialog while retaining the underlying discovery view.

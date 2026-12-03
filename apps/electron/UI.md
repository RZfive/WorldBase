# Desktop UI

桌面端采用 Vue 3、Vite 4、Tailwind CSS 4 和 shadcn-vue。Tailwind 通过 PostCSS 接入。
业务页面与基础组件统一采用扁平视觉规范；保留业务状态、原生输入契约及专用内容布局。

## 当前基础组件风格

基础组件工作台已调整为扁平风格：白色/深灰卡片、浅色差表单底色，按钮和表单无边框、无阴影。
浮层只保留弱边界和轻阴影；键盘焦点为清晰的细轮廓，不使用宽光圈。

- `src/tailwind.css` 的 `--ui-*` 色阶负责两种主题的层次；`ui/styles.ts` 统一表单、焦点和浮层样式。
- 新界面选择器使用 `ui/select`，统一触发器、选项、选中标记和键盘交互。
- `NativeSelect as-child` 是原生表单的数据桥接入口，业务页面的可见菜单由 shadcn Select 渲染；新增界面直接使用 `Select`。
- 所有业务按钮已移除 `custom` 变体；原有控件 CSS 不再覆盖共享视觉。`as-child` 用于保留原生输入、引用和事件，现已应用新样式。

## 字体与间距

- 系统字体栈，中文正常字距。正文/控件 13px/20px，标签/说明 12px/18px，分区标题 14px/20px，弹窗标题 16px/24px，页标题 20px/28px。
- 正文用中性灰；辅助文字使用 `ui-muted`，保留两主题下至少 4.5:1 的文字对比度。
- `FormField` 用显式 grid 排列标签与控件，间距 8px；表单项间距 20px。不要用 inline label/span 加 `space-y-*`，这会使间距失效。
- 卡片内边距 24px，标题到说明 6px，标题区到内容区 20px。
- Button 的 xs/sm/default/lg 高度为 28/32/36/40px；水平 padding 为 10/12/14/16px，垂直 padding 为 5/6/8/10px。图标按钮固定正方形并居中。
- Checkbox 方框 18px，勾线图标 12px 居中，文字间距 10px。方框外扩 8px 点击范围；外层 label 行至少 32px。
- 所有组件使用 `src/renderer/lib/utils.ts` 导出的 `cn`。此处注册了自定义字体尺寸，避免与 `text-ui-ink` 等颜色工具类合并时误删字号。

## 范围

- 原有 115 个业务组件全部纳入检查；113 个有样式的组件使用 Tailwind `@reference` / `@apply`。
- 775 处控件：569 个 Button（含 NumberStepper 输出的 2 个）、5 个 Switch、112 个 Input、30 个 Checkbox、6 个 Radio、19 个 Textarea、34 个统一样式的 Select。
- 15 处弹窗使用 DialogFrame / DialogSurface；浮层使用 FloatingSurface 参与嵌套焦点管理。
- ChatPanel 是事件/属性转发层，SidebarIcon 是既有 SVG 图标封装；两者没有独立样式或原生表单控件，保留职责。
- 业务数据、IPC、编辑器和终端实现仍归各功能模块。尺寸、复杂布局、动画和内容渲染所需的特殊 CSS 继续保留。

完整组件文件、用途和数量见 [COMPONENTS.md](COMPONENTS.md)。

## 组件工作台

运行 `pnpm dev --host 127.0.0.1` 后访问：

[http://127.0.0.1:5173/preview-ui.html](http://127.0.0.1:5173/preview-ui.html)

可以切换深浅色，查看按钮、表单、卡片、状态、弹窗和浮层，搜索全部业务组件。
工作台不调用业务 IPC，也不会修改项目数据。

## 新界面

新界面直接组合 shadcn 组件。Vite 和 TypeScript 的 `@/` 均指向 `src/renderer/`。

```vue
<script setup lang="ts">
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
</script>

<template>
  <Card class="max-w-md">
    <CardHeader><CardTitle>Project</CardTitle></CardHeader>
    <CardContent class="flex gap-2">
      <Input aria-label="Project name" placeholder="Project name" />
      <Button>Create</Button>
    </CardContent>
  </Card>
</template>
```

从 `apps/electron` 添加更多组件：

```bash
pnpm ui:add dialog
```

`components.json` 将文件放入 `src/renderer/components/ui/`。这些是项目持有的源码，
已做适配的组件在使用 CLI 更新时应合并差异，避免覆盖本地定制。

## 原生输入和引用契约

业务按钮使用 `default` / `secondary` / `ghost` / `destructive` 等明确变体。操作按钮使用标准尺寸，
列表入口使用 `row`；可点击内容卡片使用 `card` 变体保留不透明底色与弱边界，叠放卡片不能使用透明 `ghost`。
代码行号使用 `inline` 保留行高，系统窗口按钮保留窗口几何。
`custom` 仅供特殊集成与测试使用，覆盖扫描禁止业务页面使用它。

```vue
<Button variant="secondary" @click="save">保存</Button>
<Button as-child variant="ghost" size="icon-sm"><button ref="nativeButtonRef" aria-label="刷新">↻</button></Button>
<Input as-child><input ref="nativeInputRef" v-model.number="amount" type="number"></Input>
<Textarea as-child><textarea ref="nativeTextareaRef" v-model="draft" /></Textarea>
<Checkbox as-child><input v-model="enabled" type="checkbox"></Checkbox>
<NativeSelect as-child><select v-model="selection"><option :value="item">Item</option></select></NativeSelect>
```

Input / Textarea / Checkbox / Radio 的 `as-child` 不增加 DOM 容器，原生修饰符、IME、ref、表单与事件留在原来的元素上。
NativeSelect 的业务组合模式保留原始 select 作为数据与表单桥接，隐藏原生菜单，用 shadcn Select 渲染可见触发器和选项。
选择通过原生 input/change 事件回传，保留对象/数字 option 值；同步动态选项、disabled、外部 v-model 和表单 reset。
原始 select id/ref 不变，可见触发器获得独立 id 与 label 关联。保留原有弹窗和搜索浮层的关闭策略。

## 弹窗与浮层

DialogFrame 提供标题关联及焦点归还，DialogSurface 使用 Reka DialogContent 管理焦点。
Surface 不增加 DOM 容器，也不替换旧的遮罩、定位和动画。关闭条件仍由业务组件负责。

```vue
<DialogFrame :open="open" @close="open = false">
  <template #title>Edit project</template>
  <div v-if="open" class="existing-overlay" @click.self="open = false">
    <DialogSurface><section class="existing-dialog">...</section></DialogSurface>
  </div>
</DialogFrame>
```

- 旧弹窗设置 `:escape-dismiss="false"`，保留各自的 Escape 处理和保存中等关闭限制。
- 新弹窗默认可由 Escape 关闭。
- FloatingSurface 用在传送到 body 的搜索、选择和菜单浮层；它与弹窗共享焦点栈，避免搜索框被父弹窗抢走焦点。
- 浮层的位置、搜索、选项导航和关闭状态仍由所属业务组件管理。

## 样式与主题

- `src/style.css` 引入 `src/tailwind.css`；后者映射 shadcn 语义颜色到既有 `--app-*` 变量。
- 既有 `data-theme="light"` / `data-theme="dark"` 同时控制 `dark:` 变体。
- Tailwind 扫描 `src/renderer` 和 `src/App.vue`。其他目录的 UI 需要添加 `@source`。
- scoped 样式使用相对路径 `@reference`，用 `@apply` 复用工具类，不在每个 SFC 重复导入全局样式。
- 全局 Preflight 未开启；既有重置位于 `@layer base`，从而允许工具类设置 margin / padding。
- 既有未分层样式仍有较高优先级；向模板工具类迁移某个属性时，要同时移除冲突的旧声明。

## 验证

```bash
pnpm check:ui   # 扫描全部业务组件：共享控件、浮层、弹窗和 Tailwind 覆盖
pnpm typecheck
pnpm build
pnpm test:ui    # 独立隐藏 Electron 窗口，真实浏览器交互检查
```

`test:ui` 启动独立的临时 Vite 服务和 Electron 测试页面，结束后关闭；不会操纵正在使用的应用窗口。
覆盖原生引用、v-model 修饰符、输入法、文件输入、选择器、checkbox/radio、禁用与提交、外观一致性、
嵌套浮层搜索、Tab 循环、Escape、遮罩关闭、焦点归还，以及组件工作台的主题、页签、搜索、弹窗与 Select 的鼠标/键盘操作。
扁平样式断言检查卡片/输入框无边框与阴影，并测量两种主题下表单、占位符、选中项的文字对比度。
另直接挂载真实设置、供应商、执行偏好和确认弹窗，验证开关/勾选保存、原生 Select 桥接和双主题字段样式。

从仓库根目录运行 `pnpm electron:test` 执行业务回归。另有供应商、布局、每日推荐等专项测试。

## 桌面热更新

先构建宿主与后端，再分别启动 Vite、Electron：

```bash
pnpm build:harness
pnpm build:electron
pnpm dev --host 127.0.0.1
```

```bash
VITE_DEV_SERVER_URL=http://127.0.0.1:5173 pnpm exec electron .
```

渲染层热更新；Electron 宿主与 Rust 的修改需要重新构建并重启应用。

## 组合控件与本轮统一

- `ButtonGroup` 提供 joined / segmented，xs / sm / default 和纵向布局；侧栏操作组使用 xs，视图切换使用 sm。
- `NumberStepper` 使用 92×32px 统一底色容器、26px 加减按钮和 30px 居中数值列；处理 min / max / disabled，使用界面字体与等宽数字排版。
- `Input variant="search"` 将图标、原生输入和 trailing 插槽放在同一底色容器。组合模式继续保留 ref、v-model 与事件。
- 可点击卡片保持不透明，hover 不再整块变灰。侧栏标题移除父子双层 hover 背景。
- 工作区入口移到聊天标题栏，开关状态使用不同箭头和提示；左侧面板宽度 260px。
- 用户消息使用独立灰蓝底色、无边框、12 / 12 / 4 / 12px 圆角。
- 字体详情见 [FONT-REPORT.md](FONT-REPORT.md)。

聊天 Header 的底色与分隔线已移除；使用透明的 12 / 6 / 2px 背景模糊层和向下渐隐遮罩。模糊层不接收点击，文字与控件位于独立清晰的前景层。

消息滚动视口覆盖 Header 全部高度，44px 初始留白放在滚动内容内，滚动后内容可经过整个 Header 下方；消息跳转保留对应顶部偏移。浅色输入框统一使用 `--ui-composer: #eceff4` 灰蓝底，工具栏透明且不再单独画分隔线。

## SVG 图标

界面装饰图标统一使用 Lucide 线性 SVG。`UiIcon` 按语义名称渲染；`UiIconText` 兼容旧配置和多语言文案中的 emoji，将它们映射成同义 SVG。新增配置使用 `svg:` 图标标识，编辑界面通过 `UiIconPicker` 点选图形，并继续支持图片地址。启动台原 emoji 选择器及依赖已移除。聊天正文和用户内容不进行图标替换。

运行 `pnpm check:ui-icons` 扫描所有 Vue 界面模板，`pnpm test:ui-icons` 检查多语言图标映射、组合头像和旧数据兼容；浏览器回归覆盖浅深色、图标选择及保存。

左侧导航栏宽度为 56px，macOS 红绿灯在栏内居中竖排；导航图标为 20px、点击区域 40px，选中状态只保留图标左侧 4×24px 的主题色短块和图标着色，去掉环绕边框与发光。

主窗口顶部刘海已移除；窗口控制按钮和顶部 2px 拖动区域保留，标题栏不占布局高度。

红绿灯采用 16px 圆点、8px 垂直间距，顶部起点 12px；导航入口从 93px 开始，避免与窗口控件重叠。保留导航栏和会话侧栏原有底色差异，移除局部凸起及额外右移，内容区恢复简洁的 16px 内侧圆角。

工作台、自动化页面和设置内容采用统一的 `--ui-content-surface` 灰蓝底色，与最左侧导航栏区分。聊天正文使用 480 字重，字色略向灰色混合；输入框使用 78% 灰蓝底色与 10px 背景模糊，上方没有额外留白。工作区展开 420ms、收起 360ms，使用非线性缓动；边界、工具栏和输入框随宽度平滑变化，文本展开立即排版、收起延迟 120ms 恢复。

自动化页面采用左右两个等高圆角格子：左侧包含标题、统计、任务搜索与筛选，右侧包含任务工作台。外边距 16px、格子间距 12px、圆角 16px；移除独立顶部工具栏及左下重复引导。空状态保留右侧创建入口，已有任务时通过列表标题旁的加号新增任务。

自动化便当盒两格统一使用 `--ui-content-inset` 背景色（浅色 `#e9ecf2`），标题统计位于左侧格子内部。

## 全局连续圆角

The shared composer has a lightweight emoji picker with category browsing, Chinese/English keyword search and 24 locally remembered recent choices. Opening its popover preserves the composer expansion and selection; choosing an emoji inserts it at that saved selection and restores text focus. Escape dismisses the picker and returns to the editor. The picker uses native Unicode emoji and does not change the message protocol. Human messages consisting of one to six emoji graphemes display enlarged, with joined families, modifiers, flags and keycaps treated as single graphemes; mixed text keeps normal typography.

Embedded browser pages place their close button at the far left of the page toolbar, followed by back, forward and reload SVG buttons. History availability follows guest navigation, including same-document navigation; empty history disables its button. Closing uses the existing browser-app cleanup path. The Dock retains close/stop controls for projects and independent windows but no longer overlays a close button on embedded browser icons.

所有界面表面（包括 Teleport 菜单和弹窗）统一采用 `corner-shape: superellipse(1.5)`；不支持时保留标准圆角。历史像素圆角已迁移到共享变量，后续调整集中在 `src/tailwind.css`。

| 变量 | 尺寸 | 用途 |
| --- | --- | --- |
| `--ui-radius-xs` | 6px | 复选框、细小控件 |
| `--ui-radius-sm` | 12px | 紧凑按钮与内层选项 |
| `--ui-radius-control` | 14px | 常规按钮与输入框 |
| `--ui-radius-panel` | 18px | 浮层、菜单与预览区域 |
| `--ui-radius-card` | 22px | 卡片、便当盒与聊天输入框 |
| `--ui-radius-dialog` | 26px | 弹窗 |
| `--ui-radius-large` | 30px | 大型容器 |

`rounded-full`、圆点、红绿灯、单选按钮与胶囊仍采用 `corner-shape: round`。内容框架左侧上下圆角采用独立的 16px 标准圆弧，与原生窗口边缘的曲线保持协调。聊天区左侧上下圆角由会话侧栏表面负责，底下透出与导航栏相同的原生玻璃背景；禁止在 Header 祖先添加圆角裁剪或 clip-path。

聊天输入框使用短单行、聚焦长单行、长文本多行三种状态。宽度采用 680ms、高度与附件位移采用 560ms 的 `cubic-bezier(.16, 1, .3, 1)`；底部工具栏在短状态隐藏，附件保持连续位移。消息底部留白固定，输入框伸缩不改变消息区排版。正文编辑区保留独立的 12px/14px 内边距，2px 主题色光标在选中文字和输入法组合期间退回原生行为。

生成开始后输入框失焦收缩，发送/停止按钮始终位于输入框内右侧，短状态保留两侧按钮并隐藏其他工具。发送和停止按钮保持各自原有的尺寸、颜色与图标，随输入框状态平滑位移，不再显示分裂动画。减少动态效果时关闭尺寸、位移和光标闪烁动画。聊天区外轮廓由侧栏自身圆角绘制，避免祖先裁切干扰 Header 渐变模糊。


### Online group messages

Sending clears the draft immediately and preserves online group composer focus for consecutive messages, whether sent by Enter or by clicking Send; delivery failures belong to each message. Only outgoing human messages show per-member delivered/read receipts. Read acknowledgements require the active, focused conversation and a visible message. Images render inline with a lightbox; replies retain a source preview. Group chats omit the question outline and quote action. Human messages use bubbles; Agent copy/export actions use left-aligned icon buttons.

The chat header is 44px tall with progressive masked backdrop layers. Neither the app root nor the main content clips the full chat shell: native window corners and the sidebar surface own the silhouette. Keep an opaque main-surface backing outside the left corner strip; a fully transparent backing also breaks Chromium masked backdrop compositing. This avoids Chromium clipping the header fade. Group-member headings use a compact 24px row.


### Sent message entrance

A locally accepted text bubble scales from 0.6 to 1 at its final position with constant opacity, avoiding a transparent flash, anchored at the bottom right for outgoing messages and bottom left for newly appended incoming human messages. The animation takes 660ms, shortening to 520ms for successive messages. Nonlinear segments give a 1.07 overshoot, a 0.98 return, a smaller 1.008 rebound, then a slow settle to 1. Initial history loads never animate. Personal and group chats render human text through the same MessageBubble component, which owns bubble geometry and the entire entrance animation. The list marks new message identities regardless of insertion position. Online content blocks keep deterministic IDs across receipt updates, preserving the actual mounted bubble and its running animation; reconciliation does not replay it. Only transform and opacity animate, preserving layout space. Delivery and the next draft remain independent. Interruption restores the real bubble immediately; reduced motion renders directly. There is no composer-to-bubble flight or overlay clone.


### Online group discovery layout

The discovery status, local safety code, Create group and Refresh actions sit above the scrolling content. The discovery list occupies the full body width and uses one scroll container; peer cards and the peer list grow naturally without nested scrolling. Creation fields open in a focused dialog, preserving selected peers and draft values on cancel. Inviting selected peers to an existing group remains available above the list.


### Member list and reply previews

Member trees use borderless rows, colored avatars, a secondary line for role/tag/presence badges, and background-free edit icons. Agent names have priority over platform and task-status icons; descriptions remain in tooltips. Reply previews use a decorative opening quote instead of a side border. Jumping to the original message highlights its background temporarily without an outline.


Settings drawers cover the entire member panel via its isolated stacking context. Member headings have 12px of top padding. Composer action buttons are anchored to the bottom toolbar, so image/file previews and reply/context strips never overlap them.

Group human messages use 32px avatars. Adjacent messages from the same peer share one identity header with a compact gap, while retaining separate IDs, replies and receipts. Incoming human bubbles use a small top-left corner; outgoing bubbles mirror this at the top right. Both scale from their small corner; the shared bounce timing stays unchanged.

Incoming human text replies sit to the right of the bubble; outgoing receipts and reply sit to its left. Controls are vertically centered and reserve no footer row; receipt details open as a popover. Consecutive bubbles keep a 6px gap.

Own message receipts use a 24px control with an 18px SVG read-progress ring. Hover and accessibility labels expose full counts; click opens per-member receipts. Pending uses a dashed track, failures an exclamation, and all-read a checked ring.

Online attachment previews watch scalar group/attachment IDs and preview URLs, not a newly allocated tuple from each block update. Sending, receipt reconciliation and removal of an optimistic preview URL retain the decoded image and its DOM node. Blob URLs are released only on attachment identity changes, replacement by another loaded attachment, or unmount.

Attachment-only and mixed image messages anchor their reply and receipt controls to the last attachment, with the same incoming/outgoing placement as text. Attachment-only reply excerpts retain filenames. Lightbox images are clipped by an overflow-hidden superellipse frame; the img itself has no separate round radius.

Attachment controls align to the bottom of the attachment card (outgoing left, incoming right); text controls stay centered. The composer has no border in compact or focused states.

消息回应：在线群聊的文字、图片和 Agent 消息支持八种快捷回应；悬停或键盘聚焦消息操作后打开单行表情浮条。消息下方显示表情与人数，自己选择的回应用淡色标记；再次点击取消，悬停可查看回应者。回应按成员保存并同步，离线成员重连后补齐，取消记录不会被旧快照覆盖。

消息滚动：离开底部显示回到底部按钮，新消息按稳定消息 ID 累计，按钮非线性展开计数；接近底部时平滑滚动，远距离直接定位。底部固定预留 focus 状态单行输入框的空间，输入框展开、多行输入都不再挤压消息区。图片预览使用遮罩而无投影，消息快照更新保留当前预览；图片引用显示缩略图。送达详情带淡细边框、向上展开，失焦、点击外部或 Escape 关闭。

送达详情通过共享浮层自动避让窗口边缘，默认向上，空间不足时自动调整，并限制面板尺寸及内部滚动。

macOS 橡皮筋滚动由 Electron `webPreferences.scrollBounce` 启用，交给原生滚动处理手势阶段和惯性；消息区仅被动监听向上滚动意图，不阻止 wheel，也不通过定时器猜测松手或 transform 整段历史。送达回执在滚动中限频并只测量可见范围，避免逐帧扫描全部消息。Windows/Linux 保留平台滚动，不模拟 macOS 橡皮筋。

Markdown 消息由独立 `MarkdownBody.vue` 展示，解析和 HTML 清理仍由 `markdown.ts` 负责。排版集中在 `markdown-body.css`，不再在 ContentBlock 中重复覆盖：480 正文字重、递进标题、淡横向表格分隔、可横向滚动表格、等宽代码和独立复制栏。Mermaid 使用明暗两套主题并分别缓存，串行渲染防止全局主题配置串扰；行内图表最高 340px，小窗口最高 280px，点击后仍可打开缩放预览。

在线群聊 Agent 的复制、Markdown 导出、图片导出、回复与表情回应共用 ContentBlock 的单行操作栏。

Markdown 代码块使用带悬停提示的图标复制按钮，成功时短暂显示勾选图标。代码块与表格滚动条厚度为 6px，仅滚动时显示滑块，停止约 900ms 后隐藏。

代码标题栏无分割线，语言名称使用 13px/650 字重并附对应 SVG 语言图标。代码滚动区通过外层保留左右 18px 固定内边距，小窗口为 12px；滚动后边距保持。语言图标路径本地内置，来源与 CC0 许可见 code-language-icons.LICENSE.md。

Mermaid 标题栏与代码块一致：14px SVG 标识、13px/650 标题、无分割线及带提示的放大图标按钮。代码块和图表上下留白收紧，标题栏上下内边距为 8px/4px。

Mermaid 流程图的默认矩形节点在布局后转换为超椭圆 SVG 路径，保留原尺寸、位置、用户样式和连线连接点；菱形、圆形等语义形状不变。起点以轻主题色强调，其余节点使用中性色，标签为 13px/450，连线为 1.25px。

Mermaid 放大预览使用无 Header 画布与底部悬浮图标工具条，支持双指滚动平移、捏合/Ctrl+滚轮围绕指针缩放、带指针捕获的拖动和键盘操作。视图变换以 requestAnimationFrame 合并，关闭 CSS transform 过渡避免跟手延迟。底色略暗并使用静止的淡点格，弹窗有焦点圈定、Escape 关闭与焦点恢复。

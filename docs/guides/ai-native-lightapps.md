# 在 WorldBase 里创作、调用和组合轻应用

打开桌面端的「启动台」。如果还没有应用，可以直接选择轻应用模板。已有应用时，点「模板库」就能找到它们。模板直接保存到本机，无需配置模型。用 AI 创作、改写文字和生成图片需要相应的模型，可能产生费用。

![启动台中的三个模板和 AI 创作区](../assets/lightapps/lightapp-gallery.png)

## 在启动台和工作区找到应用

启动台把已安装的应用放在一起。「轻应用」适合即开即用的工具，「服务应用」适合独立接口和按需搭配的页面，「全栈应用」适合复杂页面和多步骤流程。网页快捷方式单独列在「网页」。点「创建应用」，选择类型再描述需求，确认草稿后发给 AI。点轻应用卡片的「…」再选「能力与权限」，可查看操作、入口、权限和本机数据说明。

![混合显示轻应用、服务应用、全栈应用和网页的启动台](../assets/lightapps/app-library.png)

「全部」中可以拖动排序，把不同类型的应用放进同一文件夹。搜索名称、框架或操作名（如“查询余额”），也能看到文件夹里的匹配项。清空搜索和筛选就回到原有布局。

在对话中展开工作区，点「打开应用」，或在标签栏的「＋」菜单里选择「打开应用」。这里仅显示服务应用、全栈应用以及已启用且声明了 `workspace` 入口的轻应用。使用方向键和回车选取，再次选择已打开的应用就会切回原标签。单独从文件选区打开的轻应用保留独立的授权和上下文。

![工作区打开应用时的搜索和类型筛选](../assets/lightapps/workspace-apps.png)

## 试一次跨应用操作

1. 添加「项目预算」，保留 6000 元预算，记一笔 123.45 元的摄影器材费。关掉页面。
2. 在启动台点「导入」，选择 [shoot-days.wbapp.json](../examples/shoot-days.wbapp.json)。检查源码、动作和权限，然后导入为新应用。
3. 打开「还能拍几天？」，点「从其他应用读取余额」。在 WorldBase 弹窗中选择「项目预算」，核对调用的是 `balance`，允许这一次。
4. 余额应为 5876.55 元。预留 500 元，每天花 1250 元，能安排 4 个完整拍摄日，剩余 376.55 元。调一下每日费用试试。每次读取的是一份快照，原账本保持不变。
5. 在对话输入框点拼图图标，在左侧选「项目预算」，右侧点「查询余额」，再问「项目还剩多少钱？」。也可以同时引用「估算拍摄天数」，让 Agent 比较每天花 950 元和 1250 元的拍摄计划。具体调用由模型决定，沿用当前会话和应用授权。

![另一个应用在授权后使用余额计算拍摄天数](../assets/lightapps/lightapp-shoot.png)

## 在对话中找操作

点输入框的拼图图标。左侧按应用分组，右侧显示操作说明和读写标记。窄窗口可以在上方横向切换应用。点选操作会在输入框中添加可移除的标签，发送后才交给 Agent。标为「写入」的操作可能改变已保存的数据。

可以搜应用名、中文操作名、描述关键词或原始标识，如 `balance`。只有一个匹配时按回车即可插入。用上下方向键浏览，向右进入该应用的操作，向左返回。按 Esc 收起。

![聊天拼图按钮内的应用、操作和读写提示](../assets/lightapps/lightapp-actions.png)

## 让 Bot 使用应用

在桌面端新建 Bot 时，可以直接说「每周五查项目预算的余额，再列出最近的文档」，也可以点输入框的拼图图标，依次选「项目预算 · 查询余额」和「文档 · 查看文档列表」。Bot 可以查找当前设备上已启用、已公开操作的轻应用、内置应用和项目应用。轻应用无需单独声明 Bot 入口。

创建时只能查询应用的操作说明。确认目标后，Bot 会保留选中的操作，在手动或定时执行时重新检查可用性。给已有 Bot 发消息时，选中的操作只用于本次请求。要改动后续任务使用的操作，可以在 Bot 设置的「应用、MCP 与技能」中添加或移除，也可以确认对话中提出的目标变更。

引用操作不会授予权限。被禁用或明确拒绝的操作不会出现在可用目录里。需要交互审批的操作可能使无人值守任务暂停。要让 Bot 核验余额等量化目标，请让它在执行后调用只读操作，读取实际数值。

## 用 AI 继续创作

- **从一句话开始。** 在启动台描述需求，或选一个建议。WorldBase 将可编辑的草稿放进新对话，发送前可以补充要求。应用建好后，点消息中的「在这里试用」或放大打开。
- **从已有应用开始。** 打开轻应用，点「用 AI 优化」。Agent 可以读取源码，沿用原 ID 和版本更新。应用的状态单独保存。改变字段结构时请说明已有数据的转换规则，宿主不会猜测字段映射。
- **从工作区或画布开始。** 文件入口可以提供文件名、类型和选中文字。画布提供选中节点的标题、文本、提示词和可用时长。应用需声明对应入口和 `context.read`，读取前先展示给用户确认。自行选择文件也可以通过 `files.read` 单独授权。
- **分享给别人。** 在「能力与权限」导出 `.wbapp.json`。包里包含源码、说明、权限、入口和动作定义，不带本机 ID、授权、版本和保存的数据。分享前检查源码是否写入私密信息。导入会新建副本，确认前不会运行。完整项目仍用 `.twapp`。

![对话里的轻应用卡片和实际余额查询](../assets/lightapps/lightapp-chat.png)

「旁白时长检查」可以调整语速和每镜留白，导入逐行文本，或读取画布选区。时长按字数估算。点「让 AI 精简」时只提交超出限制的句子，先看草稿，再决定采用和保存。「灵感配色」可从画布文字提取主题，生成、编辑和收藏色板。

![旁白检查保留原文，展示两条可选择采用的草稿](../assets/lightapps/lightapp-draft.png)

以上为桌面联调截图。测试使用本地模拟模型，工具发现、数据读写和动作调用经过实际的 Rust 后端。

## 轻应用的数据保存在何处

桌面端的 SDK 把应用状态保存在 WorldBase 用户数据目录下的 `app.sqlite`。SQLite 表 `lightapp_bundles` 的 `state` 列按轻应用 ID 存放 JSON，每个应用最多 2 MiB。启动台、工作区和 Agent 通过同一应用 ID 访问这份数据。仅保存在 React 组件里的临时变量会随视图销毁。

![项目预算的能力与权限，标明只读和写入操作以及本机数据保存规则](../assets/lightapps/app-storage.png)

在定义的 `permissions` 中声明 `db` 后，视图可以显式读写。下面的代码可在轻应用中运行。

```js
await wb.db.set('budget', 6000)
await wb.db.patch({ currency: 'CNY', lastNote: '摄影器材' })
const budget = await wb.db.get('budget')
```

`patch` 按顶层字段合并，写入嵌套对象会替换该字段的整个值。需要由 Agent 和页面共同使用的记账等逻辑，也可定义成 `mutates: true` 的动作，成功后提交状态。重启和按原 ID 更新应用都会保留数据。删除轻应用会一起删除数据，导出的 `.wbapp.json` 不含数据，重新导入得到独立副本。不同设备之间没有自动同步。

## 如何选运行方式

| 需要 | 生成方式 | 执行位置 |
| --- | --- | --- |
| 私人应用、创意面板、图形交互 | 单个 React TSX 视图或自包含 HTML | 桌面按需加载应用视图，离线编译 TSX，不为每个应用安装依赖或启动 Next.js |
| Agent 能调用的业务逻辑 | 单独定义动作，视图可选 | 共享 Rust 服务按次启动受限 QuickJS 或 Wasm 实例，关闭页面后仍能调用 |
| 自己管理 HTTP API、静态前端或第三方依赖 | `create_project` 选 `template: "node-api"`、`features: ["hono"]`，按需声明实体 | Node 服务仅监听回环地址，提供 `public/`、实体 API 和带令牌的 Agent 调用入口 |
| 完整项目、SSR、复杂依赖 | 原有 Next.js 项目流程 | 保留项目生命周期和原有数据，不自动迁移 |

Hono 模板在宿主内复用项目数据服务。独立运行使用自己的 `data/standalone.sqlite`，需支持内置 SQLite 的 Node 环境（建议 22.13 或更高）。两份数据不自动同步。对外部署前需要另行配置用户认证与访问控制。

手机本机支持离线 HTML、数据读写、授权的模型调用和无界面动作。TSX 的动作可通过原生界面运行，TSX 视图需在桌面打开。不同设备的应用和数据不会自动同步。

## 写一个可调用的动作

Agent 用 `create_lightweight_app` 提交完整定义。以下 JSON 可保存成 `.wbapp.json` 导入。直接调用创建工具时只传内部的 `app` 对象。编辑时先用 `read_lightweight_app` 获取原始定义，附原 `id` 和 `version`，避免覆盖较新的修改。

```json
{
  "format": "worldbase.lightapp",
  "version": 1,
  "app": {
    "name": "拍摄计数器",
    "surfaces": ["chat", "launchpad", "bot"],
    "actions": [
      {
        "name": "recordTake",
        "description": "记录一次拍摄并返回累计次数",
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
        "mutates": true,
        "code": "state.takes = (state.takes ?? 0) + 1; return { takes: state.takes }"
      }
    ]
  }
}
```

动作在新实例里接收 `input` 和自己的 `state`，同步返回 JSON。仅 `mutates: true` 的动作会提交状态。执行出错、超时、版本冲突或停用不会提交修改。JS 支持可擦除的 TypeScript 类型语法，不能导入模块或访问宿主。运行限制为 1 秒、32 MiB JS 堆，最多并行 4 个执行任务。每个应用最多 32 个动作，定义和本地状态分别上限 2 MiB。

数值计算可用 `wasm` 替代 `code`，字段为 `base64`、`export` 和按参数顺序排列的输入字段 `args`。仅接受无导入、无启动函数的模块，最多 128 KiB 二进制、4 MiB 线性内存、16 个数值参数和一个有限数值返回值。没有 WASI 和状态写入。示例见 [Rust 集成测试](../../harness-rs/crates/core/tests/application_rpc.rs)。

Agent 可以在创建应用的同一轮中使用 `search_tools` 查找动作。用 `source: "app"`、`appId: "worldbase.lightapp.<id>"` 和 `query: "recordTake"` 精确查找，按返回的工具名与输入格式调用。如果 Agent 已经知道轻应用动作的完整工具名，新一轮对话也可以直接调用。系统会重新检查应用是否启用、当前会话能否使用该动作，以及参数是否符合当前版本的要求。

桌面对话选择「自动执行」时，Agent 可以直接执行修改轻应用本地数据的动作，包括删除应用内的记录。「手动确认」和「帮我审批」会请你确认这类写入。要让某个动作始终询问或禁止执行，可在「设置 → 应用」中为它设置 `ask` 或 `deny`。这些设置优先于对话的自动执行模式。

## 给动作加一个视图

在上面的 `app` 对象里追加 `tsx` 源码。默认导出 React 组件，可使用静态 Tailwind 类名和内联样式。内置模块包括 `react`、`react-dom/client`、`@worldbase/sdk`、`three` 和 `pixi.js`。图形库按需载入。也可以提供 `html` 并在脚本里使用 `window.wb`。两种视图选其一。

```tsx
import React, { useState } from 'react'
import { wb } from '@worldbase/sdk'

export default function App() {
  const [takes, setTakes] = useState<number | null>(null)
  async function record() {
    const result = await wb.actions.invoke('recordTake', {})
    setTakes(result.takes)
  }
  return <button className="rounded-xl bg-teal-700 p-4 text-white" onClick={record}>
    {takes == null ? '记录一次拍摄' : '已拍 ' + takes + ' 次，再记一次'}
  </button>
}
```

桌面宿主在独立来源的 iframe 中显示界面，通过专用 MessagePort 处理请求。视图不能直接使用 Electron、Node 或远程脚本。每个请求按应用身份和声明的权限处理。应用操作只接收 JSON，模型和文件等外部能力由视图向宿主申请。

| `permissions` 中的声明 | 视图 API | 约束 |
| --- | --- | --- |
| 无需额外声明 | `wb.actions.invoke(name, input)` | 仅本应用已定义的动作 |
| `db` | `wb.db.all()`、`get(key)`、`set(key, value)`、`patch(obj)` | 仅读写本应用的 JSON 状态 |
| `agent.run` | `wb.agent.run({ task, input })` | 确认后交给当前启用的语言模型，返回文本。宿主显示进度，可停止。该临时会话不带日常聊天、工具或记忆 |
| `context.read` | `wb.context.read()` | 确认本次选区。没有上下文时返回空值 |
| `files.read` | `wb.files.read()` | 用户选取不超过 1 MiB 的文件，只返回名称和文本 |
| `apps.call` | `wb.apps.request(name, input)` 或 `wb.apps.call(id, name, input)` | 用户选择兼容的应用，或提供已知 ID。确认目标、读写类型和输入后执行 |
| `network.fetch` | `wb.network.fetch(url)` | 确认后 GET 公开 HTTPS 文本，不带浏览器凭据，不跟随跳转，最多 512 KiB |
| `media.generate` | `wb.media.generate({ prompt })` | 确认后用已启用的图片模型生成一张图存入素材库，返回素材 ID 和模型 |
| `jobs.run` | `wb.jobs.run(name, input)`、`wb.jobs.get(jobId)` | 当前桌面会话中脱离视图执行本地动作。最多保留 24 份任务状态，重启后清空 |

## 本地验证

在项目根目录运行以下命令。桌面集成测试需要 GUI、临时回环端口与已有的 Electron 依赖。测试创建独立配置目录和模拟模型，不需要真实密钥。

```sh
pnpm --dir apps/electron typecheck
pnpm --dir apps/electron test:lightapps
pnpm --dir apps/electron build:harness
pnpm --dir apps/electron build
pnpm --dir apps/electron build:electron
pnpm --dir apps/electron test:lightapps:desktop
```

[桌面联调脚本](../../apps/electron/scripts/verify-lightapps.cjs)覆盖模板安装、确认与取消、应用更新保留状态、选区交接、数值 Wasm、旧 HTML、图形库、导入副本、应用间调用、对话创建和关闭应用后查余额。

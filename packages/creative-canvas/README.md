# WorldBase Creative Canvas

WorldBase 内置创作工作台插件，包含界面、项目文档、非线性关系、本地资源、媒体工作流和 Agent 能力。桌面端从原有绘制入口打开工作台。

## 技术方案

| 文档 | 内容 |
| --- | --- |
| [产品迭代方案](docs/creative-canvas-proposal.md) | LibTV、TapNow、Lovart 线上调研，现有能力盘点，创作流程与媒体任务 |
| [无限画布引擎](docs/creative-canvas-engine-architecture.md) | GPU Canvas、空间索引、海量节点、Agent 操作协议、性能指标 |
| [非线性关系与 2D/3D 导演台](docs/creative-canvas-director-architecture.md) | 类型化关系图、分支和素材血缘、PixiJS / Three.js 双引擎、相机场景模型 |

## 桌面端 V1

- 项目库用封面卡片管理本地画布。统一素材库收录已有图库、生成视频、本地导入的图片和视频，以及导演截图。可按类型筛选并添加到当前画布。
- 从节点端口拖到另一节点即可连接。点击输出端 `+` 或把线释放在空白处，可创建并自动连接下游节点。生成节点默认聚焦就近的 Agent 输入，右侧参数栏按需开启。
- 用工具栏或 `V` / `H` 切换选择与抓手。选择模式下拖动空白可框选，按 `Shift` 点击增减选区。选择多个节点后点击「编组」或按 `⌘/Ctrl+G`。拖动背后的组卡片可以移动整组，拖内部节点只移动该节点。用「解组」或 `⌘/Ctrl+Shift+G` 解除编组；按住空格可临时平移。
- 图片节点使用原有模型配置及生成队列。图生视频使用已配置的火山方舟 Seedance 模型，由 Electron 主进程持久化并续查任务，下载完成后回填画布。创建任务需要可用的模型账号。
- 音频节点支持本地导入和文本转语音。可让 Agent 编写台词并确认生成，也可在右侧「参数」直接输入脚本、选择音色和模型。需在供应商设置中添加支持 `/audio/speech` 的 OpenAI 兼容模型，例如 `gpt-4o-mini-tts` 或 `tts-1`。MP3 自动加入素材库，可以播放、下载或连到视频节点表达配音关系；此版本不生成音乐或音效，也不把音轨混入视频文件。
- 浮动 Agent 将选区、引用和关系上下文交给已有的问答接口。生成提案会预填右侧参数，用户可以从已配置的供应商和模型中选择再提交。
- 在「设置 → 供应商 → 编辑 → 生成模型」添加或选择模型，并勾选图片生成、图片编辑、视频生成或音频生成。模型自动列入“生成模型”；这里不设语言模型默认项，语言能力从单独的语言模型列表取消勾选。真正支持双用途的模型可同时分类为语言与生成。
- 导演视口支持几何布景、相机视野和起止镜头预览。构图截图进入资源库并作为派生图片节点回填。分镜序列可以引用已有视频节点和调整顺序。
- 二维画布使用 PixiJS WebGL2，并提供 Canvas 2D 回退。Three.js 由独立导演视口按需加载。共享 GPU context、Rust 文档服务以及万节点性能指标仍属后续技术规划。

验证文档、关系与 Agent 协议可运行 `pnpm --dir packages/creative-canvas test`。桌面端运行 `pnpm electron:dev` 后从 Dock 进入绘制工作台。

## 包边界

```text
packages/creative-canvas/
├── docs/                    # 产品及技术规划
├── src/
│   ├── manifest.ts          # 稳定的插件标识和 SDK 版本
│   ├── renderer.ts          # 工作台贡献入口
│   ├── host-ui.ts           # 界面和媒体服务注入契约
│   ├── agent-contribution.ts # 项目、节点提示词及结构化提案工具
│   ├── contracts/           # 宿主媒体请求、结果与模型能力契约
│   ├── ui/                  # 工作台、PixiJS/Three.js、资料库和生成表单
│   └── workflow.ts          # 待审核的节点工作流
└── package.json
```

桌面实现按以下边界组织。

| 模块 | 位置与责任 |
| --- | --- |
| 插件 | 本包 `src/`，维护工作台 UI、项目、资源、关系、提示词和提案校验 |
| 宿主适配 | `apps/electron/` 通过公共入口注册，注入共享 UI 和 IPC 服务，执行模型调用、媒体持久化及文件访问 |
| 领域服务 | `harness-rs/crates/creative-canvas/`（规划），提供 Rust 文档及事务、关系图、节点能力和媒体任务契约 |
| 数据契约 | 现有 `harness-rs/crates/protocol/`，作为跨端协议规范来源 |

新内置插件使用 `@worldbase/plugin-sdk` 定义清单、工作台或 Agent 贡献，分别加入 Electron 渲染层和主进程的内置插件清单。Agent 提案经过插件的 JSON 校验并等待现有审核流程。主进程 Quick Ask 沿用原有工具限制。工作台端到端验收使用 `pnpm --dir apps/electron test:ui`。

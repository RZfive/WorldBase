# 无限画布引擎与 Agent 节点协议技术规划

2026-12-05 · WorldBase Electron / Rust Harness

本规划承接[绘制工作台无限画布迭代方案](creative-canvas-proposal.md)，重点覆盖全 Canvas 渲染、海量节点交互、跨媒体创作及 Agent 对全部节点的结构化操作。技术选型和性能指标为拟实施目标，需要通过原型与真实设备基准测试验证。

二维画布与 Three.js 导演工作台统一使用类型化创作关系图。共享 GPU context、非线性关系、三维场景和相机协议的详细设计见[非线性创作图与 2D/3D 导演工作台技术方案](creative-canvas-director-architecture.md)。

## 1. 架构决策

| 层 | 推荐实现 |
| --- | --- |
| 工作台外壳 | 现有 Vue 3、Electron，复用项目切换、Agent 对话、模型设置和任务面板 |
| 画布 | PixiJS v8 二维渲染与 Three.js 三维导演场景，优先共享 WebGL2 context 和单个可见 GPU Canvas，WebGPU 互操作通过原型验证后启用 |
| 场景模型 | 独立 TypeScript 场景缓存、稳定节点 ID、增量文档操作和空间索引 |
| 文档服务 | Rust `creative-canvas` 模块、SQLite 事务、修订日志、节点搜索索引 |
| 媒体服务 | Rust 素材注册与长任务调度，本地文件分级预览、按需解码和读取 |
| Agent | 复用 Rust Agent Loop，新增原生画布工具和节点能力注册表 |

无限画布指可扩展的二维世界坐标、无固定业务节点总数上限，以及按视口和资源预算动态加载。首版以 1 万节点流畅操作为目标，10 万节点作为压力验收，后续继续演进到大规模分页文档。任何硬件上的实际可容纳节点与媒体数量受磁盘、内存和 GPU 限制。

画布区域所有视觉对象统一由 Canvas 绘制，包括背景、便签、文字、图片、视频画面、任务卡、连线、分组、端口、选择框和拖动反馈。每个业务节点保持稳定数据身份，其渲染对象仅在需要显示时创建。工具栏、底部浮动 Agent 输入及按需弹出的关系与结果使用 Vue。文字编辑通过复用的隐形输入控件处理 IME 和剪贴板，当前节点的文字、光标及高亮仍由 Canvas 绘制。无障碍通过键盘导航、当前选区语义和按需搜索提供辅助入口。

## 2. 线上技术调研与选型依据

Figma 的技术博客披露其早期采用自研 WebGL 分块渲染器，借助 GPU 渲染和可控内存布局支撑复杂二维设计文档。2025 年的文章介绍 WebGPU 迁移、显式绘制参数以及统一缓冲区批量上传。Figma 的性能工程还把大量专项基准纳入代码变更检查。WorldBase 可以借鉴 GPU 加速、视口相关计算、合批和性能回归体系。[2015 年渲染架构](https://www.figma.com/blog/building-a-professional-design-tool-on-the-web) · [WebGPU 迁移](https://www.figma.com/blog/figma-rendering-powered-by-webgpu) · [性能工程](https://www.figma.com/blog/keeping-figma-fast)

| 候选 | 适用性 | 决策 |
| --- | --- | --- |
| Vue Flow | DOM/SVG 自定义节点生态适合普通流程图 | 全 Canvas 架构取消该选型 |
| Canvas 2D / Konva | 原型开发快捷，常规编辑与命中检测方便 | 作为对照基线与有限功能降级候选 |
| PixiJS v8 | GPU Sprite、纹理管理、合批与双 GPU API，适合图片和视频为主的场景 | 首选，应用自行管理文档、索引和显示对象生命周期 |
| Skia CanvasKit | GPU 加速的路径绘制、复杂文字排版和 WASM 图形 API | 复杂矢量设计扩展的备选，评估 WASM 加载、内存管理及媒体集成成本 |
| 自研 WebGPU | 可全面控制 GPU 实例化、计算着色器和可见性计算 | 待性能数据证明瓶颈后替换特定绘制模块 |

PixiJS 官方说明纹理、绘制顺序、文字上传和事件树遍历会影响性能，建议根据 CPU/GPU 瓶颈选择剔除策略。官方渲染文档也提示 WebGPU 的跨设备差异。第一阶段采用 WebGL2 作为生产基线，分别记录 WebGPU 实测数据与驱动兼容性。CanvasKit 的文字塑形能力适合后续探索更完整的专业设计功能。[PixiJS 性能建议](https://pixijs.com/8.x/guides/concepts/performance-tips) · [渲染后端](https://pixijs.com/8.x/guides/components/renderers) · [CanvasKit](https://skia.org/docs/user/modules/canvaskit/)

## 3. 总体架构

```mermaid
flowchart TD
    U[用户的鼠标键盘操作] --> CTRL[CanvasController]
    CTRL --> LOCAL[本地场景缓存与待确认操作]
    LOCAL --> IDX[空间索引与细节层级]
    IDX --> GPU[PixiJS GPU Canvas]
    CTRL --> IPC[Electron IPC / Rust RPC]
    CHAT[现有 Agent 对话] --> LOOP[Rust Agent Loop]
    LOOP --> TOOL[画布节点工具与权限上下文]
    IPC --> DOC[CanvasDocumentService]
    TOOL --> DOC
    DOC --> DB[(SQLite 文档和修订日志)]
    DOC --> JOB[媒体任务服务]
    JOB --> PROVIDER[图片和视频 Provider]
    JOB --> ASSET[本地素材与预览文件]
    DOC --> EVENT[修订增量事件 / 重连补偿]
    EVENT --> LOCAL
    EVENT --> CHAT
    ASSET --> CACHE[解码与纹理缓存]
    CACHE --> GPU
```

Rust 的文档服务负责正式提交与持久化。渲染进程持有带修订号的场景镜像，拖动、选择等本地交互独立于 RPC 延迟。Agent 和用户通过相同的文档命令修改内容，提交后以同一套增量事件同步到所有已打开画布。画布关闭时 Rust 仍能查询文档、完成已提交任务并回填结果。

## 4. 场景图与持久化

### 4.1 数据结构

| 实体 | 核心字段 |
| --- | --- |
| `CanvasProject` | `id`, `name`, `schemaVersion`, `revision`, `conversationId`, `createdAt` |
| `CanvasNode` | `id`, `projectId`, `kind`, `kindVersion`, `revision`, `parentId`, `zOrder`, `bounds`, `transform`, `title`, `props`, `locked`, `assetRefs`, `jobId` |
| `CanvasEdge` | `id`, `sourceNodeId`, `sourcePort`, `targetNodeId`, `targetPort`, `relationType`, `role`, `bindingMode`, `sourceAssetVersionId`, `metadata` |
| `MediaAsset` | `id`, `version`, `sha256`, `mime`, `width`, `height`, `duration`, `previewVariants`, `provenance` |
| `CanvasOperation` | `opId`, `baseRevision`, `actor`, `changes`, `expectedRevisions`, `timestamp` |
| `MediaJob` | `id`, `projectId`, `sourceRefs`, `outputNodeIds`, `request`, `attempt`, `remoteTaskId`, `status`, `resultAssetIds` |
| `NodeDiscussion` | `projectId`, `nodeId`, `conversationId`, `messageRefs` |

`props` 由节点类型描述的 schema 校验，Rust 执行数据迁移。节点 ID 独立于显示顺序、位置和素材，移动或改名不影响会话引用。复制节点分配新 ID，复用素材 ID。派生关系记录源节点与生成时的素材版本，既支持变体溯源，也允许源节点后续编辑。分组使用父子关系和局部坐标，其世界包围盒随子节点更新。关联连线与可执行依赖分别标记，依赖边检查环路。

世界坐标使用双精度，GPU 绘制前换算为相对当前相机或分块原点的浮点坐标。远距离平移时重新定位渲染原点，避免大坐标精度导致的图形抖动。限制输入坐标为有限值，并测试深度缩放、负坐标和远距离节点。

### 4.2 文档存储与加载

- SQLite 按项目、节点、连线和任务单独存行，复用现有 Rust migration 和 Store 管理路径。标题、描述、提示词与标签建立 FTS 搜索。空间范围查询采用项目相关的分块索引，原型阶段比较 R*Tree 与分块查询的实际代价。
- 加载项目先返回元数据、视口所需节点及空间索引摘要。完整节点属性、提示词历史和媒体信息按需批量读取。每页带快照修订号，分页期间的变化通过修订日志补齐。
- 活跃文档可将紧凑的节点包围盒存入 TypedArray，支持快速跨区域平移。规模增长后按空间块读取索引与节点，使用预取和 LRU 缓存。分块重叠结果按 ID 去重，远距离大节点和跨视口连线需要独立范围索引。
- 增量写入采用 `opId` 去重及节点级版本校验。一个事务提交合法操作及修订日志。定期压缩历史、建立快照。客户端重连时补齐 `sinceRevision` 之后的操作，超出日志保留范围时重新加载。
- 文档记录与上屏资源分离。用户拖动时先更新局部预览及命中索引，指针释放后提交最终位置。自动保存和 Agent 批量编辑只刷新受影响的字段和派生数据。撤销、重做提交新的逆向操作，检查被影响字段的当前版本，避免覆盖其他作者的并发修改。

## 5. 全 Canvas 渲染与无限节点策略

### 5.1 相机、可见性与层级细节

每一帧的成本由可见内容和资源更新量决定。画布使用相机的世界坐标范围查询节点与边的包围盒，返回候选集，随后按形状、裁剪区和屏幕尺寸精确过滤。首阶段使用动态 [RBush](https://github.com/mourner/rbush) 处理移动和增删。大文档需要更紧凑索引时，将稳定节点合并进 [Flatbush](https://github.com/mourner/flatbush)，修改留在动态索引中，通过后台构建和原子交换合并，查询时处理失效和删除记录。

| 屏幕投影尺寸（初始阈值） | 显示内容 |
| --- | --- |
| 小于 8 CSS px | 分块密度或聚合轮廓，保留选区和定位高亮 |
| 8–48 px | 简化色块、媒体类型或小缩略图 |
| 48–256 px | 低清缩略图、精简标签 |
| 大于 256 px | 更清晰的预览、节点内容、连线和交互控件 |

DPR 参与纹理清晰度选择，LOD 切换采用滞回阈值防止抖动。总览先按屏幕比例选择聚合层级，再查询少量可见分块的预计算统计。密集重叠场景也按绘制和命中预算逐级聚合，选中节点保持单独显示。普通节点对象可通过放大区块或搜索定位。连线独立剔除，长边经过视口时仍可见。密集缩放阶段简化线条和装饰细节，源节点、目标节点及关系数据完整保留。

### 5.2 绘制管线

```text
Camera + dirty flags
    -> query visible nodes and edges
    -> choose LOD and preview tier
    -> reuse / update resident render objects
    -> batch grid, edges, cards, images, text and affordances
    -> draw selection, pointer and minimap
    -> present frame
```

- 保持按逻辑图层和合法 z-order 排序，合并兼容材质和纹理的连续绘制命令。小图标、常用字形和缩略图评估 atlas，以纹理复用和 draw call 数据决定合批形式。对超大图片按需加载更高分辨率或局部预览。
- 文档节点数量与 GPU 对象数量解耦。按视口加预加载边界创建或复用 Sprite、几何和文字对象，离开范围后释放到有限对象池。节点和连线的稳定属性按变更标记缓存，选区变化只刷新交互覆盖层。
- Vue 通过少量浅层状态显示项目名、选区摘要和任务统计。渲染循环、鼠标事件、场景数组和纹理缓存由独立 Controller 管理。指针移动合并到下一帧，相机变换直接更新渲染矩阵。
- 空闲时按画布失效事件请求 RAF。连续操作、视频播放和必要动画期间更新。CPU/GPU 时间预算分别监控，纹理解码、上传和释放分批执行。GPU context lost 时重建资源，以文档缓存恢复视图。
- 命中检测使用指针的世界坐标查询节点和编辑控件，再进行精确形状命中及 z-order 选择。框选、吸附、对齐线和拖放同样查询局部空间范围。可见节点由统一输入 Controller 处理事件，避免渲染库遍历完整交互树。

### 5.3 大图、视频和内存预算

| 资源 | 策略 |
| --- | --- |
| 图片 | 按需生成 128、512、1024/2048 等分级预览，模型请求和导出读取原件 |
| 视频 | 默认用封面纹理，用户播放时按尺寸与能力启用有限解码会话，视频帧在同一 GPU Canvas 绘制 |
| 文字 | 缓存文字布局和字形纹理，先验证系统字体、中英文及 emoji，连续编辑时局部更新 |
| GPU 纹理 | 按字节 LRU，选中和正在播放内容优先，超预算逐级降清晰度与淘汰 |
| 磁盘素材 | Rust 按 asset ID 鉴权，流式读写原文件，预览可重新生成，视频支持 Range 读取 |

按通常的未压缩 RGBA 估算，单张 4096² 纹理约 64 MiB，单张 512² 约 1 MiB，1000 张 128² 约 62.5 MiB。实际开销还包括 mipmap、图集空洞、临时上传、渲染缓冲与视频解码，因此采用字节预算。初始活动纹理预算 256 MiB，按设备可调节为 128–512 MiB，包含视频纹理和图集，额外为帧缓冲和解码器记录预算。淘汰后仍保留节点和磁盘素材。

首版使用有限数量的非显示 HTMLVideoElement 进行视频解码，以 `requestVideoFrameCallback` 或适配方式驱动画布纹理更新。节点的播放按钮、进度条和时间码皆由 Canvas 绘制。默认同时只播放一个视频，对比模式最多两个，离开视口自动暂停并释放不需要的解码资源。必要时评估 WebCodecs 与 demuxer，验证各平台实际 codec 支持，及时关闭 VideoFrame。离屏解码、缩略图处理和索引重建可用 Worker，先测量线程间传输成本再决定是否迁移完整渲染器。[WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) · [OffscreenCanvas](https://developer.mozilla.org/en-US/docs/Web/API/OffscreenCanvas)

## 6. 所有节点都能与 Agent 交互

### 6.1 通用节点能力

每种节点注册版本化描述，包括数据 schema、显示摘要、可引用内容、输入输出端口、可编辑字段及可执行动作。Agent 能通过节点 ID 发现这些能力，对任意节点或一组选中的节点读取、引用、问答、移动、编辑和组合。可用动作根据节点类型、当前状态与权限计算。UI 的操作菜单和 Agent 的工具执行使用同一份动作契约。

| 节点类型 | Agent 可读内容 | Agent 可调用动作示例 |
| --- | --- | --- |
| 文字、便签、分镜 | 正文、标签、关联素材 | 改写、补充运镜描述、拆分分镜、生成图片 |
| 图片 | 尺寸、提示词、来源、视觉预览 | 修改提示词、编辑图片、生成变体、图生视频 |
| 视频 | 时长、生成参数、首尾帧或指定时间预览 | 查询状态、生成变体、截帧、继续生成下一镜头 |
| 生成任务 | 入参、输入节点、进度、错误、结果 | 查询、按权限重试、取消、定位产物 |
| 分组、画框 | 子节点、边界、主题摘要 | 创建分组、整理排版、批量操作组内节点 |
| 连线 | 源目标、端口、关系类型、素材版本 | 查询上下游、分支合流、生成血缘、创建或调整关系 |
| 三维场景、相机 | 场景实体、灯光、相机姿态和镜头轨迹 | 布景、构图、调整相机、捕获首尾帧与运动预览 |
| 后续节点类型 | 按注册 schema 提供摘要和可引用内容 | 通过注册表暴露对应的操作 |

所有节点共用稳定的引用机制，支持右键或选区菜单“和 Agent 对话”，在对话框 `@` 搜索节点，框选多个节点并批量引用。节点面板显示相关历史对话和 Agent 操作。首版每个画布关联一个主创作会话，节点通过消息引用及讨论索引实现上下文关联，按需开独立讨论，无须为每个节点常驻 Agent 实例。

### 6.2 Agent 的画布理解

- 发送用户消息时由宿主创建可信的 `CanvasRunContext`，包括 `canvasProjectId`、`conversationId`、发起时的 `selectionNodeIds`、选区修订与视口范围。运行期间固定引用快照，用户切换选区后可显式更新。已有 `target_project_id` 属于代码项目域，另设字段表达创作画布。
- Prompt 中提供画布摘要、当前选区、最近操作及必要的上游素材。针对全画布问题分批查询节点、分组、文本检索和空间关系，全部离屏节点均可检索。读节点时返回结构化字段、可执行动作、来源关系和当前版本。
- 默认传入有限的选区文本与最多 4 张预览图，按模型多模态能力和 token 预算配置。更多视觉素材通过工具逐项或分批读取。视频首先提供封面、时间信息和按需关键帧，具备视频输入能力的模型可选择直接传视频。预览与结构化访问复用现有消息内容及工具结果适配，须验证当前 provider 序列化支持。
- 执行“整理所有分镜”时查询结构化数据并使用确定性布局算法。执行“找出画面风格不一致的镜头”时先检索目标组，并按实际需要读取视觉预览。对需要分析的全部节点提供游标和进度，避免大量内容挤占一次模型上下文。

### 6.3 Agent 工具和 RPC 契约草案

| Agent 工具 | 主要输入与输出 | 文档服务接口草案 |
| --- | --- | --- |
| `get_canvas_context` | 当前选区、项目摘要、修订号、类型能力摘要 | `canvas.context.get` |
| `query_canvas_nodes` | 关键词、类型、分组、区域、游标与数量上限，返回 ID 和摘要 | `canvas.nodes.query` |
| `get_canvas_nodes` | 一组节点 ID，按需附带媒体预览与关系 | `canvas.nodes.read` |
| `apply_canvas_operations` | 创建、编辑、移动、复制、分组、连线、移除等类型化批量操作 | `canvas.ops.apply` |
| `layout_canvas_nodes` | 节点范围、方向、间距或网格，返回可提交布局 | `canvas.layout.plan` |
| `focus_canvas_nodes` | 节点 ID，通知当前会话界面定位与高亮 | `canvas.view.focus` |
| `get_node_actions` | 节点 ID 与修订号，返回动作及参数 schema | `canvas.actions.list` |
| `invoke_node_action` | 节点引用、动作名和经校验的参数，返回提案、任务 ID 或提交修订号 | `canvas.actions.invoke` |
| `generate_image` / `edit_image` | 复用现有图片能力，增加创作上下文、输入节点和结果定位 | `media.jobs.submit` |
| `generate_video` | 首帧节点、素材版本、提示词及模型参数 | `media.jobs.submit` |
| `get_media_task_status` | 任务 ID，返回进度、结果节点、错误等 | `media.jobs.get` |

工具名为规划建议，注册时结合现有工具目录和发现机制调整。生成类节点动作与专用工具调用同一媒体任务服务，按相同能力与权限规则执行。所有文档操作按类型化 schema 解析，限定项目归属并校验目标节点及输入字段。读操作、普通编辑和付费生成复用现有权限引擎，生成提案的用户确认与实际提交使用同一份素材版本和参数。画布操作的作者信息由运行时记录。

一种批量操作的请求草案如下。宿主或 Rust 从可信会话上下文解析实际项目 ID。

```json
{
  "opId": "operation-uuid",
  "baseRevision": 210,
  "operations": [
    {
      "type": "updateNode",
      "nodeId": "shot-03-image",
      "expectedRevision": 12,
      "fields": { "title": "第三镜头首帧" }
    },
    {
      "type": "moveNode",
      "nodeId": "shot-03-image",
      "expectedRevision": 12,
      "position": { "x": 3200, "y": 600 }
    }
  ]
}
```

服务在同一事务内验证并处理这个批次，以提交前的节点版本作为预期。结果返回 `committedRevision`、变更节点 ID 与可定位的回执。版本冲突返回当前版本和冲突字段，工具重新读取后再决定如何修改。单次批量操作设定合理的大小限制，大规模操作分页并返回进度。布局计算与正常拖动共用持久化提交路径。

### 6.4 用户与 Agent 双向联动

```mermaid
sequenceDiagram
    participant C as Canvas
    participant A as Agent Loop
    participant D as DocumentService
    participant J as MediaJobService
    C->>A: 选区引用 + 创作需求
    A->>D: 查询节点、素材版本和可用动作
    D-->>A: 节点摘要和预览
    A->>C: 展示视频生成提案
    C->>A: 确认具体参数和输入
    A->>J: 提交图生视频
    J->>D: 持久化任务、占位节点和来源边
    J-->>A: jobId + outputNodeId
    D-->>C: 增量变更，显示生成卡片
    J->>D: 生成完成，回填素材引用
    D-->>C: 更新原位节点纹理
    D-->>A: 会话回执和结果引用
```

提交生成后，后端利用持久化任务 ID 追踪结果。Agent 当前轮次可随入队回执结束。任务完成通过事件更新会话卡片并关联到真实节点，自动继续执行分镜工作流属于显式的任务依赖调度，沿用已确认的范围和素材版本。普通状态变化不会自动触发新的 Agent 推理。用户移除占位节点时保留任务和产物记录，晚到结果按明确策略进入素材库，避免重新创建用户已删除的节点。

## 7. 仓库落地位置

| 模块 | 规划改动 |
| --- | --- |
| `apps/electron/src/renderer/components/studio/` | `ImageStudio.vue` 逐步成为创作空间入口，新增 Canvas 容器、浮动 Agent 输入和节点操作，复用任务与图库组件 |
| `packages/creative-canvas/src/` | 规划新增独立 TS controller、camera、scene、spatial-index、renderer、texture-cache、interaction 模块，Electron 通过包入口引入 |
| `apps/electron/src/shared/` | 增加跨 IPC 的 Canvas/Media 类型契约，与 Rust 序列化 schema 对齐 |
| `apps/electron/electron/main-process/` | 补充 IPC、媒体本地读取与 Rust client 的增量事件订阅，preload 暴露受限接口 |
| `harness-rs/crates/protocol/` | Canvas 项目、节点、操作、事件及 `ChatRunContext` 的可选字段 |
| `harness-rs/crates/memory/` | Canvas SQLite schema、migration、修订日志和搜索接口，复用图像库索引 |
| `harness-rs/crates/creative-canvas/` | 建议新增文档及节点动作领域服务，依赖 protocol 与 store，由 core 和 tools 共用，避免循环依赖 |
| `harness-rs/crates/core/` | dispatcher 接入同一文档服务，Hub 管理后台任务、事件、视图上下文 |
| `harness-rs/crates/tools/` | 原生 Canvas tools、节点动作发现及 `generate_image`、`edit_image`、`generate_video` 的编排入口 |

现有 `ToolServices` 已携带 Store、会话 ID、当前流及多个运行时上下文，可增加可选的画布服务与运行上下文。`Hub::services_for_run` 负责构造可信运行环境。普通聊天和已有移动端生图继续使用兼容协议。画布中的 Agent 同时遵循现有工具白名单与 plan mode 约束。参考当前实现。[ToolServices](../../../harness-rs/crates/tools/src/lib.rs#L112) · [ChatRunContext](../../../harness-rs/crates/protocol/src/types.rs#L297) · [Hub 服务构造](../../../harness-rs/crates/core/src/hub.rs#L548) · [工具执行](../../../harness-rs/crates/core/src/agent.rs#L7751)

## 8. 性能预算与验收

以 Apple Silicon 16 GB 和 Windows 16 GB 主流集成显卡设备作为建议参考机型，确定具体设备、分辨率、DPR、Electron 版本及 GPU 后端后记录基线。目标以 60 Hz 显示器、冷缓存与热缓存分开测试。以下是工程目标，原型须实测并调整。

| 指标 | 目标与测试条件 |
| --- | --- |
| 标准文档 | 10,000 节点，混合便签、图片、视频封面，至少 20,000 条连线 |
| 压力文档 | 100,000 节点，含远距离、密集重叠、分组及长连线 |
| 标准交互帧耗时 | 热缓存下连续平移缩放接近 60 FPS，p95 帧间隔不高于 18 ms，p99 不高于 34 ms，典型详细视口 500–1000 个节点。以 16.7 ms 为单帧工作预算，分别定位主线程和 GPU 瓶颈 |
| 密集总览 | 10 万节点缩至一屏时，聚合 LOD 下以相同帧预算为目标。以固定视口和分布对比 1 万和 10 万文档，记录候选数量、绘制对象数及查询耗时 |
| 指针命中 | p95 查询与精确命中时间小于 2 ms，标准可见范围，密集区域单独测量 |
| 首次可操作 | 本地 1 万节点文档冷打开目标 2 秒内，10 万节点分页打开目标 3 秒内，媒体逐步加载 |
| 视频 | 1080p 单路播放与平移同时进行，统计画布帧耗时、视频掉帧和 GPU 内存增量 |
| 内存 | 纹理默认预算 256 MiB，10 万节点场景 +500 MiB renderer RSS 增量作为首轮观察目标，按实际解码与驱动行为调整 |
| 编辑与 Agent | 本地单节点拖动反馈下一帧可见。100 节点批量修改事务提交后，界面 p95 200 ms 内完成可见变化，排除 LLM 与供应商等待 |

测试场景同时覆盖大量不同真实素材，避免同一纹理重复引用产生过于乐观的结果。使用 Electron 实际窗口测量 RAF 间隔、长任务、内存、GPU 纹理字节、绘制调用数、索引查询、素材解码及首次可交互时间。压力测试重复移动、缩放和播放至少 30 分钟，观察缓存容量与资源释放是否稳定。Agent 权限与并发测试覆盖跨项目引用、过期版本、离屏节点、批量操作重试、撤销、重复事件及应用重启后的继续查询。

将纯逻辑检查纳入现有 Node 测试与 Rust 测试路径，GPU 基准采用固定数据集和固定设备的 Electron 测试脚本。指标按硬件分组保存，建立稳定基线后对帧耗时、内存、冷启动等设置回归门槛。

## 9. 开发顺序与交付物

| 阶段 | 主要交付 | 阶段门槛 |
| --- | --- | --- |
| A. 引擎验证 | GPU Canvas 原型、PixiJS 与 Three.js 共用 WebGL2 验证、空间索引、LOD、统一命中检测、1000/1万/10万节点基准 | 二维和活动导演视口混合渲染，记录 WebGPU 差异，标准和压力场景通过首轮性能验证 |
| B. 文档引擎 | Rust 文档服务、类型化关系图与三维场景 schema、节点 registry、增量 RPC、项目存储和恢复、撤销重做 | 任意节点可实现查询、修改、创建、选择和定位，非线性图查询及离屏查询正常 |
| C. 媒体节点 | 迁移生图、图生视频任务、素材预览、资源预算与断点恢复 | 同一 GPU Canvas 内完成图片到视频，重启找回生成中的任务，支持本地视频播放和导出 |
| D. Agent 全节点操作 | 画布会话、选区引用、通用读写工具、节点动作和媒体工具 | 每类节点均通过通用工具测试，Agent 能创建、排列、询问及执行适用的创作操作，包括未显示节点 |
| E. 大规模与连续创作 | 视频截帧、连续镜头、分块索引优化、性能回归和兼容性 | 长时间运行、Agent 并发更新及大文档测试达到约定指标 |

节点 schema 和操作服务从阶段 A、B 开始与 Agent 协议共同设计。阶段 B 先接通通用查询和修改工具，阶段 C 接通各媒体节点的动作，阶段 D 完成选区对话、提案和事件回填的交互闭环。

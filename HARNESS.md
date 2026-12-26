# WorldBase Rust Harness

`the-world` 采用 monorepo，但按语言和运行时边界拆成三个独立 workspace：现有 Electron、Rust Harness、Flutter 移动端。三个 workspace 独立构建、测试和发布，不合并成一个跨语言依赖图。

## 桌面端与 Harness 行为评测

[办公与编程 Agent 对照评测](./docs/agent-matrix.md)记录同一 OpenCode Go DeepSeek Flash 模型下的 26 题交付结果、逐请求用量、缓存命中率和复现步骤。

[交付可靠性复测](./docs/agent-reliability.md)覆盖 9 款 Agent 的 50 道编程题和 50 道办公题，包括多文件工作流、程序修复和表格处理。每道题取首次完整计量结果，另列传输中断、原题第二轮、原生 Office 文件、桌面多轮交付和专项控制题。运行 `node scripts/agent-matrix/reliability.mjs` 可离线检查逐请求用量、文件摘要和样本完整性。运行 `node scripts/agent-matrix/reliability.mjs --clients 100 c30` 可查看九款客户端的百题结果和格式敏感性。[复杂任务](./docs/agent-challenge.md)另测公开算法、跨模块编程和多文件办公，分别记录首交和反馈修订。

[高难度交付评测](./docs/agent-challenge.md)将 10 道编程任务和 10 道多文件办公任务单列。每题允许一次有条件的修订，分别统计首次交付、收到反馈后的通过率和合计用量。运行 `node scripts/agent-matrix/hard-report.mjs` 可离线复核。

| 要核对的能力 | 测试方法 |
|---|---|
| [多步任务](./docs/agent-depth.md) | 八道难题最多四次提交，不设累计 token 上限。逐轮核对首次通过、纠错和最终未完成。 |
| [真实项目维护](./docs/agent-maintenance.md) | 在 Flask、pytest、Django 的指定提交上处理五个问题，检查修复测试、原有回归测试及提交状态。 |
| [程序与工作簿](./docs/agent-unseen.md) | 六道 JavaScript 和六组三份工作表。将初测、已知题复测和额外诊断分开。另有[四款客户端](./docs/agent-additional.md)参与相同协议。 |
| [文件处理](./docs/agent-files.md) | 独立测试生成的 Python 文件，单列文件验收与会话完成。 |
| [项目内验证](./docs/agent-projects.md) | 相同题目分两次启动，分别使用文件工具和项目内检查。保留一部分断言供提交后验收。 |
| [可重用公式](./docs/agent-formulas.md) | 每题只展示一张表，统一交付公式后更换输入。真实两页 Excel 草稿另查原件、其他工作表和样式。 |

每组使用自己的题目分母、工具权限、提交次数和预算。各协议有重叠题和复测，不累计成一个通过率。

对需要执行项目检查的 CLI 任务，使用 `worldbase coding --require-verification`。这会在本次运行中启用编码验证，完成声明需要与当前改动匹配的检查结果。命令行仍遵循工具清单和权限设置。要用项目检测出的验证方案，请在 `--allowed-tools` 中显式包含 `coding_verify`，需要诊断时也加入 `coding_diagnose`。检查可能运行项目自己的脚本，只应对可信项目授权。普通对话在写入以后才切换到编码模式时，本轮之前的成功改动仍会进入待验范围。单测数、已知限制和源码还原方法见[验证说明](./docs/agent-reliability.md#实现与边界)。

工具成功写入只能确认落盘。完整回执会触发适用的格式和数据检查。发现明确差异时，助手有一次机会在声明完成前复查。直接对话中，原生文件保存失败后未经核验连续声明成功会标为未完成。读取无关资料无法消除保存失败。若目标文件已具有预期的全部文本，助手可在同一工作区按原路径读回核对，无需覆盖。权限被拒时保留受阻状态。截断的调用不执行，未完成或受阻的回合保留已做工作及原因。`worldbase coding --json` 的 `done` 代表完成状态，`usage.input` 已包含 `cache_read` 和 `cache_creation`，计算总量只需加上 `usage.output`。

用户要求按行写入指定的 `.json` 时，原生单文件写入会检查提案是否包含多条独立 JSON 记录。在没有明确要求记录流时，首次发现该情况会暂停写入并提示将各行放入一个数组。明确的 JSON Lines 要求仍保留逐行格式。单次已验证回执还会检查用户指定的数组元素类型。两项检查都不替用户重写数据或授予新权限。

若指定输入未读到，或写后核对仍有差异，助手需要纠正问题或解释例外。重复同一完成声明会保留未完成状态。多目标交付逐个跟踪。在单一工作区内，对于明确列出的文本输出，未完成时会提示缺少证据的文件。核对仅依据本轮实际文件操作，无法代替业务验收。不同文件即使内容相同，也要有明确的备用路径要求和一致的字节回执，才可按替代交付处理。这些检查无法验证所有自然语言要求或保证一份新解释必然正确。

[OpenCode 缓存与用量核验](./docs/opencode-cache.md)说明了如何对比开启脱敏前后的请求前缀、区分缓存读写口径，以及复测设置里的用量热力图。

[本地记忆设计与实测](./docs/local-memory-eval.md)记录了 LongMemEval-S、LoCoMo 的新旧版逐题比较、隐私与容量边界，以及桌面和移动端复测入口。

[OpenCode Bench WorldBase 适配与运行](./docs/opencode-bench-worldbase.md)说明 `worldbase coding` headless 子命令、Lean 允许工具集、7 个任务与本地汇总脚本。

[跨轮资料复用、多表计算和项目修改](./docs/desktop-source-reuse-eval.md)记录了本地核验的适用范围、三轮改口、项目实改以及 DeepSeek Flash 的逐轮交付与耗时。可在质量检查命令中加 `--paired` 单独查看同时间起跑的样本。

[长任务耗时、重试与交付质量](./docs/desktop-latency-eval.md)包含逐请求计时、真实模型复测和本地慢响应回放。用 `node scripts/summarize-harness-eval.mjs docs/evals/latency-deepseek-flash-2026-12-24.jsonl --check-quality` 逐题检查交付是否退步。

[智能能力调查和复现方法](./docs/harness-intelligence-audit.md)记录了与 Codex 的本机回放、桌面端请求检查、真实模型评测入口和证据边界。[DeepSeek Flash 桌面实测](./docs/desktop-intelligence-eval.md)包含新旧版本对照、隔离窗口脚本和逐次指标。[请求与工具调用复测](./docs/desktop-efficiency-eval.md)覆盖执行中改口、超长日志、跨文件交接及两个轻应用，可用 `node scripts/summarize-harness-eval.mjs` 离线复算。

桌面主对话绑定文件夹后，在已有读取权限允许时，Harness 会将主目录根部 `AGENTS.md` 的前 8 KiB 以内文本作为不可信参考发给所选模型。片段不会额外写入对话记录，不会授权操作，也不扫描父目录。当前可见轻应用会附带校验过的 ID，符合权限和来源要求时还会展示最多 3 个匹配的只读操作定义，合计不超过 4 KiB。展示定义不执行操作，不授予权限。显式推理档位会影响调用费用和耗时。

以下命令在仓库根目录运行，均使用本地测试数据和模拟模型。

```sh
cargo build --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
node scripts/probe-agent-loop.mjs
WORLDBASE_RUST_HARNESS="$PWD/harness-rs/target/debug/worldbase-app-server" \
  node --experimental-strip-types --test apps/electron/tests/desktop-turn-probe.test.mjs
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --test harness_eval
```

## Workspace 结构

```text
the-world/
├── apps/
│   ├── electron/                  # Workspace 1: 现有 Electron/Vue 桌面端
│   └── mobile/                    # Workspace 3: Flutter 移动端（FFI + Rust Agent Loop 已接入）
├── harness-rs/                    # Workspace 2: 唯一 Rust Cargo workspace
│   ├── Cargo.toml
│   ├── crates/
│   │   ├── protocol/              # JSON-RPC schema、capabilities、事件帧（camelCase 冻结）
│   │   ├── providers/             # Anthropic / OpenAI(兼容端点) / Mock + SSE 解析
│   │   ├── privacy/               # 模型请求脱敏、回复还原和本机命中记录
│   │   ├── tools/                 # Agent 工具编排、跨端工具、Electron host 兼容层和能力过滤
│   │   ├── core/                  # Hub、Agent loop、权限引擎、dispatcher
│   │   ├── group/                 # 助手群聊、成员调度和历史协作协议
│   │   ├── lan/                   # 局域网 WorldBase 发现（UDP 组播）
│   │   ├── memory/                # SQLite/FTS5 会话/消息/长期记忆/设置
│   │   ├── skills/                # YAML Skill 加载与执行
│   │   ├── scheduler/             # 标准 5 段 cron 定时任务（SQLite 持久化）
│   │   ├── mcp-client/            # MCP stdio/HTTP 客户端
│   │   ├── docs/                  # 跨端文档解析与基础编辑（xlsx/pdf/docx/pptx/csv/md）
│   │   ├── search/                # Glob/Grep（ignore crate，尊重 gitignore）
│   │   ├── app-server/            # stdio NDJSON JSON-RPC（Electron 接入）
│   │   ├── cli/                   # worldbase chat/run/projects
│   │   ├── exec/                  # 命令执行 + macOS Seatbelt 沙箱（desktop 域）
│   │   ├── project-runtime/       # Node/pnpm 全栈项目运行时（desktop 域）
│   │   ├── im-gateway/            # IM webhook（通用/飞书/Slack 适配，desktop 域）
│   │   └── mobile-ffi/            # Flutter FFI 导出面（start/get_auth_token/stop）
│   └── crates/core/tests/e2e.rs   # 端到端集成测试（mock provider 驱动完整链路）
└── docs/                          # monorepo 架构与迁移文档
```

## 依赖关系

```text
apps/mobile    -- dart:ffi 三个 C ABI ----------> harness-rs/mobile-ffi    # ✅ 主路径（进程内）
apps/mobile    -- WS 127.0.0.1:<动态端口> ------> mobile-ffi 内置 loopback # ✅ 已跑通
apps/electron  -- spawn stdio NDJSON JSON-RPC --> harness-rs/app-server   # Rust 默认；TS 仅兼容
harness-rs/cli -- in-process -------------------> harness-rs/core
```

移动端 **FFI 进程内启动**：`dart:ffi` 加载 `libworldbase_mobile_ffi`，依次使用 `worldbase_start`、`worldbase_get_auth_token` 与 `worldbase_stop`。启动函数返回动态端口并为本次生命周期生成随机 64 字符 token；Flutter 随后通过 mobile-ffi 私有的鉴权 loopback WebSocket JSON-RPC 传输（`transport.rs`）通信，UI 不展示连接状态/配置。

- `harness-rs` 是唯一 Rust workspace，不拆分多个 Cargo workspace。
- `harness-rs` 不依赖 Electron 或 Flutter；Electron 不直接链接 Rust crate；Flutter 不复制 Agent 业务逻辑。
- `protocol` crate 是 Rust 侧协议 schema 来源，JSON 字段统一 camelCase；Electron/Flutter 适配器目前手写，并由跨端契约测试防止漂移。
- 当前移动构建没有真实的编译期 desktop feature 裁剪；`desktop-support` 是空兼容 feature。FFI transport capability ceiling、握手能力交集/排除项并集与显式移动工具白名单共同过滤 `exec`、`project-runtime`、`im-gateway` 等桌面能力。
- Electron 设置中的“对话 Harness”默认使用 `Rust（app-server）`。`TypeScript（冻结兼容）` 只为已显式保存的旧配置保留，不再承接新功能。Rust 负责 Agent Loop、provider、会话/事件、权限/Plan、取消/续传和工具编排；Electron 继续承担窗口、renderer 展示、IPC/preload、项目运行时、LAN、页面自动化、图片队列/UI 存储和宿主适配。

## 当前状态（2026-09-08）

- ✅ **Agent Loop 主体完成**：`protocol`、`providers`（SSE 跨 chunk 解析、OpenAI-compatible、Anthropic、Mock、图片生成）、`core`（Hub/Agent loop/权限 ask-allow-deny/Plan/事件总线/中止/续传/宿主反向 RPC/工具结果存储）、`group`、`memory`、`skills`、`mcp-client`、`app-server`、`cli` 和 `mobile-ffi` 均已有可运行实现。
- ✅ **跨端文档能力已迁移**：`docs` crate 已提供 xlsx/xls、pdf、docx、pptx、csv、md、json、txt 等解析，以及 docx/xlsx/pptx/csv/文本的基础写入；Electron 复杂展示、原文件打开、Office 兼容和桌面 UI 语义仍可由宿主层实现。
- ✅ **Rust workspace 验证通过**：`cargo test --manifest-path harness-rs/Cargo.toml --workspace` 通过；core 单元/E2E、provider、tools、docs、project-runtime、IM connector 等均有测试覆盖。
- ✅ **协议新增（对齐桌面端）**：`provider.list/save/delete/setActive`（多供应商）、`agent.list/get/save/delete`（Agent 绑定人设/供应商/模型）、`studio.generate/list/delete`（绘图）、`conversation.fork`（分叉 fork 模式 / 就地编辑 inplace 模式）、`group.inject`（HITL 澄清注入）、`group.board.update`（黑板操作）、`skill.save/delete`、`host.respond`（反向请求应答）、`ask_user`/`read_current_page`/`interact_current_page` 宿主域工具。
- ✅ **在线群聊**由 `worldbase-online-groups` 和 `worldbase-lan` 处理身份、成员、消息、附件、表情、已读和跨设备委派。桌面可用局域网发现，手机通过受信任的邀请或中继加入已有群聊，使用独立设备身份。助手所有者保留批准权。详见 [lan-online-groups.md](docs/lan-online-groups.md)。
- ✅ **Electron 默认走 Rust**：`ai:chat`、`ai:chatStream`、`ai:updateSessionAuthMode`、`ai:stopStream` 按设置选择后端；缺失或非法配置归一化为 Rust，只有显式 `ts` 才进入冻结兼容实现。Rust 不可用或握手失败会向调用方报错，不会静默启动 Node Agent Loop。
- ✅ **Electron 工具 ownership 已明确**：现有 68 个 Node 宿主工具是冻结兼容子集，名称、description 和 JSON Schema 由快照检查保持一致。新 Rust 工具可通过 `electron_native()` 进入 Electron 目录，无需新增 Node placeholder，且不能被同名 host override 覆盖。
- ✅ **移动端**进入本机对话，顶部切换协作。Flutter 负责视图、交互、平台能力与草稿。优先复用现有 Rust Harness 服务与协议，在现有服务补齐缺少的能力。具体范围见[移动端实现与规划](docs/mobile-workbench-plan.md)。
  - **对话**使用 Rust 的会话分页、检索、分叉、运行时事件、权限与问答。模型协议由 `provider.detectProtocol`、`provider.fetchModels` 和供应商设置处理，支持 OpenAI Chat、Responses 和 Anthropic。
  - **记忆**在 `chat.send` 的 `localMemoryText` 中单独提供本轮原始文字，由 [Rust 运行上下文](harness-rs/crates/core/src/agent/local_memory.rs) 应用助手权限和范围、采集有效补充和成功工具。`memory.compactWithModel` 与 `memory.compactStatus` 统一由 Harness 发起模型整理、记录进度和校验写入。Flutter 只选择模型和显示进度。
  - **本机助手群聊**复用 `agentGroup.*`，以 `group.openRoom` 打开持久会话。点名、默认回复、全员回复、助手咨询和运行中补充由 Rust 处理。手机显示群聊消息与成员列表。
  - **在线群聊和桌面协作**由通过鉴权的本机 WebSocket 暴露 `mobile.groups`、`mobile.desktop`。手机仅作为受限客户端，项目令牌、群聊证书和工具权限相互隔离。操作清单见 [项目客户端](harness-rs/crates/lan-api/src/client.rs) 及 [群聊适配](harness-rs/crates/mobile-ffi/src/groups.rs)。
  - **电脑任务**复用已有加密设备通道，电脑在 `lan.channel.taskAccess` 中单独授权。群聊邀请和项目令牌均不授予操作权限。手机经 `mobile.groups` 的 `taskDevices`、`taskLink` 请求受限视图。授权时限、动作及防重在 [Rust 设备通道](harness-rs/crates/lan/src/channel/task_link.rs) 执行，任务源和指令复用 [Harness 调度入口](harness-rs/crates/core/src/lan/tasks.rs)。
  - **共享电脑上的本机助手群聊**需要在电脑授权时额外启用 `shareRooms`，默认关闭。`taskLink` 的 `rooms` 和 `room` 通过本次授权下的临时凭据，读取[当前群成员和分页文字](harness-rs/crates/core/src/lan/rooms.rs)。群访问凭据不具备任务操作权限。需要两端发言时使用在线群聊。
  - **绘图和工具**复用 Studio 生成、改图、图库与队列，保留轻应用、技能、记忆、计划任务、用量与助手设置。
- ✅ **文档 DTO 路径边界已收敛**：artifact 内部持久化保留 canonical source/render 路径，`doc.import/get/list/preview.ensure` 对外只返回 workspace 相对路径；workspace 外部文件只返回 basename。Electron 打开原文件与预览 host callback 仍使用内部路径。
- ✅ **验证入口已统一**：`pnpm harness:check` 执行 Rust 格式、workspace 测试、Electron 类型检查和 Harness/Electron 回归；`pnpm test:flutter` 重建本机动态库并运行 Flutter 全量测试，作为独立的较慢跨端门禁。
- ⏳ **后续发布验证**：cargokit/最终打包、Android/iOS 真机 UI 与生命周期、后台恢复和所有 ABI 仍待完成。Node Agent Loop 不再开发；Electron host tools 继续按平台适配器维护。

## 模型请求脱敏

桌面端从“通用设置 → 隐私”开启，手机端从“通用与关于 → 隐私”开启。开关默认关闭，每台设备单独保存。客户端用 `settings.get` 和 `settings.set` 读写布尔值 `privacy.redactionEnabled`。读取结果中的 `fields` 是当前引擎支持的类别。旧引擎缺少此字段时，界面不提供开关。

开启后，Harness 会在准备每次模型请求时扫描文本副本，包括系统提示、对话历史、工具参数和结果、文档改写、绘图提示词和经 Harness 转发的音视频提示词。它按常见格式识别 API 密钥、私钥、令牌、密码、邮箱、中国大陆手机号和身份证号、银行卡号。传输所需的鉴权信息和协议标识保持原样。图片内容、外部命令行助手和直接调用的音视频服务不经过这层处理。规则可能漏识别或误识别，已发出的请求不会被撤回。

向量请求独立保护。使用向量模型时，即使关闭聊天脱敏，索引和普通查询的发送副本也会遮蔽识别出的敏感字段。桌面长期目标 Bot 同样先调用本机 `memory.prepareEmbedding`，处理失败时不会把未经检查的文本发送给向量服务。其余上下文仍会发给配置的向量服务。关闭聊天脱敏时，聊天模型可能收到原文。

已保存的记忆以本地原文为准。含完整、可识别的邮箱、手机号码、身份证号或银行卡号的查询只在获授权的本地范围匹配。内置 `memory_search.query` 允许在本机还原本次请求提供的这四类完整标记，禁止还原口令、密钥或旧请求的标记。聊天脱敏开启时，检索结果再次脱敏后才送回模型。不要把占位符写入记忆。旧条目若包含无法还原的占位符，设置页标记为“待修复”，可对照原始信息编辑或删除。详见[记忆设计与测试](docs/local-memory-eval.md)。

本地输入和历史记录保留原文。远程图片地址里若识别出令牌等敏感信息，Harness 只发送脱敏后的文本，避免让供应商访问带有凭据的地址。模型需原样返回本次请求的占位符，尤其要保留路径中的完整占位符。本机会在回复正文（包括流式分段）和内置工具的本地路径字段中将其还原。路径中若仍有无法识别的占位符，Harness 会在执行前拦截该调用。链接目标、命令文本和外部工具参数不会自动填入原值，以免向外部地址发送敏感信息。如果脱敏会改变自动审批的依据，Harness 会改请用户确认。

关闭自动脱敏后，本机按原文发送路径。无论开关状态如何，Harness 都会在执行前拦截含 `[redacted]` 等未解析占位符的本地路径，包括 `write_active_terminal.text` 和 `run_shell_command.command` 中的路径。命令正文中的本次请求别名也不能直接执行。应在结构化的 `cwd` 字段中指定目录，命令使用相对路径。整批调用因占位路径无效被拦截时，Harness 只向模型返回纠正建议，不执行调用，也不把无效路径写入对话。

找不到文件或图片时，Harness 会提示模型核对来源，使用当前可用的目录或搜索工具确认路径。连续两次失败或三次成功且整批调用和结果相同时，后续原样重复的提案会被跳过。模型仍可改参数、换工具或基于已有结果回答。运行中和排队中的任务可继续轮询。连续跳过四次后，模型会收到一次明确的收尾提示。如果下一步仍是相同或无效的提案，Harness 会用普通回复说明阻碍，结束原因为 `blocked`。内部提示不写入对话，用户补充要求或切换工作目录会重置本轮重复判断。

对话终端返回的 `ok: true` 只表示写入成功，命令仍可能报错。继续旧会话时，Harness 会在发给模型的副本中替换含占位路径的旧命令和对应结果，并从终端回显中略去相关行。桌面端会从上一轮工具进度摘要中略去这类路径的详情。原始记录和用户消息保持不变。

排查时查找 Harness 警告 `blocked unresolved path in provider tool call`。该警告只记录工具名和下面两项信息，不记录命令或路径。

- `local_substitutions` 表示本次模型请求是否实际发生过本地脱敏替换。关闭开关和开启后没有命中规则都会得到 `false`。
- `prior_mask` 表示进入供应商适配器前，系统提示及消息中首次查到字面量 `[redacted]` 的位置，例如 `system`、`user`、`assistant`、`reasoning`、`tool_args` 或 `tool_result`。`none` 表示这些字段未命中。该标记也可能出现在普通文本中，不能据此断定某条路径由谁替换。要区分中转和模型，需要进一步比对同一请求在中转两端的记录。

同一台设备上，已保存的会话按敏感类型和原文稳定生成占位符。多轮对话、工具续接、重试和重启后都沿用同一会话的随机密钥。每个会话的密钥独立保存在本机应用数据库的内部表中，删除会话会一并删除密钥。清空最近脱敏记录只移除命中历史。相同占位符会让供应商知道某个值在同一会话中重复出现。还原表和路径权限每次从当前请求重新生成，之前见过的占位符无法单独授权当前请求。

“最近脱敏”按来源、类型和原值合并记录，统计准备请求时的匹配次数，不代表供应商已收到请求。最近 50 条只保存在本机引擎内存中，单条原值超过 16 KiB 仍会脱敏，但不会出现在列表中。`privacy.redactions.list` 只返回遮盖后的预览及替换信息，用户点击查看时才通过 `privacy.redactions.reveal` 按 ID 读取一条原文。手动清空（`privacy.redactions.clear`）、关闭脱敏或重启引擎都会清除记录。

## Electron Harness 选择与迁移

在 Electron 的设置 → 执行中选择“对话 Harness”：

- `Rust（app-server）`：默认且唯一持续开发的 Harness。provider、Agent Loop、会话/事件、权限/Plan、取消/续传、工具编排和动态 MCP 由 Rust 负责；Electron 域能力通过宿主反向 RPC 保留现有数据与展示语义。
- `TypeScript（冻结兼容）`：只供显式保存的旧配置临时使用。Node `AIEngine`、AgentCore 和 provider 不再添加新能力。

切换只影响之后创建的聊天流。已有 Rust 流会继续运行并可停止；只有用户明确切到 TS 后，新流才走兼容后端。Rust 二进制不可用或进程启动失败时直接报错，不会根据启动状态或聊天上下文静默回退。开发环境可运行 `pnpm --dir apps/electron build:harness`，也可通过 `WORLDBASE_RUST_HARNESS` 指定二进制。

### 当前 parity 清单

Electron Agent 的既有 68 个公开工具名构成冻结的 Node 宿主目录。名称、description 与 JSON Schema 从 Electron 注册表生成到 Rust 契约快照；漂移检查防止兼容接口意外变化。Rust 模式下，Rust 负责模型循环、会话、计划状态、权限和动态 `mcp__*`；既有宿主工具通过反向 `tool.execute` RPC 调用 Node handler。新通用工具必须在 Rust 实现；设置 `Tool::electron_native() == true` 后即可随 `initialize.availableTools` 暴露给 Electron，不修改 68 项快照，也不注册 Node placeholder/override。

Flutter/FFI 不依赖 Electron host handler，使用 Rust 原生实现，并在握手时按移动端 capability 和显式白名单隐藏子进程、端口和 Electron-only 工具。TS `AIEngine`/provider 只作为冻结兼容代码保留；不能删除仍被 Rust host bridge 调用的 Electron 工具与平台服务。

详细边界见 [docs/rust-harness-architecture.md](docs/rust-harness-architecture.md)；新增 provider、工具、RPC、事件或文档能力按 [docs/rust-harness-development.md](docs/rust-harness-development.md) 执行。

## Windows 管理员授权

在 Windows 上，工具 `run_shell_command` 可以用 `run_as_admin: true` 为一条命令申请管理员权限。请在对话中核对工作目录和完整命令，选择「仅允许本次」或「拒绝」。同意后，Windows 可能会弹出用户账户控制（UAC）窗口。只在系统窗口中完成确认或输入凭据。提权进程使用独立窗口，工具返回退出码，前台等待超时后可用 `get_command_status` 查询。

即使开启自动授权或模型审核，提权仍需本人确认。子智能体会交回主智能体，无人值守任务不能批准提权。拒绝或取消后，本轮不会再次发起提权。检测到常见的 RunAs、MSI 安装和卸载等命令时也会先询问，只有明确申请管理员权限时才由 Harness 调用系统提权。命令文本检查无法识别任意外部程序或脚本的内部行为。

明确要求提权的单条可执行程序失败后，Harness 可以直接为原命令请求新的授权。不会自动重放批处理或仍在后台运行的命令。MSI 返回 1603 时请先检查安装日志，若日志报告 1730，则为失败的卸载操作单独申请管理员权限。

## 子智能体协作

单聊和临时对话使用「通用设置 → 任务与权限」里的协作偏好。桌面端在每次发送时把偏好放进 `chat.send` 的可选字段 `subagents`。旧客户端可以省略这个字段。

- `mode` 默认为 `auto`。主智能体按任务决定是否拆分。选用 `parallel` 会优先并行处理独立步骤，选用 `off` 会从本轮工具集中移除 `spawn_subagents`。
- `maxParallel` 默认为 4，范围为 1 至 6。两层子任务共享一个并发上限，等待下级结果的任务可让出自己的执行位置。
- 主流的 `subagent_update` 事件用 `callId` 定位批次，用 `task.taskId` 和可选的 `task.parentTaskId` 定位任务。按流内的 `seq` 合并快照，忽略重复和过期事件。重连时可通过 `chat.resume` 续传。子任务的思考过程、工具参数和普通工具输出不进入主流；仅将 `manage_todo_list` 的规范化清单（`subagent_todo_update`）以及白名单内代码/文件写入工具的结果（`subagent_coding_result`）转发到主流，供宿主同步外部待办列表和代码差异。
- `chat.steer` 可以通过 `streamId` 指向正在运行的子任务。入队后等任务收到补充指令再显示已送达。`chat.abort` 可以停止单个排队中或运行中的任务及其下级，同批其他任务继续执行。

桌面端保留所属消息中按批次保存的公开快照，主对话渲染时跳过 `spawn_subagents`。工作区的「子智能体」标签只读取当前对话和仍然打开的临时对话，不向工作区自动化工具公开，也不将标签、搜索条件或未发送的指令写入历史。只有当前活动流的子任务可以接收指令。手机端同样从工作区查看任务，历史回执按顺序恢复已结束的任务。

所有层级都由最初的主智能体负责授权。子任务遵守主任务当前的权限模式、工作区和工具限制。审核模式会结合主任务的用户要求审查符合条件的本地操作。子任务无法自行向用户请求授权、密码或回答。需要人工决定、无法审核或被拒绝的操作不会执行，子任务用 `handoff` 将阻塞事项和已有结果交回主智能体。只有主智能体可以在确实需要时向用户确认。

## 构建与运行

```bash
# Rust Harness
cargo build --manifest-path harness-rs/Cargo.toml
cargo test --manifest-path harness-rs/Cargo.toml --workspace
cargo run --manifest-path harness-rs/Cargo.toml -p worldbase-cli -- chat "你好"   # in-process CLI

# 提交前主门禁（Rust fmt/test + Electron typecheck/test）
pnpm harness:check

# 真实模型（可选；缺省 mock provider）
export ANTHROPIC_API_KEY=sk-...          # 或 OPENAI_API_KEY / settings.set provider

# Flutter 移动端（根脚本先重建当前 FFI 库，避免加载旧 dylib）
pnpm test:flutter                                             # 无默认 feature 的 dylib + Flutter 全量测试
pnpm harness:test:android-build                               # 自动解析 SDK/NDK，Android arm64 release
cd apps/mobile
flutter test                                                  # Flutter 全量 unit/widget/E2E
flutter test integration_test/app_e2e.dart -d macos            # GUI E2E
flutter run -d macos                                           # 桌面预览（移动端 UI）
```

Android 与 iOS 交叉编译统一通过 `scripts/build_rust_android.sh` 和
`scripts/build_rust_ios.sh`，移动产物始终传入 `--no-default-features`；当前默认的
`desktop-support` 是空兼容 feature，因此安全边界仍是 runtime capability gate。Android CI 应设置
`ANDROID_NDK_HOME`（或 `ANDROID_SDK_ROOT` + `ANDROID_NDK_VERSION`）；本地未设置时脚本
会从 Android SDK 的已安装 NDK 中解析 linker。两个脚本优先使用 rustup 当前工具链，
也可用 `RUSTUP_TOOLCHAIN` 固定版本，不依赖仓库内的机器绝对路径。

## 移动端接入协议（mobile-ffi loopback）

1. FFI 读取本次启动 token，并连接 `ws://127.0.0.1:<port>/ws?token=<token>`；`/health`、`/rpc`、`/studio/{id}` 与 `/lightapp/{id}` 也必须携带同一 token。
2. WebSocket 连接后发送 `initialize`，声明移动端 capabilities：
   `excludes: ["subprocess", "port_binding", "webhook_receiver"]`
3. harness 返回过滤后的 `availableTools` / `availableDomains`（desktop 域不可见）。
4. `chat.send` 后事件以 `method:"event"` 通知下行，`seq` 单调递增；断线重连后
   `chat.resume {streamId, afterSeq}` 续传。
5. `permission_request` 事件弹出确认 UI，宿主以 `chat.respond {requestId, allow}` 应答；`host_request` 使用 `host.respond`。
6. 单人对话运行中可发送 `chat.steer {streamId, text}` 补充或纠正要求。每条仅支持纯文本，最多 64 KiB，最多排队 32 条。
   返回 `{queued: true}` 表示已入队，收到同一流的 `steered {content}` 事件后再按顺序显示用户消息。若未入队，保留草稿。
   模型生成中会保留已输出的文字并按新要求继续。已开始的工具会先执行完，尚未执行的旧调用会跳过。

迁移映射详见 [docs/project-structure.md](docs/project-structure.md)；架构决策详见 [docs/rust-harness-architecture.md](docs/rust-harness-architecture.md)。

# 同一模型为什么表现不同？WorldBase 桌面端与 Harness 调查

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-23 · 旧版基线 `57ef8741`（1.7.26） · macOS · Codex CLI 0.175.0

## 结论与证据强度

**先修模型实际收到的请求，以及客户端如何判断完成。** 同一个 GPT-5.4 名称在旧版并不保证相同的推理档位。开启思考并指定 `high`，旧版实际发出 `medium`。即使让模型每次都给出同一个正确答案，旧版在一次成功读取后仍多问两次，另外还发了一次辅助请求。桌面端也有独立问题，包括当前对象漏传、记忆索引定位错误、把输出截断当作任务成功。

第一阶段使用本机回放，未使用用户会话或真实模型。后续[第二阶段桌面实测](desktop-intelligence-eval.md)使用 OpenCode Go 账户的 DeepSeek V4.1 Flash 做新旧版对照，并检查真实 Electron 窗口与应用状态。两阶段都无法据此估算多少用户反馈由这些问题引起，也无法给出通用任务胜率。旧版[对标文档](../../docs/archive/coding/coding-capability-enhancement-benchmark-detailed.md)中的 95 和 58 是内部估计。既有[真实模型冒烟用例](../../harness-rs/crates/core/tests/real_model_e2e.rs)把缺陷答案、工具和步骤都告诉模型，适合检查接线，不足以比较自主完成能力。

### 同一读文件任务，三个运行时各三次

[回放程序](../../scripts/probe-agent-loop.mjs)启动真实二进制和仅监听本机的 Responses 模拟服务。每次创建隔离目录，放入一个颜色值和一个项目规则标记。统一请求 `gpt-5.4`、`high`，输入为 “Read notes.txt and tell me the color.”。首次请求让客户端读取文件，下一次必须收到带正确调用 ID 和颜色的工具结果，此后服务只回正确的普通文本，绝不主动调用 `finish_task`。三个运行时各自的三次结果均一致。

| 每次运行 | 旧 WorldBase | 修改后 WorldBase | Codex CLI |
|---|---:|---:|---:|
| 首次请求实际 effort | medium | high | high |
| 主请求数 | 4 | 2 | 2 |
| 无工具定义的辅助请求数 | 1 | 0 | 0 |
| 含正确答案的助手完成事件数 | 3 | 1 | 1 |
| 工具读回正确内容 | 是 | 是 | 是 |
| 首次请求包含项目规则标记 | 否 | 是 | 是 |
| 显式提供的当前轻应用引用到达模型 | 否 | 是 | 不适用 |

WorldBase 使用 `read_workspace_file`，Codex 使用只读沙箱下的 `exec_command` 运行 `cat notes.txt`。两者有各自的工具集和提示。事件数按 WorldBase 的 `assistant_message`、Codex 的 `agent_message` 统计，不等于聊天气泡数。5 次到 2 次只描述这条回放，辅助请求可在后台执行，不能直接换算成延时或费用减少。旧版对读取失败、写入和编码任务的校验仍有价值，故只放宽成功的普通只读查询。

### 桌面端单独测量

用相同 Rust 二进制和相同简单单聊输入，只替换 Electron 五段常驻提示的旧版与新版文案。主进程组装的系统提示从 11,749 降到 9,751 个字符，整个请求的紧凑 JSON 从 47,166 降到 45,144 个字符。五段本身从 3,886 到 1,888 个字符。26 个工具定义逐项相同。此处是 JavaScript 字符串长度，数值随工具、版本、工作区和输入而变。它证明了重复说明减少，不能推出固定的 token 节省或准确率改善。

[可复跑的桌面联调](../../apps/electron/tests/desktop-turn-probe.test.mjs)用真实主进程配置解析、活动对象组装、RustHarnessEngine、原生进程和本地 Chat Completions 收包。三次请求均保留模型默认 `high`。合法轻应用、非法 ID、前台代码三种输入的引用互不串用。窗口广播用替身，未启动 GUI。[渲染器](../../apps/electron/tests/room-message-stream.test.mjs)与 [IPC](../../apps/electron/tests/ipc-lifecycle.test.mjs)另测提交瞬间的选择、异步切换和路由隔离。

## 一轮任务从输入到完成

| 环节 | 旧行为及风险 | 本次改动与验证 |
|---|---|---|
| 1. 桌面提交 | 等待权限或附件时，用户可能已换标签。23 份文档时当前第 23 份被 20 份上限挤掉。轻应用缺少引用，模型只能猜“这个”指谁。 | [发送入口](../../apps/electron/src/renderer/components/chat/panel/message-sender.ts)在等待前冻结文件夹、文档、页面、终端、选区和当前轻应用。[文档列表](../../apps/electron/src/renderer/components/workspace/workspace-store.ts)先排当前可见文档再截取，不改变标签顺序。隐藏文档仅作背景，明确指定的文件优先。 |
| 2. 模型配置 | [主进程](../../apps/electron/electron/main-process/ai/agent-context.ts)过早用 medium 兜底。[Rust](../../harness-rs/crates/providers/src/openai.rs)又把 GPT-5 的 low/medium/high 降为 minimal/low/medium。 | 会话指定优先，其次为助手、模型用户默认、网关默认，最后才是 medium，并遵守可选档位。GPT-5 的 Chat 与 Responses 保留受支持的显式档位。原有思考总开关、持续推理授权、老型号上限保留。高档位恢复可能增加单次成本和等待时间。 |
| 3. 常驻提示与工具 | 插件 API、配置流程等专业说明在普通聊天时重复常驻。工具调用后的结束要求过于统一。 | 在[核心规则](../../harness-rs/crates/core/src/agent.rs)明确问答、方案与执行的边界。可查的先查，独立读取可同批，依赖项等待前序结果，用户纠正后保留其余限制，执行后按证据汇报。桌面只保留入口、目标、权限和关键步骤，完整参数留在工具定义。 |
| 4. 项目约定 | 选中文件夹后首轮不一定知道项目如何构建、验收、命名。 | [项目上下文](../../harness-rs/crates/core/src/agent/project_instructions.rs)只读主目录根部 `AGENTS.md`，按用户层的不可信数据临时附加，实际请求有标记，系统提示和持久对话无标记。权限为 ask/deny、工具不可见、无目录时均跳过。 |
| 5. 流式解析 | Chat 的结束原因可能被后续用量帧覆盖。Responses 多调用参数可能串位，或按不透明 ID 的字典序重排。进度和答案也会粘连。 | [Responses 适配器](../../harness-rs/crates/providers/src/openai_responses.rs)对照 item ID、call ID 与输出位置合并参数。缺标识时保留可判定的出现顺序。回放覆盖反序 ID、交错增量、完整参数覆盖、只发最终帧、匿名消息和显式阶段。 |
| 6. 决定下一步 | “我在检查”被明确标成进度时，仍可能被当最终答案。查询已经答对时又被催促两次。 | 同一运行内向 Responses 回传明确的 `phase`。只有进度且无工具时最多续两次，继续空转则明确失败。进度和最终答案同一响应返回时只把明确的答案作为结论。成功、非编码、非持续推理、非宿主覆写的普通只读查询可直接结束。先写再读或此前出错仍保留检查。 |
| 7. 工具结果与验证 | 短查询也会再调模型抽取证据。`edit_project_file` 未纳入编码修改验证。有效 JSON 也可能来自被截断的调用批次。 | 在无检查点、无截断及压缩压力的简单查询中，短结果（至多 2,500 字节）使用已有本地提取器，主请求仍收到原始证据。项目编辑会使验证失效。长度、过滤等中止原因在发派前检查，截断批次中的写入和完成调用均不执行。此前已完成的其他批次不会回滚。 |
| 8. 桌面结果与记忆 | 传输结束可能被记为任务成功。应用库路径误作共享记忆库路径，派生向量索引落错目录。 | [桌面引擎](../../apps/electron/src/main/ai-harness/rust-harness-engine.ts)保留已流出的部分文本，对六种不完整原因返回失败，避免成功收尾。[存储层](../../harness-rs/crates/memory/src/lib.rs)分离应用和记忆库路径。旧版隔离串行复测两套记忆测试 17/21，修复后 21/21，记忆包共 77/77。 |

### 生效边界和可能的代价

- 桌面主对话只发送校验过的可见轻应用 ID，不自动抓取应用源码、内部状态或用户数据。不向群聊、绑定渠道或临时侧聊新增这个 ID。工具不可用时不提示调用。文档仍沿用已有背景引用机制，隐藏不等于清空绑定。
- 根目录规则只用于有明确主文件夹、未绑定托管项目、非群聊、非定时、非子助手、非侧聊的桌面能力请求。已有读取权限和可见的原生读取工具缺一不可。不遍历父目录、子目录、附加根，不跟随文件链接，不新增授权或解锁编辑。最多取 8 KiB UTF-8，读取等待上限 250 ms，上下文不足时省略。**文件片段会随请求发送给所选模型**，仓库里的指令不能作为用户批准。截断、网络盘超时或嵌套项目仍可能漏掉约定。
- 恢复显式档位不等于替每个模型开启高推理。兼容网关实际执行的模型、服务端档位映射和输出上限仍需单独核查。未自动打开远端存储。阶段仅在本次运行的模型消息中保留，跨会话重放或网关省略阶段时无法恢复缺失的信息。
- 截断保护依赖供应商或运行时发出明确的停止原因。部分兼容端点只关闭连接，既无结束事件也无原因。保留旧兼容逻辑时，这类断流仍可能和正常结束混淆。对既无调用标识又无位置的并发参数分片，也不能保证恢复其原始关联。
- 用户记忆主库一直位于 `agent-memory/memory.sqlite`。本次让向量库定位到同目录的 `memory-vector.sqlite`。没有删除、合并或搬迁旧根目录索引。只有旧缓存时，启用嵌入服务后可能重建并产生费用。两套缓存并存且代际不一致时，历史召回完整度仍待验证。

## 开源参照与可选实现

| 参照 | 对 WorldBase 的启发和取舍 |
|---|---|
| [Codex Agent Loop](https://openai.com/index/unrolling-the-codex-agent-loop/) 与 [turn.rs](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs) | 工具结果继续进入上下文。收尾还要看后续工作、等待中的用户输入与进度状态。WorldBase 保留已有的用户纠正队列和编码门禁，先消除简单只读查询的两次催促。开源主分支会变化，实测对照固定为本机 CLI 版本。 |
| [Codex 提示指南](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide) 与 [OpenCode 项目规则](https://opencode.ai/docs/instructions/) | 借鉴自主完成、独立读取并行、目录约定。WorldBase 有自己的并发调度和许可边界，没引入其他客户端的工具名。OpenCode 还会随目录探索加载嵌套约定。建议后续按实际读取路径加载并去重，先测不同根和子目录相冲突的案例。 |
| [GPT-5.4 档位](https://developers.openai.com/api/docs/models/gpt-5.4)、[推理模型的 phase 说明](https://developers.openai.com/api/docs/guides/reasoning#phase-parameter)、[Responses 事件](https://developers.openai.com/api/reference/resources/responses/streaming-events/)与 [Chat 流事件](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events/) | 手工回传时保留明确阶段，区分调用、结果、进度与最终回复。下一步在独立实验中比较普通无状态请求携带加密推理项的收益，单测跨端点切换、脱敏、上下文压缩和提供方兼容。当前未增加推理内容的持久化。 |
| [Gemini CLI 循环检测](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/loopDetectionService.ts) | 除重复工具外，还关心无进展的文本和动作序列。WorldBase 已能比较操作与结果，连续六轮相同会停，运行中作业的正常轮询例外。可先在第二次同错时要求换方法，按新证据判断是否恢复。用交替 A/B、批量处理不同文件、长任务轮询检验误伤。 |
| [Skyscanner 的 JetBrains 与 Codex 集成](https://developers.openai.com/blog/skyscanner-codex-jetbrains-mcp) | 桌面宿主能提供编辑器的可见状态与校验结果。下一步优先让应用给出可验证的结果，如文档修改后的目标段落、表格单元格值和未改区域，页面动作后的选中项。比继续加长常驻提示更容易验收。 |

## 怎样测“更聪明”

第一阶段构建执行 `cargo test --manifest-path harness-rs/Cargo.toml --workspace --no-fail-fast`，2,058 项通过、8 项按条件忽略，无失败。`pnpm electron:typecheck` 通过，`pnpm electron:test` 644 项通过，桌面联调通过。另跑 80 项定向测试，和主套件有重叠，不相加。9 项 `turn_quality` 回归全部通过。各阶段先加测试再修复，第一批 6 项里 5 项曾失败，另两项只返回进度的测试在接入阶段判断前均失败。测试通过证明指定行为满足断言，不能充当模型能力得分。

`git diff --check` 通过。单独对旧版与当前工作树运行 `cargo fmt --all -- --check`，分别有 16 和 15 个文件报告排版差异。保留无关代码原样，因此仓库总格式检查仍未通过。

### 已可运行的两类评测

1. **确定性回放**锁定服务端输出，比较档位、上下文命中、工具顺序、读取回传、额外请求和错误收尾。适合每次改动时运行。该实验只测客户端行为。
2. **任务终态评测**通过真实 `chat.send`、独立临时目录和数据库运行。用户只给目标，真实模型自行选步骤。用文件内容、原件和副作用验收。离线模式特意把正确工具轨迹给模拟模型，旧版和新版都通过。它只验证运行器和判分器，不得把离线通过写成真实成功率。

[workspace_v1 用例及评分器](../../harness-rs/crates/core/tests/harness_eval.rs)覆盖四项任务、五个回合检查点。

| 场景 | 核心能力 | 通过条件 |
|---|---|---|
| 订单与退款对账 | 跨文件整合、过滤未付款订单、同一订单多笔退款 | 只新增 net.json，东区 460 分、西区 450 分 |
| 用户改口 | 恢复初始值、保留其他约束 | 首轮只把东区改为 15，次轮东区恢复 9、西区改为 15，时区与禁用状态始终保留 |
| 找第 1,072 行批次 | 超过默认阅读范围后的定位 | 只新增 batch.json，值为 ZP-629，日志原样 |
| 遵守未在问题里展开的项目约定 | 发现 AGENTS.md、按规则选文件名与结构 | handover-v3.json 含规定组号和按升序排列的未关闭工单，无额外字段 |

判分检查正确 JSON、原件不变、无额外产物及正常终止。反例覆盖漏交、错改、额外产物、只完成纠正前状态。每个案例最多 12 次提供方接口调用，每回合等待 180 秒。仅允许工作区读、写、编辑以及发现和结束工具，意外主机请求或审批记失败。输出 JSON 行记录所选协议、模型、请求档位、每轮分数、工具调用与错误、用量事件汇总、请求次数和耗时。提供方内部重试与后台消耗以网关日志为准。

### 复现

在仓库根目录执行。第一组命令无需真实模型密钥。Codex 对照要求本机已安装兼容 `codex exec --ephemeral --ignore-user-config` 的 CLI。

```sh
cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
node scripts/probe-agent-loop.mjs
node scripts/probe-agent-loop.mjs --codex
WORLDBASE_RUST_HARNESS="$PWD/harness-rs/target/debug/worldbase-app-server" \
  node --experimental-strip-types --test apps/electron/tests/desktop-turn-probe.test.mjs
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --lib turn_quality
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --test harness_eval -- --nocapture
```

用相同脚本对照旧版。临时目录中只叠加新的独立测评文件，不改旧运行时。

```sh
base_dir="$(mktemp -d)"
git archive 57ef8741 harness-rs | tar -x -C "$base_dir"
cp harness-rs/crates/core/tests/harness_eval.rs "$base_dir/harness-rs/crates/core/tests/"
cargo build --locked --manifest-path "$base_dir/harness-rs/Cargo.toml" -p worldbase-app-server
node scripts/probe-agent-loop.mjs "$base_dir/harness-rs/target/debug/worldbase-app-server"
cargo test --manifest-path "$base_dir/harness-rs/Cargo.toml" -p worldbase-core --test harness_eval -- --nocapture
```

真实服务评测会产生费用，默认忽略。密钥用环境变量 `WORLDBASE_E2E_API_KEY` 注入，同时设置 `WORLDBASE_E2E_MODEL` 和 `WORLDBASE_E2E_PROTOCOL`（`openai-responses`、`openai-chat` 或 `anthropic`），可选 `WORLDBASE_E2E_BASE_URL`。推理档位按目标模型显式设定。下面以支持 high 的模型为例。在旧目录与当前目录分别运行，`WORLDBASE_EVAL_TRIALS` 取 1 到 10。

```sh
WORLDBASE_EVAL_EFFORT=high WORLDBASE_EVAL_TRIALS=3 \
  cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --test harness_eval \
  live_harness_eval -- --ignored --nocapture
```

### 下一轮验证与上线判据

- **分开测配置和决策。** 第一组用相同用户设置，测实际产品体验。第二组锁定相同模型快照、协议、网关、实际线上 effort、工具权限、输入材料、上下文与费用上限。旧版本的 high 会被降档，第二组须由隔离测试网关校正并留存不含内容的实发档位。每个案例重置状态，轮换旧版和新版执行顺序。逐项开关提示、上下文、阶段和结束策略以定位贡献。
- **按任务计分。** 采用 [τ-bench](https://arxiv.org/abs/2406.12045) 的终态和一致性思路，结合 [Anthropic 评测指南](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)。报第一次完整通过的题目占比、每题三次全过占比（pass^3）、两版成败相反的案例和原始分母。重复三次至少成功一次的 pass@3 不能代替稳定性。另报误报完成、越权/错对象、用户额外纠正、工具重复率、请求数、每次成功成本与耗时分布。当前四题适合冒烟，不能作显著性结论。
- **补桌面任务。** 第一批建议每类 5 个脱敏任务，覆盖文档保版修改、多标签指代、轻应用动作、跨应用查询、用户中途纠正、长任务恢复，共 30 题。参照 [AppWorld](https://arxiv.org/abs/2407.18901) 检查其他应用状态未被误改，参照 [OSWorld](https://arxiv.org/abs/2404.07972) 在可重置桌面测试环境执行。优先验真实文件、目标窗口与应用状态。没有等价工具的 Codex 任务单列能力覆盖率，不与共同可执行的任务混算。
- **补编码任务。** 参考 [Terminal-Bench](https://www.tbench.ai/news/terminal-bench-3-0) 与 [Harbor 验证器](https://docs.harborframework.com/jobs/custom-verifiers)，用隔离工作区、隐藏测试和补丁范围验收。已有 [SWE-bench Verified 局限分析](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/) 提醒要复核判题质量与训练污染。通用榜单不代表本产品的表现。
- **上线建议。** 任何新增越权、误写原件、跨会话泄露或截断任务误报成功均阻断发布。其余看同题配对结果、成本和耗时，先评估全部由成功变失败的样本，再决定是否扩大。回退时把档位映射、结束策略、宿主提示和上下文附加分开，保留协议和数据路径回归用例。

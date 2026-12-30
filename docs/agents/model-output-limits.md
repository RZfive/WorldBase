# 模型输出与 Bot 运行上限

排查中断时先看停止原因。遇到 `length` 或 `max_tokens`，先查本轮模型请求。遇到 `[TOOL_LOOP]`，查工具回执和运行停滞记录。只有页面或工具内容不全时，查下方的裁剪和预览规则。

## 单次模型请求

Rust Agent 主流程已取消固定的 16,384 token 输出上限。旧值用于给推理和工具参数留空间，复杂任务仍可能在工具参数写完之前达到上限。实际生成长度受模型和接入服务限制。下表路径相对于 [harness-rs/crates](../../harness-rs/crates/)。

桌面端从[模型目录](../../apps/electron/src/main/settings/provider-model-service.ts)读取明确声明的最大输出，保存在对应提供商的 `modelCalibrations[模型名].maxOutputTokens`。[桌面客户端](../../apps/electron/electron/main-process/rust-harness-client.ts)和 [CLI](../../harness-rs/crates/cli/src/profiles/desktop.rs)都会读取该值。上下文窗口由 `modelContextWindows` 单独指定，填写时应采用该接入点实际支持的大小。

如果目录和实际请求不同，还要检查以下两处。

- [桌面设置](../../apps/electron/src/main/settings/settings-store.ts)的通用默认窗口是 100,000。Rust 收不到有效窗口时，`provider_context_window_tokens` 对 Anthropic 默认取 200,000，普通未知模型取 32,000，部分 DeepSeek 型号有单独的回退值。较小的窗口会间接减少可分配的输出。
- [网关兼容记录](../../harness-rs/crates/providers/src/request_repair.rs)保存在数据目录的 `language-compatibility.json`。网关在生成开始前明确拒绝参数时，客户端可据此修正。成功得到完整回复后，按协议、地址、账号和模型复用已验证的限制，重启也有效。单次输入较长造成的剩余空间缩小不会写成永久限制。

| 环节 | 规则 | 文件与检索符号 |
|---|---|---|
| Anthropic | 每轮用上下文窗口扣除完整请求的估算输入和安全余量，再按模型声明的 `maxOutputTokens` 取较小值，作为 `max_tokens`。仅当缺少声明且模型名为 `glm-5.4` 时，代码回退到 128,000。 | `core/src/agent.rs` 的 `model_output_limit`、`core/src/context/budget.rs` 的 `request_output_tokens` |
| OpenAI Chat / Responses | 默认省略可选的输出上限字段。网关明确要求字段或限制数值时，兼容逻辑可补填或调低，并复用已验证的修正。 | `providers/src/openai.rs` 和 `openai_responses.rs` 的 `request_body`、`providers/src/request_repair.rs` 的 `Fix::Output` |
| Anthropic 推理 | 经典模式的 low、medium、high、xhigh、max、ultra 分别请求 2,048、4,096、16,384、24,000、32,000、40,000 tokens。推理和正文、工具参数共用本轮额度，空间不足会调低或省略推理。自适应模式传档位。 | `providers/src/anthropic.rs` 的 `thinking_budget`、`adaptive_effort`，`providers/src/request_repair.rs` 的 `bounded_thinking_budget` |
| 专用请求 | 隔离纯文本任务的内部预算最多 4,096，压缩摘要为 512–2,048，语义提取为 512，记忆整理为 8,192。实际请求字段取决于协议。 | `core/src/agent.rs` 的 `isolated_text`、`summary_output_budget`，`core/src/context/track_b.rs` 的 `TRACK_B_MAX_OUTPUT_TOKENS`，`core/src/memory_compaction.rs` 的 `request` |

例如，模型窗口为 1,000,000、估算输入为 43,528、安全余量为 8,192 时，可用空间为 948,280。若该模型最大输出为 128,000，Anthropic 请求就填 128,000。安全余量按窗口的 1/32 计算，通常为 256–8,192，剩余空间很小时最多取其一半。[Anthropic Messages 接口](https://platform.claude.com/docs/en/api/messages/create)要求填写 `max_tokens`。[智谱公布的 GLM-5.4 能力](https://docs.bigmodel.cn/cn/update/new-releases)为 1M 上下文，最大输出 128K。

## 上下文、工具与存盘

| 环节 | 规则 | 文件与检索符号 |
|---|---|---|
| 历史压缩 | 规划时按窗口的 1/3 预留输出，最多 8,192 tokens。扣除预留和安全余量后，可用输入的 62% 和 82% 分别是后台准备和正式压缩的阈值。本轮请求会重新计算可生成空间。 | `core/src/agent.rs` 的 `model_token_budget`、`core/src/context/budget.rs` 的 `TokenBudget::new` |
| 工具回传 | 30,000 字符以内直接返回，超过后压缩或裁剪。超过 100,000 字符且有存储目录时尝试保存完整结果，默认保留 24 小时。 | `core/src/agent.rs` 的 `bound_tool_result`、`core/src/tool_results.rs` 的 `DEFAULT_TOOL_RESULT_MAX_AGE` |
| 分页与报告 | 工作区文件每次最多读取 2,000 行，另受字节和内容预算约束。子 Agent 的结果每页 4,096 字符。Rust 定时任务报告附带的助手文本保留末尾 20,000 字符。 | `tools/src/compat_tools.rs` 的 `MAX_RETURN_BYTES`、`core/src/subagents.rs` 的 `result_page`、`core/src/agent.rs` 的 `append_scheduled_output` |
| 桌面端外部 CLI | 回答保留末尾 24,000 字符。隔离的 Claude Code 任务收到截断标志或过长的完整回答时会报错。 | [local-agents/runtime.ts](../../apps/electron/src/main/local-agents/runtime.ts) 的 `MAX_OUTPUT_CHARS` |
| Bot 验收 | 文件匹配只检查前 1 MiB，JSON 比较在文件超过 1 MiB 时失败。标准输出和错误输出各限 64 KiB，HTTP 正文限 256 KiB。 | [bot-acceptance.ts](../../apps/electron/src/main/long-term-goals/bot-acceptance.ts) 的 `MAX_FILE_BYTES`、`MAX_COMMAND_OUTPUT_BYTES`、`MAX_HTTP_BODY_BYTES` |
| Bot 交接 | 任务和上下文各限 8,000 字符，摘要限 4,000 字符，最多转交 2 跳。 | [bot-handoffs.ts](../../apps/electron/src/main/long-term-goals/bot-handoffs.ts) 的 `MAX_TASK_LENGTH`、`MAX_CONTEXT_LENGTH`、`MAX_SUMMARY_LENGTH`、`MAX_HOP` |

## 什么时候续跑，什么时候停止

[桌面 Bot](../../apps/electron/src/main/long-term-goals/bot-run.ts)和普通会话共用 [Rust 主循环](../../harness-rs/crates/core/src/agent.rs)。一次模型回复可包含多次工具调用。单个任务没有固定的工具调用总数或分段次数上限。

- 普通模式每完成 **128 批工具调用**，就尝试压缩上下文并自动进入下一段。压缩来源覆盖本轮仍在使用的消息，即使它们超过常规历史查询的 400 条。压缩摘要被截断时用本地记录恢复。全量历史可通过 `recall_context` 检索。已完成的步骤、写入保护和停滞检测随同一运行保留。这里的续跑发生在执行进程内，退出应用仍会中断当前运行。
- 遇到**输出截断**（`length` 或 `max_tokens`）时，丢弃整批未执行的提案，提醒模型把下一步拆小。连续没有新结果时最多补发 2 次，获得新成功回执后恢复次数。独立纯文本任务沿用自己的返回格式检查。用户中止、拒绝授权、内容过滤或达到费用预算时，不借续跑绕过限制。
- [工具恢复逻辑](../../harness-rs/crates/core/src/agent/tool_recovery.rs)通过比较实际参数和结果**判断是否停滞**，忽略调用编号、页面采集时间等。连续 3 批相同成功结果或 2 批相同错误后拦截原样重复的提案。交替循环、持续失败等连续 4 批无进展时发出提示，持续 12 批时停止。连续拦截 4 次仍不调整的提案也会停止。新的成功回执可解除停滞。逐个复核不同文件、正常等待后台命令或读到新输出可以继续。
- 至少有 8 个不同路径的文件各自在一次调用中完整读出后，下一次模型请求会附上**进度计数**，包括本次指令后的完整读取路径数和工作区写入成功次数。分页、截断、失败和重复读取不增加该路径数。页面批量操作会在发出前检查动作数组，避免执行缺少步骤的提案。
- 普通模式**连续 8 小时没有新有效结果**时才会超时。单独启用的[持续推理](../../harness-rs/crates/providers/src/openai_responses.rs)仍有 24 小时服务期限。两者均扣除受管本地 CLI 的执行等待时间。
- **模型辅助提取**只在当前上下文达到后台准备阈值等条件下启用。已生成摘要不会持续触发请求，短回执和代码写入等使用本地规则。压缩摘要和辅助提取仍可能消耗模型额度。

## 内部浏览器与界面

- [页面工具](../../apps/electron/src/main/ai-host/agent/tools/tool-active-page.ts)的 `sanitizeSnapshot` 默认最多返回 8,000 字符的交互快照正文。[内置浏览器](../../apps/electron/src/renderer/components/app/BrowserWebView.vue)生成快照时最多取 12,000 字符、96 个交互元素、64 个表单字段。需要更长正文可用 `extract` 配合 `offset` 和 `max_chars` 分段读取。
- 浏览器组件的 `extract` 单次默认 60,000 字符，正数上限 200,000，传 0 时上限为 1,000,000。返回给模型时仍受工具回传预算约束。`PAGE_WAIT_TIMEOUT_MAX_MS` 限制页面等待最长 40 秒，`SCREENSHOT_MAX_TIMEOUT_MS` 限制截图最长 30 秒，`MAX_ACTION_DEPTH` 限制批量操作嵌套深度为 4。
- [命令详情](../../apps/electron/src/main/ai-harness/tool-run-details.ts)的 `commandFields` 仅保留前 16,384 个字符用于显示，超出时标记 `textTruncated`。这不会缩短实际执行的命令。
- [执行动态](../../apps/electron/src/renderer/components/chat/layout/BotActivityFeed.vue)的 `visibleSteps` 默认只显示最近 4 步，[输出文件](../../apps/electron/src/renderer/components/chat/layout/BotOutputFiles.vue)的 `visible` 默认显示前 6 项，均可展开。[文件历史](../../apps/electron/src/main/long-term-goals/bot-run-files.ts)按每轮文件清单的 JSON 编码大小保留，UTF-8 上限 256 KiB，超出时标记 `outputFilesTruncated`。去重后的写入路径记录另有 256 KiB 预算。工作区扫描最多 5,000 项，快照最多 32 个文件、合计 16 MiB。这些存储限制不会停止工具执行。

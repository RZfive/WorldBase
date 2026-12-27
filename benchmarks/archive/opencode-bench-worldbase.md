# OpenCode Bench × WorldBase 适配与运行

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

本文说明 `worldbase coding` headless 子命令、opencode-bench 的 `worldbase` adapter，以及本地单任务/全量运行与结果汇总脚本。文档只列出环境变量名，不包含任何真实密钥。

## 1. `worldbase coding`（headless 编码/基准子命令）

实现位于 `harness-rs/crates/cli/src/coding.rs`，命令名为 `worldbase coding`（不是 `worldbase bench`）。

```sh
cargo build --manifest-path harness-rs/Cargo.toml -p worldbase-cli
harness-rs/target/debug/worldbase coding --help
```

主要参数：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--workspace <DIR>` | `.` | 任务工作区绝对/相对路径，运行时转成绝对路径传给 `workspaceRoot` |
| `--prompt <TEXT>` / `--prompt-file <FILE>` / stdin | stdin | 三者互斥；省略 `--prompt` 和 `--prompt-file` 时从标准输入读取，避免命令行超长 |
| `--model <ID>` | 必填 | 被测模型 ID |
| `--protocol <openai-chat\|openai-responses\|anthropic>` | `openai-chat` | 供应商协议，分别构造 `OpenAIProvider` / `OpenAIResponsesProvider` / `AnthropicProvider` |
| `--base-url <URL>` | 供应商默认 | 兼容端点地址 |
| `--api-key-env <ENV>` | `WORLDBASE_E2E_API_KEY` | API key 所在环境变量；默认变量缺失时兼容回退 `OPENCODE_API_KEY` |
| `--data-dir <DIR>` | 独立临时目录 | store（`app.sqlite`）、`plugins/` 及运行数据目录；同时把进程 `WORLDBASE_HOME` 指向该目录，不污染真实 `~/.the-world` |
| `--auto-approve` / `--no-auto-approve` | 开启 | 默认无人工批准；无人值守下 `autoApprovePermissions=true`，路径工具/常规命令自动放行，毁灭性命令仍拒绝 |
| `--allowed-tools <comma-list>` | Lean coding 集合 | 默认 `read_workspace_file,write_workspace_file,edit_workspace_file,patch_workspace_file,list_workspace_files,glob_workspace,grep_workspace,run_shell_command,get_command_status,manage_todo_list`；显式传入覆盖 |
| `--timeout-secs <N>` | `1200` | 20 分钟（与 opencode-bench 外层超时一致）；超时发送 `chat.abort` |
| `--output <FILE>` | 无 | 同时把 JSON 报告落盘 |
| `--json` | 关闭 | stdout 输出单个紧凑 JSON 对象；不开时打印格式化 JSON（指定 `--output` 且未指定 `--json` 时只写文件） |

运行方式复用 `worldbase-core` 的 `Hub` + dispatcher：独立 `Store::open`、`Hub::new_with_plugins_root`、`set_custom_provider`、`conversation.create`、订阅 `hub.event_tx`、向 `chat.send` 传入扁平 context：

```json
{
  "conversationId": "<id>",
  "text": "<prompt>",
  "workspaceRoot": "<absolute workspace>",
  "allowedToolNames": ["<lean tools>"],
  "autoApprovePermissions": true,
  "authMode": "strict",
  "subagents": { "mode": "off" }
}
```

事件处理：`ToolCall`/`ToolResult`/`AssistantMessage` 写入 `actions`（工具结果摘要限长并脱敏 API key/常见密钥环境变量）；`Usage` 事件累计 `input`/`output`/`cost` 并计 `requests`；`PermissionRequest` 自动 `chat.respond` deny 并记录，`HostRequest` 自动 `host.respond` 错误并记录，均不会挂起；收到 `Done`/`Error` 或超时后结束。`done=false`（Error/超时/事件通道丢失）时仍输出 JSON，同时向 stderr 写摘要并以退出码 1 结束；正常完成退出码 0。

JSON 输出字段（`--json` / `--output`）：

```json
{
  "done": true,
  "stop_reason": "end_turn",
  "error": "optional, omitted on success",
  "elapsed_ms": 12345,
  "actions": ["tool_call:read_workspace_file", "tool_result:read_workspace_file:ok:..."],
  "usage": { "input": 1000, "output": 200, "cost": 0.0 },
  "tool_calls": 3,
  "tool_errors": 0,
  "requests": 4
}
```

## 2. OpenCode Bench adapter

- 本地交付副本：`.tmp/opencode-bench`（默认从已有本地克隆复制/复用，不覆盖原克隆）。
- 适配文件：`.tmp/opencode-bench/src/agents/worldbase.ts`，模板同源文件为 `scripts/opencode-bench-worldbase-adapter.ts`。
- 注册：`.tmp/opencode-bench/src/agents/index.ts` 注册 `worldbase` agent；`BENCH_AGENT=worldbase` 时不会 import/启动 `opencode.ts` 的顶层 `createOpencode()`，非 worldbase 时仍动态 import 原 opencode agent。
- `models` 列表包含：`deepseek-v4.1-flash`、`opencode/deepseek-v4.1-flash`、`opencode-go/deepseek-v4.1-flash`。
- `run(model, prompt, options)` 通过 stdin 传入 prompt，调用：

```sh
${WORLDBASE_BENCH_BIN:-harness-rs/target/debug/worldbase} coding \
  --workspace <options.cwd> \
  --json --auto-approve \
  --model <去 opencode/opencode-go 前缀后的 ID 或 WORLDBASE_BENCH_MODEL> \
  --protocol openai-chat \
  --base-url ${WORLDBASE_E2E_BASE_URL:-https://opencode.ai/inference/go/openai/v1} \
  --api-key-env WORLDBASE_E2E_API_KEY \
  --allowed-tools <Lean 集合>
```

解析 stdout JSON 并返回 `{ actions, usage: { input, output, cost } }`；非零退出、无效 JSON 或 `done=false` 时抛出错误，错误文本包含脱敏后的 stderr 摘要，不输出密钥。`cleanup` 为空操作。

说明：本地克隆实际 `cli.ts` 使用 `--task`（README 的 `--eval` 已过时），任务 ID 是 `src/tasks/` 下的文件夹名；`github/run.ts` 接收 `AGENT`/`MODEL`/`TASK`/`RESULT_PATH` 并写入单任务结果 JSON，因此脚本使用 `bun run github/run.ts` 逐任务落盘。

## 3. 7 个任务

脚本 `--list-tasks` 会列出：

- `datadog-lambda-python`
- `helix-db-cli-update`
- `helix-db-cli-update-blocking`
- `sentry-product-trial-banner`
- `sentry-uptime-detector`
- `sst-opencode-formatting`
- `sst-opencode-session-rename`

## 4. Lean 工具与 OpenCode 配置对齐

`worldbase coding` 默认使用 Lean coding allowed tools（见上表），并固定传入 `autoApprovePermissions: true`、`authMode: "strict"`、`subagents: {"mode":"off"}`，与无人值守 OpenCode Bench 的自动批准/无子代理环境等价；权限引擎对常规 workspace 路径/命令自动放行，毁灭性命令与越界路径仍拒绝，权限/宿主反向请求全部自动应答不挂起。

## 5. 环境变量

- `WORLDBASE_E2E_API_KEY`：被测模型 key（OpenCode Go）；CLI 默认变量缺失时可回退 `OPENCODE_API_KEY`。
- `WORLDBASE_E2E_BASE_URL`：被测模型 base URL，默认 `https://opencode.ai/inference/go/openai/v1`。
- `WORLDBASE_E2E_MODEL`：被测模型真实 ID，默认 `deepseek-v4.1-flash`（脚本会传给 adapter 的 `WORLDBASE_BENCH_MODEL`；也可用 `WORLDBASE_BENCH_MODEL` 直接覆盖）。
- `OPENCODE_API_KEY`：判官/OpenCode Zen 调用（`src/zenModels.ts`）；评分阶段需要，缺失会失败。
- `OPENCODE_ZEN_BASE_URL`：可选，判官 Zen base URL，默认 `https://opencode.ai/zen/v1`。
- `WORLDBASE_BENCH_BIN`：覆盖 worldbase 可执行文件路径（默认 `harness-rs/target/debug/worldbase`）。
- `WORLDBASE_BENCH_DIR`：opencode-bench 克隆目录，默认 `.tmp/opencode-bench`。
- `WORLDBASE_BENCH_RESULTS_DIR`：结果目录，默认 `.tmp/opencode-bench-results`。
- `WORLDBASE_BENCH_SOURCE`：已有本地 opencode-bench 克隆路径，用于离线复制到 `.tmp/opencode-bench`。

## 6. 命令

```sh
# 准备二进制、克隆/注入 adapter、修补 index.ts（不发起模型请求）
node scripts/opencode-bench-worldbase.mjs --prepare

# 查看实际任务
node scripts/opencode-bench-worldbase.mjs --list-tasks

# 单任务（示例）
node scripts/opencode-bench-worldbase.mjs \
  --task sst-opencode-session-rename \
  --model opencode-go/deepseek-v4.1-flash

# 全量 7 个任务（顺序执行）
node scripts/opencode-bench-worldbase.mjs \
  --task all \
  --model opencode-go/deepseek-v4.1-flash

# 对已有结果做本地汇总（无需模型调用）
node scripts/opencode-bench-worldbase.mjs --summarize
```

脚本行为：

1. 检查 `WORLDBASE_BENCH_BIN`（默认 `harness-rs/target/debug/worldbase`），缺失或指定 `--build` 时执行 `cargo build --manifest-path harness-rs/Cargo.toml -p worldbase-cli`；`--skip-build` 可禁用。
2. `.tmp/opencode-bench` 缺失时优先从 `WORLDBASE_BENCH_SOURCE` 或 `$TMPDIR/opencode/opencode-bench` 等已有本地克隆复制（排除 `.git`/`node_modules`/`dist`，若源有 `node_modules` 则建立链接；无本地源时才 `git clone anomalyco/opencode-bench`）。
3. 注入 `src/agents/worldbase.ts` 并幂等修补 `src/agents/index.ts`。
4. 每个任务调用 `bun run github/run.ts`，设置 `BENCH_AGENT=worldbase`、`AGENT=worldbase`、`MODEL=<agent model>`、`TASK=<task id>`、`RESULT_PATH=<results>/<safe-model>__<task>.json`、`WORLDBASE_BENCH_BIN`、`WORLDBASE_BENCH_MODEL`、`WORLDBASE_E2E_BASE_URL`。
5. 结果落盘到 `.tmp/opencode-bench-results/<safe-model>__<task>.json`，并本地汇总生成 `summary.json`（含逐任务 score/usage/duration 与按 `agent/model` 分组的平均分、平均 usage、平均耗时；不额外调用汇总模型）。

单任务结果 JSON 字段（来自 `github/run.ts` / `Eval.Result`）：

```text
task, model, agent,
score: { final, base, penalty },
scoreDetails: [{ criterion, weight, average, variance, judges: [{ score, rationale, judge }] }],
actions: string[],
usage: { input, output, cost },
duration
```

## 7. 已知限制

- 被测模型必须在 adapter `models` 中；`deepseek-v4.1-flash` 的三个写法已加入，其它模型需扩展 `models` 或使用 `WORLDBASE_BENCH_MODEL`。
- 本地克隆的 `src/eval.ts` 设定每次 `Eval.run` 外层超时 `20min`，`withRetries` 配置 `retries: 3`；README 宣称的“3 episodes”与当前源码不一致（当前源码是 3 次重试而非 3 次独立 episode 循环）。脚本每个任务调用一次 `github/run.ts`，需要多 episode 时应在上层循环并区分结果文件名。
- 脚本默认顺序执行，不使用并发；无本地克隆且需要 `git clone`/`bun install` 时需网络与依赖安装，本交付验证未执行网络安装。
- `--allowed-tools` 显式覆盖时至少需要一个工具名；空字符串会报错以避免意外放开全部工具。
- 真实计费模型/判官调用不在本次离线验证范围内：CLI 单测使用 `MockProvider`，adapter 用本地假二进制验证 spawn/stdin/JSON/脱敏，真实运行留给验收环境。

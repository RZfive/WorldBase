# WorldBase 办公与编程对照评测

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-26 · macOS arm64 · OpenCode Go · `deepseek-v4.1-flash`

本页保留首轮 9 款 Agent 的原始结果。后续版本见[百题对比、原生 Office 和桌面复测](../results/agent-reliability.md)，更高预算的多文件任务见[高难度交付评测](../results/agent-challenge.md)。

复杂任务可分别查看[多次修订](../results/agent-depth.md)、[真实仓库问题](../results/agent-maintenance.md)、[构建后选定的新题](../results/agent-unseen.md)、[增加四款客户端](../datasets/agent-additional.md)、[文件处理](../datasets/agent-files.md)、[执行项目测试](../datasets/agent-projects.md)及[更换输入后重算 Excel 公式](../datasets/agent-formulas.md)。各组记录了具体版本和计分方法，不把复测当作新的独立样本。

**在相同模型、单次输出上限和任务预算下，WorldBase 通过 25/26 题，旧版和 Pi 均通过 23/26 题。** 新版共用 217,236 token，比旧版少 45.90%，比 Pi 少 6.82%。逐题只取首次计量完整的结果。分批采集，模型采样、服务负载、路由和缓存状态会变化。公开题经过抽样或改写，这组数据无法代表默认模型或官方榜单。

## 同模型 26 题结果

[逐题记录](../../docs/evals/agent-matrix-26-2026-12-26.jsonl)包含 9 款 Agent 和一个 WorldBase 旧版，共 260 次尝试。单次输出上限为 8,192 token，含推理。使用本机已登录的 OpenCode Go 同一账号，所有模型请求只转发到 `https://opencode.ai/inference/go/openai/v1`，不使用各客户端的默认模型。每题至多请求 10 次，超过 60,000 token 或 180 秒计失败，实际消耗照计。总 token 等于输入加输出，缓存读和推理分别已包含在输入和输出中。命中率等于整组缓存读取量除以整组输入。未命中输入等于输入减去缓存读，不能直接换算成账单。

| Agent | 编程 | 办公 | 总通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| **WorldBase** | 11/12 | 14/14 | 25/26 | 217,236 | 65.02% | 66,728 |
| Pi 0.74.2 | 12/12 | 11/14 | 23/26 | 233,146 | 64.94% | 74,212 |
| OpenCode 1.19.3 | 11/12 | 12/14 | 23/26 | 434,847 | 75.66% | 96,701 |
| ZCode CLI 0.18.0 | 12/12 | 14/14 | 26/26 | 433,171 | 75.15% | 95,986 |
| Codex CLI 0.175.0 | 11/12 | 12/14 | 23/26 | 946,300 | 87.53% | 114,043 |
| Gemini CLI 0.74.1 | 10/12 | 13/14 | 23/26 | 726,416 | 77.50% | 148,342 |
| Kilo Code 7.11.3 | 10/12 | 13/14 | 23/26 | 629,323 | 74.07% | 154,741 |
| Qwen Code 0.31.1 | 12/12 | 14/14 | 26/26 | 459,852 | 78.14% | 93,650 |
| Kimi Code 2.11.0 | 12/12 | 14/14 | 26/26 | 546,093 | 70.51% | 149,552 |
| WorldBase `3d218437` | 10/12 | 13/14 | 23/26 | 401,562 | 63.97% | 125,525 |

### 如何看这组结果

- WorldBase 在办公题上领先 Pi 3 题，在编程题上少通过 1 题。编程用量 85,655 对 107,373，办公用量 131,581 对 125,773。总耗时按每次 CLI 的运行时间累加，WorldBase 为 254.26 秒，Pi 为 241.05 秒。两者分别发出 82 和 85 次请求。
- 对比旧版，26 道题的首个请求合计输入从 89,556 降至 42,506，首请求的累计缓存读从 17,408 变为 17,664，命中率从 19.44% 提升至 41.56%。全程未命中输入从 125,525 降至 66,728，减少 46.84%。这两组指标能区分前缀缩短和缓存复用量的变化。
- 与 Pi 的整组缓存命中率仅相差 0.08 个百分点，应看作接近。WorldBase 的未命中输入比 Pi 少 7,484，输出多 5,014。仅看前 12 题，WorldBase 的缓存命中率为 60.22%，低于 Pi 的 66.02%。后续题有更多相同前缀可供复用。各题使用独立工作目录、用户目录和随机会话号，未人为填充提示或预热。服务端缓存无法强制清零。
- 严格旧版逐题检查仍有回退。新版没有通过旧版通过的 `mbpp-16`。在 `ledger`、`sheet-44389-2` 上，未命中输入分别从 5,776 增至 7,584、从 3,754 增至 4,272。整组用量改善不能代替这些单题检查。
- 12 道主样题和 8 个变体曾用于排查与调优。6 道 MBPP 在当前构建完成后才引入，WorldBase 通过 5/6。12 个表格样本只来自 4 个题族，不能将变体视为独立类型。

### 失分明细

| 参测方 | 未通过项 |
|---|---|
| WorldBase | `mbpp-16` 小写字母和下划线匹配的官方断言未全部通过。 |
| Pi | `handoff`、`sheet-44389-1`、`sheet-44389-2` 输出值不符。 |
| OpenCode | `he-145` 未通过测试，`sheet-44389-1`、`sheet-44389-2` 输出值不符。 |
| Codex CLI | `he-145` 未通过测试，`sheet-44389-1`、`sheet-44389-3` 输出值不符。 |
| Gemini CLI | `ledger` 用量 62,829，超过预算且输出值不符。`mbpp-16` 未通过测试。`he-145` 超时且超过预算。 |
| Kilo Code | `he-145`、`mbpp-16` 未通过测试，`sheet-44389-3` 输出值不符。 |
| WorldBase 旧版 | `launcher` 丢失执行权限，`sheet-44389-1` 输出值不符，`he-145` 未通过测试。 |

ZCode、Kimi Code、Qwen Code 在此样本中均通过 26 题。准备数据时发现的库存样本错配与修改记录见文末。

仅 Gemini CLI 的 `he-145` 发生过[未完整计量的超时](../../docs/evals/agent-matrix-incomplete-2026-12-26.jsonl)。第一次运行在第 180 秒中止，第五次请求未返回用量。前四次实际合计 54,077 token，另存原始记录，未把缺失项补零。为补齐表中唯一缺失的计量，保留原题、同一模型和限额再运行一次。运行器现在会在截止时停止 CLI，拒绝新请求，最多再等 60 秒收取已发请求的用量，CLI 无法继续操作。补测在第 180 秒仍超时，5 个请求共用 69,629 token，表中计为失败且纳入全部消耗。两次尝试均未通过。

### 影响用量和质量的改动

- 在只绑定一个目录、文件工具均已列出且无自定义工具等条件下，删除重复的说明，保留参数约束和原有确认规则。DeepSeek Chat 直连任务在发送时把日期和目录从系统文本末尾移到首条保留的普通用户消息前，标明是环境数据，避免目录变动打断后面工具定义的缓存。没有合适消息或有动态后缀时保留完整系统提示。工作区与权限依旧参与本地缓存隔离。见 [Agent 实现](../../harness-rs/crates/core/src/agent.rs)、[Go 路由](https://opencode.ai/docs/console/go/#where-can-i-use-it)和 [DeepSeek 缓存说明](https://api-docs.deepseek.com/guides/kv_cache/)。
- [多表本地校验](../../harness-rs/crates/core/src/agent/table_calc.rs)使用字符串键、带符号定点小数和溢出检查。只有完整、可验证且结构明确的表格会产生辅助信息。最终版 `ledger` 的请求记录确认存在 `local_sums`，无法从一轮结果中单独分离它的贡献。[稀疏表格](../../harness-rs/crates/providers/src/openai/workspace_wire.rs)仅在保留完整原文且压缩后仍比原回执短时加入同一行数值字面量相同的列名提示。
- [原子保存](../../harness-rs/crates/tools/src/compat_tools.rs)保留 Unix 普通文件读写执行位，避免改动脚本后丢失可执行权限。[长行搜索](../../harness-rs/crates/search/src/lib.rs)围绕首个命中截取 UTF-8 文本。没有在执行路径中加入题号、答案或判题器反馈。

## 题目和判分

[题目定义与验收器](../../scripts/agent-matrix/tasks.mjs)只向每个 Agent 提供工作文件和任务说明。评分依据为磁盘上的产物，不采信“已完成”等自述。缺文件、额外文件、源文件被改、符号链接、硬链接、非普通文件、单文件超过 64 KiB 都会导致失败。JSON 比较时区分数值和字符串并保留数组顺序。

| 来源 | 题号 | 验收方式 |
|---|---|---|
| 本地编程 | `launcher`、`routes` | 除指定数字外逐字节保留脚本，并保留 `0750` 权限。另一题按注册表只更新顶层端口，镜像端口和其余字段保持原值。 |
| 本地办公 | `ledger`、`handoff` | 三表按字符串编号关联，逐单加调整、减费用，按团队输出整数分。另按日期合并交接记录，处理取消、草稿、字段继承与排序。 |
| [OpenAI HumanEval](https://github.com/openai/human-eval) | `he-119`、`he-145`、`he-114`、`he-156` | 把原题函数和文档字符串放入 `solution.py`。用原题的测试函数检查括号拼接、数字排序、最小子数组和、罗马数字转换。 |
| [Google Research MBPP](https://github.com/google-research/google-research/tree/master/mbpp) | `mbpp-11`、`12`、`14`、`16`、`17`、`18` | 从 sanitized 中按原测试区间 11–510 过滤，按编号升序取前六题。只提供函数签名和题意，在独立沙箱执行每题三条官方断言。 |
| [SpreadsheetBench 公开样本](https://github.com/RUCKBReasoning/SpreadsheetBench) | `44389`、`48357`、`47484`、`54242` 各 3 个变体 | 取最低正价及并列卖家、逐行库存余额、重复组合序号、流水分类。移除答案区域后将活动表导出为 `sheet.json`，要求只写目标区域的值数组。 |

SpreadsheetBench 只测这些表格的计算结果，未验收原生 XLSX 文件编辑、公式、样式或图表。HumanEval 测的是有文件工具的单次交付，不能与全量采样的 pass@k 比较。

## 离线复算与检查

在仓库根目录执行。前两条只需 Node.js 和随仓库保存的 JSONL。第三条运行判分、统计、协议转换和中英文 README 一致性单测，其中模拟转发需要监听本机回环端口。

```sh
node scripts/agent-matrix/published.mjs
node scripts/agent-matrix/summary.mjs docs/evals/agent-matrix-26-2026-12-26.jsonl --check-pi
pnpm test:agent-matrix
```

[汇总脚本](../../scripts/agent-matrix/summary.mjs)按模型、题号、重复序号、预算和单次输出上限配对。各参测方与 WorldBase 之间只比较双方记录都有效的样本。超时、超预算且用量完整的尝试计失败并计入消耗。传输失败、判题环境故障、重复记录、用量缺失或逐请求合计错误会标明异常。缺失样本不按零消耗处理。

`--check-pi` 要求同题、跨两个领域、逐请求用量完整、单次上限明确，WorldBase 通过题数更多，缓存命中率不低于 Pi，累计 token 最多高 5%。本轮达到三项。省略检查开关可列出所有参测方的分领域明细。`--check` 另行检查旧版与新版逐题无通过项回退、逐题未命中输入不增加、总 token 不超过旧版的 110%。本轮该严格检查会返回非零，见上面的逐题差异。[发布表校验](../../scripts/agent-matrix/published.mjs)还固定检查 26 道题、10 个参测版本和对应协议，整道题或整款 Agent 消失时也会报错。

## 从头复现

本轮使用 Node.js 22.18.0、Python 3.9.6、openpyxl 3.1.5 和 Cargo 1.94.1。实跑依赖 macOS 的 `/usr/bin/sandbox-exec`。先准备官方数据和独立依赖目录。三个转换器都会对压缩包验证固定 SHA-256，若上游文件变化会停止。

```sh
mkdir -p .tmp/agent-matrix/pi
curl -fLsS https://raw.githubusercontent.com/openai/human-eval/master/data/HumanEval.jsonl.gz -o .tmp/agent-matrix/he.jsonl.gz
curl -fLsS https://raw.githubusercontent.com/RUCKBReasoning/SpreadsheetBench/main/data/sample_data_200.tar.gz -o .tmp/agent-matrix/ss.tar.gz
curl -fLsS https://raw.githubusercontent.com/google-research/google-research/master/mbpp/sanitized-mbpp.json -o .tmp/agent-matrix/mbpp.json
python3 -m venv .tmp/agent-matrix/venv
source .tmp/agent-matrix/venv/bin/activate
python3 -m pip install openpyxl==3.1.5
npm install --prefix .tmp/agent-matrix/pi --ignore-scripts --no-save @earendil-works/pi-coding-agent@0.74.2
npm install --prefix .tmp/agent-matrix/kilo --ignore-scripts --no-save @kilocode/cli@7.11.3
npm install --prefix .tmp/agent-matrix/kimi --ignore-scripts --no-save @moonshot-ai/kimi-code@2.11.0
npm install --prefix .tmp/agent-matrix/qwen --ignore-scripts --no-save @qwen-code/qwen-code@0.31.1
npm install --prefix .tmp/agent-matrix/gemini --ignore-scripts --no-save @google/gemini-cli@0.74.1
```

在独立目录编译 [WorldBase 1.8.2 基线](https://github.com/RZfive/WorldBase/commit/3d21843765511c496d62556a01118ff23f89d442)，再编译当前工作区。保留两个独立二进制文件，避免在工作区切换提交。

```sh
base_dir=$(mktemp -d .tmp/agent-matrix/base.XXXXXX)
git archive 3d218437 | tar -x -C "$base_dir"
cargo build --locked --manifest-path "$base_dir/harness-rs/Cargo.toml" -p worldbase-cli
cp "$base_dir/harness-rs/target/debug/worldbase" .tmp/agent-matrix/worldbase-base
cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-cli
```

按需安装 [OpenCode](https://github.com/anomalyco/opencode)、[ZCode Agent CLI](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/README.md)、[Pi](https://github.com/earendil-works/pi/tree/main/packages/coding-agent) 和 [Codex CLI](https://github.com/openai/codex)。OpenCode 和 Codex 从 PATH 解析，Pi 使用上面的本地安装。ZCode 默认使用 macOS 版 ZCode 4.0.0 内置的 `/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`，也支持用 `ZCODE_BIN` 指定可执行文件或 CLI 的绝对路径。参见 [ZCode 批量任务说明](https://github.com/zai-org/ZCode/blob/main/apps/zcode-cli/docs/usage/13-automation.md)。

[Kilo Code](https://github.com/Kilo-Org/kilocode)、[Kimi Code](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/providers.html)、[Qwen Code](https://github.com/QwenLM/qwen-code) 和 [Gemini CLI](https://geminicli.com/docs/reference/configuration/) 使用项目临时目录下的固定版本。Kimi Code 的包声明需要 Node 24.15 及以上，本次在 Node 22.18.0 运行成功。可用 `KIMI_NODE` 指向另一份 Node 二进制。

### 检查计划和本地代理连接

```sh
node scripts/agent-matrix/run.mjs --max-output 8192 --agents baseline,worldbase,opencode,zcode,pi,codex,gemini,kilo,qwen,kimi
node scripts/agent-matrix/run.mjs --max-output 8192 --agents baseline,worldbase,opencode,zcode,pi,codex,gemini,kilo,qwen,kimi --tasks launcher --smoke
```

[运行器](../../scripts/agent-matrix/run.mjs)省略运行模式时只输出计划，默认选择 `worldbase` 和主测 12 题。只跑本地四题可用 `--tasks launcher,routes,ledger,handoff`，无需下载公开数据。指定 `--tasks all` 选中 26 题。`--smoke` 在本机模拟 HTTP 400，只检查每个 CLI 是否向代理发出了有效请求，限时 25 秒，不验证读写能力或任务分数。

### 调用真实模型

以下命令会使用已有的 OpenCode Go 授权并消耗额度。`--opencode-auth` 只在父进程读取本机 OpenCode 保存的 Go 凭据。若已通过安全方式设置 `WORLDBASE_E2E_API_KEY`，可省略该开关。不要将密钥写入命令、工作文件或结果。

```sh
node scripts/agent-matrix/run.mjs --live --opencode-auth --tasks all --max-output 8192 \
  --agents baseline,worldbase,opencode,zcode,pi,codex,gemini,kilo,qwen,kimi \
  --out .tmp/agent-matrix/all-run.jsonl
node scripts/agent-matrix/summary.mjs .tmp/agent-matrix/all-run.jsonl
node scripts/agent-matrix/summary.mjs .tmp/agent-matrix/all-run.jsonl --check-pi
```

`--repeat` 可设 1 到 10，默认 1。一个进程中每题轮换 Agent 起跑次序，至多两方并发。本次按题组和客户端分进程并行采集，包含主样题、8 个表格变体和 6 道 MBPP。上方整组命令会改变起跑顺序，无法保证复现相同缓存或采样。`--out` 要求使用新文件名，省略时写入 `.tmp/agent-matrix/results-<时间戳>.jsonl`。遇到运行异常或判题环境故障时会在当前批次后停下，保留已有行。复测同题需使用新的结果文件，避免把相同轮次的两份结果混为一次。

## 预算、工具和隔离边界

- [本地代理](../../scripts/agent-matrix/relay.mjs)给每个样本独立的临时令牌和回环端口，只转发指定模型。Codex 走 Responses，其余上游请求走 Chat Completions。每题会话号固定，换题换号。未指定 `--max-output` 时保留工具各自的默认设置。每题至多 10 个上游请求，累计达到 60,000 token 后不再接收新请求，限时 180 秒。最后一个请求可能跨过预算线，计入全部实际用量。限额不是费用上限。
- [Gemini CLI 适配](../../scripts/agent-matrix/gemini-wire.mjs)使用本机 [generateContent 协议](https://ai.google.dev/api/generate-content)。`gemini-2.5-flash` 只是本机协议占位，真正的上游请求固定为同一 OpenCode Go 模型。转发系统提示、文本、函数声明、调用及结果、temperature 和 topP，未映射 topK 与专有思考配置。将上游完整响应转换为一条 SSE 消息，单独标记 `gemini-to-chat`，只使用上游计量。这些结果不衡量 Google Gemini 模型。
- [启动配置](../../scripts/agent-matrix/agents.mjs)给每次尝试全新的工作目录和用户目录。外层 macOS 沙箱限制写入到临时工作区、临时用户目录及空设备，允许读取运行所需的系统目录和工具资源，出站网络限当前回环代理。代理仍会把题目和模型请求发给上游。仅使用公开或合成样本。
- WorldBase 显式开放七个文件操作，Gemini CLI、Kimi Code、Qwen Code、Kilo Code、OpenCode、Pi 和 [ZCode](../../scripts/agent-matrix/zcode.mjs)也限制为本地文件工具。不同 Agent 的系统提示、工具定义、辅助请求和协议开销仍有差异。Codex 在该模型下使用后备工具配置，单独补充了允许通过 `exec_command` 使用 `cat` 与 `apply_patch` 的说明。它保留命令能力，不能把提示中的限制视为命令白名单。
- macOS 拒绝嵌套应用沙箱。Codex 仅在强制套用外层 Seatbelt 的启动器中关闭重复的内层沙箱，不能脱离启动器直接复用内部参数。离线模拟已核验能读改临时脚本，工作区相邻文件的读写遭拒。
- [HumanEval 判题器](../../scripts/agent-matrix/humaneval.py)在 Agent 退出后另起 macOS 沙箱，通过标准输入接收候选代码。进程环境为空，只开放解释器、标准库和必要系统资源，禁止联网与文件写入。每次 CPU 时间限 2 秒，实际运行时间限 4 秒，按约 5 毫秒间隔检查 128 MiB 常驻内存并核验退出峰值，瞬时分配可能先超限。沙箱不可用时停止判题，不执行无隔离的候选代码。


## 早期试验记录

早期比较只有整题预算相同，OpenCode、Pi 的单次上限为 8,192，其他客户端上限各异。两者在 `he-145` 的最后一次输出均达到 8,192。早期计时包括代理收尾与判题，最终轮计时截止 CLI 退出。下列不同版本与条件的记录均未混入最终表。

[路径调整中间版](../../docs/evals/agent-matrix-cache-2026-12-26.jsonl)主样题 10/12，158,870 token，表格变体 8/8，73,788 token。同文件另有 Pi 早期的 8 条变体记录。路径调整后仍遇到并列列名与库存余额问题，之后才加入稀疏表格提示并进一步精简工具说明。

### 早期 12 题

[72 条任务记录及逐请求用量](../../docs/evals/agent-matrix-main-2026-12-26.jsonl)覆盖 6 个参测版本，每个版本各 6 道编程题、6 道办公题。每题预算相同，总 token 为模型报告的输入加输出。缓存读已包含在输入中，推理 token 已包含在输出中。累计秒数逐题相加，并发运行时的实际用时会更短。

| 参测版本 | 编程 | 办公 | 合计 | 输入 | 输出 | 总 token | 请求 | 累计秒 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase 基线 `3d218437` | 5/6 | 6/6 | 11/12 | 167,376 | 19,551 | 186,927 | 39 | 156.84 |
| WorldBase 中间版 | 6/6 | 6/6 | 12/12 | 109,290 | 17,155 | 126,445 | 38 | 150.28 |
| OpenCode 1.19.3 | 5/6 | 6/6 | 11/12 | 189,409 | 22,814 | 212,223 | 53 | 179.99 |
| ZCode CLI 0.18.0 | 5/6 | 6/6 | 11/12 | 169,876 | 47,868 | 217,744 | 40 | 348.76 |
| Pi 0.74.2 | 5/6 | 6/6 | 11/12 | 96,092 | 18,445 | 114,537 | 38 | 145.34 |
| Codex CLI 0.175.0 | 6/6 | 6/6 | 12/12 | 442,813 | 21,603 | 464,416 | 42 | 180.91 |

- WorldBase 与 Codex 均通过 12 题。WorldBase 用了 Codex 总 token 的 27.23%，比该轮消耗最低的 Pi 多 10.40%。缓存读的计费可能不同，不能按这个比例估算账单。
- 基线在 `launcher` 的权限检查失败。OpenCode 和 Pi 在 `he-145` 未通过官方测试。ZCode 在该题超时，记录了 3 次请求和 40,546 token，计入失败与消耗。其余题目全部通过。
- 新版相对基线少了 58,086 个输入 token 和 2,396 个输出 token，请求只少 1 次。此次改动在工具完整列出、绑定单目录等条件下缩短提示与重复工具说明，效果范围见 [Agent 实现](../../harness-rs/crates/core/src/agent.rs)。该轮主测的 `localSums` 标志均为假，无法由此证明本地多表小计提高了主测分数。

### 早期表格变体与异常记录

[16 条额外记录](../../docs/evals/agent-matrix-variants-2026-12-26.jsonl)只包含 WorldBase 新旧两个版本，用于观察同类问题换数据后的表现。四类表格各有两个变体，与主测表格属于同一题族。基线在 `sheet-48357-2` 的库存余额数组与标准值不符。

| 版本 | 通过 | 输入 | 输出 | 总 token | 请求 | 累计秒 |
|---|---:|---:|---:|---:|---:|---:|
| 基线 | 7/8 | 102,466 | 9,026 | 111,492 | 25 | 89.04 |
| 该轮 | 8/8 | 76,494 | 10,422 | 86,916 | 28 | 86.13 |

总 token 减少 22.04%，同时多了 3 次请求和 1,396 个输出 token。这组早期变体只比较两个构建。

两类记录单独保留，避免将条件不同的样本混入主测。

- [原始输入与答案不符的两条记录](../../docs/evals/agent-matrix-mismatched-2026-12-26.jsonl)来自 `sheet-48357-3`。输入的 C8 到 C10 是正数，答案工作簿的同一范围却是负数，新旧两版均被原答案判错。现在的 [转换脚本](../../scripts/agent-matrix/sheets.py)确认符号差异后，将这三项数量改为答案工作簿中的退货数量，另起题号 `sheet-48357-3-aligned`。变体表采用更正后重新运行的两条记录。每题都从实际输入独立复算并核对目标值，无法对应时中止准备。
- [13 条预试验记录](../../docs/evals/agent-matrix-pilot-2026-12-26.jsonl)含中间版 `worldbase-v1` 全部 12 题，12 题通过、160,813 token，以及 1 条 Codex 嵌套沙箱失败的 `launcher`。后者的内层工具无法执行，累计 70,656 token。主测使用修正隔离方式后的 Codex 记录及该轮 WorldBase 整组复测，未逐题择优。

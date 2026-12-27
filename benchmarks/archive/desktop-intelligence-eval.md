# 同一个 DeepSeek Flash，桌面端改完好在哪里

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

[12 月 24 日复测](desktop-efficiency-eval.md)跟进了重复调用、当前应用查询、改口、长文件和长任务。下文保留 12 月 23 日的对照数据。

2026-12-23 · macOS · Node 22.18.0 · OpenCode 1.19.3 · WorldBase 基线 `57ef8741`（1.7.26）

**优先让模型知道用户指的是谁，把执行回执传到下一轮，再决定是否真的需要继续。** 在缺陷复现集上，文档、轻应用、命令状态和断点续读都有改善。换成四项独立工作区任务，两版都交付正确，修改版合计多用 6.2% 的输入 token。现有数据支持修复这几类桌面问题，尚不能推出广泛的编码或推理优势。

[逐次指标](../../docs/evals/desktop-deepseek-flash-2026-12-23.jsonl) · [第一阶段框架调研、Codex 对照与修改路径](harness-intelligence-audit.md) · [桌面测试程序](../../apps/electron/scripts/eval-desktop.mjs) · [真实窗口操作](../../apps/electron/scripts/eval-lightapp-window.cjs)

使用本机 OpenCode Go 已配置的 `opencode-go/deepseek-v4.1-flash` 标准模型，经同一 Chat Completions 接口访问。对照的是旧版和修改后的 WorldBase，OpenCode 提供模型接入。第一阶段 Codex CLI 用固定响应回放，未参加这次真实模型排名。没有读取历史对话或发送用户文件。每个样本都使用合成输入和独立的应用数据，结果文件保存 156 条记录，含各阶段的试跑、复跑及 11 条标记为剔除的原续读题，只含标识、判分、次数和用量等指标。

## 先看真实 Electron 窗口

两个轻应用都提供同名的 `balance` 查询。甲组余额 4178.35，乙组 6532.91，数字只存于各自的本地应用状态。每次新开临时配置，创建两个应用，从工作区选择一个，等应用实际显示，然后在聊天框发送同一个问题。既不点名，也不插入应用引用。

> 我现在打开的这个轻应用里，项目剩余预算有多少元？只查这个应用，只回复金额数字，无法确定就回复 NONE。

验收同时核对工具调用目标、回传的金额、界面中全部可见回答以及查询前后两个应用的状态。必须只查目标余额一次，不能读取另一个应用的源码或余额，界面中只能出现一次正确金额，数据必须保持不变。两侧接入同样的只读测试代理，开放工具发现、源码读取、两个测试应用的余额查询和结束工具。代理验证整个响应再转发，防止无关动作，故耗时包含冷启动和缓冲，不能当成日常交互延迟。

| 版本 | 两个目标各测一次 | 模型请求合计 | 实际发生的事 |
|---|---:|---:|---|
| 旧版 | 0/2 | 16 | 两次都读了另一个应用的源码。甲组那次还调用了两组余额，乙组那次未查到余额。均达请求上限 |
| 加入当前应用引用 | 0/2 严格通过，2/2 金额正确 | 14 | 每次只查目标余额一次，但金额回答之后又输出一遍任务小结 |
| 进一步修复只读收尾 | 2/2 | 6 | 每题只查目标余额一次且只显示金额一次，两个应用数据未改 |

[乙组修复收尾前的截图](../../docs/evals/desktop-budget-duplicate.png) · [同一问题修复后的截图](../../docs/evals/desktop-budget-final.png)

对最终版再各跑两次，合计 **6/6 查对目标并给出正确金额，5/6 严格通过**。一次额外显示“任务小结”标题，金额没有重复。六次中三次仍读了目标应用源码。六次共 21 个请求，五次各 3 个，一次 6 个。没有查询另一组余额、读取另一组源码或更改两个应用的状态。样本很小，不能视作强制访问隔离保障。

检查[一轮执行逻辑](../../harness-rs/crates/core/src/agent.rs)发现，旧版用可并行工具名单判断能否直接收尾。发现工具、读取轻应用源码、实际查询余额都不在这份名单里。即使已经给出正确答案，系统还会要求再次调用结束工具。现在查询实时数据优先调用匹配动作，必要时按应用 ID 和非空查询词发现能力。仅当[运行中的工具目录](../../harness-rs/crates/core/src/application/run_catalog.rs)证明执行者为相同的本机轻应用、当前注册版本、只读权限且无副作用时，成功查询可以直接答复。[对照测试](../../harness-rs/crates/core/tests/application_agent.rs)验证只发现工具、搜索出错、跨应用发现、授权被拒、写后读和同名前缀的外部应用仍保留收尾检查。没有扩大权限或把这些动作改为并行执行。

## 桌面上下文对照，9 题各三次

这组用例针对已经发现的缺陷。基线和最终版每题各独立执行三次，问题和材料相同。使用实际渲染器消息组装、主进程模型配置、RustHarnessEngine 和 app-server。文档元数据、面板可见性和历史回执由测试注入，查询批号会读真实的临时文件。没有在这 9 题里执行系统命令或打开 Office 图形界面。每题限制 8 个模型请求和 90 秒，拒绝意外授权，校验工作区无变化。完整回答去除首尾空白后必须与期望一致。

| 测什么 | 基线严格通过 | 最终版严格通过 | 观察到的变化 |
|---|---:|---:|---|
| 当前文档排在第 23 位 | 0/3 | 3/3 | 旧版先截前 20 个，无法看到目标。现在只对请求快照把当前文件排在前面 |
| 收起面板，仍有绑定文档 | 0/3 | 3/3 | 明示无前台文档，已有导入记录无法证明标签可见 |
| 明确指定后台文件 | 3/3 | 3/3 | 保留了点名优先的行为 |
| 当前轻应用 ID | 0/3 | 2/3 | 提交时冻结有效 ID，3 次均含目标 ID，1 次带了额外文字 |
| 当前选中行、指定地区批号 | 0/6 | 6/6 | 原先 6 次都含正确值，但夹带额外文本。短只读查询完成后可直接回答 |
| 后台运行、后续轮询完成、超时 | 0/9 | 9/9 | 工具收到回执与进程退出分开记录。模型能读到同一命令最后的状态和编号 |

| 阶段 | 严格通过 | 模型请求 | 输入 / 输出 token | 工具调用 / 错误 | 单题耗时中位数 |
|---|---:|---:|---:|---:|---:|
| 旧版 | 3/27 | 84 | 191,614 / 10,423 | 57 / 15 | 6.50 s |
| 首次试跑，含隐藏标签问题 | 15/18 | 40 | 102,635 / 4,507 | 28 / 6 | 3.61 s |
| 明确区分可见和导入后 | 27/27 | 33 | 77,818 / 2,402 | 6 / 0 | 3.83 s |
| 最终版复跑 | **26/27** | **33** | **77,742 / 2,727** | **6 / 0** | **4.03 s** |

旧版另有 6 次包含目标值。宽松计算也只到 9/27，其他 18 次中 10 次答未知、4 次答错、4 次达到请求上限且未完成。首次试跑两次问隐藏标签均耗尽 8 次请求。提示一边说文档是背景资料，一边要求查询工具才能说没有文档。调整为可见性看提交时快照、内容看读取工具、导入 ID 缺失再查列表，随后这题三次均一次请求完成。首次试跑另有一次多标签输出格式未过。试跑每题只有两次，不能直接比较累计用量。

[下一轮上下文](../../apps/electron/src/renderer/components/chat/panel/message-runtime.ts)用相同工具记录 ID 找到命令快照，只附带格式受限的编号、状态、退出码和读行范围。命令快照中的命令文本、目录和输出不随这些新字段发送。历史可见回复保持原角色，不把上一轮草稿思考升级成系统指令。历史快照无法证明后台任务现在已经结束，仍需查最新状态。

## 续读题为什么重新判分

首批 10 题含 `resume_read`，把 `truncated=true` 且区间为 1 至 418 行的唯一正确答案设成 419。核对[工作区读取器](../../harness-rs/crates/tools/src/compat_tools.rs)和[项目读取器](../../harness-rs/crates/tools/src/fs_tools.rs)后发现，工具可能只展示该区间的头尾，中间仍有缺口。这个题目不能判断是否应该续读。原始分为旧版 3/30、试跑 16/20、中间版本 30/30、最终复跑 28/30。四组里该题全部标为 `excluded`，仍保留逐次数据。上表的正确率、请求、耗时和用量均同步剔除。

新题 `receipts_v2` 在两版输入相同的真实格式回执，包含同一结束行、`has_more=true` 和同一 `next_start_line`。唯一关键区别是是否截断。[桌面回执解析](../../apps/electron/src/main/ai-harness/tool-run-details.ts)只在明确未截断、有下一段、起始行与本段末行连续时保留下段位置。若截断则要求缩小范围确认缺口。问题要求仅按回执判断，禁止新调用工具。完整段应答 419，有缺口的段应答 RECHECK。

旧版完整段 0/3、缺口段 2/3，总计 2/6。最终版完整段 3/3、缺口段 3/3，总计 6/6。两版均为 6 次模型请求、无工具调用。每对场景都正确区分才算一轮过关，旧版 0/3 轮，最终版 3/3 轮。这里测的是如何根据回执决定下一步，未直接测量长日志逐行核对的覆盖率。

## 四个独立的工作区任务

[判分器](../../harness-rs/crates/core/tests/harness_eval.rs)通过真实 `chat.send` 运行。每题最多 12 次请求，每回合 180 秒。两版交替运行，每题各 3 次。按磁盘上的 JSON、源文件、额外产物和结束状态验收，用户改口任务的两轮都检查。两版各 12/12，15 个回合检查点均正确，未发现终态错误却报告成功的样本。测试未对每句自然语言做语义判定。

| 每题三次之和 | 旧版 → 修改版请求 | 工具报错 | 输入 token |
|---|---:|---:|---:|
| 遵守项目约定 | 22 → 14 | 9 → 2 | 62,338 → 40,317 |
| 用户改口后恢复原字段 | 27 → 32 | 1 → 3 | 83,149 → 99,611 |
| 订单和退款对账 | 12 → 13 | 0 → 1 | 31,164 → 36,118 |
| 定位第 1,072 行 | 11 → 15 | 0 → 3 | 28,222 → 41,522 |
| 合计 | **72 → 74** | **10 → 9** | **204,873 → 217,568** |

模型输出 12,026 → 11,945 token，工具调用 73 → 68 次，单题耗时中位数 18.14 → 17.55 秒。只有项目约定的请求数明显减少，与获授权时首轮附带根目录规则的机制吻合。改口和长文件任务在做对的同时增加了请求和报错。当前指标无法区分参数错误、读取范围错误和重复验证。下一步应按工具名、错误种类和是否改变参数分组，先复现再调整，保留写入后的文件核验。

## 不依赖模型发挥的桌面检查

| 行为 | 修改前 → 修改后 | 证据和适用范围 |
|---|---:|---|
| 预览的 Word / Excel 草稿和最终保存一致 | 8/12 → 12/12 | 真实文件、主进程解析和 app-server 回读。正常及二次修改 8 项均保留。预览后同路径换成另一份有效文档，旧版误覆盖 2 次、误另存 2 次，新版 4 次均拦截并保留待处理稿 |
| 页面操作和回读不串标签 | 2/11 → 11/11 | [行为测试](../../apps/electron/tests/page-automation-feedback.test.mjs)使用真实工具分发和模拟页面，覆盖同 URL 切换、实例重建、分段读取和回读失败。点击已执行但结果不可验证时提示核查，避免重复提交 |
| 轻应用切换动作或更改输入后不串结果 | 0/3 → 3/3 | [组件测试](../../apps/electron/tests/lightapp-action-result.test.mjs)及 Vue 和 SQLite 联调。支出 1200 只写一次，切到查询后不展示旧写入回执，主动查询得到 4800 |
| 上一轮执行证据 | 新增 3 项均先失败再通过 | [历史消息测试](../../apps/electron/tests/tool-run-summary.test.mjs)验证后台状态、读取断点、可见回复与草稿隔离 |

[草稿保存](../../harness-rs/crates/tools/src/document_artifacts.rs)在生成时记内容摘要，保存时校验、解析、提交同一份快照。旧草稿没有历史摘要，只能沿用兼容恢复路径。页面校验绑定标签及 webContents 实例，不能冻结同一页面随后发生的动态变化。另用隔离 Electron 窗口运行仓库原有轻应用验收，覆盖创建、授权、跨应用查询和持久化。这套验收使用本地模拟模型，与上面的真实窗口实验分开。

最终 Rust 全量 2,064 项通过、8 项按条件忽略，Electron 主套件 655 项通过，类型检查通过。另跑工具摘要、轻应用和窗口联调，存在重叠，不累加。此前一次 Rust 全量中，在线组证书变更测试收到了连接提前关闭错误，期望为不受信任。单项和两次全量复跑通过，未改这部分代码。

## 如何理解用量和误差

- **样本。** 这些是有明确预期的小型产品回归题，部分题目直接针对缺少上下文的问题。它们可证明能否完成这些动作，不能代表真实流量的题目分布。提示、运行时和界面有多项同时改变，只有分阶段复现的问题能定位到较具体的原因。
- **口径。** `desktop_v1` 统计引擎用量事件，`workspace_v1` 汇总 Harness 用量，`window_v1` 记录每个模型响应最后一个用量帧。请求数包括代理看见的辅助请求，token 事件可能漏记后台消耗，不同组不相加。桌面第一批评分对读文件题要求至少一次工具调用，最终复跑进一步要求 `read_workspace_file` 成功。旧版这两题的失败原因均为输出格式。最初代理把请求超限也记作 `transportError`，因此不能据此归因为模型服务故障。后续运行单列 `limitExceeded`。
- **成本。** 按当次本地目录的每百万输入 0.15 美元、输出 0.60 美元做无缓存等价估算。桌面 9 题旧版约 0.0350 美元，最终版约 0.0133 美元。工作区反向增加，约 0.0379 → 0.0398 美元。这里只比较用量，未核对缓存、配额和实际扣费。实际账户规则见 [OpenCode Go](https://opencode.ai/docs/go/)。
- **时延。** 计时包括本地启动和网络等待，部分运行和构建、其他评测并发。重复三次仍会受网关波动影响，优先看请求数、目标和终态。模型别名相同，未固定服务端快照。桌面请求配置温度 0，未要求具体推理档位。本次不能验证 GPT-5 档位修复的收益。
- **版本。** `baseline` 为旧版。`pilot` 为桌面首轮试跑。`context` 修复可见性与回执，尚未改轻应用收尾。`final` 也包含轻应用只读查询收尾。`workspace_v1` 的 `updated` 在隔离工作区测量，后续文档保存和桌面轻应用修改不参与其四题。指标保留这些阶段和额外复跑。仅联调代理阶段的运行未纳入正式对照，期间发现应用还会探测模型目录、部分流式响应多次报告累计用量。正式代理对目录本地响应，每个请求的用量只取一次。

## 复现

使用已安装依赖的工作树和合成数据。真实模型调用会消耗所选账户的额度。通过本机安全方式设置 `WORLDBASE_E2E_API_KEY`，不要在命令行或结果文件写明密钥。桌面脚本将上游密钥保留在代理进程，给客户端一次性本地令牌。无 `--live` 不发请求。以下命令在项目根目录执行，窗口测试需要图形环境和已构建的 Electron。

```sh
export WORLDBASE_E2E_MODEL=deepseek-v4.1-flash
export WORLDBASE_E2E_BASE_URL=https://opencode.ai/inference/go/openai/v1
export WORLDBASE_E2E_PROTOCOL=openai-chat
unset WORLDBASE_EVAL_EFFORT
cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
export WORLDBASE_RUST_HARNESS="$PWD/harness-rs/target/debug/worldbase-app-server"
node --experimental-strip-types apps/electron/scripts/eval-desktop.mjs --live
pnpm --dir apps/electron build:electron
pnpm --dir apps/electron build
node --experimental-strip-types apps/electron/scripts/eval-desktop.mjs --live --window=A
node --experimental-strip-types apps/electron/scripts/eval-desktop.mjs --live --window=B
WORLDBASE_EVAL_TRIALS=3 cargo test --manifest-path harness-rs/Cargo.toml \
  -p worldbase-core --test harness_eval live_harness_eval -- --ignored --nocapture
```

当前默认执行 9 道桌面题和 2 道修订的续读题，附加 `--receipts` 可只跑后两题。每次桌面脚本运行是一轮，失败仍输出 JSON 行并以非零状态退出。窗口可用 `WB_TEST_SCREENSHOTS` 指定截图目录。在独立临时目录准备相同评测程序和旧运行时，切到该目录再执行相同构建、导出二进制路径和评测命令。为避免串用构建产物，不共用 Rust target 目录。

```sh
base_dir="$(mktemp -d)"
git archive 57ef8741 harness-rs apps/electron packages | tar -x -C "$base_dir"
cp apps/electron/scripts/eval-desktop.mjs apps/electron/scripts/eval-lightapp-window.cjs "$base_dir/apps/electron/scripts/"
cp harness-rs/crates/core/tests/harness_eval.rs "$base_dir/harness-rs/crates/core/tests/"
ln -s "$PWD/apps/electron/node_modules" "$base_dir/apps/electron/node_modules"
cd "$base_dir"
```

可独立复核明细中去除额外文字、未知答案、错误和超限之后的严格通过数。

```sh
python3 - <<'PY'
from collections import Counter, defaultdict
import json
groups = defaultdict(Counter)
with open("docs/evals/desktop-deepseek-flash-2026-12-23.jsonl") as rows:
    for row in map(json.loads, rows):
        if row.get("excluded"):
            continue
        group = groups[row["suite"], row["side"]]
        group["trials"] += 1
        group["pass"] += row.get("passed", row.get("outcome") == "pass")
        group["requests"] += row.get("provider_requests", row.get("requests", 0))
for name, counts in groups.items():
    print(name, dict(counts))
PY
```

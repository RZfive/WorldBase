# JavaScript 和工作簿的首次交付

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-26 · macOS arm64 · OpenCode Go · `deepseek-v4.1-flash`

这组题检验同一个客户端换语言、换数据后，能否一次交出正确文件。WorldBase 使用 [C35 构建](agent-reliability.md#还原实测源码)。在这组实测开始前固定了可执行文件、12 个题号、9 款客户端、试题包和[运行代码摘要](../../docs/evals/agent-unseen-2026-12-26/manifest.json)。每个组合只启动一次，共 108 次。与[允许修订的 20 道难题](agent-challenge.md)和[开发用百题](agent-reliability.md)分开计分。

## C35 的 12 道新题

九款客户端共通过 100/108 次，全部收到完整用量。C35 通过 10/12，Pi、ZCode CLI 和 Kimi Code 通过 12/12。C35 在借贷状态更新题未通过整组单测，十个月汇总题的三份结果均有值不符。其他十题全部通过。判题器只保留失败类别，因此无法确定是哪条断言或哪一个数值导致失败。

办公题每题含三份独立输入，三份全对才得分。单份列只帮助定位差错，退出状态仍可能使整题失分。

[逐题明细](../../docs/evals/agent-unseen-2026-12-26/comparison.csv) · [逐次请求用量](../../docs/evals/agent-unseen-2026-12-26/first.jsonl)

| Agent | JavaScript | 办公整题 | 办公单份 | 首交 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 5/6 | 5/6 | 15/18 | 10/12 | 224,051 | 56.39% |
| Pi | 6/6 | 6/6 | 18/18 | 12/12 | 155,234 | 63.32% |
| OpenCode | 5/6 | 6/6 | 18/18 | 11/12 | 241,822 | 69.49% |
| ZCode CLI | 6/6 | 6/6 | 18/18 | 12/12 | 339,748 | 68.98% |
| Codex CLI | 5/6 | 6/6 | 18/18 | 11/12 | 546,206 | 81.34% |
| Gemini CLI | 4/6 | 6/6 | 18/18 | 10/12 | 393,965 | 67.87% |
| Kilo Code | 5/6 | 6/6 | 18/18 | 11/12 | 355,900 | 74.44% |
| Qwen Code | 5/6 | 6/6 | 18/18 | 11/12 | 272,331 | 67.84% |
| Kimi Code | 6/6 | 6/6 | 18/18 | 12/12 | 438,601 | 67.92% |

| Agent | 请求 | 输入 | 其中缓存读取 | 输出 | 未通过的题号和原因 |
|---|---:|---:|---:|---:|---:|
| WorldBase | 41 | 177,053 | 99,840 | 46,998 | `js-rest-api` (tests)、`book-177-6` (value) |
| Pi | 38 | 130,997 | 82,944 | 24,237 | — |
| OpenCode | 49 | 208,519 | 144,896 | 33,303 | `js-rest-api` (tests) |
| ZCode CLI | 40 | 275,359 | 189,952 | 64,389 | — |
| Codex CLI | 42 | 496,034 | 403,456 | 50,172 | `js-rest-api` (tests) |
| Gemini CLI | 41 | 354,172 | 240,384 | 39,793 | `js-rest-api` (tests)、`js-tournament` (tests) |
| Kilo Code | 52 | 326,373 | 242,944 | 29,527 | `js-rest-api` (tests) |
| Qwen Code | 37 | 234,727 | 159,232 | 37,604 | `js-rest-api` (tests) |
| Kimi Code | 42 | 359,021 | 243,840 | 79,580 | — |

### 借贷状态更新的歧义

在整理结果时发现，`js-rest-api` 的用户示例让同一个交易对手同时出现在两个方向的余额表里。原始测试要求反向交易先抵消，覆盖部分抵消、恰好归零、超过原余额三种情况。说明没有明确写出这一规则。参考实现通过全部断言，六款客户端没有通过该题，记录不能说明它们是否因为同一原因失败。

主表保留全套 12 题。事后排除这题时，WorldBase C35 和 Gemini CLI 各为 10/11，其他七款客户端各为 11/11。这个数字只说明单题影响，不改变正式分数和用量。

## C44 与 Pi 的整组复测

WorldBase 为 10/12，Pi 为 11/12。C44 收到本地分组数据后，`book-177-6` 的三份交付物仍然全部数值不符，Pi 也在这题失分。`js-rest-api` 上 C44 有两次输出截断，达到 10 次请求上限，文件也没有通过全部断言。这一题使用 117,777 token，占 C44 本组总用量的 40.4%。C44 整组缓存命中率比 Pi 高 1.16 个百分点，所用总 token 也更多。

这组任务的原始结果已经可见。复测使用同一版题面、判题器和预算，两款客户端各重跑全部 12 题，交替先后，每题仍只提交一次。新增通过和退步均相对各自首轮统计。采样和缓存可能波动，不能分离每项改动的作用。

[复测清单](../../docs/evals/agent-unseen-2026-12-26/c44.json) · [复测逐请求记录](../../docs/evals/agent-unseen-2026-12-26/c44.jsonl) · [核对脚本](../../scripts/agent-matrix/retest.mjs)

| Agent | 首轮 | 复测编程 | 复测办公 | 办公单份 | 复测整题 | 新增通过 | 退步 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase C44 | 10/12 | 5/6 | 5/6 | 15/18 | 10/12 | — | — | 291,468 | 70.28% |
| Pi | 12/12 | 6/6 | 5/6 | 15/18 | 11/12 | — | `book-177-6` | 155,385 | 69.12% |

### 额外诊断

在复测之后，又以相同预算对 C44 的两道失分题各单独启动一次，用来定位问题。[两次诊断的计量](../../docs/evals/agent-unseen-2026-12-26/diagnose-c44.jsonl)单独保留。汇总任务仍未通过，在这次诊断的写入回执中，三份输出各有 9 个本应为数字零的格子被填成了空值。借贷题这一次在截断后恢复，5 次请求后通过。不能据此推断前几次的程序具体在哪条断言上出错。两项都不替换原始得分。

## C45 与 Pi 的整组复测

WorldBase C45 通过 11/12，Pi 通过 10/12。两者的编程均为 5/6，失分题是同一道借贷题。WorldBase 本轮在这题用了 5 次请求，无长度截断，仍有断言未通过。办公部分，WorldBase 交付的 18 份输出全对，Pi 为 17/18。三份月表整题的三次请求依次记录到读取、写入和结束，没有出现写后纠错提示的标记，不能将这次得分归因于单一改动。缓存命中率方面，WorldBase 高 11.95 个百分点，总用量多 129,143 token。

这组任务的原始结果已经可见。复测使用同一版题面、判题器和预算，两款客户端各重跑全部 12 题，交替先后，每题仍只提交一次。新增通过和退步均相对各自首轮统计。采样和缓存可能波动，不能分离每项改动的作用。

[复测清单](../../docs/evals/agent-unseen-2026-12-26/c45.json) · [复测逐请求记录](../../docs/evals/agent-unseen-2026-12-26/c45.jsonl) · [核对脚本](../../scripts/agent-matrix/retest.mjs)

| Agent | 首轮 | 复测编程 | 复测办公 | 办公单份 | 复测整题 | 新增通过 | 退步 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase C45 | 10/12 | 5/6 | 6/6 | 18/18 | 11/12 | `book-177-6` | — | 285,602 | 73.72% |
| Pi | 12/12 | 5/6 | 5/6 | 17/18 | 10/12 | — | `js-rest-api`、`book-177-6` | 156,459 | 61.77% |

## C47、Pi 与 OpenCode 复测

WorldBase C47 在本组复测中首交 12/12，Pi 10/12，OpenCode 11/12。三款这次都通过了借贷状态更新题和十个月汇总题。Pi 在锦标赛和矩形计数题失分，OpenCode 在 `book-71-30` 有数值不符。WorldBase 比 Pi 多用 43.86% 的 token，缓存命中率高 15.76 个百分点。首轮 Pi 是 12/12，单轮成绩有波动。

首轮、增减均按各客户端在 C35 时期的首次提交计算。WorldBase 和 Pi 交替运行，OpenCode 按单独预登记的清单补测。三款各重新提交全部 12 题，沿用原有模型、题面、时限、请求和用量上限。题目和历史失分已经公开，复测只能说明在这些题上的表现。

| Agent | 首轮 | 复测编程 | 复测办公 | 办公单份 | 复测整题 | 新增通过 | 退步 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase C47 | 10/12 | 6/6 | 6/6 | 18/18 | 12/12 | `js-rest-api`、`book-177-6` | — | 224,004 | 68.46% |
| Pi | 12/12 | 4/6 | 6/6 | 18/18 | 10/12 | — | `js-tournament`、`js-rectangles` | 155,712 | 52.70% |
| OpenCode | 11/12 | 6/6 | 5/6 | 15/18 | 11/12 | `js-rest-api` | `book-71-30` | 281,085 | 71.52% |

[双客户端清单](../../docs/evals/agent-unseen-2026-12-26/c47.json) · [双客户端记录](../../docs/evals/agent-unseen-2026-12-26/c47.jsonl) · [OpenCode 清单](../../docs/evals/agent-unseen-2026-12-26/opencode-c47.json) · [OpenCode 记录](../../docs/evals/agent-unseen-2026-12-26/opencode-c47.jsonl) · [核验代码](../../scripts/agent-matrix/retest-opencode.mjs)

## 如何判分

每题一分。编程题要求所有单测通过，办公题要求三个输入分别交出正确文件。还必须在限时和预算内正常结束，且上游用量可核对。只读文件按字节保护，不得增加文件、创建链接或写入不合法的 UTF-8。每个文件上限 64 KiB。办公单文件列只反映文件结果，允许查看一个错误是否影响整组，不折算为分数。改动输入或越界的题整组不给文件分。

每个客户端在全新的临时目录中工作，只能看到题面、说明、起始文件和自己的操作结果。没有上次对话、答案、判题反馈或第二次提交。按[预定顺序](../../scripts/agent-matrix/unseen.mjs)交替执行编程和办公题，每题轮换第一个启动的客户端，同时最多两个。[运行器](../../scripts/agent-matrix/run-unseen.mjs)保留已启动的失败记录。中断后仅继续后面的组合。

每题上限 360 秒、10 个模型请求、180,000 token。每次请求的输出上限统一设为 16,384，包含推理。最后一次请求可能越过总预算，仍按实际用量计入。超时后终止客户端，至多再等 60 秒收取在途请求的用量。总 token 是输入加输出，缓存读取已计入输入。缓存命中率为总缓存读取除以总输入。未知用量用破折号标出，不用零代替。

### 编程题的 104 个断言

题目来自 [Aider Polyglot 固定归档](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f)中的 [Exercism JavaScript](https://github.com/exercism/javascript)。每题提供原始的 ES 模块骨架、说明和补充说明，所有客户端收到同样的接口约定。仅允许同步 ECMAScript，无外部依赖、Node.js 或浏览器 API。

| 题号 | 主要检查 | 断言 |
|---|---|---:|
| `js-poker` | 牌型比较、边界、平局与顺序 | 28 |
| `js-rest-api` | 对象形式的请求、借贷余额与状态更新 | 9 |
| `js-tournament` | 比赛成绩、并列排序、列宽与换行 | 12 |
| `js-word-search` | 多方向搜索、起止坐标和未命中词 | 22 |
| `js-rectangles` | 字符图形的有效边、交点与矩形计数 | 14 |
| `js-zipper` | 二叉树导航、不可变更新与还原 | 19 |

[检查程序](../../scripts/agent-matrix/unseen-js.cjs)使用 Node.js 22.18.0 的 `vm.SourceTextModule` 加载两个模块。只实现这批测试用到的同步钩子与比较器，启用全部 `xtest`，逐个核对断言次数。深比较要求对象键集合、数组长度及各元素完全相符。它和完整的 Jest 环境有差异。只有 `word-search` 的上游参考解需要将 CommonJS 导出改为与骨架一致的默认导出，参测文件不改写。运行前检查六个参考解均通过，六个原始骨架均失败。

安全边界由[独立子进程](../../scripts/agent-matrix/unseen_sandbox.py)和 macOS Seatbelt 提供。子进程使用空环境和只读系统依赖，禁止联网与写文件。CPU 上限 3 秒，墙钟 5 秒，驻留内存上限 160 MiB。子进程未能加载测试时报告判题错误。

### 办公题的 18 份交付物

从 [SpreadsheetBench 公开样本](https://github.com/RUCKBReasoning/SpreadsheetBench)中选用六个题号。每个题号取三份不同输入，一次给出 `input1.json` 到 `input3.json`，要求同时写出三个独立的结果数组。评测[准备程序](../../scripts/agent-matrix/unseen.py)对每个输入独立计算，再与答案簿对应区间逐值核对。只比较指定区域中与任务相关的数据，不测公式、版式或直接编辑 XLSX 的能力。

| 题号 | 公开输入的取值方式 | 答案簿核对范围 |
|---|---|---|
| `book-71-30` | 产品与两列价格按出现顺序透视，首种产品只作模板 | Sheet1 的 J4 到 AA9 |
| `book-444-27` | 从首行累计余额，首次超限即停止，保留原编号与余额 | Extract 的 D、F 两列第 2 至 13 行中的有效记录 |
| `book-177-6` | 汇总同名记录的十个月值，空格型缺失值转为空值，单条记录保留空值 | combined 的 H2 到 R8 中有名称的记录 |
| `book-413-15` | 逐行单价乘数量，按发票汇总并转置，日期统一为 ISO 格式 | output 的 B2 到 D5 |
| `book-382-29` | 跨部门按代码汇总三张表，输出顺序沿用第一张表 | Totals 的 B2 到 B26 |
| `book-560-12` | 按首次出现顺序统计各代码的数量 | 工作表1 的 I4 到 J7 中有代码的记录 |

JSON 的类型、顺序和数值必须一致。每份交付物只允许一个 JSON 数组。不接受文本数字代替数值，也不将布尔值视作数字。输入、目标区域和题面是为统一文件工具而整理的子集。

## 解释范围

这是同一模型下的一次小样本评测。题目是公开的，首次用于此轮开发不代表基础模型从未见过。客户端的系统提示、工具、结束条件、上游协议和推理设置各有差异，详见[版本与工具配置](../archive/agent-matrix.md#预算工具和隔离边界)。缓存由供应商控制。无法从这些记录推断稳定的排名、默认模型效果或官方全量成绩。摘要可检测记录和脚本是否发生变化，无法证明供应商完全复现同一次采样。

## 复现

离线核对[逐请求计量](../../docs/evals/agent-unseen-2026-12-26/first.jsonl)、[逐题判定](../../docs/evals/agent-unseen-2026-12-26/comparison.csv)与汇总表只需要 Node.js，无需凭据或原始数据。

```sh
node scripts/agent-matrix/unseen-report.mjs
node scripts/agent-matrix/unseen-report.mjs --csv | cmp - docs/evals/agent-unseen-2026-12-26/comparison.csv
```

重新评测需使用 macOS、[参测客户端和 Python 依赖](../archive/agent-matrix.md#从头复现)，将 `WORLDBASE_BENCH_BIN` 指向已还原的 WorldBase CLI。两个归档按清单校验，不在仓库中再分发。测试命令使用本机模拟响应。

```sh
mkdir -p .tmp/agent-matrix
curl -fLsS https://codeload.github.com/Aider-AI/polyglot-benchmark/tar.gz/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f -o .tmp/agent-matrix/polyglot.tar.gz
curl -fLsS https://raw.githubusercontent.com/RUCKBReasoning/SpreadsheetBench/main/data/sample_data_200.tar.gz -o .tmp/agent-matrix/ss.tar.gz
node --test scripts/agent-matrix/unseen.test.mjs
node scripts/agent-matrix/run-unseen.mjs
```

下面的命令将使用 OpenCode Go 额度。真实凭据仅由本地计量代理使用。若因用量缺失暂停，核对原始记录后可用同一路径加 `--resume`，不会重做已经记录的组合。

```sh
out=$(mktemp -d .tmp/agent-matrix/unseen.XXXXXX)
node scripts/agent-matrix/run-unseen.mjs --live --opencode-auth --out "$out/first.jsonl"
```

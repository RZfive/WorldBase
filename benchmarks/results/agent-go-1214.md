# OpenCode Go 的 DeepSeek V4.1 Flash 1214 实测

[评测索引](../README.md) · [逐次计量与计划摘要](../../docs/evals/agent-go-1214-2026-12-27/) · [复算脚本](../../scripts/agent-matrix/go-1214-report.mjs) · [逐次提交 CSV](../../docs/evals/agent-go-1214-2026-12-27.csv)

本组把客户端、题目、验收脚本与 WorldBase 构建固定后再运行。2026 年 12 月 27 日，[OpenCode Go 模型目录](https://opencode.ai/inference/go/v1/models)把 `deepseek-v4.1-flash` 列为 **DeepSeek V4.1 Flash 1214**，规范名为 `deepseek/deepseek-v4.1-flash-1214`。[官方说明](https://opencode.ai/docs/console/go/)和[当日目录摘录](../../docs/evals/agent-go-model-2026-12-27.json)可供核对。每批开始前校验显示名、规范名、发布日期和接口，运行中每隔至少五分钟在下批请求前复查。每条成功响应都核对模型字段。服务端通常只返回逻辑名，没有独立的权重摘要。

[火山组](agent-ark.md)、[较早的 OpenCode Go 结果](agent-comparison.md)和本组分开统计。此前只记录逻辑名的测试无法事后核实实际快照。客户端各自的工具、系统提示和思考选项可能不同。每个任务使用独立目录，按题轮换同一批内的客户端。没有清空服务端缓存。这些任务没有统一客户端的本地上下文设置。例如 Pi 和 OpenCode 声明的窗口是 128,000，WorldBase C93 在缺省配置下估计为 256,000。每组代理统一设置实际转发的单次输出上限。结果可用于复现小样本上的表现，不代表完整公开基准或未来成功概率。构建号只描述对应的 WorldBase 版本，其他客户端使用[单独的版本清单](../../docs/evals/agent-clients-2026-12-26.json)。

首交只看第一次提交。最终成绩按各组修订规则判断，用量包含所有完整计量的尝试。单次提交即使产物正确，也可能因未正常结束或超限失分。总 token 等于输入加输出，缓存读已含在输入内，缓存命中率为累计缓存读除以累计输入。未命中输入不含输出。传输与用量缺失单列，正式计量过的失败不重新抽样。共 560 次完整计量的作业、2,275 次请求，另有一次计量不完整的启动，见[复杂交付组](#复杂交付-c93-第-1-轮)。

## 原生 XLSX C92 第 1 轮

[原生工作簿](../datasets/agent-formulas.md)使用 8 个 SpreadsheetBench 适配模板，直接处理 XLSX。每题至多 10 次请求、720 秒，每次输出最多 32,768 token，单次提交，不限制累计用量。除原件、目录、版式外，验证 54 个位置在四组输入下的 216 个重算值。文件未进入验算时该题计 0 格。

C92 在 40510 一题耗尽 10 次请求，未交付草稿。其余七题共 204 个结果格全部正确。与较早的火山 8/8 分开保留。

| 客户端 | 首交 | 最终 | 结果格 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 7/8 | 7/8 | 204/216 | 38 | 296,325 | 270,824 | 197,632 | 72.97% | 73,192 |

- WorldBase 未通过 40510/budget

[worldbase](../../docs/evals/agent-go-1214-2026-12-27/xlsx-c92-w.jsonl)

## 真实仓库 C47 第 1 轮

任务来自 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 的五个历史问题。使用[相同的仓库快照、原有回归和新增验收](agent-maintenance.md)，每次提交至多 24 次请求、720 秒，单个输出最多 32,768 token，不限制累计 token。允许一次按通用反馈修订。模型只用本地文件工具，独立进程在提交后执行验收。与原有 10 次请求的测试分开看。

C47 在五道题的首次提交中均通过。该版已经接触过同组任务，本轮改变了请求上限和模型核对方式。

| 客户端 | 首交 | 最终 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 5/5 | 5/5 | 49 | 1,188,832 | 1,134,504 | 950,272 | 83.76% | 184,232 |

[worldbase](../../docs/evals/agent-go-1214-2026-12-27/repository-c47-w.jsonl)

## 复杂交付 C93 第 1 轮

沿用 [20 题复杂交付](agent-challenge.md)，编程和办公各 10 题。每次提交至多 10 次模型请求、360 秒，单次输出最多 16,384 token。首交与一次修订共享 180,000 token。独立检查完整交付物，按测试名称或首处错误提供有限反馈，超限计失败。

这组题参与过开发。六家客户端的编程、办公分项均为最终成绩。WorldBase C93 和 Codex CLI 首交各过 18 题。C93 依据反馈改正解释器的负数处理和棋盘计数，最终 20/20。Pi 和 OpenCode 最终各有一道未过验收。WorldBase 比 Pi 多用 63.8% 的 token，比 OpenCode 少 19.6%。缓存命中率比 Pi 高 1.83 个百分点，低于其余四款。

ZCode CLI 的书店折扣题通过了产物检查，但用量为 225,061 token，超出 180,000 的上限。Codex CLI 在同题执行出错。Gemini CLI 的三次失分均超时。其书店题第一次启动有 5 次请求，前 4 次已知合计 78,168 token，最后一次传输中断，未计入表中用量。按旧组规则补测得到完整计量，仍超时失分。按最初启动计算，六家的首交和最终通过数也相同。计入已知的中断部分，Gemini CLI 消耗至少 1,014,245 token。

| 客户端 | 编程 | 办公 | 首交 | 最终 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 10/10 | 10/10 | 18/20 | 20/20 | 83 | 634,717 | 408,789 | 237,312 | 58.05% | 171,477 |
| Pi | 9/10 | 10/10 | 16/20 | 19/20 | 77 | 387,491 | 274,570 | 154,368 | 56.22% | 120,202 |
| OpenCode | 9/10 | 10/10 | 15/20 | 19/20 | 127 | 789,755 | 672,981 | 499,968 | 74.29% | 173,013 |
| ZCode CLI | 9/10 | 10/10 | 17/20 | 19/20 | 85 | 977,916 | 752,806 | 566,016 | 75.19% | 186,790 |
| Codex CLI | 9/10 | 10/10 | 18/20 | 19/20 | 74 | 1,028,850 | 889,218 | 736,128 | 82.78% | 153,090 |
| Gemini CLI | 7/10 | 10/10 | 16/20 | 17/20 | 78 | 936,077 | 623,478 | 472,064 | 75.71% | 151,414 |

- Pi 未通过 poly-go-counting/tests
- OpenCode 未通过 poly-forth/tests
- ZCode CLI 未通过 poly-book-store/budget
- Codex CLI 未通过 poly-book-store/error
- Gemini CLI 未通过 poly-book-store/timeout、poly-forth/timeout、poly-sgf-parsing/timeout

[worldbase](../../docs/evals/agent-go-1214-2026-12-27/challenge-c93-w.jsonl) · [pi](../../docs/evals/agent-go-1214-2026-12-27/challenge-c93-p.jsonl) · [opencode](../../docs/evals/agent-go-1214-2026-12-27/challenge-c93-o.jsonl) · [zcode、codex、gemini](../../docs/evals/agent-go-1214-2026-12-27/challenge-c93-zcg.jsonl)

## 原生 XLSX C94 第 1 轮

[原生工作簿](../datasets/agent-formulas.md)使用 8 个 SpreadsheetBench 适配模板，直接处理 XLSX。每题至多 10 次请求、720 秒，每次输出最多 32,768 token，单次提交，不限制累计用量。除原件、目录、版式外，验证 54 个位置在四组输入下的 216 个重算值。文件未进入验算时该题计 0 格。

C94 在 40510 上交付成功，但 36236 和 57026 在 10 次请求内未生成草稿，总分较 C92 下降一题。[离线草稿纠错](agent-worksheets.md#草稿定位与纠错)只说明能否收到针对性的提示。两次线上抽样不能确定改动的因果效果。

| 客户端 | 首交 | 最终 | 结果格 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 6/8 | 6/8 | 184/216 | 48 | 360,981 | 328,180 | 251,776 | 76.72% | 76,404 |

- WorldBase 未通过 36236/budget、57026/budget

[worldbase](../../docs/evals/agent-go-1214-2026-12-27/xlsx-c94-w.jsonl)

## 原百题 C93 第 1 轮

[原百题](agent-capabilities.md)只看每题首次提交，编程、办公各 50 题。每题最多 10 次模型请求，单次输出 8,192 token，累计 60,000 token，时限 180 秒。

WorldBase C93 的编程题全部通过。两道办公题失分分别为三张表的净额汇总和跨时区截止时间。此前 C47 的同组失分出现在另外两道编程题。本组为旧题回归，不能替代独立留出测试。

| 客户端 | 编程 | 办公 | 首交 | 最终 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 50/50 | 48/50 | 98/100 | 98/100 | 317 | 913,545 | 809,197 | 601,600 | 74.35% | 207,597 |
| Pi | 48/50 | 47/50 | 95/100 | 95/100 | 331 | 866,981 | 791,446 | 521,984 | 65.95% | 269,462 |
| OpenCode | 48/50 | 46/50 | 94/100 | 94/100 | 442 | 1,715,107 | 1,600,074 | 1,219,712 | 76.23% | 380,362 |

- WorldBase 未通过 ledger/value、release-sla/value
- Pi 未通过 he-145/tests、sheet-44389-2/value、sheet-44389-3/value、work-renewals/invalid_json、mbpp-56/tests
- OpenCode 未通过 cell-41978/budget、cell-43406/value、he-145/tests、sheet-44389-3/value、mbpp-16/tests、work-refunds/missing

[worldbase](../../docs/evals/agent-go-1214-2026-12-27/standard-c93-w.jsonl) · [pi](../../docs/evals/agent-go-1214-2026-12-27/standard-c93-p.jsonl) · [opencode](../../docs/evals/agent-go-1214-2026-12-27/standard-c93-o.jsonl)

## 真实仓库 C93 第 1 轮

任务来自 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 的五个历史问题。使用[相同的仓库快照、原有回归和新增验收](agent-maintenance.md)，每次提交至多 24 次请求、720 秒，单个输出最多 32,768 token，不限制累计 token。允许一次按通用反馈修订。模型只用本地文件工具，独立进程在提交后执行验收。与原有 10 次请求的测试分开看。

三家首交均为 4/5。Pi 和 OpenCode 分别在一次修订后补齐一题。WorldBase 在 pytest-10356 上两次未通过，低于 C47 的 5/5。WorldBase 的缓存命中率虽然最高，总 token 却约为 Pi 的 3.00 倍、OpenCode 的 6.68 倍。不能把高命中率理解为工作更少。

| 客户端 | 首交 | 最终 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 4/5 | 4/5 | 55 | 2,689,633 | 2,551,075 | 2,301,184 | 90.20% | 249,891 |
| Pi | 4/5 | 5/5 | 53 | 895,728 | 848,537 | 703,232 | 82.88% | 145,305 |
| OpenCode | 4/5 | 5/5 | 42 | 402,401 | 387,225 | 299,776 | 77.42% | 87,449 |

- WorldBase 未通过 pytest-dev__pytest-10356/tests

[worldbase、pi、opencode](../../docs/evals/agent-go-1214-2026-12-27/repository-c93-wpo.jsonl)

## 统一公式 C93 第 1 轮

[统一公式组](../datasets/agent-formulas.md)只比较读取矩阵、提交 formulas.json 的能力，与直接编辑 XLSX 分开。每题至多 10 次请求、720 秒，每次输出最多 32,768 token。四组输入全部重算后计分。

13 款客户端中，WorldBase、OpenCode、ZCode、Codex、Gemini CLI、Kilo Code、Qwen Code、Kimi Code、Goose、Cline CLI 和 Aider 均通过 8/8，216 个结果格均正确。Pi 为 6/8，Crush 为 7/8。WorldBase 共用 84,608 token，比 Pi 少 12.1%，命中率高 6.80 个百分点。Aider 的总用量最低，为 38,077 token。它由[启动器](../../scripts/agent-matrix/additional.mjs)直接把输入文件指定为只读上下文，其他客户端可能需要先调用读取工具。客户端按 6 款和 7 款分两批执行，版本和工具见[补充对照](../datasets/agent-additional.md)。本组检查公式交付，直接修改工作簿单独验收。

| 客户端 | 首交 | 最终 | 结果格 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 8/8 | 8/8 | 216/216 | 24 | 84,608 | 70,985 | 51,200 | 72.13% | 19,785 |
| Pi | 6/8 | 6/8 | 188/216 | 24 | 96,276 | 78,958 | 51,584 | 65.33% | 27,374 |
| OpenCode | 8/8 | 8/8 | 216/216 | 41 | 242,343 | 220,330 | 177,408 | 80.52% | 42,922 |
| ZCode CLI | 8/8 | 8/8 | 216/216 | 26 | 182,765 | 147,247 | 91,392 | 62.07% | 55,855 |
| Codex CLI | 8/8 | 8/8 | 216/216 | 24 | 291,827 | 266,578 | 217,856 | 81.72% | 48,722 |
| Gemini CLI | 8/8 | 8/8 | 216/216 | 30 | 280,111 | 259,294 | 181,888 | 70.15% | 77,406 |
| Kilo Code | 8/8 | 8/8 | 216/216 | 37 | 262,148 | 243,281 | 177,280 | 72.87% | 66,001 |
| Qwen Code | 8/8 | 8/8 | 216/216 | 24 | 151,108 | 137,918 | 98,816 | 71.65% | 39,102 |
| Kimi Code | 8/8 | 8/8 | 216/216 | 24 | 186,606 | 169,012 | 119,040 | 70.43% | 49,972 |
| Goose | 8/8 | 8/8 | 216/216 | 33 | 89,933 | 73,051 | 35,584 | 48.71% | 37,467 |
| Cline CLI | 8/8 | 8/8 | 216/216 | 38 | 216,243 | 192,182 | 130,304 | 67.80% | 61,878 |
| Crush | 7/8 | 7/8 | 204/216 | 41 | 198,859 | 181,236 | 131,840 | 72.74% | 49,396 |
| Aider | 8/8 | 8/8 | 216/216 | 10 | 38,077 | 13,385 | 2,560 | 19.13% | 10,825 |

- Pi 未通过 52233/value、59358/coverage
- Crush 未通过 40510/budget

[worldbase、pi、opencode、zcode、codex、gemini](../../docs/evals/agent-go-1214-2026-12-27/json-c93-wpozcg.jsonl) · [kilo、qwen、kimi、goose、cline、crush、aider](../../docs/evals/agent-go-1214-2026-12-27/json-c93-kqkgcca.jsonl)

## 复算与复跑

```sh
node scripts/agent-matrix/go-1214-report.mjs --tasks
node scripts/agent-matrix/go-1214-report.mjs --csv
node --test scripts/agent-matrix/go-1214.test.mjs
```

前三条命令不连接模型服务。线上复跑需按[客户端版本](../METHODOLOGY.md#客户端版本核对)和[任务环境](../METHODOLOGY.md#从头运行)准备本机的 macOS 隔离环境，按[构建还原](agent-reliability.md#还原实测源码)设置每个 `WORLDBASE_BIN_Cxx` 路径。使用自己的 `WORLDBASE_E2E_API_KEY`，或在命令中加 `--opencode-auth` 读取本机 Go 配置。下列命令会消耗模型额度。去掉 `--live` 只检查离线数据和任务。中断后用相同路径和参数加 `--resume`。若官方别名已切换版本，运行器会拒绝重新生成这组记录。

```sh
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C92" node scripts/agent-matrix/run-go-1214.mjs --suite xlsx --build c92 --agents worldbase --out "$out/xlsx-c92-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C47" node scripts/agent-matrix/run-go-1214.mjs --suite repository --build c47 --agents worldbase --out "$out/repository-c47-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite challenge --build c93 --agents worldbase --out "$out/challenge-c93-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite challenge --build c93 --agents pi --out "$out/challenge-c93-p.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite challenge --build c93 --agents opencode --out "$out/challenge-c93-o.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C94" node scripts/agent-matrix/run-go-1214.mjs --suite xlsx --build c94 --agents worldbase --out "$out/xlsx-c94-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite standard --build c93 --agents worldbase --out "$out/standard-c93-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite standard --build c93 --agents pi --out "$out/standard-c93-p.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite repository --build c93 --agents worldbase,pi,opencode --out "$out/repository-c93-wpo.jsonl" --single --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite standard --build c93 --agents opencode --out "$out/standard-c93-o.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite json --build c93 --agents worldbase,pi,opencode,zcode,codex,gemini --out "$out/json-c93-wpozcg.jsonl" --single --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite json --build c93 --agents kilo,qwen,kimi,goose,cline,crush,aider --out "$out/json-c93-kqkgcca.jsonl" --single --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/run-go-1214.mjs --suite challenge --build c93 --agents zcode,codex,gemini --out "$out/challenge-c93-zcg.jsonl" --single --live
```

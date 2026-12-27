# 火山方舟的工作簿与仓库复测

[火山主表与比较方法](agent-ark.md) · [逐次记录](../../docs/evals/agent-ark-extra-2026-12-27/) · [复算](../../scripts/agent-matrix/ark-extra-report.mjs) · [实跑脚本](../../scripts/agent-matrix/run-ark-extra.mjs)

每次模型请求都使用火山方舟 Agent Plan 的 `deepseek-v4.1-flash-1214`，核对服务端为 `deepseek-v4-1-flash-261214`。沿用原有工作区、工具、计量和独立验收。客户端的工具、提示和协议有差异。每个批次按题目轮换出场顺序，用户配置相互隔离，服务端缓存仍可能受前一批次影响。版本名是对应批次使用的 WorldBase 构建，其他客户端的版本见[独立清单](../../docs/evals/agent-clients-ark-2026-12-27.json)。总 token 已含缓存读，命中率为总缓存读除以总输入。这些是开发中反复使用的样本，无法代表完整公开数据集。

## 验收标准

[SpreadsheetBench 适配组](../datasets/agent-formulas.md)每题只有一次提交，最多 10 次模型请求，每次输出最多 32,768 token，时限 720 秒。用 8 份工作簿的 54 个目标位置，在 3 组原始输入和 1 组变化输入上独立重算，共 216 个结果格。题目通过要求所有检查均合格。提交文件不合规时不能进入重算，该题计 0 格。

- 统一公式组读取矩阵并交付 `formulas.json`，用于比较客户端。
- 原生 XLSX 组直接处理工作簿，使用 `doc_parse` 和 `doc_draft`。还要求保留原件、版式及无关内容，只允许产生指向原件的文档记录。这是 WorldBase 的单独产品测试，不能与统一公式组相加或直接排名。

## 原生 XLSX C91 第 1 轮

4 题在文件范围检查失分，未进入公式验算。记录里没有调用参数，无法逐题确定原因。

| 客户端 | 首交 | 最终 | 结果格 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 4/8 | 4/8 | 116/216 | 39 | 265,871 | 245,580 | 209,152 | 85.17% | 36,428 |

- WorldBase 未通过 52532/scope、36236/scope、58629/scope、57026/scope

[worldbase](../../docs/evals/agent-ark-extra-2026-12-27/xlsx-c91-w.jsonl)

## 统一公式 C91 第 1 轮

WorldBase 和 Pi 提交的全部 54 个公式都在四组输入下通过。WorldBase 少用 23.6% 的总 token，未命中输入少 66.8%，缓存命中率高 14.81 个百分点。OpenCode 的重算结果也是 216/216，40510 题触发 10 次请求上限，按预定规则该题失败。结果格与任务分开报告。

| 客户端 | 首交 | 最终 | 结果格 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 8/8 | 8/8 | 216/216 | 24 | 86,071 | 71,578 | 63,360 | 88.52% | 8,218 |
| Pi | 8/8 | 8/8 | 216/216 | 25 | 112,632 | 94,116 | 69,376 | 73.71% | 24,740 |
| OpenCode | 7/8 | 7/8 | 216/216 | 43 | 250,818 | 228,374 | 190,208 | 83.29% | 38,166 |
| ZCode CLI | 8/8 | 8/8 | 216/216 | 25 | 151,883 | 130,318 | 118,272 | 90.76% | 12,046 |
| Codex CLI | 8/8 | 8/8 | 216/216 | 28 | 334,448 | 310,246 | 290,688 | 93.70% | 19,558 |

- OpenCode 未通过 40510/budget

[worldbase](../../docs/evals/agent-ark-extra-2026-12-27/json-c91-w.jsonl) · [pi](../../docs/evals/agent-ark-extra-2026-12-27/json-c91-p.jsonl) · [opencode](../../docs/evals/agent-ark-extra-2026-12-27/json-c91-o.jsonl) · [zcode](../../docs/evals/agent-ark-extra-2026-12-27/json-c91-z.jsonl) · [codex](../../docs/evals/agent-ark-extra-2026-12-27/json-c91-c.jsonl)

## 原生 XLSX C92 第 1 轮

调整[草稿回读](agent-worksheets.md#回读已保存的草稿)后，C92 同样的八题首交全部通过，四轮重算的 216 个结果格全对。相较 C91，未命中输入少 2,474，总 token 多 9.0%。这是两次独立采样，不单独归因于这项改动。

| 客户端 | 首交 | 最终 | 结果格 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 8/8 | 8/8 | 216/216 | 40 | 289,912 | 259,746 | 225,792 | 86.93% | 33,954 |

[worldbase](../../docs/evals/agent-ark-extra-2026-12-27/xlsx-c92-w.jsonl)

## 如何复算和复跑

运行 `node scripts/agent-matrix/ark-extra-report.mjs --tasks` 可从逐次计量还原分数和未通过题目。先核对计划、源码和构建摘要，再逐条检查响应版本、用量、步骤和评分类型。统计按完整批次汇总，缺失用量的传输另列，成功计量过的失败不能被覆盖。

在线复跑需要 [macOS 与客户端](../archive/agent-matrix.md#从头复现)、[锁定的构建](agent-reliability.md#还原实测源码)、各组数据和验收依赖。工作簿先按[原说明](../datasets/agent-formulas.md)配置 LibreOffice，使用 `node scripts/agent-matrix/run-formulas.mjs --verify` 做离线预检。运行 `node scripts/agent-matrix/client-versions.mjs --ark` 比对版本。使用 `WORLDBASE_ARK_PLAN_KEY` 或显式指定 `--worldbase-ark` 从本机 WorldBase 读取匹配配置。示例中的 `WORLDBASE_BIN_C91` 等是已编译程序的路径。以下实跑会产生模型用量，去掉 `--live` 只检查任务和计划。

```sh
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/run-ark-extra.mjs --suite xlsx --build c91 --agents worldbase --out "$out/xlsx-c91-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/run-ark-extra.mjs --suite json --build c91 --agents worldbase --out "$out/json-c91-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/run-ark-extra.mjs --suite json --build c91 --agents pi --out "$out/json-c91-p.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/run-ark-extra.mjs --suite json --build c91 --agents opencode --out "$out/json-c91-o.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/run-ark-extra.mjs --suite json --build c91 --agents zcode --out "$out/json-c91-z.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/run-ark-extra.mjs --suite json --build c91 --agents codex --out "$out/json-c91-c.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C92" node scripts/agent-matrix/run-ark-extra.mjs --suite xlsx --build c92 --agents worldbase --out "$out/xlsx-c92-w.jsonl" --live
```

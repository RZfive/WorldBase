# WorldBase 交付可靠性复测

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-26 · macOS arm64 · OpenCode Go · `deepseek-v4.1-flash`

[早期复测与 Office 专项](../archive/agent-history.md) · [实现与边界](../archive/implementation.md) · [历次用量](../archive/runs.md) · [复算和复测](#复算和复测)

## C47 的百题复测

**WorldBase C47 通过 98/100，Pi 通过 94/100。** 两者按原顺序复测 50 道编程题和 50 道办公题，另外七款客户端沿用各组首次计量完整的结果。各题只看第一次完整计量的提交。这套题已用于开发，C30 的记录保留在下文。

| Agent | 编程 | 办公 | 通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 48/50 | 50/50 | 98/100 | 871,845 | 71.10% | 218,847 |
| Pi 0.74.2 | 48/50 | 46/50 | 94/100 | 850,069 | 64.25% | 276,726 |
| OpenCode 1.19.3 | 48/50 | 45/50 | 93/100 | 1,692,825 | 76.56% | 372,258 |
| ZCode CLI 0.18.0 | 48/50 | 48/50 | 96/100 | 1,532,147 | 77.91% | 311,137 |
| Codex CLI 0.175.0 | 49/50 | 48/50 | 97/100 | 3,489,331 | 87.06% | 436,565 |
| Gemini CLI 0.74.1 | 47/50 | 44/50 | 91/100 | 2,613,818 | 75.85% | 593,845 |
| Kilo Code 7.11.3 | 48/50 | 46/50 | 94/100 | 2,400,203 | 74.67% | 583,645 |
| Qwen Code 0.31.1 | 49/50 | 48/50 | 97/100 | 1,688,194 | 79.21% | 330,323 |
| Kimi Code 2.11.0 | 49/50 | 49/50 | 98/100 | 1,994,423 | 69.49% | 580,543 |

[900 条明细](../../docs/evals/agent-reliability-2026-12-26/comparison-c47.csv)包含未通过和超限的交付。OpenCode 在 mbpp-65 [首次启动时中断](../../docs/evals/agent-reliability-2026-12-26/interruptions.json)，重跑通过，按首次启动计为 92/100，总用量未知。本次 WorldBase 与 Pi 共 252 次启动，全部计量完整，没有补跑。

WorldBase 调用 315 次模型，Pi 调用 324 次。WorldBase 总 token 比 Pi 多 2.56%，缓存命中率高 6.86 个百分点，未命中输入比 Pi 少 57,879，输出比 Pi 多 38,439。缓存按全组缓存读取量除以全组输入量计算。服务端缓存未清空，可能受运行顺序和负载影响。

编程题双方均为 48/50，WorldBase 办公 50/50，Pi 办公 46/50。WorldBase 没有改动 mbpp-56 的函数占位符，在 mbpp-57 返回了字符串，未满足数字结果的验收要求。两道题在 C30 曾通过。Pi 的失分包括查找首个位置、按数位和排序、并列卖家名称和漏列并列供应商。另两项是大纲编号使用字符串及续费清单按 JSON Lines 提交。如果同时接受这两种格式，Pi 为 96/100，WorldBase 仍为 98/100。

### C47 加上原题第二轮

原 26 题各跑两次，其余 74 题各一次。共 126 次提交，WorldBase 总 token 比 Pi 多 1.56%，缓存命中率高 5.72 个百分点。WorldBase 两轮原题通过 52/52，Pi 为 49/52。HE-145 在两轮里 WorldBase 均通过，Pi 均未通过。计入重复题可检查同一版本的波动，不能等同于增加了 26 道新题。

| Agent | 编程 | 办公 | 通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 60/62 | 64/64 | 124/126 | 1,102,123 | 70.11% | 285,535 |
| Pi 0.74.2 | 59/62 | 60/64 | 119/126 | 1,085,213 | 64.39% | 349,177 |

<details>
<summary>分轮结果、格式敏感性、逐题胜负与 token 分布</summary>

| 记录 | Agent | 通过 | 总 token | 缓存命中率 | 未命中输入 | 输出 |
|---|---|---:|---:|---:|---:|---:|
| paired-c47 #1 | WorldBase | 26/26 | 226,341 | 67.34% | 63,439 | 32,086 |
| paired-c47 #1 | Pi 0.74.2 | 24/26 | 232,937 | 64.14% | 72,853 | 29,780 |
| paired-c47 #2 | WorldBase | 26/26 | 230,278 | 66.32% | 66,688 | 32,262 |
| paired-c47 #2 | Pi 0.74.2 | 25/26 | 235,144 | 64.93% | 72,451 | 28,549 |

以下各表只统计百题的首次完整计量。先列出最后新增的 14 道题，再对比百题中两项交付格式对成绩的影响。主表保留原始交付要求。

| Agent | 编程 | 办公 | 通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 8/8 | 6/6 | 14/14 | 124,472 | 74.03% | 28,918 |
| Pi 0.74.2 | 8/8 | 6/6 | 14/14 | 111,083 | 65.17% | 35,990 |
| OpenCode 1.19.3 | 8/8 | 6/6 | 14/14 | 235,574 | 78.69% | 48,057 |
| ZCode CLI 0.18.0 | 8/8 | 6/6 | 14/14 | 189,345 | 79.80% | 36,282 |
| Codex CLI 0.175.0 | 8/8 | 6/6 | 14/14 | 468,871 | 85.10% | 67,993 |
| Gemini CLI 0.74.1 | 8/8 | 5/6 | 13/14 | 345,651 | 74.87% | 84,616 |
| Kilo Code 7.11.3 | 8/8 | 6/6 | 14/14 | 304,546 | 74.72% | 74,633 |
| Qwen Code 0.31.1 | 7/8 | 6/6 | 13/14 | 220,666 | 80.49% | 41,519 |
| Kimi Code 2.11.0 | 8/8 | 6/6 | 14/14 | 269,397 | 71.16% | 75,369 |

| Agent | 严格判分 | 续费题也收 JSONL | 编号题也收文本 | 两项均放宽 |
|---|---:|---:|---:|---:|
| WorldBase | 98/100 | 98/100 | 98/100 | 98/100 |
| Pi 0.74.2 | 94/100 | 95/100 | 95/100 | 96/100 |
| OpenCode 1.19.3 | 93/100 | 94/100 | 93/100 | 94/100 |
| ZCode CLI 0.18.0 | 96/100 | 97/100 | 97/100 | 98/100 |
| Codex CLI 0.175.0 | 97/100 | 97/100 | 97/100 | 97/100 |
| Gemini CLI 0.74.1 | 91/100 | 92/100 | 92/100 | 93/100 |
| Kilo Code 7.11.3 | 94/100 | 95/100 | 95/100 | 96/100 |
| Qwen Code 0.31.1 | 97/100 | 98/100 | 98/100 | 99/100 |
| Kimi Code 2.11.0 | 98/100 | 98/100 | 99/100 | 99/100 |

| Agent | 文件正确 | 通过 | 文件正确但未过 | 共同通过 | 仅 WorldBase 过 | 仅对方过 | 共同未过 | 总 token / 通过数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 98 | 98 | 0 | — | — | — | — | 8,896 |
| Pi 0.74.2 | 94 | 94 | 0 | 92 | 6 | 2 | 0 | 9,043 |
| OpenCode 1.19.3 | 94 | 93 | 1 | 91 | 7 | 2 | 0 | 18,202 |
| ZCode CLI 0.18.0 | 96 | 96 | 0 | 94 | 4 | 2 | 0 | 15,960 |
| Codex CLI 0.175.0 | 97 | 97 | 0 | 95 | 3 | 2 | 0 | 35,972 |
| Gemini CLI 0.74.1 | 92 | 91 | 1 | 89 | 9 | 2 | 0 | 28,723 |
| Kilo Code 7.11.3 | 95 | 94 | 1 | 92 | 6 | 2 | 0 | 25,534 |
| Qwen Code 0.31.1 | 97 | 97 | 0 | 95 | 3 | 2 | 0 | 17,404 |
| Kimi Code 2.11.0 | 98 | 98 | 0 | 97 | 1 | 1 | 1 | 20,351 |

| Agent | 单题中位数 | P90 | 最大值 | 首请求缓存 | 后续请求缓存 | 输出 | 未命中输入加输出 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 7,680 | 11,301 | 29,559 | 64.39% | 73.11% | 114,502 | 333,349 |
| Pi 0.74.2 | 7,474 | 10,733 | 20,341 | 15.84% | 81.53% | 76,063 | 352,789 |
| OpenCode 1.19.3 | 15,105 | 19,766 | 70,019 | 59.60% | 77.25% | 104,823 | 477,081 |
| ZCode CLI 0.18.0 | 13,602 | 18,626 | 53,866 | 59.45% | 84.18% | 123,922 | 435,059 |
| Codex CLI 0.175.0 | 31,446 | 43,622 | 57,368 | 70.31% | 93.74% | 115,294 | 551,859 |
| Gemini CLI 0.74.1 | 23,018 | 31,888 | 70,958 | 32.04% | 94.07% | 154,373 | 748,218 |
| Kilo Code 7.11.3 | 21,439 | 28,710 | 66,320 | 31.47% | 90.21% | 96,366 | 680,011 |
| Qwen Code 0.31.1 | 15,463 | 21,032 | 40,943 | 51.36% | 90.79% | 99,119 | 429,442 |
| Kimi Code 2.11.0 | 18,794 | 25,229 | 39,097 | 20.52% | 90.97% | 91,640 | 672,183 |

</details>

## C30 的百题复测

**WorldBase 首次交付 100/100，Pi 98/100。** 共 50 道编程和 50 道办公题。WorldBase 与 Pi 同批完整重测，另七款沿用各组的首次完整计量记录。没有从各版本中逐题挑选成绩。这些题已参与开发，可结合[高难度任务首测与反馈修订](agent-challenge.md)查看复杂任务表现。

| Agent | 编程 | 办公 | 通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 50/50 | 50/50 | 100/100 | 894,142 | 72.91% | 209,669 |
| Pi 0.74.2 | 50/50 | 48/50 | 98/100 | 838,739 | 65.87% | 263,149 |
| OpenCode 1.19.3 | 48/50 | 45/50 | 93/100 | 1,692,825 | 76.56% | 372,258 |
| ZCode CLI 0.18.0 | 48/50 | 48/50 | 96/100 | 1,532,147 | 77.91% | 311,137 |
| Codex CLI 0.175.0 | 49/50 | 48/50 | 97/100 | 3,489,331 | 87.06% | 436,565 |
| Gemini CLI 0.74.1 | 47/50 | 44/50 | 91/100 | 2,613,818 | 75.85% | 593,845 |
| Kilo Code 7.11.3 | 48/50 | 46/50 | 94/100 | 2,400,203 | 74.67% | 583,645 |
| Qwen Code 0.31.1 | 49/50 | 48/50 | 97/100 | 1,688,194 | 79.21% | 330,323 |
| Kimi Code 2.11.0 | 49/50 | 49/50 | 98/100 | 1,994,423 | 69.49% | 580,543 |

[900 条逐题明细](../../docs/evals/agent-reliability-2026-12-26/comparison-c30.csv)包含失败和超预算样本。OpenCode 在新增的 mbpp-65 上首次启动时有一次[上游中断](../../docs/evals/agent-reliability-2026-12-26/interruptions.json)，第三次请求的用量未知。重跑该题通过并计入 13,629 token。如按首次启动计失败，它的得分为 92/100，完整总消耗未知。其余成绩不变。

WorldBase 的 325 个请求比 Pi 多 4 个。输入 774,021 对 770,925，输出 120,121 对 67,814。WorldBase 未命中输入少 53,480，输出多 52,307。总 token 多 55,403（6.61%），超出最初的 5% 目标。按原始数据计算的缓存率高 7.05 个百分点，主要来自首请求。后续请求的命中率低于 Pi，服务端缓存无法清空，未人工补齐或预热。这个差异不能直接归因于客户端。

**两分都涉及交付格式。** Pi 在 cell-43406 把数值编号写成了字符串，在 work-renewals 把单个 JSON 文档写成了多行 JSON 对象。两项均放宽时 Pi 同为 100/100。原口径保持不变，下面同时给出各客户端在放宽后的结果。

| Agent | 严格判分 | 续费题也收 JSONL | 编号题也收文本 | 两项均放宽 |
|---|---:|---:|---:|---:|
| WorldBase | 100/100 | 100/100 | 100/100 | 100/100 |
| Pi 0.74.2 | 98/100 | 99/100 | 99/100 | 100/100 |
| OpenCode 1.19.3 | 93/100 | 94/100 | 93/100 | 94/100 |
| ZCode CLI 0.18.0 | 96/100 | 97/100 | 97/100 | 98/100 |
| Codex CLI 0.175.0 | 97/100 | 97/100 | 97/100 | 97/100 |
| Gemini CLI 0.74.1 | 91/100 | 92/100 | 92/100 | 93/100 |
| Kilo Code 7.11.3 | 94/100 | 95/100 | 95/100 | 96/100 |
| Qwen Code 0.31.1 | 97/100 | 98/100 | 98/100 | 99/100 |
| Kimi Code 2.11.0 | 98/100 | 98/100 | 99/100 | 99/100 |

### 加上原题第二轮

原 26 题两次都计，其余 74 题各计一次。WorldBase 总 token 多 4.87%，缓存命中率高 7.82 个百分点。双方在第二轮各失一题。WorldBase 在 he-145 上触及 8,192 输出上限，恢复后对负数排序的实现与题面示例矛盾。Pi 未通过 mbpp-16。首次百题满分并不保证重跑仍然满分。

| Agent | 编程 | 办公 | 通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 61/62 | 64/64 | 125/126 | 1,126,200 | 73.63% | 255,782 |
| Pi 0.74.2 | 61/62 | 62/64 | 123/126 | 1,073,950 | 65.81% | 335,940 |

<details>
<summary>原题分轮、14 道新增题、配对胜负与 token 分布</summary>

| 记录 | Agent | 通过 | 总 token | 缓存命中率 | 未命中输入 | 输出 |
|---|---|---:|---:|---:|---:|---:|
| paired-c30 #1 | WorldBase | 26/26 | 248,527 | 73.99% | 55,478 | 35,225 |
| paired-c30 #1 | Pi 0.74.2 | 26/26 | 219,517 | 67.14% | 66,166 | 18,183 |
| paired-c30 #2 | WorldBase | 25/26 | 232,058 | 76.47% | 46,113 | 36,057 |
| paired-c30 #2 | Pi 0.74.2 | 25/26 | 235,211 | 65.59% | 72,791 | 23,668 |

| Agent | 编程 | 办公 | 通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 8/8 | 6/6 | 14/14 | 131,658 | 69.70% | 35,050 |
| Pi 0.74.2 | 8/8 | 6/6 | 14/14 | 113,782 | 68.24% | 33,839 |
| OpenCode 1.19.3 | 8/8 | 6/6 | 14/14 | 235,574 | 78.69% | 48,057 |
| ZCode CLI 0.18.0 | 8/8 | 6/6 | 14/14 | 189,345 | 79.80% | 36,282 |
| Codex CLI 0.175.0 | 8/8 | 6/6 | 14/14 | 468,871 | 85.10% | 67,993 |
| Gemini CLI 0.74.1 | 8/8 | 5/6 | 13/14 | 345,651 | 74.87% | 84,616 |
| Kilo Code 7.11.3 | 8/8 | 6/6 | 14/14 | 304,546 | 74.72% | 74,633 |
| Qwen Code 0.31.1 | 7/8 | 6/6 | 13/14 | 220,666 | 80.49% | 41,519 |
| Kimi Code 2.11.0 | 8/8 | 6/6 | 14/14 | 269,397 | 71.16% | 75,369 |

以下两表只计首次百题。文件正确但未过包括超预算等情况。最后一列分摊了所有失败成本。

| Agent | 文件正确 | 通过 | 文件正确但未过 | 共同通过 | 仅 WorldBase 过 | 仅对方过 | 共同未过 | 总 token / 通过数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 100 | 100 | 0 | — | — | — | — | 8,941 |
| Pi 0.74.2 | 98 | 98 | 0 | 98 | 2 | 0 | 0 | 8,559 |
| OpenCode 1.19.3 | 94 | 93 | 1 | 93 | 7 | 0 | 0 | 18,202 |
| ZCode CLI 0.18.0 | 96 | 96 | 0 | 96 | 4 | 0 | 0 | 15,960 |
| Codex CLI 0.175.0 | 97 | 97 | 0 | 97 | 3 | 0 | 0 | 35,972 |
| Gemini CLI 0.74.1 | 92 | 91 | 1 | 91 | 9 | 0 | 0 | 28,723 |
| Kilo Code 7.11.3 | 95 | 94 | 1 | 94 | 6 | 0 | 0 | 25,534 |
| Qwen Code 0.31.1 | 97 | 97 | 0 | 97 | 3 | 0 | 0 | 17,404 |
| Kimi Code 2.11.0 | 98 | 98 | 0 | 98 | 2 | 0 | 0 | 20,351 |

| Agent | 单题中位数 | P90 | 最大值 | 首请求缓存 | 后续请求缓存 | 输出 | 未命中输入加输出 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 7,785 | 13,298 | 21,991 | 68.86% | 74.07% | 120,121 | 329,790 |
| Pi 0.74.2 | 7,477 | 11,517 | 16,910 | 20.91% | 81.97% | 67,814 | 330,963 |
| OpenCode 1.19.3 | 15,105 | 19,766 | 70,019 | 59.60% | 77.25% | 104,823 | 477,081 |
| ZCode CLI 0.18.0 | 13,602 | 18,626 | 53,866 | 59.45% | 84.18% | 123,922 | 435,059 |
| Codex CLI 0.175.0 | 31,446 | 43,622 | 57,368 | 70.31% | 93.74% | 115,294 | 551,859 |
| Gemini CLI 0.74.1 | 23,018 | 31,888 | 70,958 | 32.04% | 94.07% | 154,373 | 748,218 |
| Kilo Code 7.11.3 | 21,439 | 28,710 | 66,320 | 31.47% | 90.21% | 96,366 | 680,011 |
| Qwen Code 0.31.1 | 15,463 | 21,032 | 40,943 | 51.36% | 90.79% | 99,119 | 429,442 |
| Kimi Code 2.11.0 | 18,794 | 25,229 | 39,097 | 20.52% | 90.97% | 91,640 | 672,183 |

</details>

## C47 的多轮桌面交付

C47 通过 **11/11 组、17/17 个交付节点**。检查覆盖多轮交接、改口、补丁修订和本地账本。

按每个节点的原始文件独立判分，后续修改不能抹去先前的错误。这里使用 Rust 的 `chat.send` 入口，共 61 次请求。输入 280,592，输出 16,633，共 297,225 token。缓存读取 233,472，命中率 83.21%。只检查桌面对话后端，无界面点击，其他客户端未参加这组。

| 场景 | 节点通过 | 整组 | 请求 | 缺计量 | 总 token |
|---|---:|---:|---:|---:|---:|
| reconcile | 1/1 | 通过 | 3 | 0 | 5,772 |
| correction | 2/2 | 通过 | 7 | 0 | 14,525 |
| segmented_read | 1/1 | 通过 | 3 | 0 | 4,559 |
| project_conventions | 1/1 | 通过 | 3 | 0 | 5,229 |
| tour_handover | 2/2 | 通过 | 12 | 0 | 83,097 |
| steering | 1/1 | 通过 | 3 | 0 | 4,947 |
| beyond_preview | 1/1 | 通过 | 3 | 0 | 4,684 |
| stocktake | 1/1 | 通过 | 3 | 0 | 5,957 |
| project_patch | 2/2 | 通过 | 8 | 0 | 26,288 |
| dispatch_changes | 3/3 | 通过 | 10 | 0 | 113,341 |
| local_ledger | 2/2 | 通过 | 6 | 0 | 28,826 |

[逐轮记录](../../docs/evals/agent-desktop-c47-2026-12-26.jsonl) · [验收程序](../../scripts/agent-matrix/desktop.mjs) · [任务](../../harness-rs/crates/core/tests/harness_eval.rs)

离线核对可运行 `node scripts/agent-matrix/desktop.mjs docs/evals/agent-desktop-c47-2026-12-26.jsonl`。

## C30 的多轮桌面交付

通过 **11/11 组、17/17 个交付节点**。原生 Rust 的 `chat.send` 入口要求每个指定轮次都满足验收，后续修正不能抵消先前错误。第二轮改口、执行中追加指令、15 份资料交接、跨轮修改项目和三轮派工都通过。此组只有 WorldBase，与 CLI 单次交付分开统计。测试覆盖桌面对话后端，未模拟界面点击。

共 65 次请求，输入 279,320，输出 16,565，合计 295,885 token。缓存读取 230,912，占输入的 82.67%。未发现缺失用量。[逐轮记录](../../docs/evals/agent-desktop-c30-2026-12-26.jsonl) · [判分逻辑](../../scripts/agent-matrix/desktop.mjs) · [用例](../../harness-rs/crates/core/tests/harness_eval.rs)

| 场景 | 节点通过 | 整组 | 请求 | 缺计量 | 总 token |
|---|---:|---|---:|---:|---:|
| reconcile | 1/1 | 通过 | 3 | 0 | 5,975 |
| correction | 2/2 | 通过 | 7 | 0 | 14,979 |
| segmented_read | 1/1 | 通过 | 5 | 0 | 8,532 |
| project_conventions | 1/1 | 通过 | 3 | 0 | 5,125 |
| tour_handover | 2/2 | 通过 | 11 | 0 | 70,130 |
| steering | 1/1 | 通过 | 3 | 0 | 5,324 |
| beyond_preview | 1/1 | 通过 | 3 | 0 | 5,063 |
| stocktake | 1/1 | 通过 | 3 | 0 | 5,732 |
| project_patch | 2/2 | 通过 | 11 | 0 | 44,653 |
| dispatch_changes | 3/3 | 通过 | 9 | 0 | 99,580 |
| local_ledger | 2/2 | 通过 | 7 | 0 | 30,792 |

## 范围和判分

这次复测检验两个问题。第一，修复过的题能否在独立运行中再次通过。第二，换成新数据或真正的 Office 文件，磁盘上的交付物是否符合要求。原始 [9 款 Agent 对比](../archive/agent-matrix.md)保留原统计口径。V25 指首轮表中 25/26 的 WorldBase，C 开头的编号代表本地开发构建。各版本成绩分开记录。

- 每个 Agent 使用单独的空目录和临时配置。同一题的客户端轮换启动顺序，模型请求通过本地计量代理发往同一 OpenCode Go 端点。真实密钥只由代理持有。各方使用相同任务说明、初始文件和预算，保留各自提示与工具。共同任务均要求只用本地文件操作。执行与判分相互隔离。各 CLI 权限和协议适配存在差异，详见[首轮运行配置](../archive/agent-matrix.md#预算工具和隔离边界)。
- 每题 180 秒、10 次请求、60,000 总 token，单次输出上限 8,192，含推理。CLI 超时后至多等待 60 秒接收已发请求的用量，期间不能继续操作。计量完整的错误答案、超时和超预算都计失败并保留消耗。当前 CLI 会识别未完成、受阻和被截断的输出。即使文件碰巧正确，未完成也不算通过。
- 总 token 等于输入加输出。缓存读取已包含在输入，推理已包含在输出。命中率为累计缓存读除以累计输入。未命中输入为输入减缓存读。供应商缓存可能跨请求、跨批次复用。小样本中的差异不能换算成固定成本或置信结论。
- [判题器](../../scripts/agent-matrix/tasks.mjs)检查文件内容、输出范围、未修改的源文件和要求保留的权限。[HumanEval](../../scripts/agent-matrix/humaneval.py) 和 [MBPP](../../scripts/agent-matrix/mbpp.py) 在独立受限进程运行断言。候选解看不到隐藏断言、参考实现和成绩。28 个上游参考解已逐个通过同一检查。每道题保留首次完整计量的结果，未用专项重跑覆盖失分。未取得完整用量的首次启动另列中断记录。
- [Pi 检查](../../scripts/agent-matrix/summary.mjs)沿用首轮门槛，要求通过数更高、缓存命中率不低于 Pi、总 token 不超过 Pi 的 105%。这三项在同一批次一起计算。即使通过率提高，只要有一项未达标也会报告。

## 跨场景迁移回放

用新的业务措辞、字段和 Python 写法检查同一规则在其他场景中是否仍然成立。C96 识别文本明确允许负数的情况，以及 Python 返回元组时可选的外层括号。明确禁止、前后要求冲突、已经处理符号或分类结果一致时保持静默。

| 离线 CLI 观测 | C95 | C96 |
|---|---:|---:|
| 需要提示的中英文业务规则 | 0/3 | 3/3 |
| 需要核对的等价元组写法 | 1/3 | 3/3 |
| 不应提示却发出提示 | 2/10 | 0/10 |

沿用 [分派回放](#分派条件和工作队列)和[分组回放](#单项与分组结果的一致性)中的请求检查，核对真实文件读写和下一次模型请求。以上是开发过程的 16 个控制样例，未计入独立盲测及任何模型分数。

[回放脚本](../../scripts/agent-matrix/transfer-review.mjs) · [逐项结果和构建摘要](../../docs/evals/agent-transfer-2026-12-27/results.json)

```sh
for version in "$WORLDBASE_BIN_C95" "$WORLDBASE_BIN_C96"; do
  WORLDBASE_BENCH_BIN="$version" node scripts/agent-matrix/transfer-review.mjs
done
```

## 单项与分组结果的一致性

[Go 1214 的复杂交付](agent-go-1214.md)暴露了一种遗漏。某个方法在无法归类时返回空集合，按类别汇总的另一个方法却保留了同一批元素。C95 只在 Python 同一个类中检查直接调用同一辅助函数、按相同标签分支的两个公开方法。它会报告默认分支的位置，提醒核对两个接口的约定。不同接口可能有意采用不同规则，因此只给建议，不改代码，也不强制重做。

独立回放构造两个记录查询方法，包含集合与列表更新、标量与集合条件、额外的已访问标记。8 个对照覆盖已经一致、更换辅助函数、更换类别、重写变量、清空数据、不同条件、私有方法和修改前就有差异的代码。

| 锁定版 | 提示待核对的差异 | 正常或证据不足时误报 | 文件按指定内容保存 |
|---|---:|---:|---:|
| C94 | 0/5 | 0/8 | 13/13 |
| C95 | 5/5 | 0/8 | 13/13 |

[输入与回放脚本](../../scripts/agent-matrix/grouped-results.mjs) · [逐项结果与摘要](../../docs/evals/agent-grouping-2026-12-27/results.json)

脚本模拟模型的读写操作，检查真实 CLI 在下一次请求里是否提示复核。回放不执行生成的程序，不能据此推断线上模型会改正几题。

```sh
for version in "$WORLDBASE_BIN_C94" "$WORLDBASE_BIN_C95"; do
  WORLDBASE_BENCH_BIN="$version" node scripts/agent-matrix/grouped-results.mjs
done
```

## 分派条件和工作队列

[离线脚本](../../scripts/agent-matrix/dispatch-review.mjs) · [逐组记录](../../docs/evals/agent-dispatch-2026-12-27/results.json)

当输入规则同时写到有符号值和数字字符时，C92 会把无关代码中首项是否等于某个标签的比较当成符号判断。单改空格就能让提示消失或出现。C93 根据 Python 语法区分普通文本标签、真实符号和动态判断。对同一局部字典在循环中更新、又将其查询结果放回正在消费的队列的情形，给出复核引用生效时间和循环依赖的提示。比如任务分发规则发生替换时，需要按业务语义决定已排队任务应使用哪个版本。

| 构建 | 数字检查出现 | 队列检查出现 | 两个检查都符合预期的正例 | 对照意外提示 |
|---|---:|---:|---:|---:|
| C92 | 1/5 | 0/4 | 1/8 | 1/10 |
| C93 | 5/5 | 4/4 | 8/8 | 0/10 |

正例中有一例同时需要两个提示。对照包含合法符号处理、无符号输入、独立队列、只读映射、重新绑定和其他作用域。每组都经过真实 CLI，两份并行读取、一次模拟截断、保存代码、完成。检查在保存后的请求中读取单独的提示字段。没有执行程序或调用云端模型，不能据此推断最终代码通过率。

```sh
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C92" node scripts/agent-matrix/dispatch-review.mjs
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C93" node scripts/agent-matrix/dispatch-review.mjs
```

## 修订时的输入兼容性

[回放脚本](../../scripts/agent-matrix/acceptance-guard.mjs) · [逐项记录](../../docs/evals/agent-acceptance-2026-12-27/results.json)

[火山 20 题复测](agent-ark.md)中的一次 Python 修订解决了原有错误，又把一个能识别有符号数的规则换成仅识别数字的规则。C91 比较保存前后的简单全串匹配表达式。对两版都接受一部分测试输入、但新版拒绝此前能通过的合成示例时，提示模型按任务要求复查。提示只包含行号和预设示例，不回显变量名或源代码，也不阻止有意收紧格式的修改。

| 冻结版 | 发现输入范围收窄 | 对照组提示 | 正常保存并完成 |
|---|---:|---:|---:|
| C90 | 0/6 | 0/12 | 18/18 |
| C91 | 6/6 | 0/12 | 18/18 |

这些是固定模型回复下的真实 CLI 回放。覆盖正负号、小数、下划线、大小写、空格和空串。对照包括反向放宽、改名、遮蔽、不同输入域、标志位、纯注释和非全串搜索。只处理简单的模块常量和顶层函数内的字面量，遇到歧义或超限就跳过。不执行生成代码，不判断业务规则是否正确。这里记录提示是否到达下一次请求，修复率另见实测。

```sh
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C90" node scripts/agent-matrix/acceptance-guard.mjs
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/acceptance-guard.mjs
```

## 长任务的上下文保留

[回放脚本](../../scripts/agent-matrix/long-history.mjs) · [逐项记录](../../docs/evals/agent-history-2026-12-27/results.json)

在[真实仓库首轮](agent-ark.md)的 pytest 10356 任务中，C88 的一次输入长达 84,799 token。后续有两次请求的缓存读为零，输入也随之缩短。服务端缓存可能失效，单凭计量不能断定原因。为核对客户端是否过早丢掉已读信息，另用六种长度的合成消息回放读取六份文件、写入结果、确认完成这八个步骤。

| 构建 | 编辑前仍有全部六份原始回执 | 前序消息原样保留 | 额外摘要请求 | 最终文件正确 |
|---|---:|---:|---:|---:|
| C89 | 3/6 | 36/42 | 6 | 6/6 |
| C90 | 6/6 | 42/42 | 0 | 6/6 |

这里比较每两个相邻操作的消息前缀，在编辑前逐份查找原始回执中的标记。模拟服务用每四个字节一个 token 的固定估计回报用量。请求内容和回复均预先指定，不衡量真实命中率或模型自行完成任务的能力。重跑时在 macOS 上把 `WORLDBASE_BENCH_BIN` 指向对应 CLI，再执行 `node scripts/agent-matrix/long-history.mjs`。

[DeepSeek 公布的模型上下文](https://api-docs.deepseek.com/quick_start/pricing/)大于旧版的保守估计。C90 仅对缺少窗口配置的 DeepSeek V4.1 Flash 确切名称采用 256,000 的估计，仍按原有阈值启动压缩。显式配置和运行时确认的较小窗口优先。保留更多消息可能增加输入 token。测试中的三组短输入两版行为一致。

## 响应中断的离线核对

[逐项记录](../../docs/evals/agent-interrupt-2026-12-27/results.json) · [回放脚本](../../scripts/agent-matrix/interrupted-output.mjs)

使用真实 CLI 连接本机模拟服务。先读取一个文件，再返回一次语法完整但被供应商标为中断的写入请求。若客户端重试，服务端给出下一步操作。逐次确认保留了已读取的数据，未把半截参数送回模型，也未写入被丢弃的文件。没有消耗模型额度。

| 场景 | C88 | C89 |
|---|---|---|
| 1214 版 Responses 连续 1 次或 2 次输出触顶，随后给出完整调用 | 0/2 完成 | 2/2 完成 |
| 第三次仍触顶 | 首次中断时停止 | 两次重试后停止 |
| 过滤、推理截止、预算、运行时限、未知或缺失原因及其他模型 | 7/7 停止 | 7/7 停止 |
| Chat 对照，一次触顶和一次过滤 | 2/2 符合预期 | 2/2 符合预期 |

这 12 项只验证客户端的恢复逻辑。重试从已核实的历史出发，要求在工作区已有成功步骤并具备文件编辑工具。不会自动放宽期限、授予新权限或更改火山的推理设置。手动配置的上下文窗口和运行时发现的更小上限优先于默认估计。

按[源码还原步骤](#还原实测源码)构建两个版本，在 macOS 下设置 `WORLDBASE_BENCH_BIN`，分别运行 `node scripts/agent-matrix/interrupted-output.mjs`。对照数据包含协议、模拟原因、中断次数、模型标识、请求数和是否完成。

## 复算和复测

[校验清单](../../docs/evals/agent-reliability-2026-12-26/manifest.json)记录本地可执行文件、留出题源文件和计量文件的 SHA-256。清单用于识别版本和意外改动，无法独立证明服务端采样结果。公开的 JSONL 仅保存任务编号、状态、用量、耗时及有限的请求类别标志。不存在密钥、对话、工作文件原文或模型推理文本。早期构建未记录所有标志。

在仓库根目录使用 Node.js 22 以上版本即可检查已保存的结果。无需网络、模型授权或公开测试集。完整性检查会拒绝漏题、重复、错误协议、跨模型混用、计量不一致和未声明的字段。分数检查单独报告，单组打平时也会指出未多通过题目。

```sh
node scripts/agent-matrix/reliability.mjs
node scripts/agent-matrix/reliability.mjs --clients 100 c30
node scripts/agent-matrix/reliability.mjs --csv c30 100 | cmp - docs/evals/agent-reliability-2026-12-26/comparison-c30.csv
node scripts/agent-matrix/reliability.mjs --clients 100 c26
node scripts/agent-matrix/reliability.mjs --csv c26 100 | cmp - docs/evals/agent-reliability-2026-12-26/comparison-c26-100.csv
node scripts/agent-matrix/desktop.mjs docs/evals/agent-desktop-c30-2026-12-26.jsonl
node scripts/agent-matrix/reliability.mjs --clients 86 c21
node scripts/agent-matrix/reliability.mjs --csv c21 86 | cmp - docs/evals/agent-reliability-2026-12-26/comparison-c21.csv
node scripts/agent-matrix/summary.mjs docs/evals/agent-reliability-2026-12-26/paired-c21.jsonl --check-pi
node --test scripts/agent-matrix/published.test.mjs scripts/agent-matrix/reliability.test.mjs scripts/agent-matrix/desktop.test.mjs
```

从头运行需 macOS、Rust、Node、Python 3 和[首轮环境准备](../archive/agent-matrix.md#从头复现)中的三个校验过的公开数据文件及参测 CLI。另取[公开题清单](../archive/agent-history.md#固定-c21-后选取的-16-道公开题)锁定的 QuixBugs 版本。公开题只增加一个任务适配器，原任务入口、判题代码和预算保持不变。完整性检查同时核对切换导入前后的运行器摘要。

```sh
python3 -m pip install openpyxl==3.1.5 python-docx==1.2.0 python-pptx==1.0.2 lxml==6.1.3
curl -fLsS https://codeload.github.com/jkoppel/QuixBugs/tar.gz/4257f44b0ff1181dedaedee6a447e133219fcebf -o .tmp/agent-matrix/quix.tar.gz
python3 scripts/agent-matrix/check-references.py
python3 scripts/agent-matrix/public_cases.py verify .tmp/agent-matrix
python3 scripts/agent-matrix/release.py verify .tmp/agent-matrix
node scripts/agent-matrix/run.mjs --tasks public --agents worldbase,pi --max-output 8192
node scripts/agent-matrix/run.mjs --tasks release --agents worldbase,pi --max-output 8192
cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-cli
export WORLDBASE_BENCH_BIN="$PWD/harness-rs/target/debug/worldbase"
pnpm test:agent-matrix
```

### 还原实测源码

为隔离同期开发中的其他功能，实测 CLI 使用单独的 Rust 源码副本。可以在仓库根目录执行下列命令，从基础提交依次还原 [C21](../../docs/evals/agent-reliability-2026-12-26/c21.patch.gz)、[C23](../../docs/evals/agent-reliability-2026-12-26/c23.patch.gz)、[C24](../../docs/evals/agent-reliability-2026-12-26/c24.patch.gz)、[C25](../../docs/evals/agent-reliability-2026-12-26/c25.patch.gz)、[C26](../../docs/evals/agent-reliability-2026-12-26/c26.patch.gz)、[C27](../../docs/evals/agent-reliability-2026-12-26/c27.patch.gz)、[C28](../../docs/evals/agent-reliability-2026-12-26/c28.patch.gz)、[C29](../../docs/evals/agent-reliability-2026-12-26/c29.patch.gz)、[C30](../../docs/evals/agent-reliability-2026-12-26/c30.patch.gz)、[C31](../../docs/evals/agent-reliability-2026-12-26/c31.patch.gz)、[C32](../../docs/evals/agent-reliability-2026-12-26/c32.patch.gz)、[C33](../../docs/evals/agent-reliability-2026-12-26/c33.patch.gz)、[C34](../../docs/evals/agent-reliability-2026-12-26/c34.patch.gz)、[C35](../../docs/evals/agent-reliability-2026-12-26/c35.patch.gz)、[C36](../../docs/evals/agent-reliability-2026-12-26/c36.patch.gz)、[C37](../../docs/evals/agent-reliability-2026-12-26/c37.patch.gz)、[C38](../../docs/evals/agent-reliability-2026-12-26/c38.patch.gz)、[C39](../../docs/evals/agent-reliability-2026-12-26/c39.patch.gz)、[C40](../../docs/evals/agent-reliability-2026-12-26/c40.patch.gz)、[C41](../../docs/evals/agent-reliability-2026-12-26/c41.patch.gz)、[C42](../../docs/evals/agent-reliability-2026-12-26/c42.patch.gz)、[C43](../../docs/evals/agent-reliability-2026-12-26/c43.patch.gz)、[C44](../../docs/evals/agent-reliability-2026-12-26/c44.patch.gz)、[C45](../../docs/evals/agent-reliability-2026-12-26/c45.patch.gz)、[C46](../../docs/evals/agent-reliability-2026-12-26/c46.patch.gz)、[C47](../../docs/evals/agent-reliability-2026-12-26/c47.patch.gz)、[C48](../../docs/evals/agent-reliability-2026-12-26/c48.patch.gz)、[C49](../../docs/evals/agent-reliability-2026-12-26/c49.patch.gz)、[C50](../../docs/evals/agent-reliability-2026-12-26/c50.patch.gz)、[C51](../../docs/evals/agent-reliability-2026-12-26/c51.patch.gz)、[C52](../../docs/evals/agent-reliability-2026-12-26/c52.patch.gz)、[C53](../../docs/evals/agent-reliability-2026-12-26/c53.patch.gz)、[C54](../../docs/evals/agent-reliability-2026-12-26/c54.patch.gz)、[C55](../../docs/evals/agent-reliability-2026-12-26/c55.patch.gz)、[C56](../../docs/evals/agent-reliability-2026-12-26/c56.patch.gz)、[C57](../../docs/evals/agent-reliability-2026-12-26/c57.patch.gz)、[C58](../../docs/evals/agent-reliability-2026-12-26/c58.patch.gz)、[C59](../../docs/evals/agent-reliability-2026-12-26/c59.patch.gz)、[C60](../../docs/evals/agent-reliability-2026-12-26/c60.patch.gz)、[C61](../../docs/evals/agent-reliability-2026-12-26/c61.patch.gz)、[C62](../../docs/evals/agent-reliability-2026-12-26/c62.patch.gz)、[C63](../../docs/evals/agent-reliability-2026-12-26/c63.patch.gz)、[C64](../../docs/evals/agent-reliability-2026-12-26/c64.patch.gz)、[C65](../../docs/evals/agent-reliability-2026-12-26/c65.patch.gz)、[C66](../../docs/evals/agent-reliability-2026-12-26/c66.patch.gz)、[C67](../../docs/evals/agent-reliability-2026-12-26/c67.patch.gz)、[C68](../../docs/evals/agent-reliability-2026-12-26/c68.patch.gz)、[C69](../../docs/evals/agent-reliability-2026-12-26/c69.patch.gz)、[C70](../../docs/evals/agent-reliability-2026-12-26/c70.patch.gz)、[C71](../../docs/evals/agent-reliability-2026-12-26/c71.patch.gz)、[C72](../../docs/evals/agent-reliability-2026-12-26/c72.patch.gz)、[C73](../../docs/evals/agent-reliability-2026-12-26/c73.patch.gz)、[C74](../../docs/evals/agent-reliability-2026-12-26/c74.patch.gz)、[C75](../../docs/evals/agent-reliability-2026-12-26/c75.patch.gz)、[C76](../../docs/evals/agent-reliability-2026-12-26/c76.patch.gz)、[C77](../../docs/evals/agent-reliability-2026-12-26/c77.patch.gz)、[C78](../../docs/evals/agent-reliability-2026-12-26/c78.patch.gz)、[C79](../../docs/evals/agent-reliability-2026-12-26/c79.patch.gz)、[C80](../../docs/evals/agent-reliability-2026-12-26/c80.patch.gz)、[C81](../../docs/evals/agent-reliability-2026-12-26/c81.patch.gz)、[C82](../../docs/evals/agent-reliability-2026-12-26/c82.patch.gz)、[C83](../../docs/evals/agent-reliability-2026-12-26/c83.patch.gz)、[C84](../../docs/evals/agent-reliability-2026-12-26/c84.patch.gz)、[C85](../../docs/evals/agent-reliability-2026-12-26/c85.patch.gz)、[C86](../../docs/evals/agent-reliability-2026-12-26/c86.patch.gz)、[C87](../../docs/evals/agent-reliability-2026-12-26/c87.patch.gz)、[C88](../../docs/evals/agent-reliability-2026-12-26/c88.patch.gz)、[C89](../../docs/evals/agent-reliability-2026-12-26/c89.patch.gz)、[C90](../../docs/evals/agent-reliability-2026-12-26/c90.patch.gz)、[C91](../../docs/evals/agent-reliability-2026-12-26/c91.patch.gz)、[C92](../../docs/evals/agent-reliability-2026-12-26/c92.patch.gz)、[C93](../../docs/evals/agent-reliability-2026-12-26/c93.patch.gz)、[C94](../../docs/evals/agent-reliability-2026-12-26/c94.patch.gz)、[C95](../../docs/evals/agent-reliability-2026-12-26/c95.patch.gz) 和 [C96](../../docs/evals/agent-reliability-2026-12-26/c96.patch.gz)。每个补丁只包含相对于上一步的增量。已从空目录还原各版本，并核对每一步变动文件的 SHA-256，C21 和 C23 各 24 个，C24 共 25 个，C25 和 C26 各 26 个，C27 共 27 个，C28 至 C30 各 29 个，C31 至 C33 各 30 个，C34 共 32 个，C35 共 33 个，C36 共 36 个，C37 共 41 个，C38 共 42 个，C39 共 45 个，C40 共 50 个，C41 共 53 个，C42 共 55 个，C43 共 59 个，C44 共 62 个，C45 共 62 个，C46 共 63 个，C47 共 64 个，C48 共 66 个，C49 共 66 个，C50 共 67 个，C51 共 68 个，C52 共 69 个，C53 共 70 个，C54 共 70 个，C55 共 71 个，C56 共 71 个，C57 共 72 个，C58 共 73 个，C59 共 75 个，C60 共 76 个，C61 共 76 个，C62 共 81 个，C63 共 82 个，C64 共 83 个，C65 共 86 个，C66 共 87 个，C67 共 91 个，C68 共 93 个，C69 共 96 个，C70 共 98 个，C71 共 100 个，C72 共 102 个，C73 共 102 个，C74 共 104 个，C75 共 105 个，C76 共 107 个，C77 共 108 个，C78 共 109 个，C79 共 110 个，C80 共 111 个，C81 共 111 个，C82 共 113 个，C83 共 113 个，C84 共 114 个，C85 共 115 个，C86 共 116 个，C87 共 118 个，C88 共 118 个，C89 共 123 个，C90 共 123 个，C91 共 124 个，C92 共 124 个，C93 共 125 个，C94 共 126 个，C95 共 128 个，C96 共 128 个。编译器、路径和构建环境仍会影响可执行文件摘要。模型采样、缓存和服务负载也会变化。

```sh
set -e
mkdir -p .tmp/agent-matrix
build_dir=$(mktemp -d .tmp/agent-matrix/reconstruct.XXXXXX)
bundle=docs/evals/agent-reliability-2026-12-26
git archive 3d21843765511c496d62556a01118ff23f89d442 harness-rs | tar -xf - -C "$build_dir"
# 还原更早构建时，将下列列表截到所需版本
for version in c21 c23 c24 c25 c26 c27 c28 c29 c30 c31 c32 c33 c34 c35 c36 c37 c38 c39 c40 c41 c42 c43 c44 c45 c46 c47 c48 c49 c50 c51 c52 c53 c54 c55 c56 c57 c58 c59 c60 c61 c62 c63 c64 c65 c66 c67 c68 c69 c70 c71 c72 c73 c74 c75 c76 c77 c78 c79 c80 c81 c82 c83 c84 c85 c86 c87 c88 c89 c90 c91 c92 c93 c94 c95 c96; do
  gzip -dc "$bundle/$version.patch.gz" | git apply --directory="$build_dir" -
  node scripts/agent-matrix/reliability.mjs --verify-source "$version" "$build_dir"
done
CARGO_PROFILE_DEV_DEBUG=0 cargo build --locked --manifest-path "$build_dir/harness-rs/Cargo.toml" -p worldbase-cli
export WORLDBASE_BENCH_BIN="$PWD/$build_dir/harness-rs/target/debug/worldbase"
```

复跑 C36 及后续版本的回归测试时，`worldbase-coding` 还会只读访问仓库根目录和 Electron 的文件。下列步骤从同一提交补齐测试素材。只提取 Rust 目录会使 `benchmark_100` 报缺文件。C71 起在下方八个包外追加 `-p worldbase-project-runtime` 一并测试。

```sh
git archive 3d21843765511c496d62556a01118ff23f89d442 package.json apps/electron/package.json apps/electron/pnpm-lock.yaml apps/electron/tsconfig.json apps/electron/src/main/ai-harness apps/electron/src/shared/agent-workspace-types.ts apps/electron/electron/main-process | tar -xf - -C "$build_dir"
CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 cargo test --locked --manifest-path "$build_dir/harness-rs/Cargo.toml" -j 3 -p worldbase-core -p worldbase-tools -p worldbase-docs -p worldbase-providers -p worldbase-search -p worldbase-cli -p worldbase-scheduler -p worldbase-coding
```

### 同模型实测

下列命令会消耗 OpenCode Go 额度。真实密钥由本地计量进程读取，不要把它放进参数或工作区。可以去掉 `--live --opencode-auth` 先核对任务列表。输出文件必须是新文件。

```sh
out=$(mktemp -d .tmp/agent-matrix/recheck.XXXXXX)
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks all --repeat 2 --agents worldbase,pi --out "$out/original.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks transfer --agents worldbase,pi --out "$out/transfer.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks holdout --agents worldbase,pi --out "$out/holdout.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks holdout --agents opencode,zcode,codex,gemini,kilo,qwen,kimi --out "$out/others.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks workflow --agents worldbase,pi --out "$out/workflow.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks workflow --agents opencode,zcode,codex,gemini,kilo,qwen,kimi --out "$out/workflow-peers.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks transfer --agents opencode,zcode,codex,gemini,kilo,qwen,kimi --out "$out/transfer-peers.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks public --agents worldbase,pi --out "$out/public.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks public --agents opencode,zcode,codex,gemini,kilo,qwen,kimi --out "$out/public-peers.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks release --agents worldbase,pi --out "$out/release.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks release --agents opencode,zcode,codex,gemini,kilo,qwen,kimi --out "$out/release-peers.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks handoff,extra-58296,control-closed,control-open,control-roster,control-reassign --repeat 2 --out "$out/controls.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks native --repeat 3 --out "$out/native.jsonl"
node scripts/agent-matrix/run.mjs --live --opencode-auth --max-output 8192 --tasks periods --repeat 3 --out "$out/periods.jsonl"
node scripts/agent-matrix/summary.mjs "$out/original.jsonl" --check-pi
```

### 多轮对话的复测入口

在上面还原的 C30 目录中编译 [Rust 测试程序](../../harness-rs/crates/core/tests/harness_eval.rs)。[对话运行器](../../scripts/agent-matrix/run-desktop.mjs)在本机启动限流代理，测试子进程只接触临时凭据。下面的 `--live` 命令会调用模型。测试程序在有失分时以非零状态退出，仍需保留已产生的全部记录。`--project` 会检查 11 个场景是否齐全，并只导出固定类别和计量值。

```sh
bin=$(CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 cargo test --no-run --locked \
  --manifest-path "$build_dir/harness-rs/Cargo.toml" -p worldbase-core --test harness_eval \
  --message-format=json | node --input-type=module -e '
  import { readFileSync } from "node:fs"
  for (const line of readFileSync(0, "utf8").trim().split("\n")) {
    const item = JSON.parse(line)
    if (item.target?.name === "harness_eval" && item.executable) console.log(item.executable)
  }')
desktop_status=0
node scripts/agent-matrix/run-desktop.mjs --live --opencode-auth --bin "$bin" --out "$out/desktop.log" || desktop_status=$?
node scripts/agent-matrix/desktop.mjs --project < "$out/desktop.log" > "$out/desktop.jsonl"
node scripts/agent-matrix/desktop.mjs "$out/desktop.jsonl"
test "$desktop_status" -eq 0
```

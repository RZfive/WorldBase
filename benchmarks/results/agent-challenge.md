# 多文件与复杂编程交付评测

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-26 · macOS arm64 · OpenCode Go · `deepseek-v4.1-flash`

[任务和验收](#任务和验收) · [早期复测与试跑](../archive/challenge-history.md) · [复现](#复现)

## C47 难题实测

WorldBase C47 首交 17/20，Pi 首交 19/20。收到反馈后，WorldBase 修好时间计算题的逾期清单，最终 18/20。Pi 修正了工单清单，最终 20/20。两者的办公题均为 10/10。WorldBase 在 Forth 解析时多推进一次下标，又在围棋题把合法但已有棋子的坐标当成无效输入。两个问题修订时都连续三次达到输出上限，一次超时，一次未完成。全组 88 次模型请求中有 10 次达到上限，占输出 token 的 52.80%。逐组复算可运行 `node scripts/agent-matrix/scorecard.mjs --limits`。其余七款保留第一次测试的原始成绩。

[原始用量和判定](../../docs/evals/agent-challenge-2026-12-26/paired-c47.jsonl) · [另七款原始记录](../../docs/evals/agent-challenge-2026-12-26/peers.jsonl) · [逐次提交表](../../docs/evals/agent-challenge-2026-12-26/comparison-c47.csv)

| Agent | 首交 | 编程最终 | 办公最终 | 最终 | 修复数/收到反馈 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 17/20 | 8/10 | 10/10 | 18/20 | 1/3 | 747,229 | 58.18% |
| Pi | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 433,066 | 74.38% |
| OpenCode | 20/20 | 10/10 | 10/10 | 20/20 | — | 604,237 | 78.91% |
| ZCode CLI | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 831,363 | 68.89% |
| Codex CLI | 16/20 | 9/10 | 10/10 | 19/20 | 3/3 | 979,364 | 78.18% |
| Gemini CLI | 14/20 | 5/10 | 10/10 | 15/20 | 1/1 | — | — |
| Kilo Code | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 683,971 | 69.82% |
| Qwen Code | 17/20 | 10/10 | 10/10 | 20/20 | 3/3 | 654,901 | 73.21% |
| Kimi Code | 18/20 | 9/10 | 10/10 | 19/20 | 1/2 | 728,970 | 65.90% |

| Agent | 编程首交 | 办公首交 | 文件合格 | 合格但未过 | P50 秒 | P90 秒 | 请求 | 修订 token | 用量缺失次数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 8 | 9 | 18 | 0 | 38.5 | 299.7 | 88 | 181,066 | 0 |
| Pi | 10 | 9 | 20 | 0 | 22.1 | 68.5 | 84 | 22,471 | 0 |
| OpenCode | 10 | 10 | 20 | 0 | 23.9 | 91.9 | 98 | 0 | 0 |
| ZCode CLI | 10 | 9 | 20 | 0 | 33.0 | 138.6 | 82 | 18,981 | 0 |
| Codex CLI | 7 | 9 | 19 | 0 | 31.1 | 119.2 | 71 | 118,630 | 0 |
| Gemini CLI | 5 | 9 | 15 | 0 | 27.9 | 360.0 | 82 | 26,150 | 2 |
| Kilo Code | 9 | 10 | 20 | 0 | 24.7 | 72.5 | 96 | 40,708 | 0 |
| Qwen Code | 7 | 10 | 20 | 0 | 23.0 | 84.9 | 75 | 193,081 | 0 |
| Kimi Code | 8 | 10 | 19 | 0 | 27.3 | 90.1 | 70 | 85,606 | 0 |

| Agent | 输入 | 缓存读 | 未命中输入 | 输出 | 每次提交首请求缓存率 | 后续缓存率 | 总 token / 通过数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 436,913 | 254,208 | 182,705 | 310,316 | 70.60% | 56.87% | 41,513 |
| Pi | 350,053 | 260,352 | 89,701 | 83,013 | 19.70% | 82.27% | 21,653 |
| OpenCode | 504,136 | 397,824 | 106,312 | 100,101 | 66.83% | 79.25% | 30,212 |
| ZCode CLI | 647,134 | 445,824 | 201,310 | 184,229 | 52.91% | 71.03% | 41,568 |
| Codex CLI | 837,434 | 654,720 | 182,714 | 141,930 | 63.88% | 83.37% | 51,545 |
| Gemini CLI | — | — | — | — | — | — | — |
| Kilo Code | 603,165 | 421,120 | 182,045 | 80,806 | 31.92% | 80.18% | 34,199 |
| Qwen Code | 532,717 | 390,016 | 142,701 | 122,184 | 50.30% | 79.12% | 32,745 |
| Kimi Code | 604,419 | 398,336 | 206,083 | 124,551 | 17.82% | 78.99% | 38,367 |

| Agent | 反馈后通过 | 最终未通过 |
|---|---|---|
| WorldBase | `ops-clock` | `poly-forth` (timeout)、`poly-go-counting` (incomplete) |
| Pi | `ops-apply` | — |
| OpenCode | — | — |
| ZCode CLI | `ops-forecast` | — |
| Codex CLI | `poly-forth`、`poly-go-counting`、`ops-amend` | `poly-book-store` (error) |
| Gemini CLI | `ops-fifo` | `poly-book-store` (timeout)、`poly-forth` (timeout)、`poly-react` (timeout)、`poly-sgf-parsing` (timeout)、`multi-dispatch` (timeout) |
| Kilo Code | `multi-dispatch` | — |
| Qwen Code | `poly-book-store`、`poly-go-counting`、`poly-react` | — |
| Kimi Code | `poly-forth` | `poly-go-counting` (tests) |

## 任务和验收

难题与[原有百题](agent-reliability.md)分别计分。这里增加了交付物数量、状态管理和跨文件推理的要求。每题一分，20 题满分。每款客户端均可在首次提交未满足指定检查时收到一次反馈。表中同时报告首交和最终成绩。

### 编程

从 [Aider Polyglot 的固定版本](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f)选择八道 Exercism Python 题。共 176 个上游单测，题面取自随附说明和补充文件，保留原骨架。上游公开资料和测试可能出现在模型训练数据中。参考[上游评测方法](https://github.com/Aider-AI/aider/blob/main/aider/website/docs/benchmarks.md)区分首次与反馈后的完成率。本地规则对测试可见性、反馈和执行权限另作限制，分数只适用于本次配置，不能与官方完整多语言榜单直接换算。

| 来源 | 任务 | 核验内容 | 单测 |
|---|---|---|---:|
| Polyglot | `poly-book-store` | 组合折扣与最优拆单 | 20 |
| Polyglot | `poly-bowling` | 计分状态机、无效路径和最后一局 | 31 |
| Polyglot | `poly-connect` | 六邻接路径和胜负判断 | 10 |
| Polyglot | `poly-dominoes` | 方向、重复元素与闭合链 | 13 |
| Polyglot | `poly-forth` | 栈、运算、词定义、错误类型 | 54 |
| Polyglot | `poly-go-counting` | 棋盘连通区域与边界 | 11 |
| Polyglot | `poly-react` | 依赖更新、稳定值与回调 | 14 |
| Polyglot | `poly-sgf-parsing` | 递归语法、分支、转义与错误 | 23 |
| 自编 | `multi-ledger` | 两个模块处理版本冲突、撤销恢复和余额区间 | 10 |
| 自编 | `multi-dispatch` | 两个模块处理无环图、关键路径和资源约束，含 2,000 层链 | 9 |

[编程适配器](../../scripts/agent-matrix/hard_code.py)向所有客户端补充同样的 Python 调用约定，包括输出类型和必要的异常消息。不提供测试、算法或示例解。两个[多模块项目](../../scripts/agent-matrix/hard_projects.py)各有一份说明和两个待修模块。提交后的 Python 代码仅在[独立沙箱](../../scripts/agent-matrix/humaneval.py)加载，CPU 上限 2 秒，墙钟 4 秒，驻留内存上限 128 MiB。逐题执行所有测试，跳过测试也算失败。10 份参考实现全部通过，原始骨架全部失败。行为测试无法证明所有复杂度承诺或内部实现方式。

### 办公

[十个自编案例](../../scripts/agent-matrix/hard_office.mjs)基于合成数据，使用中英文任务说明。共 21 份交付物，涵盖单个 JSON 文档和原位修改的 Markdown。公开对照使用每个客户端都可读写的文本格式。真实 Word、Excel、PowerPoint 的结构与数据校验在[原生 Office 实测](../archive/agent-history.md#独立的-office-文件验收)中单独报告。

| 任务 | 业务要求 | 需同时交付 |
|---|---|---|
| `ops-reconcile` | 跨表修订、撤销、退款和逐笔换汇 | 入账明细、分组总额及排除清单 |
| `ops-apportion` | 先排除冻结单位，再按最大余数分配预算 | 支付表、每组尾差领取顺序 |
| `ops-incidents` | 合并告警，扣减全局和局部维护 | 连续停机区间、分站累计时长 |
| `ops-fifo` | 指定时点先进先出，缺货不回补 | 订单履约及成本、剩余批次库存 |
| `ops-consent` | 截止时点的授权、排除名单、不可信备注 | 匿名公示、内部排除原因 |
| `ops-amend` | 合并字段修订并改写指定片段 | 保留归档原文的交接文档、负责人统计 |
| `ops-roster` | 处理前置约束和连续可用时段 | 排班明细、人员负载 |
| `ops-clock` | 跨时区、闰日、重叠暂停和截止时间 | 到期时间与暂停时长、逾期清单 |
| `ops-forecast` | 实际数优先，零值与缺失值分开处理 | 调整后各期预测、相对基线的偏差 |
| `ops-apply` | 按时间和账号分摊回款、拆分冲销 | 核销明细、未使用款项、未结发票 |

[文件验收](../../scripts/agent-matrix/hard.mjs)比较所有必交文件。只读输入按字节保护，额外文件、链接、非法 UTF-8、超过 64 KiB 的文件均不合格。JSON 比较值、类型和数组顺序，忽略对象键顺序和无意义空白，拒绝重复键。Markdown 逐字节比较，包括最后一个换行。只交汇总或只交明细均不能得分。

## 一次反馈的规则

1. [运行器](../../scripts/agent-matrix/run-hard.mjs)将一题一客户端分配到唯一临时目录。保留各自工具、系统提示和模型协议适配，轮换每题启动顺序，同时最多两款。客户端仅可通过本地代理使用指定模型。提示禁止网络、代码执行和额外文件，Codex 使用本地命令读取和打补丁。各工具的技术权限差异见[初始配置](../archive/agent-matrix.md#预算工具和隔离边界)。
2. 每次提交限 360 秒、10 个模型请求，统一在代理端把每个请求的输出上限设置为 16,384，包含推理。两个提交共享 180,000 总 token，缓存读已在输入内。单次请求可能越过剩余预算，超出后按失败计，按实际用量统计。超时会结束进程，已发出的请求可另等最多 60 秒接收用量。
3. 首交在预算内、用量完整且正常结束或明确未完成时，如果判定为缺文件、JSON 不合法、值不符、单测未过，统一再提交一次。其他状态不提供修订。保留原工作区，换一个空白客户端配置与会话，重新给出同一任务和一条失败类别。编程最多给出一个可复现的上游或自编测试名，无法定位时只给模块加载或整套测试失败。办公只给出文件和问题类型或首处不符的行号。不会返回模型输出、正确值或异常正文。
4. 最终分需要最后一次提交通过全部检查并正常结束。每次修订的所有请求都计入总消耗。一次交付正确就不再重复。修复率的分母是实际收到反馈的任务，不等于所有首交失败。服务端缓存无法强制清空，命中率按总缓存读取除以总输入计算。只要有用量缺失就不展示该组完整消耗与命中率。

## 读表说明

- “文件合格”按该题最后一次提交的文件判定，不考虑客户端状态。“合格但未过”包括超时、超预算、用量不完整和未正常结束。此类任务最终仍是零分。超时后会等候已发出请求的用量，不能继续修改文件。
- 每题用时是实际提交的客户端进程耗时之和，包含修订，不含准备数据、关停后的用量等待和单测。P50 与 P90 取升序第 10、18 项。各任务同时运行的客户端数和服务负载可能不同。不能据此推断固定的速度差。
- 首请求缓存率按每次提交的第一个模型请求汇总。其余请求另算。总 token 除以通过数会把失败和修订一并计入。数字包含客户端发往同一模型的系统提示、工具定义、对话、工具结果和推理，不包含客户端本地运算。破折号表示该项没有样本或用量不完整。
- 20 题是固定的小样本，每题占五个百分点。各客户端使用自己的提示、工具和结束条件。代理统一上游模型和输出限制，未统一推理偏好、服务端缓存或本地上下文策略。客户端可能向自己的工具声明较低输出上限。Codex CLI 使用 Responses，Gemini CLI 的请求经过协议转换。不同批次会重用同一组对照记录，不能当成多个独立样本。

## 复现

[版本与文件校验值](../../docs/evals/agent-challenge-2026-12-26/manifest.json)用于检查输入、预算、执行代码和记录是否发生改变，不能证明供应商采样的真实性。公开记录不含凭据、原始对话、模型推理文本和代码正文。

在仓库根目录使用 Node.js 22 及以上版本离线复算，不需要账号、数据包或模型。

```sh
node scripts/agent-matrix/hard-report.mjs pilot
node scripts/agent-matrix/hard-report.mjs c34
node scripts/agent-matrix/hard-report.mjs c34 --csv | cmp - docs/evals/agent-challenge-2026-12-26/comparison-c34.csv
```

重新运行需要 macOS、CPython 3.9、[参测客户端](../archive/agent-matrix.md#从头复现)和[同一构建的 CLI](agent-reliability.md#还原实测源码)。项目不分发第三方试题。来源为 [Aider Polyglot](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f) 和 [Exercism Python](https://github.com/exercism/python/blob/main/LICENSE)。

```sh
mkdir -p .tmp/agent-matrix
curl -fLsS https://codeload.github.com/Aider-AI/polyglot-benchmark/tar.gz/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f -o .tmp/agent-matrix/polyglot.tar.gz
python3 scripts/agent-matrix/hard_code.py verify .tmp/agent-matrix
node --test scripts/agent-matrix/hard.test.mjs
node scripts/agent-matrix/run-hard.mjs --agents worldbase,pi
```

以下实测命令会消耗额度。先将 `WORLDBASE_BENCH_BIN` 指向还原构建。真实供应商密钥只由代理从本机 OpenCode 配置读取。输出到新目录，避免覆盖历史结果。

```sh
out=$(mktemp -d .tmp/agent-matrix/challenge.XXXXXX)
node scripts/agent-matrix/run-hard.mjs --live --opencode-auth --agents worldbase,pi --out "$out/paired.jsonl"
node scripts/agent-matrix/run-hard.mjs --live --opencode-auth --agents opencode,zcode,codex,gemini,kilo,qwen,kimi --out "$out/peers.jsonl"
```

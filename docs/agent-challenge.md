# 多文件与复杂编程交付评测

2026-12-26 · macOS arm64 · OpenCode Go · `deepseek-v4.1-flash`

## C35 难题实测

WorldBase 首交 16/20，Pi 首交 18/20。一次反馈后分别是 19/20 和 20/20。WorldBase 在混合入库、筛选公示和 Forth 题修复了错误。围棋题两次都未通过同一个检查，第二次仅修改异常消息，遇到已占用的合法坐标时仍抛出异常。缓存率相近，WorldBase 累计用量比 Pi 多约 77%。另七个客户端沿用下方 C34 表中的原批次，不能按两批重复计算。

[原始用量和判定](./evals/agent-challenge-2026-12-26/paired-c35.jsonl) · [另七款原始记录](./evals/agent-challenge-2026-12-26/peers.jsonl) · [逐次提交表](./evals/agent-challenge-2026-12-26/comparison-c35.csv)

| Agent | 首交 | 编程最终 | 办公最终 | 最终 | 修复数/收到反馈 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 16/20 | 9/10 | 10/10 | 19/20 | 3/4 | 706,410 | 59.52% |
| Pi | 18/20 | 10/10 | 10/10 | 20/20 | 2/2 | 398,661 | 59.50% |
| OpenCode | 20/20 | 10/10 | 10/10 | 20/20 | — | 604,237 | 78.91% |
| ZCode CLI | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 831,363 | 68.89% |
| Codex CLI | 16/20 | 9/10 | 10/10 | 19/20 | 3/3 | 979,364 | 78.18% |
| Gemini CLI | 14/20 | 5/10 | 10/10 | 15/20 | 1/1 | — | — |
| Kilo Code | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 683,971 | 69.82% |
| Qwen Code | 17/20 | 10/10 | 10/10 | 20/20 | 3/3 | 654,901 | 73.21% |
| Kimi Code | 18/20 | 9/10 | 10/10 | 19/20 | 1/2 | 728,970 | 65.90% |

| Agent | 编程首交 | 办公首交 | 文件合格 | 合格但未过 | P50 秒 | P90 秒 | 请求 | 修订 token | 用量缺失次数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 8 | 8 | 19 | 0 | 38.6 | 227.1 | 94 | 168,021 | 0 |
| Pi | 9 | 9 | 20 | 0 | 20.1 | 58.0 | 76 | 43,527 | 0 |
| OpenCode | 10 | 10 | 20 | 0 | 23.9 | 91.9 | 98 | 0 | 0 |
| ZCode CLI | 10 | 9 | 20 | 0 | 33.0 | 138.6 | 82 | 18,981 | 0 |
| Codex CLI | 7 | 9 | 19 | 0 | 31.1 | 119.2 | 71 | 118,630 | 0 |
| Gemini CLI | 5 | 9 | 15 | 0 | 27.9 | 360.0 | 82 | 26,150 | 2 |
| Kilo Code | 9 | 10 | 20 | 0 | 24.7 | 72.5 | 96 | 40,708 | 0 |
| Qwen Code | 7 | 10 | 20 | 0 | 23.0 | 84.9 | 75 | 193,081 | 0 |
| Kimi Code | 8 | 10 | 19 | 0 | 27.3 | 90.1 | 70 | 85,606 | 0 |

| Agent | 输入 | 缓存读 | 未命中输入 | 输出 | 每次提交首请求缓存率 | 后续缓存率 | 总 token / 通过数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 464,972 | 276,736 | 188,236 | 241,438 | 45.84% | 60.93% | 37,179 |
| Pi | 302,443 | 179,968 | 122,475 | 96,218 | 13.26% | 67.87% | 19,933 |
| OpenCode | 504,136 | 397,824 | 106,312 | 100,101 | 66.83% | 79.25% | 30,212 |
| ZCode CLI | 647,134 | 445,824 | 201,310 | 184,229 | 52.91% | 71.03% | 41,568 |
| Codex CLI | 837,434 | 654,720 | 182,714 | 141,930 | 63.88% | 83.37% | 51,545 |
| Gemini CLI | — | — | — | — | — | — | — |
| Kilo Code | 603,165 | 421,120 | 182,045 | 80,806 | 31.92% | 80.18% | 34,199 |
| Qwen Code | 532,717 | 390,016 | 142,701 | 122,184 | 50.30% | 79.12% | 32,745 |
| Kimi Code | 604,419 | 398,336 | 206,083 | 124,551 | 17.82% | 78.99% | 38,367 |

| Agent | 反馈后通过 | 最终未通过 |
|---|---|---|
| WorldBase | `ops-fifo`、`poly-forth`、`ops-consent` | `poly-go-counting` (tests) |
| Pi | `ops-incidents`、`poly-go-counting` | — |
| OpenCode | — | — |
| ZCode CLI | `ops-forecast` | — |
| Codex CLI | `poly-forth`、`poly-go-counting`、`ops-amend` | `poly-book-store` (error) |
| Gemini CLI | `ops-fifo` | `poly-book-store` (timeout)、`poly-forth` (timeout)、`poly-react` (timeout)、`poly-sgf-parsing` (timeout)、`multi-dispatch` (timeout) |
| Kilo Code | `multi-dispatch` | — |
| Qwen Code | `poly-book-store`、`poly-go-counting`、`poly-react` | — |
| Kimi Code | `poly-forth` | `poly-go-counting` (tests) |

## C34 难题实测

同批首交 WorldBase 18/20，Pi 15/20。两者最终均为 19/20。WorldBase 在保龄球题依反馈修复，Pi 修复了四题。WorldBase 试跑中未能按时交付的三题在 C34 均按时完成。两次运行使用了不同的判题器与模型采样，不能将全部变化归因于客户端。

WorldBase 的首交累计 515,325 token，Pi 为 370,109。加上所有修订后 WorldBase 多用 187,247 token，缓存命中率低 2.48 个百分点。办公题 WorldBase 合计 127,191 token，Pi 为 128,974。双方唯一的最终失分都在 `poly-forth`。WorldBase 两次提交共 187,800 token，超过共享预算 7,800，即使放宽预算也仍有测试未通过。Pi 该题用了 43,195 token。WorldBase 与 Pi 总消耗差额中，144,605 token 来自这一题。全表均包含它。

具体来看，WorldBase 修复了同名词重新定义时的自引用，但没有处理其他词对旧定义的引用。Pi 修复了负数，随后未通过同名重定义。这两类错误只有交付完整程序后跑测试才能确认。

其余七款按相同题目和限制单独运行。OpenCode 首交全过。ZCode CLI、Kilo Code 和 Qwen Code 在一次反馈后也达到 20/20。Codex CLI 有一道程序未正常结束。Gemini CLI 有五道编程题超时，其中两次未收到完整用量，按失败保留。所有客户端都通过了十道办公题的最终验收。每款客户端只对未满足检查的题目进行规定内的修订。

[原始用量和判定](./evals/agent-challenge-2026-12-26/paired-c34.jsonl) · [另七款原始记录](./evals/agent-challenge-2026-12-26/peers.jsonl) · [逐次提交表](./evals/agent-challenge-2026-12-26/comparison-c34.csv)

| Agent | 首交 | 编程最终 | 办公最终 | 最终 | 修复数/收到反馈 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 18/20 | 9/10 | 10/10 | 19/20 | 1/2 | 636,286 | 60.98% |
| Pi | 15/20 | 9/10 | 10/10 | 19/20 | 4/5 | 449,039 | 63.46% |
| OpenCode | 20/20 | 10/10 | 10/10 | 20/20 | — | 604,237 | 78.91% |
| ZCode CLI | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 831,363 | 68.89% |
| Codex CLI | 16/20 | 9/10 | 10/10 | 19/20 | 3/3 | 979,364 | 78.18% |
| Gemini CLI | 14/20 | 5/10 | 10/10 | 15/20 | 1/1 | — | — |
| Kilo Code | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 683,971 | 69.82% |
| Qwen Code | 17/20 | 10/10 | 10/10 | 20/20 | 3/3 | 654,901 | 73.21% |
| Kimi Code | 18/20 | 9/10 | 10/10 | 19/20 | 1/2 | 728,970 | 65.90% |

| Agent | 编程首交 | 办公首交 | 文件合格 | 合格但未过 | P50 秒 | P90 秒 | 请求 | 修订 token | 用量缺失次数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 8 | 10 | 19 | 0 | 24.0 | 101.2 | 83 | 120,961 | 0 |
| Pi | 6 | 9 | 19 | 0 | 26.7 | 86.4 | 90 | 78,930 | 0 |
| OpenCode | 10 | 10 | 20 | 0 | 23.9 | 91.9 | 98 | 0 | 0 |
| ZCode CLI | 10 | 9 | 20 | 0 | 33.0 | 138.6 | 82 | 18,981 | 0 |
| Codex CLI | 7 | 9 | 19 | 0 | 31.1 | 119.2 | 71 | 118,630 | 0 |
| Gemini CLI | 5 | 9 | 15 | 0 | 27.9 | 360.0 | 82 | 26,150 | 2 |
| Kilo Code | 9 | 10 | 20 | 0 | 24.7 | 72.5 | 96 | 40,708 | 0 |
| Qwen Code | 7 | 10 | 20 | 0 | 23.0 | 84.9 | 75 | 193,081 | 0 |
| Kimi Code | 8 | 10 | 19 | 0 | 27.3 | 90.1 | 70 | 85,606 | 0 |

| Agent | 输入 | 缓存读 | 未命中输入 | 输出 | 每次提交首请求缓存率 | 后续缓存率 | 总 token / 通过数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 448,960 | 273,792 | 175,168 | 187,326 | 46.28% | 62.41% | 33,489 |
| Pi | 349,374 | 221,696 | 127,678 | 99,665 | 24.36% | 70.38% | 23,634 |
| OpenCode | 504,136 | 397,824 | 106,312 | 100,101 | 66.83% | 79.25% | 30,212 |
| ZCode CLI | 647,134 | 445,824 | 201,310 | 184,229 | 52.91% | 71.03% | 41,568 |
| Codex CLI | 837,434 | 654,720 | 182,714 | 141,930 | 63.88% | 83.37% | 51,545 |
| Gemini CLI | — | — | — | — | — | — | — |
| Kilo Code | 603,165 | 421,120 | 182,045 | 80,806 | 31.92% | 80.18% | 34,199 |
| Qwen Code | 532,717 | 390,016 | 142,701 | 122,184 | 50.30% | 79.12% | 32,745 |
| Kimi Code | 604,419 | 398,336 | 206,083 | 124,551 | 17.82% | 78.99% | 38,367 |

| Agent | 反馈后通过 | 最终未通过 |
|---|---|---|
| WorldBase | `poly-bowling` | `poly-forth` (budget) |
| Pi | `poly-book-store`、`poly-bowling`、`poly-go-counting`、`ops-apply` | `poly-forth` (tests) |
| OpenCode | — | — |
| ZCode CLI | `ops-forecast` | — |
| Codex CLI | `poly-forth`、`poly-go-counting`、`ops-amend` | `poly-book-store` (error) |
| Gemini CLI | `ops-fifo` | `poly-book-store` (timeout)、`poly-forth` (timeout)、`poly-react` (timeout)、`poly-sgf-parsing` (timeout)、`multi-dispatch` (timeout) |
| Kilo Code | `multi-dispatch` | — |
| Qwen Code | `poly-book-store`、`poly-go-counting`、`poly-react` | — |
| Kimi Code | `poly-forth` | `poly-go-counting` (tests) |

## 任务和验收

难题与[原有百题](./agent-reliability.md)分别计分。这里增加了交付物数量、状态管理和跨文件推理的要求。每题一分，20 题满分。每款客户端均可在首次提交未满足指定检查时收到一次反馈。表中同时报告首交和最终成绩。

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

[编程适配器](../scripts/agent-matrix/hard_code.py)向所有客户端补充同样的 Python 调用约定，包括输出类型和必要的异常消息。不提供测试、算法或示例解。两个[多模块项目](../scripts/agent-matrix/hard_projects.py)各有一份说明和两个待修模块。提交后的 Python 代码仅在[独立沙箱](../scripts/agent-matrix/humaneval.py)加载，CPU 上限 2 秒，墙钟 4 秒，驻留内存上限 128 MiB。逐题执行所有测试，跳过测试也算失败。10 份参考实现全部通过，原始骨架全部失败。行为测试无法证明所有复杂度承诺或内部实现方式。

### 办公

[十个自编案例](../scripts/agent-matrix/hard_office.mjs)基于合成数据，使用中英文任务说明。共 21 份交付物，涵盖单个 JSON 文档和原位修改的 Markdown。公开对照使用每个客户端都可读写的文本格式。真实 Word、Excel、PowerPoint 的结构与数据校验在[原生 Office 实测](./agent-reliability.md#独立的-office-文件验收)中单独报告。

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

[文件验收](../scripts/agent-matrix/hard.mjs)比较所有必交文件。只读输入按字节保护，额外文件、链接、非法 UTF-8、超过 64 KiB 的文件均不合格。JSON 比较值、类型和数组顺序，忽略对象键顺序和无意义空白，拒绝重复键。Markdown 逐字节比较，包括最后一个换行。只交汇总或只交明细均不能得分。

## 一次反馈的规则

1. [运行器](../scripts/agent-matrix/run-hard.mjs)将一题一客户端分配到唯一临时目录。保留各自工具、系统提示和模型协议适配，轮换每题启动顺序，同时最多两款。客户端仅可通过本地代理使用指定模型。提示禁止网络、代码执行和额外文件，Codex 使用本地命令读取和打补丁。各工具的技术权限差异见[初始配置](./agent-matrix.md#预算工具和隔离边界)。
2. 每次提交限 360 秒、10 个模型请求，统一在代理端把每个请求的输出上限设置为 16,384，包含推理。两个提交共享 180,000 总 token，缓存读已在输入内。单次请求可能越过剩余预算，超出后按失败计，按实际用量统计。超时会结束进程，已发出的请求可另等最多 60 秒接收用量。
3. 首交在预算内、用量完整且正常结束或明确未完成时，如果判定为缺文件、JSON 不合法、值不符、单测未过，统一再提交一次。其他状态不提供修订。保留原工作区，换一个空白客户端配置与会话，重新给出同一任务和一条失败类别。编程最多给出一个可复现的上游或自编测试名，无法定位时只给模块加载或整套测试失败。办公只给出文件和问题类型或首处不符的行号。不会返回模型输出、正确值或异常正文。
4. 最终分需要最后一次提交通过全部检查并正常结束。每次修订的所有请求都计入总消耗。一次交付正确就不再重复。修复率的分母是实际收到反馈的任务，不等于所有首交失败。服务端缓存无法强制清空，命中率按总缓存读取除以总输入计算。只要有用量缺失就不展示该组完整消耗与命中率。

## 读表说明

- “文件合格”按该题最后一次提交的文件判定，不考虑客户端状态。“合格但未过”包括超时、超预算、用量不完整和未正常结束。此类任务最终仍是零分。超时后会等候已发出请求的用量，不能继续修改文件。
- 每题用时是实际提交的客户端进程耗时之和，包含修订，不含准备数据、关停后的用量等待和单测。P50 与 P90 取升序第 10、18 项。各任务同时运行的客户端数和服务负载可能不同。不能据此推断固定的速度差。
- 首请求缓存率按每次提交的第一个模型请求汇总。其余请求另算。总 token 除以通过数会把失败和修订一并计入。数字包含客户端发往同一模型的系统提示、工具定义、对话、工具结果和推理，不包含客户端本地运算。破折号表示该项没有样本或用量不完整。
- 20 题是固定的小样本，每题占五个百分点。各客户端使用自己的提示、工具和结束条件。代理统一上游模型和输出限制，未统一推理偏好、服务端缓存或本地上下文策略。客户端可能向自己的工具声明较低输出上限。Codex CLI 使用 Responses，Gemini CLI 的请求经过协议转换。不同批次会重用同一组对照记录，不能当成多个独立样本。

## C32 开发试跑

这轮用于诊断长推理和多文件交付。C32 首交 14 题，修复一题，最终 15/20。Pi 从 17/20 到 19/20。两款客户端都通过了两个双模块项目。以下表格和[逐次判定](./evals/agent-challenge-2026-12-26/pilot/comparison-c32.csv)保留最初的结果。计分时未补跑已尝试的任务。

WorldBase 有 10 个请求触及输出上限，Pi 有 1 个。WorldBase 在保龄球题超时，最后一个请求的完整用量未返回，其余 106 次请求已用 838,417 token。表中不推算总量。保龄球和 SGF 解析的文件合格，但客户端未在限时内结束。再加上下面复核的响应式依赖题，三份超时文件均能通过单测，最终都按零分处理。

**旧判题器的问题**　Python 父进程在写入较长输入时，计时轮询可能中断管道写入，子进程得不到完整内容。修正后按未写入的偏移继续传输，保留原时间、内存和权限限制。已用 50,000 字节以上输入、参考解、空骨架和故意错误的代码验证修复。

- 离线重验本轮保留的 10 份未获分编程提交。响应式依赖题由模块加载失败变为 14 项测试通过，仍超时。两款客户端的四份 Forth 提交之前只报告模块加载失败，修正后仍未通过，但能给出具体测试名，分别涉及负数与同名重定义。另五份文件检查结论不变。
- Forth 题面对整数的字面描述与负数测试存在歧义。正式组保留同样的公开题面和原测试。因试跑反馈受影响，修复后全部客户端都从第一题重新开始。开发中已经看到这些错题，后续版本的成绩反映同题改进，不能视作盲测。
- 另重验原有评测中保留的 36 份单测失败文件，仍然失败。旧[判题器源码](./evals/agent-reliability-2026-12-26/humaneval-v1.py.gz)、[试跑清单](./evals/agent-challenge-2026-12-26/pilot/manifest.json)和[请求计量](./evals/agent-challenge-2026-12-26/pilot/paired-c32.jsonl)可供核对。未公开模型生成的代码，不能仅用公开记录重做这一步离线重判。

| Agent | 首交 | 编程最终 | 办公最终 | 最终 | 修复数/收到反馈 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 14/20 | 5/10 | 10/10 | 15/20 | 1/3 | — | — |
| Pi | 17/20 | 9/10 | 10/10 | 19/20 | 2/3 | 405,412 | 60.66% |

| Agent | 编程首交 | 办公首交 | 文件合格 | 合格但未过 | P50 秒 | P90 秒 | 请求 | 修订 token | 用量缺失次数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 5 | 9 | 17 | 2 | 28.6 | 360.0 | 107 | 116,139 | 1 |
| Pi | 8 | 9 | 19 | 0 | 25.5 | 87.8 | 82 | 62,098 | 0 |

| Agent | 输入 | 缓存读 | 未命中输入 | 输出 | 每次提交首请求缓存率 | 后续缓存率 | 总 token / 通过数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | — | — | — | — | — | — | — |
| Pi | 306,998 | 186,240 | 120,758 | 98,414 | 19.04% | 68.46% | 21,337 |

| Agent | 反馈后通过 | 最终未通过 |
|---|---|---|
| WorldBase | `ops-incidents` | `poly-bowling` (timeout)、`poly-forth` (tests)、`poly-go-counting` (incomplete)、`poly-react` (timeout)、`poly-sgf-parsing` (timeout) |
| Pi | `poly-book-store`、`ops-fifo` | `poly-forth` (tests) |

## 复现

[版本与文件校验值](./evals/agent-challenge-2026-12-26/manifest.json)用于检查输入、预算、执行代码和记录是否发生改变，不能证明供应商采样的真实性。公开记录不含凭据、原始对话、模型推理文本和代码正文。

在仓库根目录使用 Node.js 22 及以上版本离线复算，不需要账号、数据包或模型。

```sh
node scripts/agent-matrix/hard-report.mjs pilot
node scripts/agent-matrix/hard-report.mjs c34
node scripts/agent-matrix/hard-report.mjs c34 --csv | cmp - docs/evals/agent-challenge-2026-12-26/comparison-c34.csv
```

重新运行需要 macOS、CPython 3.9、[参测客户端](./agent-matrix.md#从头复现)和[同一构建的 CLI](./agent-reliability.md#还原实测源码)。项目不分发第三方试题。来源为 [Aider Polyglot](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f) 和 [Exercism Python](https://github.com/exercism/python/blob/main/LICENSE)。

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

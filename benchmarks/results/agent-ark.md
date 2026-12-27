# 火山方舟 Agent Plan 同模型复测

[评测首页](../README.md) · [工作簿与补充测试](agent-ark-extra.md) · [清单和逐题记录](../../docs/evals/agent-ark-2026-12-27/) · [复算脚本](../../scripts/agent-matrix/ark-report.mjs) · [运行脚本](../../scripts/agent-matrix/run-ark.mjs)

这一组使用火山方舟 Agent Plan 的 [DeepSeek V4.1 Flash 1214](https://docs.volcengine.com/docs/ark/agent-plan-personal-feature-release?lang=zh)。保留客户端看到的逻辑名 `deepseek-v4.1-flash`，由[本地计量代理](../../scripts/agent-matrix/ark-plan.mjs)把模型参数统一换成 `deepseek-v4.1-flash-1214`。每次成功响应都要确认服务端返回 `deepseek-v4-1-flash-261214`，并记录输入、输出和缓存数。原 OpenCode Go 组只有逻辑名，不能确认两家同一快照。两组分开报告。

[火山组的客户端版本和文件摘要](../../docs/evals/agent-clients-ark-2026-12-27.json)在首轮中途核对。Codex CLI 使用 0.180.0，与原百题表的 0.175.0 分开记录。其余七款客户端与原记录的入口摘要一致。早期调用没有逐请求采集本地二进制摘要，无法仅凭运行日志证明每次启动时的客户端版本。后续批次在启动前使用 `node scripts/agent-matrix/client-versions.mjs --ark` 核对。

首交分数只看第一次提交。最终分数允许按协议修订，保留完整计量的失败、超时、超限和修订。每个任务使用空白客户端配置和独立目录，只有评测父进程持有真实密钥。Codex CLI 走 Responses，Gemini CLI 经过本地协议转换，其余走 Chat Completions。客户端系统提示、工具描述、思考选项与步骤选择各自保留。各批次内按题轮换客户端顺序，批次之间没有清空服务端缓存。记录以实际部署版本为准，不能排除时段、缓存预热和随机采样影响。

总 token 为输入加输出，缓存读已包含在输入，推理已包含在输出。命中率用累计缓存读除以累计输入。每题结果后的括号是每次提交的实际模型请求数。所有题都用于开发或回归，不能据此估算全部仓库、办公场景或官方基准的通过率。

## 真实仓库 C88 第 1 轮

任务来自 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 的五个历史问题。使用[相同的仓库快照、原有回归和新增验收](agent-maintenance.md)，每次提交至多 24 次请求、720 秒，单个输出最多 32,768 token，不限制累计 token。允许一次按通用反馈修订。模型只用本地文件工具，独立进程在提交后执行验收。与原有 10 次请求的测试分开看。

九款客户端中 WorldBase C88、ZCode CLI 首交均为 5/5，另外七款均为 4/5。修订后 OpenCode、Gemini CLI 和 Kilo Code 也达到 5/5。pytest 10356 上 WorldBase 和 ZCode 各用了 17 次请求，OpenCode 用了 16 次。Django 11815 上 WorldBase 用了 7 次，Pi 用了 5 次，OpenCode 第二次提交通过。WorldBase 的缓存命中率比 Pi 低 22.22 个百分点，总 token 多约 13%。这是单轮结果。

| 客户端 | 首交 | 最终 | 修订 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 5/5 | 5/5 | 0 | 43 | 1,067,409 | 1,014,324 | 708,992 | 69.90% | 305,332 |
| Pi | 4/5 | 4/5 | 1 | 57 | 944,563 | 890,711 | 820,480 | 92.12% | 70,231 |
| OpenCode | 4/5 | 5/5 | 1 | 66 | 944,370 | 896,328 | 814,336 | 90.85% | 81,992 |
| ZCode CLI | 5/5 | 5/5 | 0 | 47 | 791,832 | 754,910 | 683,648 | 90.56% | 71,262 |
| Codex CLI | 4/5 | 4/5 | 1 | 84 | 2,672,167 | 2,583,442 | 2,465,408 | 95.43% | 118,034 |
| Gemini CLI | 4/5 | 5/5 | 1 | 76 | 1,940,017 | 1,816,580 | 1,648,000 | 90.72% | 168,580 |
| Kilo Code | 4/5 | 5/5 | 1 | 64 | 1,183,924 | 1,129,849 | 1,040,640 | 92.10% | 89,209 |
| Qwen Code | 4/5 | 4/5 | 1 | 53 | 1,407,614 | 1,354,393 | 1,247,872 | 92.14% | 106,521 |
| Kimi Code | 4/5 | 4/5 | 1 | 62 | 1,282,887 | 1,237,087 | 1,137,792 | 91.97% | 99,295 |

| 任务 | WorldBase | Pi | OpenCode | ZCode CLI | Codex CLI | Gemini CLI | Kilo Code | Qwen Code | Kimi Code |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| pallets\_\_flask-5014 | 通过 (4) | 通过 (6) | 通过 (8) | 通过 (5) | 通过 (6) | 通过 (7) | 通过 (6) | 通过 (5) | 通过 (4) |
| pytest-dev\_\_pytest-10051 | 通过 (8) | 通过 (9) | 通过 (7) | 通过 (6) | 通过 (13) | 通过 (11) | 通过 (7) | 通过 (6) | 通过 (8) |
| pytest-dev\_\_pytest-10356 | 通过 (17) | 测试失败 (15) → 测试失败 (18) | 通过 (16) | 通过 (17) | 超限 (24) → 超限 (24) | 超限 (24) → 通过 (19) | 测试失败 (19) → 通过 (18) | 测试失败 (6) → 超限 (24) | 测试失败 (13) → 超限 (24) |
| django\_\_django-12262 | 通过 (7) | 通过 (4) | 通过 (6) | 通过 (6) | 通过 (8) | 通过 (8) | 通过 (7) | 通过 (6) | 通过 (3) |
| django\_\_django-11815 | 通过 (7) | 通过 (5) | 测试失败 (7) → 通过 (22) | 通过 (13) | 通过 (9) | 通过 (7) | 通过 (7) | 通过 (6) | 通过 (10) |

[worldbase](../../docs/evals/agent-ark-2026-12-27/repository-c88-w.jsonl) · [pi、opencode](../../docs/evals/agent-ark-2026-12-27/repository-c88-po.jsonl) · [zcode、codex、gemini](../../docs/evals/agent-ark-2026-12-27/repository-c88-zcg.jsonl) · [kilo、qwen、kimi](../../docs/evals/agent-ark-2026-12-27/repository-c88-kqk.jsonl)

## 复杂交付 C47 第 1 轮

沿用 [20 题复杂交付](agent-challenge.md)，编程和办公各 10 题。每次提交至多 10 次模型请求、360 秒，单次输出最多 16,384 token。首交与一次修订共享 180,000 token。独立检查完整交付物，按测试名称或首处错误提供有限反馈，超限计失败。

WorldBase C47 和 Pi 首交均 19/20，OpenCode 16/20。修订后 Pi 和 OpenCode 均为 20/20，WorldBase 仍为 19/20。三方都在 Forth 首交失分。WorldBase 修订后仍有测试失败，同时累计用量超过上限。所有办公题 WorldBase 均通过。

| 客户端 | 首交 | 最终 | 修订 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 19/20 | 19/20 | 1 | 89 | 698,510 | 499,903 | 388,352 | 77.69% | 111,551 |
| Pi | 19/20 | 20/20 | 1 | 74 | 382,704 | 288,126 | 231,424 | 80.32% | 56,702 |
| OpenCode | 16/20 | 20/20 | 4 | 113 | 696,417 | 572,577 | 480,768 | 83.97% | 91,809 |

| 任务 | WorldBase | Pi | OpenCode |
|---|---:|---:|---:|
| poly-book-store | 通过 (5) | 通过 (3) | 测试失败 (3) → 通过 (4) |
| ops-reconcile | 通过 (3) | 通过 (4) | 通过 (5) |
| poly-bowling | 通过 (5) | 通过 (4) | 通过 (6) |
| ops-apportion | 通过 (4) | 通过 (4) | 值不符 (4) → 通过 (5) |
| poly-connect | 通过 (3) | 通过 (3) | 通过 (6) |
| ops-incidents | 通过 (3) | 通过 (3) | 通过 (5) |
| poly-dominoes | 通过 (3) | 通过 (4) | 通过 (4) |
| ops-fifo | 通过 (4) | 通过 (3) | 通过 (4) |
| poly-forth | 测试失败 (7) → 超限 (5) | 测试失败 (3) → 通过 (4) | 测试失败 (4) → 通过 (5) |
| ops-consent | 通过 (7) | 通过 (3) | 通过 (5) |
| poly-go-counting | 通过 (3) | 通过 (4) | 通过 (4) |
| ops-amend | 通过 (4) | 通过 (5) | 通过 (6) |
| poly-react | 通过 (4) | 通过 (3) | 通过 (4) |
| ops-roster | 通过 (4) | 通过 (4) | 通过 (4) |
| poly-sgf-parsing | 通过 (4) | 通过 (4) | 通过 (5) |
| ops-clock | 通过 (4) | 通过 (3) | 通过 (5) |
| multi-ledger | 通过 (6) | 通过 (3) | 通过 (5) |
| ops-forecast | 通过 (4) | 通过 (3) | 通过 (5) |
| multi-dispatch | 通过 (4) | 通过 (4) | 测试失败 (5) → 通过 (6) |
| ops-apply | 通过 (3) | 通过 (3) | 通过 (4) |

[worldbase、pi、opencode](../../docs/evals/agent-ark-2026-12-27/challenge-c47-wpo.jsonl)

## 真实仓库 C90 第 1 轮

任务来自 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 的五个历史问题。使用[相同的仓库快照、原有回归和新增验收](agent-maintenance.md)，每次提交至多 24 次请求、720 秒，单个输出最多 32,768 token，不限制累计 token。允许一次按通用反馈修订。模型只用本地文件工具，独立进程在提交后执行验收。与原有 10 次请求的测试分开看。

C90 调整了未配置上下文窗口时的[历史保留策略](agent-reliability.md#长任务的上下文保留)。与较早执行的 C88 相同，五题全部首交通过。缓存读占比提高约 19.60 个百分点，未命中输入减少 55.3%，总 token 增加 27.0%。不同时间的两次采样不能分离版本差异和服务端缓存波动。

| 客户端 | 首交 | 最终 | 修订 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 5/5 | 5/5 | 0 | 46 | 1,356,010 | 1,299,492 | 1,163,008 | 89.50% | 136,484 |

| 任务 | WorldBase |
|---|---:|
| pallets\_\_flask-5014 | 通过 (5) |
| pytest-dev\_\_pytest-10051 | 通过 (7) |
| pytest-dev\_\_pytest-10356 | 通过 (21) |
| django\_\_django-12262 | 通过 (5) |
| django\_\_django-11815 | 通过 (8) |

[worldbase](../../docs/evals/agent-ark-2026-12-27/repository-c90-w.jsonl)

## 多轮修订 C47 第 1 轮

沿用 [8 个多轮任务](agent-depth.md)，编程和办公各 4 题。每次提交最多 10 次模型请求、720 秒，单次输出最多 32,768 token，最多四次提交，不限制累计 token。

WorldBase C47 与 OpenCode 首交均为 6/8，Pi 为 7/8。三者最终均通过 8/8。WorldBase 在 Forth 和跨月状态统计上修订一次，缓存读占比比 Pi 高 15.72 个百分点，未命中输入少 5,029，总 token 多 74.6%。修订后的通过数相同。

| 客户端 | 首交 | 最终 | 修订 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 6/8 | 8/8 | 2 | 46 | 379,585 | 295,135 | 248,064 | 84.05% | 47,071 |
| Pi | 7/8 | 8/8 | 1 | 37 | 217,417 | 164,484 | 112,384 | 68.33% | 52,100 |
| OpenCode | 6/8 | 8/8 | 2 | 50 | 325,881 | 271,268 | 226,944 | 83.66% | 44,324 |

| 任务 | WorldBase | Pi | OpenCode |
|---|---:|---:|---:|
| poly-forth | 测试失败 (5) → 通过 (3) | 通过 (4) | 测试失败 (4) → 通过 (6) |
| depth-billing | 通过 (4) | 通过 (3) | 通过 (6) |
| poly-pov | 通过 (6) | 通过 (5) | 通过 (4) |
| depth-staff | 通过 (3) | 通过 (4) | 通过 (6) |
| poly-tree-building | 通过 (3) | 测试失败 (4) → 通过 (4) | 测试失败 (5) → 通过 (5) |
| depth-kits | 通过 (4) | 通过 (4) | 通过 (5) |
| reservations | 通过 (6) | 通过 (4) | 通过 (4) |
| depth-cohorts | 值不符 (7) → 通过 (5) | 通过 (5) | 通过 (5) |

[worldbase、pi、opencode](../../docs/evals/agent-ark-2026-12-27/depth-c47-wpo.jsonl)

## 复杂交付 C91 第 1 轮

沿用 [20 题复杂交付](agent-challenge.md)，编程和办公各 10 题。每次提交至多 10 次模型请求、360 秒，单次输出最多 16,384 token。首交与一次修订共享 180,000 token。独立检查完整交付物，按测试名称或首处错误提供有限反馈，超限计失败。

C91 首交 18/20，修订后 19/20。交接文件修订后通过。Forth 首次未识别负数，修订时修正了负数，又在同名定义重用上失败。[输入兼容性提示](agent-reliability.md#修订时的输入兼容性)针对修改前后丢失的格式，这一次首交已经缺少格式，不能将离线提示覆盖当成实测修复。

| 客户端 | 首交 | 最终 | 修订 | 请求 | 总 token | 输入 | 命中缓存 | 命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 18/20 | 19/20 | 2 | 87 | 555,123 | 387,336 | 299,136 | 77.23% | 88,200 |

| 任务 | WorldBase |
|---|---:|
| poly-book-store | 通过 (3) |
| ops-reconcile | 通过 (5) |
| poly-bowling | 通过 (4) |
| ops-apportion | 通过 (4) |
| poly-connect | 通过 (4) |
| ops-incidents | 通过 (4) |
| poly-dominoes | 通过 (4) |
| ops-fifo | 通过 (3) |
| poly-forth | 测试失败 (4) → 测试失败 (3) |
| ops-consent | 通过 (4) |
| poly-go-counting | 通过 (3) |
| ops-amend | 值不符 (5) → 通过 (5) |
| poly-react | 通过 (4) |
| ops-roster | 通过 (5) |
| poly-sgf-parsing | 通过 (3) |
| ops-clock | 通过 (3) |
| multi-ledger | 通过 (5) |
| ops-forecast | 通过 (4) |
| multi-dispatch | 通过 (5) |
| ops-apply | 通过 (3) |

[worldbase](../../docs/evals/agent-ark-2026-12-27/challenge-c91-w.jsonl)

## 如何复算和复跑

直接运行 `node scripts/agent-matrix/ark-report.mjs --tasks`。脚本检查计划、源码摘要、构建、逐次响应、用量算术、题目覆盖和修订资格，再生成各组结果。清单的 `planHash` 对应运行前保存的计划字节。保留模型返回版本和汇总计量，未公开提示正文、生成源码、推理或凭证。

完整复跑需 macOS、[各客户端与数据](../archive/agent-matrix.md#从头复现)、[仓库环境](agent-maintenance.md)、[编译相应版本](agent-reliability.md#还原实测源码)。使用自己的 `WORLDBASE_ARK_PLAN_KEY` 或显式指定 `--worldbase-ark` 从本机 WorldBase 读取匹配的火山 Agent Plan 配置。先设好 `WORLDBASE_BIN_C88` 等路径，指向相应版本的可执行文件。去掉 `--live` 只核对任务与计划。下面每条实跑会产生模型用量，请使用全新输出目录。中断后可在同一路径加 `--resume`，保持来源与计划不变，已完整计量的任务不会重跑。

```sh
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C88" node scripts/agent-matrix/run-ark.mjs --suite repository --build c88 --agents worldbase --out "$out/repository-c88-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C88" node scripts/agent-matrix/run-ark.mjs --suite repository --build c88 --agents pi,opencode --out "$out/repository-c88-po.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C47" node scripts/agent-matrix/run-ark.mjs --suite challenge --build c47 --agents worldbase,pi,opencode --out "$out/challenge-c47-wpo.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C90" node scripts/agent-matrix/run-ark.mjs --suite repository --build c90 --agents worldbase --out "$out/repository-c90-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C88" node scripts/agent-matrix/run-ark.mjs --suite repository --build c88 --agents zcode,codex,gemini --out "$out/repository-c88-zcg.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C47" node scripts/agent-matrix/run-ark.mjs --suite depth --build c47 --agents worldbase,pi,opencode --out "$out/depth-c47-wpo.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/run-ark.mjs --suite challenge --build c91 --agents worldbase --out "$out/challenge-c91-w.jsonl" --live
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C88" node scripts/agent-matrix/run-ark.mjs --suite repository --build c88 --agents kilo,qwen,kimi --out "$out/repository-c88-kqk.jsonl" --live
```

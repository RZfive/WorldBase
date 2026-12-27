# 历史实验与开发记录

[评测首页](../README.md) · [评分与复算](../METHODOLOGY.md) · [设计归档](../../docs/archive/README.md)

这里保留旧版本的结果、回退案例和复现依据。比较客户端时请使用[同一题组的对照表](../README.md#按工作类型查结果)，不要把不同版本的最高成绩拼成一个分数。

## 对照实验

| 要查什么 | 记录 |
|---|---|
| 最初的九款客户端对比与预算 | [首轮 26 题](agent-matrix.md) |
| 从早期诊断到百题的扩展过程 | [开发版本与回归记录](agent-history.md) · [原生 Office 失分](agent-history.md#独立的-office-文件验收) |
| 复杂任务的试跑和历史版本 | [C32、C34 和 C35](challenge-history.md) |
| 各版具体修改和已知局限 | [实现与边界](implementation.md) · [还原指定构建](../results/agent-reliability.md#还原实测源码) |
| 每一批的通过数、缓存和消耗 | [逐批汇总](runs.md) · [数据清单](../../docs/evals/agent-reliability-2026-12-26/manifest.json) |

## 桌面、记忆与工具实验

- [桌面端与 Harness 调查](harness-intelligence-audit.md) · [桌面交付实测](desktop-intelligence-eval.md)
- [请求与工具调用](desktop-efficiency-eval.md) · [延迟与重试](desktop-latency-eval.md) · [跨轮复用](desktop-source-reuse-eval.md)
- [本地记忆与召回](local-memory-eval.md) · [OpenCode Bench 适配](opencode-bench-worldbase.md)

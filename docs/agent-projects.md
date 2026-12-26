# WorldBase 能否靠项目测试修正自己的代码

2026-12-26 · macOS arm64 · WorldBase C40 · OpenCode Go · `deepseek-v4.1-flash`

六个项目各跑两次。两次都能读到相同的示例和程序骨架，区别在于是否提供和要求在本地运行测试。交付后再用独立进程验收完整测试集。以下数据单独统计，避免把能执行代码和只能编辑文件的成绩混在一起。[固定任务、规则与构建](./evals/agent-projects-2026-12-26/manifest.json) · [同模型九款客户端](./agent-depth.md)

## 哪些例子对模型可见

从 [Aider 固定归档](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f/javascript/exercises/practice) 读取六个 [Exercism JavaScript 练习](https://github.com/exercism/javascript)的题目、补充说明、源文件和测试。按每份上游测试文件的原始顺序，每三条留出第三条，其余放在项目中供阅读和本地验证。两种模式都启用 `xtest`。所有留出的用例和参考解只对验收方可用。选题只覆盖单模块同步 JavaScript。书价和连线题与 [20 题挑战](./agent-challenge.md)里的两个 Python 题算法相近，不能算作两次独立发现。

| 项目 | 考查内容 | 可见 | 留出 | 合计 |
|---|---|---:|---:|---:|
| book-store | 多种折扣组合的最小总价 | 12 | 5 | 17 |
| wordy | 文本运算、语法和错误类型 | 16 | 7 | 23 |
| connect | 六邻接连通性与获胜路线 | 7 | 3 | 10 |
| ocr-numbers | 字符点阵分行、识别和非法尺寸 | 11 | 5 | 16 |
| state-of-tic-tac-toe | 落子顺序、终局和非法棋盘 | 18 | 9 | 27 |
| variable-length-quantity | 变长整数编解码与不完整输入 | 18 | 8 | 26 |
| **合计** | | **82** | **37** | **119** |

## 怎样判分

- `files` 模式只允许文件操作和完成信号。可以阅读示例。不可执行程序。
- `verify` 模式增加 `coding_verify` 和 `coding_diagnose`，通过 `--require-verification` 启用验证要求。项目配置、测试脚本和用例受操作系统沙箱写保护。验证工具执行项目的 `test` 脚本，不向模型开放通用命令行。只有原生测试返回成功、退出码为 0 且回报的示例数正确时，才记一次成功回执。
- 每次从干净目录开始。两种模式使用相同提示，先后顺序逐题交换。每个组合只起跑一次，最多 10 次请求，每次最多 32,768 个输出 token，整题限时 720 秒，不设累计 token 上限。允许在这段时间内自行修复。外部判题不反馈。
- 验收时检查修改范围和文件完整性，然后分别在新进程中跑可见示例及全部原始用例。数值、数组、异常和错误消息都按原断言核对。任意多改文件、缺少完成信号、超时或未通过全部检查都无法取得交付分。验证模式还需最后一次可见测试回执成功。表里的示例数指最终文件经独立复测后通过可见部分的项目数。
- 本地测试回执可能多次出现。最终通过的项目里，先失败再成功才是本地试错修复的直接证据。两个独立起跑的结果受采样影响，不能只凭它们的差值推断开关的因果效果。六题也无法代表完整仓库维护能力。

## 离线复算与复测

在项目根目录执行 `node scripts/agent-matrix/projects.mjs` 可校验构建与记录摘要并复算表格，不需要密钥。复现原始归档和本地测试需要 macOS、Node.js、Python 3 和包管理器。WorldBase CLI 的还原方法见[源码补丁与构建](./agent-reliability.md)。以下命令用本地测试服务和参考实现检查判题器，不调用模型。

```sh
mkdir -p .tmp/agent-matrix
curl -fLsS https://codeload.github.com/Aider-AI/polyglot-benchmark/tar.gz/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f -o .tmp/agent-matrix/polyglot.tar.gz
export WORLDBASE_BENCH_BIN="$PWD/harness-rs/target/debug/worldbase"
node scripts/agent-matrix/run-projects.mjs
node --test scripts/agent-matrix/projects.test.mjs
```

实测会产生模型用量。配置 OpenCode Go 后，在独立目录记录新结果，不会覆盖已发布记录。中断时追加 `--resume`，工具会先核对构建和评测设置，只继续尚未记录的组合。

```sh
node scripts/agent-matrix/run-projects.mjs --live --opencode-auth --out .tmp/agent-matrix/my-projects.jsonl
```

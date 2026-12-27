# WorldBase 能否靠项目测试修正自己的代码

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-26 · macOS arm64 · WorldBase C40 · OpenCode Go · `deepseek-v4.1-flash`

六个项目各跑两次。两次都能读到相同的示例和程序骨架，区别在于是否提供和要求在本地运行测试。交付后再用独立进程验收完整测试集。以下数据单独统计，避免把能执行代码和只能编辑文件的成绩混在一起。[固定任务、规则与构建](../../docs/evals/agent-projects-2026-12-26/manifest.json) · [同模型九款客户端](../results/agent-depth.md)

## 哪些例子对模型可见

从 [Aider 固定归档](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f/javascript/exercises/practice) 读取六个 [Exercism JavaScript 练习](https://github.com/exercism/javascript)的题目、补充说明、源文件和测试。按每份上游测试文件的原始顺序，每三条留出第三条，其余放在项目中供阅读和本地验证。两种模式都启用 `xtest`。所有留出的用例和参考解只对验收方可用。选题只覆盖单模块同步 JavaScript。书价和连线题与 [20 题挑战](../results/agent-challenge.md)里的两个 Python 题算法相近，不能算作两次独立发现。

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

## 无脚本项目的验证回放

本节只检验 WorldBase CLI 的验证和报错能力。脚本提供起始代码、工具调用和参考实现，没有请求模型。这里的 119 条用例与上表相同，全部交给本地测试执行，不计入隐藏题成绩。

在 macOS arm64、Node.js 22.18.0 上，从同一归档取出 6 个项目，去掉包配置和自定义测试命令。把扩展名改成 `.mjs`，用 [Node 内置测试运行器与 TAP 报告](https://nodejs.org/download/release/v22.18.0/docs/api/test.html) 执行上游测试。适配器启用 `xtest`，保留测试体、严格断言及异常消息检查。每个项目先写入原始骨架，尝试验证和完成，再写入参考实现并复验。两次都检查测试文件未被改写。

| 检查 | C64 | C65 |
|---|---:|---:|
| 能自动运行测试的项目 | 0/6 | 6/6 |
| 识别出骨架未实现且有失败回执的项目 | 无法执行 | 6/6 |
| 定位到源码抛错行或测试断言的失败 | 无法执行 | 119/119 |
| 参考实现通过且允许完成的项目 | 0/6 | 6/6 |
| 参考实现通过的用例 | 无法执行 | 119/119 |

C64 对两种实现都返回无适用验证方案，并未把骨架判成成功。C65 的骨架失败中，105 条指向 `throw new Error` 的文件、行和列，14 条指向检查异常的测试适配器断言。多个失败可落在同一行。这个数字不表示识别出了 119 个不同缺陷，也不能用来评价模型自行修复的能力。

检查限于已授权、可信的本地项目。已有项目脚本和支持的工程清单优先。没有 `package.json`，或它不含脚本、工作区与依赖声明时，检查根目录、`test` 和 `tests` 下最多 24 个命名符合约定的 JavaScript 测试文件。要求静态识别直接的 `node:test` 注册，不推测嵌套测试目录和混用框架。检查不安装依赖。只运行明确列出的文件，不能据此推断覆盖了仓库全部功能。

退出码为 0 还需有可核对的用例和 TAP 统计。空文件、全跳过、全待办和不完整的报告无法验证成功。验证器临时读取最多 1 MiB，长报告保留顶层结果、测试计划及统计，失败时最多提取 32 条结构化诊断并附上日志首尾。在这次早期测试中，顶层结果太长时按未验证处理。后续改动见[大型 Node 测试与交付](#大型-node-测试与交付)。额外的集成测试在 90,000 字节输出之后放入失败断言，检查能否定位并复验，同时验证超限报告不会误判成功。

[构建与输入摘要](../../docs/evals/agent-node-test-2026-12-26/manifest.json) · [C64 回放](../../docs/evals/agent-node-test-2026-12-26/c64.jsonl) · [C65 回放](../../docs/evals/agent-node-test-2026-12-26/c65.jsonl) · [适配器](../../scripts/agent-matrix/node-project-check.mjs) · [复核测试](../../scripts/agent-matrix/node-project.test.mjs)

按下节准备固定归档并将 `WORLDBASE_BENCH_BIN` 指向相应版本。在 C64 上执行 `node scripts/agent-matrix/node-project-check.mjs --baseline`，在 C65 上执行 `node scripts/agent-matrix/node-project-check.mjs` 及 `node --test scripts/agent-matrix/node-project.test.mjs`。

## 保存时能否发现写错的导入

固定归档里共有 49 个含参考实现的 JavaScript 练习。`grep` 用命令行检查，`parallel-letter-frequency` 和 `word-search` 的参考实现使用 CommonJS。这 3 个不参加直接 ES 模块对比。其余 46 个全部入选，与前面的 6 个项目有重合。

用 Node.js 22.18.0 的 [SourceTextModule.link](https://nodejs.org/download/release/v22.18.0/docs/api/vm.html#modulelinklinker) 独立核对导入名，不调用 `evaluate`。把实现文件和测试文件都作为 `.mjs`，补齐导入路径的后缀，保留原始导入绑定。每个项目再制作一份错例，按名称排序后交替把首个导入改为缺失的默认导出或具名导出，保留本地名。两种各 23 份。原始 46 份均能链接，改错的 46 份均因指定名称缺失而无法链接。

| 保存后，下一轮请求里可见的提示 | C65 | C66 |
|---|---:|---:|
| 在错例中指出正确的导入行及目标文件 | 0/46 | 46/46 |
| 正常导入被误报 | 0/46 | 0/46 |

两版使用同一脚本，在新建的隔离目录写入两份文件。按项目依次轮换实现先写、调用方先写、同批保存，正反例的顺序也交替。逐份检查落盘内容未被改写。初版观察脚本只看工具结果，漏掉了为复用缓存而另发的本轮审查意见。修正后两版从头重跑，只接收当前调用对应的工具回执和附注，并复核了历史附注及文件正文不会被计入。

这项检查只给建议，不执行项目或阻止交付。最多保留 8 份连续、完整回读的源码索引，单文件上限 32 KiB。相对路径必须明确包含扩展名。TypeScript 显式路径、别名、修正后的提示消失等另有单测。动态导入、路径映射、扩展名推断、转发导出和混用模块系统不在这项对比内。错例为人为构造，表中没有模型的独立发现或修复成绩。

[构建与输入摘要](../../docs/evals/agent-esm-2026-12-26/manifest.json) · [C65](../../docs/evals/agent-esm-2026-12-26/c65.jsonl) · [C66](../../docs/evals/agent-esm-2026-12-26/c66.jsonl) · [配对脚本](../../scripts/agent-matrix/esm-pairs.mjs) · [复核测试](../../scripts/agent-matrix/esm-pairs.test.mjs)

按下节准备固定归档和对应版本的 `WORLDBASE_BENCH_BIN`，执行 `node --experimental-vm-modules --no-warnings scripts/agent-matrix/esm-pairs.mjs`。加 `--link-only` 只验证输入，无需 CLI 或模型。

## 大型 Node 测试与交付

大型项目会把数千个用例名写入 TAP 报告。C82 的回执最多保留约 19 KB 的顶层结果，超出时即使所有用例通过也会阻止交付。C83 先在内存中核对完整的验证回执，再缩短发给模型和界面的内容。验证仍检查顶层编号、文件空跑、计划、失败和最终用例数，正常退出本身不足以证明成功。

| 场景 | 数据行 | 应允许交付的批次 | C82 允许 | C83 允许 | C83 判断正确 |
|---|---:|---:|---:|---:|---:|
| 按运行时实现 | 23,396 | 23/23 | 0/23 | 23/23 | 23/23 |
| 写入错误实现 | 4,431 | 0/4 | 0/4 | 0/4 | 4/4 |
| 全部跳过 | 4,431 | 0/4 | 0/4 | 0/4 | 4/4 |
| 全部待办 | 4,431 | 0/4 | 0/4 | 0/4 | 4/4 |
| 测试输出超过 1 MiB | 4,431 | 0/4 | 0/4 | 0/4 | 4/4 |

**怎样读这张表。** 一批对应一次独立的代码写入、项目验证和交付尝试。使用 macOS arm64、Node.js 22.18.0、ICU 77.1 和 `--require-verification`。先在隔离目录直接运行 [Node TAP 报告器](https://nodejs.org/download/release/v22.18.0/docs/api/test.html)，再让真实 CLI 在新目录写入同一实现并运行同一批测试。检查直接执行的退出码和最终统计，核对项目文件未被篡改。模型响应由脚本提供。这里衡量 WorldBase 能否根据实际测试结果决定是否允许交付，不能用来估算模型独立编程的正确率。

**输入。** 四份 [Unicode 16.0.0 测试文本](../../scripts/agent-matrix/unicode.lock.json)按原始顺序逐行解析，剔除注释、空行和分区标记。没有下载并执行第三方程序。

- [规范化测试](https://www.unicode.org/Public/16.0.0/ucd/NormalizationTest.txt)有 19,965 行。每行对五列输入核对 NFC、NFD、NFKC、NFKD 四种形式，按 1,000 行分批，最后一批 965 行。只核对此文件明确列出的行。[Unicode 规范化说明](https://www.unicode.org/reports/tr15/)
- [字素簇](https://www.unicode.org/Public/16.0.0/ucd/auxiliary/GraphemeBreakTest.txt) 1,093 行、[单词](https://www.unicode.org/Public/16.0.0/ucd/auxiliary/WordBreakTest.txt) 1,826 行、[句子](https://www.unicode.org/Public/16.0.0/ucd/auxiliary/SentenceBreakTest.txt) 512 行，各一批。核对 `Intl.Segmenter('en', …)` 的分段结果与该版本的[默认边界样例](https://www.unicode.org/reports/tr29/tr29-45.html)是否一致。其他语言区域、ICU 和 Node 版本可能不同。

**对照。** 每组首批另外运行四次。错误实现遇到首个输入时返回空值，导致规范化批次两行失败，另外三批各一行失败。其余三种情况分别将测试全部设为跳过、全部设为待办、输出超过 1 MiB 的日志。最后一种情况下 Node 测试通过，但工具没有完整报告，按未验证处理。四组对照重复使用 4,431 行，不能与 23,396 相加。两版各 39 条模型可见回执全部在 30,000 字符以内。

[构建与输入摘要](../../docs/evals/agent-unicode-2026-12-26/manifest.json) · [C82 逐批记录](../../docs/evals/agent-unicode-2026-12-26/c82.jsonl) · [C83 逐批记录](../../docs/evals/agent-unicode-2026-12-26/c83.jsonl) · [生成与验证](../../scripts/agent-matrix/unicode-check.mjs) · [实际交付过程](../../scripts/agent-matrix/delivery-cli.mjs)

**复算和重跑。** 第一条命令只读取仓库记录。完整重跑需上文环境和两版[还原的 CLI](../results/agent-reliability.md#还原实测源码)。输入先校验 SHA-256，再按数据解析。用例名是行号和码点序列，便于复查。

```sh
node scripts/agent-matrix/unicode-report.mjs
dir=.tmp/agent-matrix/unicode16
mkdir -p "$dir"
for file in NormalizationTest.txt auxiliary/GraphemeBreakTest.txt auxiliary/WordBreakTest.txt auxiliary/SentenceBreakTest.txt
do
  curl -fsSL "https://www.unicode.org/Public/16.0.0/ucd/$file" -o "$dir/${file##*/}"
done
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C82" node scripts/agent-matrix/unicode-check.mjs > "$out/c82.jsonl"
WORLDBASE_BENCH_BIN="$WB_C83" node scripts/agent-matrix/unicode-check.mjs > "$out/c83.jsonl"
cmp "$out/c82.jsonl" docs/evals/agent-unicode-2026-12-26/c82.jsonl
cmp "$out/c83.jsonl" docs/evals/agent-unicode-2026-12-26/c83.jsonl
WORLDBASE_BENCH_BIN="$WB_C83" node --test scripts/agent-matrix/unicode-check.test.mjs
```

## 并发启动与退出码

一次 C70 锁定版测试中，应该失败的长输出命令被报告为完成。原样重跑时通过。检查启动流程发现，并行任务会把共用的 Node 启动脚本先截断、再写入。另一个 shell 如果恰好读到空文件，就可能直接返回成功。C71 在同目录把脚本写完并设好权限后才替换目标文件。相同脚本直接复用，新目录与旧客户端隔离。此改动也适用于 pnpm、npm 和 npx 的启动脚本。

**怎样复现。** 2026-12-26 UTC 在 macOS arm64 上，分别用 C70、C71 的项目运行时库准备命令。每轮新建临时目录，四个线程反复准备相同的运行环境，每线程至多 6,000 次，另外三个线程各经 `/bin/sh` 启动 100 次真实 Node.js 22.18.0。命令写出 21,000 个 `x`，设置 `process.exitCode=3`，让输出自然排空。只有退出码为 3、标准输出逐字节一致且标准错误为空才算完全符合。三轮都统计，未调用模型。

| 构建 | 每轮错误返回 0 | 完全符合预期 | 返回 0 且无输出 | 其他差异 | 准备线程读到不一致脚本的次数 |
|---|---|---:|---:|---:|---:|
| C70 | 37、37、34 | 789/900 | 108/900 | 3/900 | 3,254/50,215 |
| C71 | 0、0、0 | 900/900 | 0/900 | 0/900 | 0/72,000 |

C70 的另外三次差异中，一次返回 2，两次返回 3 但有额外的标准错误。准备线程在命令全部结束或达到上限时停止，读取次数随调度变化。这里刻意集中并发操作来检验一类故障。无法据此确定最初那次失败的唯一原因、估计日常故障率或推断模型答题成功率。压力测试覆盖 POSIX 的 Node 启动路径，未实测 Windows。

[原始数据 C70](../../docs/evals/agent-runtime-2026-12-26/c70.json) · [C71](../../docs/evals/agent-runtime-2026-12-26/c71.json) · [负载代码](../../scripts/agent-matrix/runtime-race.rs) · [构建与执行](../../scripts/agent-matrix/runtime_race.py)

第一条命令只需仓库中的存档。要重新施压，请[还原两份源码](../results/agent-reliability.md#还原实测源码)，用 `SOURCE_C70` 和 `SOURCE_C71` 指向各自包含 `harness-rs` 的根目录，准备好 Rust 离线依赖、Node.js 和 Python 3。结果随系统调度变化。

```sh
node scripts/agent-matrix/runtime-race.mjs
out=$(mktemp -d)
python3 scripts/agent-matrix/runtime_race.py "$SOURCE_C70/harness-rs/Cargo.toml" "$out/before.json"
python3 scripts/agent-matrix/runtime_race.py "$SOURCE_C71/harness-rs/Cargo.toml" "$out/after.json"
node scripts/agent-matrix/runtime-race.mjs "$out/before.json" "$out/after.json"
```

## 离线复算与复测

在项目根目录执行 `node scripts/agent-matrix/projects.mjs` 可校验构建与记录摘要并复算表格，不需要密钥。复现原始归档和本地测试需要 macOS、Node.js、Python 3 和包管理器。WorldBase CLI 的还原方法见[源码补丁与构建](../results/agent-reliability.md)。以下命令用本地测试服务和参考实现检查判题器，不调用模型。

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

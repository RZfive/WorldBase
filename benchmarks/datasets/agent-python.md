# Python 项目修复与独立验收

[评测首页](../README.md) · [评分规则](../METHODOLOGY.md) · [测试清单](../../docs/evals/agent-python-2026-12-26/manifest.json) · [判题脚本](../../scripts/agent-matrix/python-projects.mjs)

九款客户端从相同的 Python 源文件、说明和部分单元测试开始，使用 OpenCode Go 的 `deepseek-v4.1-flash`。每个客户端每题有一次交付机会。WorldBase C48 另跑一次可以执行项目测试的条件。该条件单列，只用于观察本地执行和纠错行为。

## 项目和留出的测试

题目来自 [Aider 固定版本的 Python 练习](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f/python/exercises/practice)，源自 [Exercism Python](https://github.com/exercism/python)。按每个上游文件的源码顺序，每三个测试方法留出第三个。[准备程序](../../scripts/agent-matrix/python_projects.py)按语法树的行号删除这些方法，并检查它们的名称没有留在示例文件里。完整的原始测试和参考实现只在验收端使用。扑克、借贷和树的题意与 [JavaScript 组](../results/agent-unseen.md)部分重合，不宜相加。六题限于单模块，不能代表完整仓库修复。

| 项目 | 考查内容 | 可见 | 留出 | 全套 |
|---|---|---:|---:|---:|
| dot-dsl | 图结构、属性和错误输入 | 8 | 4 | 12 |
| poker | 牌型排序、平局和例外顺子 | 25 | 12 | 37 |
| rest-api | 用户借贷、余额和请求结果 | 6 | 3 | 9 |
| scale-generator | 音阶规则的数据处理 | 12 | 5 | 17 |
| two-bucket | 带起始约束的最短操作序列 | 6 | 3 | 9 |
| zipper | 二叉树定位、更新和回溯 | 10 | 4 | 14 |
| **合计** | | **67** | **31** | **98** |

## 运行和验收

- **文件操作组**有 54 次启动。所有客户端只能在指定工作区内改解答，不允许运行项目代码。沿用[客户端隔离和工具差异](../archive/agent-matrix.md#预算工具和隔离边界)。所有人能读到相同的 67 例和 API，不能读到 31 项留出测试。
- **验证组**另有 6 次启动。为 WorldBase 增加 `coding_verify`、`coding_diagnose` 和 `--require-verification`，通过固定的本机 Python 解释器运行可见测试，无通用命令行。仅当原生工具回执是对应的测试模块、退出码为零、运行数吻合、未跳过用例且明确通过，才能计为成功。调用次数和先失败再通过的记录都保留。两种配置用相同提示，先后顺序逐题交换。独立采样会有波动，差值无法独立证明因果关系。
- **同样的时间和请求上限。** 每次启动时重建客户端配置和工作目录，测试文件和说明受操作系统写保护。每次最多 720 秒、24 个模型请求、单次最多 32,768 个输出 token，不设累计 token 上限。客户端可以自行检查和修正。外部验收不提供反馈。
- **独立验收。** 退出后检查文件集合、类型和内容。仅允许修改指定解答。随后在三个互相隔离的 Python 子进程中分别跑可见示例、留出部分和原始全套。三个结果都要通过，另要求正常结束、计量完整且未超限。验证组还要求最后一次本地测试通过。可见和留出列统计各子集通过的项目数，每题同权。
- **离线自检。** 六份原始骨架均未通过，六份参考实现均通过。另用脚本在真实 C48 CLI 上模拟工具调用，六个项目均可执行本地验证。模拟调用没有向供应商发送请求，均不记入模型成绩。

## 验证是否真正运行

在 14 个公开 Python 项目的 84 次本地验证中，C68 把 42 次没有普通测试通过的运行都判为成功。C69 拦住了这 42 次，保留了另外 28 次有效通过和 14 次失败。这个对照测的是 `coding_verify` 能否识别测试结果，项目代码由脚本提供，没有请求模型编写解答。

| 版本 | 拦住起始代码 | 接受有效结果 | 无普通通过却判成功 | 结果判对 | 匹配的失败位置 | 多报位置 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| C68 | 14/14 | 28/28 | 42/42 | 42/84 | 0/240 | 0 |
| C69 | 14/14 | 28/28 | 0/42 | 84/84 | 240/240 | 0 |

**样本。** 取上方 6 个项目和[复杂任务](../results/agent-challenge.md#编程)中的 8 个 Aider 练习，共 274 条原始测试。每项分别用原始起始代码和参考代码跑一次。再用参考代码增加四种条件，只收集、全部跳过、仅跳过一个，以及把全部测试标成预期失败并禁止运行。最后一项以 `xfail(run=False)` 实现。另有执行测试体后确实预期失败的集成测试。这些样本用于开发，六种条件共享代码，不是 84 个独立问题。

**判分。** [本地回放](../../scripts/agent-matrix/pytest-check.mjs)启动隔离的真实 CLI，每次通过相同的模拟响应调用一次项目验证。使用已锁定的 pytest 7.2.2，按[独立钩子](../../scripts/agent-matrix/pytest_checks.py)记录的测试事件核对回执。只有参考代码全过（274 条）和每个项目跳过一条后其余全过（260 条）应判成功。其他条件即使退出码为 0 也应拦截。截断到无法解析的回执计为未判对。

**位置。** 起始代码中，Go Counting 在导入时报错，未收集到用例。其余项目共 263 条，8 条通过、255 条失败。按 pytest 给出的项目内文件和行号在项目内去重，得到 240 处。位置指向测试断言或异常抛出点，不能直接说明错误根因或代码已修复。只给文件名不算命中。此项不以导入错误或项目外框架代码作为分母。

**实现边界。** 只处理 WorldBase 自动规划的 pytest 命令。识别常规摘要、静默进度和收集计数，保留自定义输出无法识别时原有的退出码判定。前台验证临时读取最多 1 MiB 的完整报告，超过时使用现有的首尾预览。模型能看到的标准输出最多 4,096 字节，诊断最多 64 个不同位置，另受 15,000 字节限制。只读默认和短回溯中能确认的项目相对路径。自定义插件、吞掉摘要的配置和其他回溯格式仍可能漏判。

**复测记录。** 最初按所有起始代码都能完成收集来验收，遇到 Go Counting 后停止。将收集错误单列后从头重跑。第一次修复定位了 239/240 处，补上短回溯后再跑两版。另从合成测试发现，参考钩子用理由文本是否为空判断预期失败会漏掉没有理由的标记，已改为检查字段是否存在。两版最终使用同一脚本，C68 的 84 条记录与更正前逐字节一致。

[构建与脚本摘要](../../docs/evals/agent-pytest-check-2026-12-26/manifest.json) · [C68](../../docs/evals/agent-pytest-check-2026-12-26/c68.jsonl) · [C69](../../docs/evals/agent-pytest-check-2026-12-26/c69.jsonl) · [复算程序](../../scripts/agent-matrix/pytest-check-report.mjs) · [长日志与交付测试](../../scripts/agent-matrix/pytest-check.test.mjs)

第一条命令离线复算。重跑需按下方准备上游归档，再准备[同一套 pytest 依赖](agent-pytest.md#独立核对)并[分别还原 C68 和 C69](../results/agent-reliability.md#还原实测源码)。将两个 CLI 的路径设为 `WB_C68` 和 `WB_C69`。

```sh
node scripts/agent-matrix/pytest-check-report.mjs
set -e
out=$(mktemp -d .tmp/agent-matrix/check-pytest.XXXXXX)
WORLDBASE_BENCH_BIN="$WB_C68" node scripts/agent-matrix/pytest-check.mjs > "$out/c68.jsonl"
WORLDBASE_BENCH_BIN="$WB_C69" node scripts/agent-matrix/pytest-check.mjs > "$out/c69.jsonl"
for version in c68 c69; do
  cmp "$out/$version.jsonl" "docs/evals/agent-pytest-check-2026-12-26/$version.jsonl"
done
WORLDBASE_BENCH_BIN="$WB_C69" node --test scripts/agent-matrix/pytest-check.test.mjs
```

## 标准库测试与长日志

在 31 个 Python 项目中，C69 和 C70 都接受了全部 31 份参考实现，拒绝了全部 31 份起始代码。差异在于出错后模型能看到哪些位置，以及长日志是否保留了最后的执行统计。

| 版本 | 通过或失败判对 | 保留运行数的摘要 | 14 个已用项目的定位 | 17 个新增项目的定位 | 全部定位 | 标准错误超过 4 KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| C69 | 62/62 | 52/61 | 178/249 | 220/232 | 398/481 | 23/62 |
| C70 | 62/62 | 61/61 | 249/249 | 232/232 | 481/481 | 0/62 |

同一归档中选取 31 个只需单模块与标准库测试的练习，包含上节的 14 个项目。[清单与独立观察脚本](../../scripts/agent-matrix/unittest_checks.py)列出各组名称。两组都经过开发核对。每次将原测试文件及对应代码放入全新的工作区，无项目配置或第三方测试插件，再让[固定脚本](../../scripts/agent-matrix/unittest-check.mjs)通过真实 CLI 触发 `coding_verify`。另在隔离子进程中运行 CPython 3.9.6，通过 `unittest.TestResult` 和异常对象的调用栈取得参考位置。没有模型参与。

**统计口径。** 参考实现通过全部 518 条测试。起始代码中，Go Counting 在导入时出错，占 1 次启动，两个版本都定位到导入行，单列且不计运行摘要。其余 507 条测试通过 15 条，失败 492 条。每次失败取调用栈中最深的项目内文件和行号，按项目去重后为 481 处。两个版本均未多报项目内位置。C69 还报出一个标准库位置，该位置不计命中。Forth 的起始代码有 54 处不同的失败位置，原有预览只显示了 21 处，C70 全部定位。日志列统计工具回执的标准错误字段，使用 UTF-8 字节数，不等同于模型用量。

**专项检查。** C70 在前台临时保留最多 1 MiB 的测试报告，并与 pytest 共用 64 处、15,000 字节的诊断限制。模型收到的标准输出和标准错误各至多 4 KiB。超过私有缓冲区时只保留原有首尾两段，中间可能漏掉失败位置。[独立回归](../../scripts/agent-matrix/unittest-check.test.mjs)还覆盖了 30,000 字符日志后的修复与重测、超过 1 MiB 日志的成功交付，以及仅有预期失败或跳过时拒绝交付。最初三个回归因分组导入未被识别而失败，修正后原样通过。分组导入与别名只按静态语法识别，动态组织的测试仍可能无法自动发现。

[清单](../../docs/evals/agent-unittest-2026-12-26/manifest.json) · [C69](../../docs/evals/agent-unittest-2026-12-26/c69.jsonl) · [C70](../../docs/evals/agent-unittest-2026-12-26/c70.jsonl) · [复算](../../scripts/agent-matrix/unittest-check-report.mjs)

第一条命令直接复算。要重跑，请准备同一份 Aider 归档和[两个构建的 CLI](../results/agent-reliability.md#还原实测源码)。

```sh
node scripts/agent-matrix/unittest-check-report.mjs
set -e
out=$(mktemp -d .tmp/agent-matrix/check-unittest.XXXXXX)
WORLDBASE_BENCH_BIN="$WB_C69" node scripts/agent-matrix/unittest-check.mjs > "$out/c69.jsonl"
WORLDBASE_BENCH_BIN="$WB_C70" node scripts/agent-matrix/unittest-check.mjs > "$out/c70.jsonl"
for version in c69 c70; do
  cmp "$out/$version.jsonl" "docs/evals/agent-unittest-2026-12-26/$version.jsonl"
done
WORLDBASE_BENCH_BIN="$WB_C70" node --test scripts/agent-matrix/unittest-check.test.mjs
```

## 核对与复测

本地复测需要 macOS、系统 Python 3、Node.js 和上游归档。[同一归档的准备命令](agent-projects.md#离线复算与复测)和 [C48 源码还原](../results/agent-reliability.md#还原实测源码)可直接复用。先检查 60 个组合和验收程序。

```sh
export WORLDBASE_BENCH_BIN="$PWD/harness-rs/target/debug/worldbase"
node scripts/agent-matrix/run-python.mjs
node --test scripts/agent-matrix/python-projects.test.mjs
```

以下命令会产生供应商用量。在新文件中记录整轮结果，意外中断时追加 `--resume` 只继续未启动的组合。

```sh
node scripts/agent-matrix/run-python.mjs --live --opencode-auth --out .tmp/agent-matrix/my-python.jsonl
```

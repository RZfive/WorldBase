# 编译型语言的项目验证

[评测首页](../README.md) · [数据集与适用范围](README.md) · [编程与办公分项](../results/agent-capabilities.md)

这里用固定的工具调用和真实编译器核对 WorldBase CLI 返回的结果。没有模型参与，不计入客户端答题成绩。项目取自 [Aider Polyglot 的固定版本](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f)，只选一部分 Exercism 练习，不代表上游全套评测。

## Go 崩溃位置与构建

三个版本对 70 份项目的全流程判断都与独立运行一致。区别在于测试崩溃时能否向下一轮提供准确的结构化位置。C71 的日志有调用栈，但相关诊断没有文件和行号。C72 给出的 22 个位置与独立程序记录的实际执行行完全一致。

| 版本 | 骨架崩溃行匹配 | 静态检查失败且有位置 | 参考实现单测通过 | 参考实现全流程通过 | 与独立结果一致 |
|---|---:|---:|---:|---:|---:|
| C71 | 0/22 | 13/13 | 35/35 | 34/35 | 70/70 |
| C72 | 22/22 | 13/13 | 35/35 | 34/35 | 70/70 |
| C73 | 22/22 | 13/13 | 35/35 | 34/35 | 70/70 |

**样本和分母。** [35 个固定模块](../../scripts/agent-matrix/go_checks.py)各保留根目录的 Go 源码、测试和 `go.mod`。每个模块先用骨架，再用同一题的参考实现替换目标文件。两次都按顺序执行 `go vet ./...`、`go test ./...` 和 `go build ./...`，遇到失败停止。35 份骨架里 13 份在第一步就失败，均给出至少一个位置，未逐行核对这些编译错误。另 22 份触发崩溃，按每个项目第一次崩溃的文件和行号计分。参考实现的测试全部通过，但 `bottle-song` 的 `Title` 只在测试环境可用，单独构建时未定义。表中保留此项失败。

**独立核验。** 使用 macOS arm64、Go 1.27.0、Node.js 22.18.0，关闭联网取依赖和自动切换工具链。每个项目在独立临时目录内运行。对照进程另起一份文件，给骨架中每个直接调用 `panic` 的字符串加上所在行号。独立运行 `go test -json -count=1 ./...`，从实际触发的标记读取位置。WorldBase 收到的源文件未经标记，核验程序在结束后还会比对输入文件。独立测试结果包含父测试及子测试事件，参考实现共 606 条通过事件，骨架共 41 条失败事件，不能当作 647 个独立任务。

**长日志回归。** 另用一个真实数组越界错误，在崩溃前打印 90,000 个字符。C72 同时把打印日志的行标为错误。C73 保留原始日志，在确认项目内崩溃位置后，避免将该次测试的缩进详情当成独立报错。Go 的普通日志和断言错误行可能长得一样，同一测试崩溃前的其他断言需从原始日志确认。独立检查其他失败仍保留原有详情。C73 在该回归中只标出越界行，修复后验证通过，重跑 70 份公开输入的记录与 C72 逐字节相同。

**适用边界。** 对自动规划的 Go 测试，优先从崩溃时正在运行的 goroutine 中查找第一个项目内栈帧，跳过项目外路径和 `vendor`。保留普通测试与编译诊断。命令退出状态、执行权限和工具调用次数不变。临时诊断缓冲最多 1 MiB，返回给模型的标准输出最多 4 KiB。日志过长、路径被裁剪、栈格式无法确认时仍可能没有行号。

[版本与脚本摘要](../../docs/evals/agent-go-2026-12-26/manifest.json) · [C71 逐次结果](../../docs/evals/agent-go-2026-12-26/c71.jsonl) · [C72 逐次结果](../../docs/evals/agent-go-2026-12-26/c72.jsonl) · [C73 逐次结果](../../docs/evals/agent-go-2026-12-26/c73.jsonl) · [对照程序](../../scripts/agent-matrix/go-check.mjs)

首条命令只需 Node.js。重跑需在 macOS 上[准备公开归档](agent-projects.md#离线复算与复测)，装好 Go 和系统 Python 3，并将 `WB_C71`、`WB_C72`、`WB_C73` 指向[还原的 CLI](../results/agent-reliability.md#还原实测源码)。以下命令只在本机运行。

```sh
node scripts/agent-matrix/go-check-report.mjs
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C71" node scripts/agent-matrix/go-check.mjs > "$out/c71.jsonl"
WORLDBASE_BENCH_BIN="$WB_C72" node scripts/agent-matrix/go-check.mjs > "$out/c72.jsonl"
cmp "$out/c71.jsonl" docs/evals/agent-go-2026-12-26/c71.jsonl
cmp "$out/c72.jsonl" docs/evals/agent-go-2026-12-26/c72.jsonl
WORLDBASE_BENCH_BIN="$WB_C73" node scripts/agent-matrix/go-check.mjs > "$out/c73.jsonl"
cmp "$out/c73.jsonl" docs/evals/agent-go-2026-12-26/c73.jsonl
WORLDBASE_BENCH_BIN="$WB_C73" node --test scripts/agent-matrix/go-check.test.mjs
```

## Rust 崩溃行列与忽略用例

在 Rust 1.94.1 中，失败报告可能在测试名后带数字线程号。C73 能拒绝有问题的项目，但没有把这些崩溃转换成可供下一步读取的文件、行和列。C74 兼容两种格式，并从长日志中提取去重位置。

| 版本 | 测试文件 | 有定位目标的骨架 | 正确文件、行与列 | 测试标准输出超过 4 KiB | 与独立结果一致 |
|---|---|---:|---:|---:|---:|
| C73 | 原样 | 20/23 | 0/20 | 0/46 | 46/46 |
| C73 | 展开 | 20/23 | 0/23 | 14/46 | 46/46 |
| C74 | 原样 | 20/23 | 20/20 | 0/46 | 46/46 |
| C74 | 展开 | 20/23 | 23/23 | 0/46 | 46/46 |

**两种输入。** 从 [23 个固定 Rust 项目](../../scripts/agent-matrix/rust_checks.py)分别取原始骨架与示例源码，保留题目的 `Cargo.toml`。原样组保留上游测试中的 `#[ignore]`。展开组只在临时副本的测试文件中移除该标注，保留行号。WorldBase 不会主动取消用户项目中的忽略标注。两组复用同一批项目，不能把位置数或项目数相加。

**怎样核对。** 使用 macOS arm64、Cargo 1.94.1、Clippy 0.1.94，禁用依赖联网。两边都依次运行 `cargo check`、`cargo clippy -- -D warnings`、`cargo test` 和 `cargo build`，遇到失败停止。独立测试副本在骨架的占位宏前同一行打印运行标记，列号从原行读取。WorldBase 在无标记的原文件上执行，每个项目按文件、行号和列号去重。实际触发的占位宏才计入定位分母。C74 最多暂存 1 MiB 标准输出，长报告最多提取 32 个不同位置。表中 4 KiB 仅指测试命令返回给模型的标准输出，不含其他命令和结构化诊断。

**计分边界。** 原样组骨架有 20 条测试失败，展开组有 317 条，分别落在 20 和 23 个位置。另三个骨架无法运行到占位宏，`accumulate` 在检查时失败，`dot-dsl` 和 `luhn-from` 在测试编译时失败。两组均未把这些失败算作已定位。

两组各有 18 份示例文件能在题目的原始工程里完成全部检查，原样通过 27 条测试，展开通过 319 条。`alphametics`、`pig-latin`、`poker`、`robot-name` 的示例需要另一份清单所声明的依赖，此处没有替换清单，另有 `ocr-numbers` 在 Clippy 阶段失败。这五份保留为失败。这里核对原工程替换源文件后的实际状态，不评价上游完整示例包。

[版本与摘要](../../docs/evals/agent-rust-2026-12-26/manifest.json) · [C73 逐次结果](../../docs/evals/agent-rust-2026-12-26/c73.jsonl) · [C74 逐次结果](../../docs/evals/agent-rust-2026-12-26/c74.jsonl) · [对照程序](../../scripts/agent-matrix/rust-check.mjs)

首条命令只需 Node.js。要重跑，请按 Go 小节准备相同归档和两版 CLI，另需本机 Rust 工具链、Clippy 和 Xcode 命令行工具。

```sh
node scripts/agent-matrix/rust-check-report.mjs
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C73" node scripts/agent-matrix/rust-check.mjs > "$out/c73.jsonl"
WORLDBASE_BENCH_BIN="$WB_C74" node scripts/agent-matrix/rust-check.mjs > "$out/c74.jsonl"
cmp "$out/c73.jsonl" docs/evals/agent-rust-2026-12-26/c73.jsonl
cmp "$out/c74.jsonl" docs/evals/agent-rust-2026-12-26/c74.jsonl
WORLDBASE_BENCH_BIN="$WB_C74" node --test scripts/agent-matrix/rust-check.test.mjs
```

## Go 和 Rust 空测试

在同一组 35 个 Go 模块和 23 个 Rust 项目里，每个项目运行 3 种配置，每版 174 次。独立执行表明，101 次运行到了测试阶段却没有用例通过，57 次有用例通过，还有 16 次在测试前就失败了。C79 在这 101 次空跑中把测试全部判为成功，随后有一次构建失败，所以最终误报项目成功 100 次。**C80 的测试和项目误报都降至 0 次**，仍认可 57/57 次有实际通过用例的测试。两版均保留构建失败。

| 场景 | 前置失败 | 有通过用例 | 无用例通过 | 测试误报通过 C79 → C80 | 项目误报通过 C79 → C80 | C80 项目判断正确 |
|---|---:|---:|---:|---:|---:|---:|
| Go 原样 | 0 | 35 | 0 | 0 → 0 | 0 → 0 | 35/35 |
| Go 移除或筛空 | 1 | 0 | 69 | 69 → 0 | 68 → 0 | 70/70 |
| Rust 原样 | 5 | 18 | 0 | 0 → 0 | 0 → 0 | 23/23 |
| Rust 移除或忽略集成测试 | 10 | 4 | 32 | 32 → 0 | 32 → 0 | 46/46 |

**如何构造对照。** 使用上文的公开参考源码，不修改库代码。Go 保留原测试、移除 `_test.go` 文件或通过 `GOFLAGS=-run=^$` 筛空测试。Rust 保留原测试、移除 `tests/` 目录或给全部外部集成测试添加 `#[ignore]`。三种配置用同一批项目，不能当作三倍的新题。

**如何判定。** 同一份输入在另一临时目录逐步运行到首个非零退出码，Go 使用 `go test -count=1 -json ./...` 的具名用例事件，Rust 汇总各个测试程序的结果。外部集成测试被移除时，`fizzy` 的 7 个库内测试和 `react` 的 2 个文档测试仍能通过。C80 保留这四次有效运行。[Cargo 测试目标说明](https://doc.rust-lang.org/cargo/commands/cargo-test.html)

**一个构建反例。** Go 的 `bottle-song` 原样测试能通过，但构建失败。移除测试文件后，静态检查就已失败。筛空测试后，旧版在构建时失败，新版在测试阶段给出原因。表中“前置失败”含 Go 的静态检查和 Rust 的检查、Clippy 失败。这些都保留在分母中。

**边界。** 只检查正常退出且输出符合标准格式的自动测试命令。Go 有其他成功包或有效的缓存结果时不因空包判失败。[Go 测试缓存说明](https://pkg.go.dev/cmd/go#hdr-Test_packages) 常规 Go 输出不一定能区分全部用例内部调用 `t.Skip` 的情况。自定义测试程序、静默输出、超出 1 MiB 后截断的日志也可能缺少证据。测试工具不会改命令来启用被忽略的用例。

[版本和摘要](../../docs/evals/agent-coverage-2026-12-26/manifest.json) · [C79 逐次结果](../../docs/evals/agent-coverage-2026-12-26/c79.jsonl) · [C80 逐次结果](../../docs/evals/agent-coverage-2026-12-26/c80.jsonl) · [对照程序](../../scripts/agent-matrix/compiled-coverage.mjs)

首行仅需 Node.js。完整复测沿用上文环境和公开归档，指定[还原的 CLI](../results/agent-reliability.md#还原实测源码)。复算同时检查两版原样组与 C73、C74 先前记录的逐项目命令状态和用例数。

```sh
node scripts/agent-matrix/compiled-coverage-report.mjs
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C79" node scripts/agent-matrix/compiled-coverage.mjs > "$out/c79.jsonl"
WORLDBASE_BENCH_BIN="$WB_C80" node scripts/agent-matrix/compiled-coverage.mjs > "$out/c80.jsonl"
cmp "$out/c79.jsonl" docs/evals/agent-coverage-2026-12-26/c79.jsonl
cmp "$out/c80.jsonl" docs/evals/agent-coverage-2026-12-26/c80.jsonl
WORLDBASE_BENCH_BIN="$WB_C80" node --test scripts/agent-matrix/compiled-coverage.test.mjs
```

## 长日志与交付判定

一次真实编辑能否按验证结果交付？使用 `--require-verification`，每次在新目录写入同一个翻倍函数，再调用 `coding_verify` 和 `finish_task`。Go 工程包含 80 个没有测试文件的包，Rust 工程有 200 个被忽略的用例。每种语言都让唯一实际通过的测试分别出现在日志开头、中间和末尾。另各做一次空跑，Go 筛掉全部测试，Rust 忽略最后一个测试。

| 构建 | 工具判断有测试通过 | 摘要可见通过记录 | 允许交付 | 无测试通过时拒绝交付 | 测试标准输出不超过 4 KiB |
|---|---:|---:|---:|---:|---:|
| C81 | 6/6 | 4/6 | 4/6 | 2/2 | 8/8 |
| C82 | 6/6 | 6/6 | 6/6 | 2/2 | 8/8 |

C81 的测试工具已判定 6 次运行通过。两次实际通过的记录在长日志中间，被摘要截掉，导致交付环节把它当成空跑。C82 在原有长度限制内保留一条完整的有效结果，仍会拒绝空跑。这是 8 个生成的小型工程对照，使用脚本提供操作和实现。没有让模型解题。

[版本和摘要](../../docs/evals/agent-long-2026-12-26/manifest.json) · [C81 记录](../../docs/evals/agent-long-2026-12-26/c81.jsonl) · [C82 记录](../../docs/evals/agent-long-2026-12-26/c82.jsonl) · [样例生成和运行程序](../../scripts/agent-matrix/compiled-finish.mjs)

复算只需第一条命令。完整复测使用上文的 Go 与 Rust 环境，指定两份[还原的 CLI](../results/agent-reliability.md#还原实测源码)。

```sh
node scripts/agent-matrix/compiled-finish-report.mjs
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C81" node scripts/agent-matrix/compiled-finish.mjs > "$out/c81.jsonl"
WORLDBASE_BENCH_BIN="$WB_C82" node scripts/agent-matrix/compiled-finish.mjs > "$out/c82.jsonl"
cmp "$out/c81.jsonl" docs/evals/agent-long-2026-12-26/c81.jsonl
cmp "$out/c82.jsonl" docs/evals/agent-long-2026-12-26/c82.jsonl
WORLDBASE_BENCH_BIN="$WB_C82" node --test scripts/agent-matrix/compiled-finish.test.mjs
```

## Java 与 Gradle 任务

在同一份 Aider Polyglot 归档里取全部 47 个 Java 练习，每个构建独立运行 6 种状态，共 282 次。比较 `coding_verify` 的结果与实际测试记录。若至少执行一个未跳过的用例，且没有用例失败、异常或命令失败，就应当认可本次验证。我们不根据文件名是“参考实现”还是“骨架”来判定。每行的执行、跳过、失败均为单个构建的用例数。三版原始结果逐项对齐，失败或异常已包含在执行数里。

| 场景 | 执行用例 | 跳过 | 失败或错误 | C78 判通过 | C79 判通过 | C82 判通过 | C82 判断正确 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 骨架 | 48 | 742 | 46 | 2/47 | 2/47 | 1/47 | 47/47 |
| 参考实现 | 48 | 742 | 1 | 46/47 | 46/47 | 45/47 | 47/47 |
| 移除测试源码 | 0 | 0 | 0 | 47/47 | 0/47 | 0/47 | 47/47 |
| 禁用测试任务 | 0 | 0 | 0 | 47/47 | 0/47 | 0/47 | 47/47 |
| 忽略测试失败 | 48 | 742 | 46 | 47/47 | 2/47 | 1/47 | 47/47 |
| 参考实现，全部启用 | 790 | 0 | 6 | 46/47 | 46/47 | 46/47 | 47/47 |

把无有效测试或测试已失败的验证判为通过，三版分别有 142 次、3 次和 0 次。三版均未将有通过证据的成功运行判为失败。C82 在这 282 次中的判断都与对照一致。此处衡量的是验证判断，不能据此计算写代码的成功率。没有模型请求。

**为什么只看退出码会错。** C79 根据 [Gradle 任务结果](https://docs.gradle.org/current/userguide/gradle_optimizations.html)识别 `NO-SOURCE`、`SKIPPED` 和被忽略的失败，解决了大部分错误放行。余下 3 次都在 `ledger`。原始的 11 个测试全被禁用，Gradle 执行了任务且成功结束。C82 检查本次根项目测试新生成的 [JUnit XML](https://docs.gradle.org/current/userguide/java_testing.html)，并对照用例节点核对汇总数。临时启用全部测试后，`ledger` 参考实现的 11 个用例全部通过。另一个容易混淆的样本是 `tree-building`。骨架能通过原样启用的 1 个用例，另 10 个用例被跳过，判为该次验证通过。不能由此推断实现已完整。

这个补充检查适用于正常结束、输出完整的根项目 `test` 任务。仅读取 `build/test-results/test/TEST-*.xml`，排除链接、过期、损坏和统计冲突的报告。限 64 份，每份 1 MiB，累计 4 MiB，单个目录最多检查 256 个条目。多模块、缓存、非标准路径或报告无法核实时，保留已有的命令和日志判定，无法保证识别所有跳过的用例。

**环境差异。** 主表始终使用 JetBrains Runtime `21.0.9+-14649483-b1163.86`。该安装的模块列表不含 `jdk.random`。`mazy-mice` 参考实现在本机报告找不到 `L32X64MixRandom`，原样有 1 个失败，全部启用有 6 个失败。三版均拒绝这两次验证。保留这些失败，在同一台机器用包含该模块的 [Temurin 21.0.9+10](https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.9%2B10) 单独复验该项目全部六种状态。三版参考实现均通过原样启用的 1 个用例和全部启用的 13 个用例。补验共 18 次，没有替换主表记录。见 [C78 补验](../../docs/evals/agent-java-2026-12-26/temurin-c78.jsonl)、[C79 补验](../../docs/evals/agent-java-2026-12-26/temurin-c79.jsonl)和 [C82 补验](../../docs/evals/agent-java-2026-12-26/temurin-c82.jsonl)。

[构建、依赖和记录摘要](../../docs/evals/agent-java-2026-12-26/manifest.json) · [C78](../../docs/evals/agent-java-2026-12-26/c78.jsonl) · [C79](../../docs/evals/agent-java-2026-12-26/c79.jsonl) · [C82](../../docs/evals/agent-java-2026-12-26/c82.jsonl) · [源码选择](../../scripts/agent-matrix/gradle_checks.py) · [隔离执行](../../scripts/agent-matrix/gradle-check.mjs) · [依赖锁](../../scripts/agent-matrix/gradle.lock.json)

**如何复算。** 第一条命令仅需 Node.js 和仓库中的记录。重新执行需要 macOS arm64、Node.js 22.18.0、Python 3、Gradle 8.14、对应的 JDK 和本页前述归档。用 `GRADLE_HOME` 指向解压后的 Gradle 根目录，用 `JBR_HOME` 和 `TEMURIN_HOME` 指向各自含 `bin/java` 的目录，并准备[三份 CLI](../results/agent-reliability.md#还原实测源码)。

只取固定归档中的 Java 源文件。新建构建脚本，不运行上游包装器。使用 JUnit Platform 1.10.0 和锁定的本地依赖。每次使用新目录和同一模拟模型，仅允许本机回环通信。缺少测试和禁用任务基于参考实现，忽略失败基于骨架。全部启用时只移除参考测试中的独立 `@Disabled` 行，保留断言。直接从测试目录读取 XML 头部作为独立依据，核对前两步的退出状态。失败时 Gradle 偶尔先输出任务名，再输出 `FAILED`，复测允许此处首条标题差异。

```sh
node scripts/agent-matrix/gradle-check-report.mjs
set -e
out=$(mktemp -d)
mkdir -p .tmp/agent-matrix/gradle-jars
node -p 'require("./scripts/agent-matrix/gradle.lock.json").map(x=>x.path).join("\n")' |
while IFS= read -r jar
do
  curl -fsSL "https://repo.maven.apache.org/maven2/$jar" -o ".tmp/agent-matrix/gradle-jars/${jar##*/}"
done
export GRADLE_HOME
for v in 78 79 82
do
  case "$v" in
    78) cli="$WB_C78" ;;
    79) cli="$WB_C79" ;;
    82) cli="$WB_C82" ;;
  esac
  JAVA_HOME="$JBR_HOME" WORLDBASE_BENCH_BIN="$cli" node scripts/agent-matrix/gradle-check.mjs > "$out/c$v.jsonl"
  JAVA_HOME="$TEMURIN_HOME" WORLDBASE_BENCH_BIN="$cli" node scripts/agent-matrix/gradle-check.mjs --only mazy-mice > "$out/temurin-c$v.jsonl"
done
node scripts/agent-matrix/gradle-check-report.mjs --compare "$out"
```

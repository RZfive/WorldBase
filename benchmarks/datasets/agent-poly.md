# 跨语言真实仓库的三轮测试

[评测首页](../README.md) · [三轮成绩](../results/agent-generalization.md#各类任务) · [24 题主组](agent-blind.md) · [81 次扩展作业计划](../../docs/evals/agent-poly-2026-12-27/plan.json) · [项目与测试摘要](../../scripts/agent-matrix/poly-issues.lock.json)

本组用 Java、C++ 和 Go 的工程维护检验跨语言迁移。沿用主组的 WorldBase C96、Pi 0.74.2、OpenCode 1.19.3 和 OpenCode Go DeepSeek V4.1 Flash 1214。每个客户端从头做三轮，每轮 9 个问题。每个问题三家轮流先做，彼此的工作目录、会话和提交隔离。[计划文件](../../docs/evals/agent-poly-2026-12-27/plan.json)的 SHA-256 为 `fe62226111c9f2b7b0bfae2914bdd33a9dc5f9a98fff710a3b96a50a48d0fe19`，其中包含主计划摘要。扩展组选题和锁定晚于主组启动，首次调用扩展组模型前已锁定。

| 工程 | 历史问题 | 缺陷检查 | 回归检查 | 运行配置 |
|---|---|---:|---:|---|
| [Gson](https://github.com/google/gson) | 2134、2061、1100 | 5 | 7 | Java 8 源兼容，Temurin 21.0.9+10，JUnit 单方法运行 |
| [fmt](https://github.com/fmtlib/fmt) | 3729、1683、3248 | 4 | 169 | Apple Clang 21，C++17，仓库内 GoogleTest |
| [Gin](https://github.com/gin-gonic/gin) | 3820、3741、2121 | 4 | 18 | Go 1.27.0，禁用 CGO，每个顶层测试独立执行 |
| 合计 | 9 个问题 | 13 | 194 | 每个问题只计一分 |

## 来源和筛选

- 取 [SWE-bench Multilingual](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual) 的 300 条 test 记录。选择在本机能独立构建和精确点名运行测试的三个项目。未使用数据集内的脚本或容器镜像。公开题可能在模型训练中出现。
- [筛选脚本](../../scripts/agent-matrix/poly_issues.py)按种子 `wb-projects-v1:` 拼接 ID 计算 SHA-256 并排序。只选普通功能维护，排除安全敏感类问题。要求参考更改涉及 1 至 6 个相应语言的源文件，补丁不超过 9,500 字符，问题不超过 10,000 字符，原始标注含 1 至 3 项缺陷检查和 1 至 120 项回归检查。各项目独立取哈希顺序中前 3 个通过预检的问题。
- 原版要求每个缺陷检查都实际失败，其他测试全部通过，应用参考补丁后全部转绿。10 个受检候选中，Gson 2311 的测试依赖 Google Truth，本地固定依赖不含该库，无法取得完整基线，未入选。Go 的原始异常可能中止整个进程，因此按测试名依次独立运行，不会把未执行的检查记为通过。
- 受测客户端只看到上游问题和原始提交归档，不能访问隐藏补丁、解答、测试清单及验收目录。限改最多 8 个已有源文件，每个至多 256 KiB。不得修改测试、依赖和构建设置。交付后[隔离子进程](../../scripts/agent-matrix/poly_sandbox.py)在新副本上加载改动及验收补丁，禁止联网，编译器仅使用指定入口。Java 直接编译指定源文件和测试，不启动 Maven。C++ 不运行上游 CMake。Go 依赖独立下载并经 `go mod verify` 校验，编译时代理关闭。

每题按完整交付评分，测试数仅描述覆盖范围。单是 fmt 3248 就有 117 项检查，不能用总测试数代替问题通过率。这里是局部适配，不能与[官方评测](https://github.com/SWE-bench/SWE-bench/blob/main/docs/guides/datasets.md)的整套成绩横向排名。与主组相同，每次提交至多 24 次请求、720 秒，单次输出上限 32,768 token。最多一次统一反馈修订。超时、未完成、传输中断全部保留，不能选取最好一轮。

## 复验

离线审计发布记录只需要 Node 22 和仓库文件。重建测试环境要求 macOS arm64、系统 Python 3.9、Xcode 的 Apple Clang 21 及 SDK、Homebrew 安装的 Go 1.27.0 和 [Temurin 21.0.9+10](https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.9%2B10)。复用[编译型语言评测](agent-compiled.md#java-与-gradle-任务)的工具链。macOS aarch64 JDK 归档 SHA-256 为 `55a40abeb0e174fdc70f769b34b50b70c3967e0b12a643e6a3e23f9a582aac16`，解压根目录应为 `.tmp/agent-matrix/phase2/temurin21`，其下是 `Contents/Home/bin/java`。脚本会检查运行时入口和固定 JUnit 摘要。

```bash
set -e
d=.tmp/agent-matrix/poly-holdout
/usr/bin/python3 -B scripts/agent-matrix/prepare_poly.py "$d" --download
/usr/bin/python3 -B scripts/agent-matrix/prepare_poly.py "$d"
/usr/bin/python3 -B scripts/agent-matrix/poly_issues.py verify "$d"
/usr/bin/python3 -B scripts/agent-matrix/check_handoff.py poly "$d"
node --test scripts/agent-matrix/poly.test.mjs
```

下载步骤只取公开题库、固定提交的源代码、JUnit 及固定模块依赖，不需要模型密钥。第二条命令起不再联网。交付复验会在每个样例里检查未修改、越界和仅复制参考源文件三种情况，模拟验收时只拷贝合法变更。

线上复跑使用[主组的客户端安装、密钥和中断处理规则](agent-blind.md#复现环境)。以下命令消耗模型额度。先核对锁定版 `WORLDBASE_BENCH_BIN`，新运行使用独立工作目录，不能覆盖已发布记录。

```bash
set -e
node scripts/agent-matrix/run-poly.mjs
for round in 1 2 3; do
  for lane in 0 1 2; do
    node scripts/agent-matrix/run-poly.mjs --live --opencode-auth --round "$round" --lane "$lane"
  done
done
```

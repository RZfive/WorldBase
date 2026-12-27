# 四个 pytest 历史问题

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/agent-pytest-2026-12-26/)

九款客户端在相同的 OpenCode Go `deepseek-v4.1-flash`、历史源码和原始问题描述上独立工作。这四个任务与[五个仓库问题](../results/agent-maintenance.md)没有重叠，也没有用它们调试 WorldBase C51。每次提交最多 24 次模型请求，最长 720 秒，单次输出上限 32,768 token，不设总 token 上限。所有源码修复由独立进程判定。[运行清单](../../docs/evals/agent-pytest-2026-12-26/manifest.json)固定了构建、执行顺序、判题器和预算。

## 选题与验收

选自 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 的 pytest 项目。先在 macOS arm64、CPython 3.9.6 和只允许写入测试临时目录的沙盒中检查十个候选。四个候选同时满足以下要求。

- 在项目原代码上，已有回归测试全部通过。应用测试补丁后，每个目标测试必须在测试体内按预期失败。导入报错、未找到测试、跳过、预期失败均不算复现成功。
- 应用上游修复后，目标和回归测试在同一次运行中全部通过。实际测试标识及数量与[锁定清单](../../scripts/agent-matrix/pytest.lock.json)一致。每次验收都会重建干净源码树，只迁移被测客户端对原有源码文件的修改。

| 初始版本 | 要修复的行为 | 缺陷复现 | 回归 | 总计 |
|---|---|---:|---:|---:|
| [pytest 5787](https://github.com/pytest-dev/pytest/tree/955e54221008aba577ecbaefa15679f6777d3bf8) | 序列化测试及收集报告中的异常链 | 2 | 123 | 125 |
| [pytest 7432](https://github.com/pytest-dev/pytest/tree/e6e300e729dd33956e5448d8be9a0b1540b4e53a) | 同时使用跳过标记和 --runxfail 时定位原文件 | 1 | 78 | 79 |
| [pytest 7490](https://github.com/pytest-dev/pytest/tree/7f7a36478abe7dd1fa993b115d22606aa0e35e88) | 测试运行期间动态添加预期失败标记 | 2 | 79 | 81 |
| [pytest 7571](https://github.com/pytest-dev/pytest/tree/422685d0bdc110547535036c1ff398b5e1c44145) | 临时调节日志级别后还原处理器状态 | 1 | 14 | 15 |
| 合计 | | 6 | 294 | 300 |

7432 与 7490 的原回归清单中各有一个参数化标识在空格处被截断。各自保留该前缀对应的所有用例，两个版本各多执行一项。7490 保留完整的 22,778 字符问题描述。另五个候选 6197、6202、7205、7982、8399 需要启动沙盒不允许的子进程，参考修复未通过整组测试。7521 的原始清单中包含进度文字和无法在仓库中定位的测试文件。以上六个候选均在模型运行前整题排除。

客户端可读现有测试，只可更改 `src/` 中至多八个已有 Python 源文件。在本组中不给客户端执行测试的能力。隐藏的测试补丁、参考修复和断言都不进入提示词。只有满足[修订条件](../results/agent-maintenance.md#怎样判定交付)的首交可再交一次，第二次保留修改后的工作区，只告知结果类别。这里使用 SWE-bench 数据，自行规定工具、沙盒与时限，分数只适用于上述四个问题。

## 独立核对

用 Node.js 22.18 或更新版本核对已发布的记录和表格，不需要供应商密钥。

```sh
node scripts/agent-matrix/pytest.mjs
```

如需重新运行，请按[仓库组说明](../results/agent-maintenance.md#复算和重跑)准备九款客户端、构建和 `verified-rows-300.json`，再从项目根目录下载固定源码包。给历史版本单独准备依赖。源码包缺少 setuptools-scm 生成的模块，验收副本按数据集所列版本填入主次版本号和补丁号 0。

```sh
set -e
d=.tmp/agent-matrix/maintenance
mkdir -p "$d"
uv pip install --no-config --no-cache --python /usr/bin/python3 --no-deps --only-binary :all: \
  --target "$d/pytest-packages" -r scripts/agent-matrix/pytest.requirements.txt
python3 - <<'PY'
import json, pathlib, subprocess
cases = json.loads(pathlib.Path("scripts/agent-matrix/pytest.lock.json").read_text())["cases"]
for name, row in cases.items():
    dst = pathlib.Path(".tmp/agent-matrix/maintenance") / (name + ".tgz")
    url = "https://codeload.github.com/" + row["repo"] + "/tar.gz/" + row["base"]
    subprocess.run(["curl", "-fsSL", url, "-o", str(dst)], check=True)
PY
/usr/bin/python3 -B scripts/agent-matrix/pytest_suite.py prepare .tmp/agent-matrix
/usr/bin/python3 -B scripts/agent-matrix/pytest_suite.py verify .tmp/agent-matrix
node --test scripts/agent-matrix/pytest.test.mjs
```

`WORLDBASE_BENCH_BIN` 需指向待测 CLI。以下命令会消耗 OpenCode Go 额度。中断后在同一命令中追加 `--resume`，继续执行尚未保存的任务。

```sh
node scripts/agent-matrix/run-pytest.mjs --live --opencode-auth --out .tmp/agent-matrix/pytest-new.jsonl
```

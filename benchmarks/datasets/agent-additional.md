# 同模型新增客户端对照

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

本轮补充 Goose、Cline CLI、Crush 和 Aider。它们使用与[首轮九款客户端](../results/agent-unseen.md)相同的六道 JavaScript 题、六道办公题和独立判题程序。编程题共 104 个断言，办公题涉及 18 份工作簿的数据投影。新客户端是在首轮开始后选定的。每个组合都单独启动，补测前固定[客户端、二进制摘要、启动顺序、运行脚本和数据摘要](../../docs/evals/agent-additional-2026-12-26/manifest.json)。

## 13 款客户端，156 次独立交付

在四款补测中，Goose 通过 11 题，Cline 和 Aider 各通过 10 题，Crush 通过 8 题。Cline 和 Crush 在同一道办公题上遇到传输中断，两次都计为未通过，整组用量标为未知。恢复运行时仅执行尚未启动的组合。前九款沿用 C35 时期同一协议的记录，表中没有用后续版本替换 WorldBase 的首轮成绩。

保留全部 12 题的结果。去掉借贷题的一列用于查看[题意歧义](../results/agent-unseen.md#借贷状态更新的歧义)对分数的影响。请求与用量始终按 12 题统计。

[四款新增客户端的记录](../../docs/evals/agent-additional-2026-12-26/first.jsonl) · [13 款汇总](../../docs/evals/agent-additional-2026-12-26/comparison.csv)

| 客户端 | 编程 | 办公 | 办公单份 | 首交 | 去掉借贷题 | 请求 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase C35 | 5/6 | 5/6 | 15/18 | 10/12 | 10/11 | 41 | 224,051 | 56.39% |
| Pi | 6/6 | 6/6 | 18/18 | 12/12 | 11/11 | 38 | 155,234 | 63.32% |
| OpenCode | 5/6 | 6/6 | 18/18 | 11/12 | 11/11 | 49 | 241,822 | 69.49% |
| ZCode CLI | 6/6 | 6/6 | 18/18 | 12/12 | 11/11 | 40 | 339,748 | 68.98% |
| Codex CLI | 5/6 | 6/6 | 18/18 | 11/12 | 11/11 | 42 | 546,206 | 81.34% |
| Gemini CLI | 4/6 | 6/6 | 18/18 | 10/12 | 10/11 | 41 | 393,965 | 67.87% |
| Kilo Code | 5/6 | 6/6 | 18/18 | 11/12 | 11/11 | 52 | 355,900 | 74.44% |
| Qwen Code | 5/6 | 6/6 | 18/18 | 11/12 | 11/11 | 37 | 272,331 | 67.84% |
| Kimi Code | 6/6 | 6/6 | 18/18 | 12/12 | 11/11 | 42 | 438,601 | 67.92% |
| Goose | 6/6 | 5/6 | 17/18 | 11/12 | 10/11 | 59 | 237,297 | 63.79% |
| Cline CLI | 5/6 | 5/6 | 15/18 | 10/12 | 10/11 | 48 | — | — |
| Crush | 3/6 | 5/6 | 15/18 | 8/12 | 8/11 | 50 | — | — |
| Aider | 4/6 | 6/6 | 18/18 | 10/12 | 10/11 | 20 | 79,156 | 23.60% |

## 如何理解对照

九款原客户端沿用 [108 次原始提交](../../docs/evals/agent-unseen-2026-12-26/first.jsonl)，WorldBase 用 C35。四款补测客户端各运行同一套 12 题一次。两批的时段、缓存状态、系统提示、工具实现以及推理策略都有差别。版本、配置和许可证各异，表中没有统一标注为开源软件。结果只描述这批题和运行条件，没有测默认模型、完整 IDE 或原生工作簿编辑。

所有上游请求使用 OpenCode Go 的 `deepseek-v4.1-flash`。同一时刻最多两个客户端在运行。每题 360 秒、10 次上游请求、180,000 token，每个请求最多输出 16,384 token。辅助请求和失败请求都保留。若用量不全，总量和命中率不填。每题都需要文件验收通过、用量可核对、预算内正常退出。单份办公结果只显示文件正确数，整题需三份全部正确。

## 客户端边界

每次使用新建的临时 HOME 和独立工作区，沿用[原启动器](../../scripts/agent-matrix/agents.mjs)的 macOS 文件和网络沙盒。仅替换允许读取的客户端运行文件。客户端只接触临时回环令牌。供应商密钥留在父进程。代理只接受指定模型的请求。运行前用[离线模拟](../../scripts/agent-matrix/check-additional.mjs)确认每款工具都能读源文件、写目标、收到按请求计量的响应并正常退出。

- [Goose 1.64.0](https://github.com/aaif-goose/goose/releases/tag/v1.64.0) 使用内置 developer 扩展和 [OpenAI 提供商配置](https://goose-docs.ai/docs/guides/environment-variables/)。工具列表保留 tree、shell、edit 和 write。该版本用 shell 读取文本，题面补充允许用 cat 读文件。与 Codex CLI 相同，shell 的能力比纯文件接口宽。题面禁止执行被测代码，沙盒隔离工作区和外部网络，未逐条审计 shell 命令。
- [Cline CLI 3.0.77](https://www.npmjs.com/package/@cline/cli-darwin-arm64/v/3.0.77) 用[非交互配置](https://github.com/cline/cline/tree/main/apps/cli)将 OpenAI 兼容地址指向本机代理。临时工作区只含评测输入。关闭文件日志，避免该环境下提交后日志组件退出报错。只提供 read_files、editor 和 submit_and_exit，不能执行它通常要求运行的验证命令。首次本地配置不计入 360 秒，所有模型请求都计入。
- [Crush 1.2.1](https://github.com/charmbracelet/crush/releases/tag/v1.2.1) 通过[自定义供应商](https://crush.charm.land/providers/custom/)设置主模型和小模型，保留文件读取、写入、查找与待办工具。发行包附带 FSL-1.1-MIT 许可。
- [Aider 0.86.2](https://pypi.org/project/aider-chat/0.86.2/) 使用 [OpenAI 兼容配置](https://aider.chat/docs/llms/openai-compat.html)和默认的整文件编辑模式。按[命令行选项](https://aider.chat/docs/config/options.html)把题面已指定的输入随请求附带，说明和 JSON 输入只读，JS 骨架可编辑。关闭 Git、自动测试、自动修复和 shell 建议。Aider 无须额外调用读取工具，因此请求数与其他客户端的含义有差异。

工具筛选发生在[适配器](../../scripts/agent-matrix/additional.mjs)内，只保留文件操作和收尾需要的函数。各客户端均无法读取判题程序、参考答案或其他提交。用量与成绩来自[上游计量](../../scripts/agent-matrix/relay.mjs)和独立文件检查，忽略客户端自行估计的费用。

## 复现

只核对成绩时不需要密钥、CLI 或试题归档。

```sh
node scripts/agent-matrix/additional-report.mjs
node scripts/agent-matrix/additional-report.mjs --csv | cmp - docs/evals/agent-additional-2026-12-26/comparison.csv
```

重新运行需要 macOS arm64、Node 22、uv，以及[九客户端复现步骤](../results/agent-unseen.md#复现)所列的 Python 依赖、两个归档和本地 WorldBase 二进制路径。下面的示例建立独立的运行目录。压缩包按 GitHub 发布记录和 npm 包完整性信息校验，仅取命令行文件。Python 依赖按本次版本清单安装，平台或 Python 构建不同可能导致文件摘要不匹配。

```sh
set -e
export WORLDBASE_ADDITIONAL_DIR="$PWD/.tmp/agent-matrix/phase2/additional"
mkdir -p "$WORLDBASE_ADDITIONAL_DIR/aider-runtime"
(
  cd "$WORLDBASE_ADDITIONAL_DIR"
  curl -fsSL https://github.com/aaif-goose/goose/releases/download/v1.64.0/goose-aarch64-apple-darwin.tar.gz -o goose.tar.gz
  curl -fsSL https://github.com/charmbracelet/crush/releases/download/v1.2.1/crush_1.2.1_Darwin_arm64.tar.gz -o crush.tar.gz
  curl -fsSL https://registry.npmjs.org/@cline/cli-darwin-arm64/-/cli-darwin-arm64-3.0.77.tgz -o cline.tgz
  echo 'ac65eeffd92a30e0efe35bcf49455ca62335d3e3b4c0e599ed985c4ee1889568  goose.tar.gz' | shasum -a 256 -c -
  echo 'c2f516079e1086c529208ae54922ac4b67f4d67264a110a11ff721045c08e6cb  crush.tar.gz' | shasum -a 256 -c -
  echo '4db675d731abd9467e44812d48f974cdc757581c5427c8dacbeed89aaa15c21f  cline.tgz' | shasum -a 256 -c -
  tar -xOf goose.tar.gz ./goose > goose
  tar -xOf crush.tar.gz crush_1.2.1_Darwin_arm64/crush > crush
  tar -xOf cline.tgz package/bin/cline > cline
  chmod 700 goose crush cline
)
runtime="$WORLDBASE_ADDITIONAL_DIR/aider-runtime"
export UV_PYTHON_INSTALL_DIR="$runtime/python"
uv python install 3.12.15 --no-bin
uv venv --python 3.12.15 --managed-python "$runtime/.venv"
uv pip install --no-build --python "$runtime/.venv/bin/python" -r scripts/agent-matrix/aider.requirements.txt
node scripts/agent-matrix/check-additional.mjs
node scripts/agent-matrix/run-additional.mjs
```

以下命令会产生实际模型用量。已有 OpenCode Go 登录时可以用 `--opencode-auth`，也可省略该参数并由父进程读取 `WORLDBASE_E2E_API_KEY`。中断后保留原文件，追加 `--resume` 只继续未执行的组合。

```sh
node scripts/agent-matrix/run-additional.mjs --live --opencode-auth --out .tmp/agent-matrix/fresh-additional.jsonl
```

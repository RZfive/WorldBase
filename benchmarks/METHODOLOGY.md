# 如何读成绩和复算

[评测首页](README.md) · [题组与来源](datasets/README.md) · [开发记录](archive/README.md)

## 一道任务怎样得分

1. 每个客户端在独立目录内收到同一题面和输入。客户端各自选择工具与执行步骤。模型服务、代理和隔离条件见[运行配置](archive/agent-matrix.md#预算工具和隔离边界)。
2. 验收程序在提交后读取实际产物，检查目标文件、保留项、数据类型和数值，或执行测试。客户端声称完成不足以得分。题目包含多个产物时，按整题规则验收。
3. **首交**只看第一次提交，**最终**包括协议允许的修订。修订、失败与超预算请求都计入消耗。同一任务在新版上的复测单独列出，历史失分仍可查。

| 题组 | 允许的提交 | 特别注意 |
|---|---|---|
| [三轮泛化](datasets/agent-blind.md) | 每轮首交及最多一次修订 | 24 题各跑三轮，每次提交 720 秒、24 次请求。计入所有启动，按题报告三轮稳定性 |
| [跨语言仓库](datasets/agent-poly.md) | 每轮首交及最多一次修订 | 9 道历史问题，Java、C++、Go 各 3 道。三轮计入所有启动 |
| [三表公式](datasets/agent-reports.md) | 每轮首交及最多一次修订 | 单独登记 6 份任务，3 张表全对才算通过，按任务统计三轮稳定性 |
| [百题](results/agent-reliability.md) | 首次完整计量 | 每题 180 秒、10 次请求、60,000 token。首轮有一次 OpenCode 传输中断，报告另列按首次启动计分的结果 |
| [复杂任务](results/agent-challenge.md) | 首交及最多一次反馈修订 | 每次 360 秒，两次共享 180,000 token |
| [多步任务](results/agent-depth.md) | 最多四次 | 同时查看首交和逐轮累计通过数，不设累计 token 上限 |
| [真实仓库](results/agent-maintenance.md) | 首交及最多一次修订 | 五题版本每次最多 10 次请求。修复目标缺陷的同时保留原有回归测试 |
| [JavaScript 与工作簿](results/agent-unseen.md) | 每题一次 | 同一办公题的三份输出必须都正确，单份正确数只用于诊断 |

[三轮新题成绩](results/agent-generalization.md)先分别报告主组和跨语言组，再对两组的 33 道题等权汇总。每个客户端共有 99 次作业，稳定性按 33 道题统计。报表组只按 6 份独立交付统计，每个客户端另有 18 次作业。[同轮对照](../docs/evals/agent-holdouts-2026-12-27.csv)每行三份作业，包含所有启动。每次修订保留原工作目录，换新会话，作业数不变。

## Token 与缓存

总 token 为输入加输出。缓存读取已经包含在输入中，推理已经包含在输出中。缓存命中率为全组缓存读取量除以全组输入量。未命中输入为输入减去缓存读取量。单看命中率无法判断总消耗或费用。

遇到服务中断、超时或计量缺失，按对应题组的规则记录。表中空缺的用量不能按零计算。不同时间运行可能受到服务负载、模型采样和缓存状态的影响。公开题也可能已出现在训练数据中。

### 怎样看输出中断

复算命令 `scorecard.mjs --limits` 按题组、构建批次和客户端分行。后六列依次是首交到最终的通过数、提交次数、截断请求占全部请求的比例、出现截断的提交中有多少当次通过、连续截断的提交中有多少当次通过、截断请求占全部输出 token 的比例。两次连续触顶必须发生在同一次提交内。下一次收到验收反馈后才通过的，不回填上次成绩。空白比例以破折号表示。

供应商返回 `length` 或 `max_tokens` 才计为触顶。文件修改或工具调用可能尚未完成，也可能在截断前已经完成，须结合实际交付判定。模型使用自带的推理配置，同样的输出上限并不代表每个客户端会用同样的篇幅来写代码。

[源码定位回放](results/agent-maintenance.md#源码定位的离线核对)和[搜索与补读回放](results/agent-search.md)用独立解析器核对读取内容。回放中的工具调用由脚本给出，没有模型决策，不并入任务通过数、缓存或 token 统计。

[工作簿读取回放](results/agent-worksheets.md)逐文件比较两版解析器的抽样值和公式，重叠窗口重复计数。同样不计入模型成绩。

[段落编辑回放](results/agent-paragraphs.md)用相同的 24 个样例分别检查 Word 和 PowerPoint，独立核对可见文字、原有样式和链接上的文字。两种格式共享内容，单列为工具回归。

## 客户端版本核对

百题表中的版本对应各自当次运行。2026-12-26 在本机核对时发现，系统 Codex CLI 已由 0.175.0 变为 0.180.0。本机安装文件的修改时间落在 C39 的五题仓库初测期间，早于 C38 文件处理实测。初测未逐次记录可执行文件摘要，不能从时间戳认定每一道题使用了哪个版本。两组仍报告原有的 Codex CLI 成绩，不将它们标为统一的 0.175.0。

从 24 次请求的九客户端仓库组、Django 和 pytest 专项、Python 项目、公式与 C50 文件处理复测起，使用评测目录内单独安装的 Codex CLI 0.175.0。每批开始和续跑前核对[八款对照客户端的入口文件与版本](../docs/evals/agent-clients-2026-12-26.json)。OpenCode 和 Codex 各核对启动脚本与本机二进制，其余核对对应入口文件。ZCode 和 OpenCode 的版本号在生成记录时用 `--version` 检查。其余从相应 npm 包读取。摘要只能核对这批文件的内容，不覆盖操作系统、所有传递依赖或远端模型状态。WorldBase 的 CLI 摘要另存于各组清单。另四款客户端见[扩展对照说明](datasets/agent-additional.md)。

在 macOS arm64 上按[运行配置](archive/agent-matrix.md#从头复现)备好八个对照客户端，以下命令把 Codex 装在项目临时目录。嵌套安装便于只向评测进程开放该客户端的运行目录。修改 PATH 只影响当前终端。核对命令不会读取供应商凭据或发起模型请求。

```sh
npm install --prefix .tmp/agent-matrix/locked-codex --install-strategy=nested --ignore-scripts --no-fund --no-audit --save-exact @openai/codex@0.175.0
export PATH="$PWD/.tmp/agent-matrix/locked-codex/node_modules/.bin:$PATH"
node scripts/agent-matrix/client-versions.mjs
```

[Go 的 1214 版复测](results/agent-go-1214.md)同时检查 [Go 模型列表](https://opencode.ai/inference/go/v1/models)中的模型 ID、规范名、发布日期、显示名和接口。响应中的逻辑名不能代替服务端权重摘要。旧批次只保留逻辑名，与新表独立。

火山方舟 Agent Plan 组使用 [Codex CLI 0.180.0 及七个客户端的独立清单](../docs/evals/agent-clients-ark-2026-12-27.json)。在包含此版本的环境中运行 `node scripts/agent-matrix/client-versions.mjs --ark`。单独[复算火山同模型组](results/agent-ark.md)时无需本地模型配置。

## 不调用模型的复算

在仓库根目录使用 Node.js 22 或更高版本运行。下列命令只读取本地资料，不需要供应商密钥。

```sh
node scripts/agent-matrix/reliability.mjs --clients 100 c47
node scripts/agent-matrix/hard-report.mjs c47
node scripts/agent-matrix/depth-report.mjs c47
node scripts/agent-matrix/maintenance.mjs
node scripts/agent-matrix/unseen-report.mjs
node scripts/agent-matrix/retest.mjs c45
node scripts/agent-matrix/scorecard.mjs opencode
node scripts/agent-matrix/scorecard.mjs --shared pi
node scripts/agent-matrix/scorecard.mjs --pending
node scripts/agent-matrix/scorecard.mjs --repair-coverage
node scripts/agent-matrix/go-1214-report.mjs --tasks
node scripts/agent-matrix/holdouts.mjs
node scripts/agent-matrix/generalization.mjs --tables

node scripts/agent-matrix/ark-report.mjs --tasks
node scripts/agent-matrix/ark-extra-report.mjs --tasks

node scripts/agent-matrix/scorecard.mjs --limits
```

以下命令核对独立的脚本回放。它们不计入在线模型成绩。

```sh
node scripts/agent-matrix/styled-paragraphs-report.mjs
node scripts/agent-matrix/office-paragraphs-report.mjs
node scripts/agent-matrix/office-windows-report.mjs
node scripts/agent-matrix/office-versions-report.mjs
node scripts/agent-matrix/worksheet-report.mjs
node scripts/agent-matrix/worksheet-variants-report.mjs
node scripts/agent-matrix/worksheet-layout-report.mjs
node scripts/agent-matrix/worksheet-versions-report.mjs
node scripts/agent-matrix/worksheet-text-report.mjs
node scripts/agent-matrix/bike-months-report.mjs
node scripts/agent-matrix/formula-fill-report.mjs
node scripts/agent-matrix/function-context-report.mjs
node scripts/agent-matrix/method-owners-report.mjs
node scripts/agent-matrix/scoped-edit-report.mjs
node scripts/agent-matrix/patch-report.mjs
node scripts/agent-matrix/pytest-check-report.mjs
node scripts/agent-matrix/unittest-check-report.mjs
node scripts/agent-matrix/runtime-race.mjs
node scripts/agent-matrix/go-check-report.mjs
node scripts/agent-matrix/rust-check-report.mjs
node scripts/agent-matrix/gradle-check-report.mjs
node scripts/agent-matrix/compiled-coverage-report.mjs
node scripts/agent-matrix/compiled-finish-report.mjs
node scripts/agent-matrix/unicode-report.mjs
```

[C59 的百题复测计划](../docs/evals/agent-reliability-2026-12-26/pre-standard-c59.json)提前固定模型、WorldBase 和 Pi 版本、判题程序、数据摘要及 252 次启动的顺序。两端各执行 100 题，原 26 题各多一轮。`node scripts/agent-matrix/standard-plan.mjs` 可离线校验。只有全部六批记录通过检查后，输出才会由 `pending` 改为 `complete`。

用以下命令核对百题表格和逐题记录。`cmp` 成功时不输出内容。

```sh
node scripts/agent-matrix/reliability.mjs --csv c47 100 | cmp - docs/evals/agent-reliability-2026-12-26/comparison-c47.csv
node scripts/agent-matrix/scorecard.mjs --csv | cmp - docs/evals/agent-comparison-2026-12-26.csv
node scripts/agent-matrix/capabilities.mjs --csv | cmp - docs/evals/agent-capabilities-2026-12-26.csv
node scripts/agent-matrix/capabilities.mjs --markdown | cmp - benchmarks/results/agent-capabilities.md
node --test scripts/agent-matrix/published.test.mjs scripts/agent-matrix/reliability.test.mjs scripts/agent-matrix/scorecard.test.mjs
```

[逐题对照](results/agent-comparison.md)只收入已发布并通过校验的整组记录。首交和最终分别按题号、客户端和轮次配对。共享对照的多版实验分开展示。仅看共同通过题时，双方都计入提交到成功为止的所有修订。未完整计量的总量留空。已登记但尚未完整发布的对照可用 `--pending` 查询。脚本发现记录声明与数据文件不匹配时会停止。

## 从头运行

[还原构建](results/agent-reliability.md#还原实测源码)后按各组说明准备指定版本的公开样本、环境和客户端。带 `--live` 的命令会消耗模型额度。原始运行时的缓存状态和模型采样可能无法重现。

大批量实测前可单独执行 `node scripts/agent-matrix/go-usage.mjs --opencode-auth`，或用 `--env` 读取 `WORLDBASE_E2E_API_KEY`。命令只访问 [OpenCode Go 官方用量接口](https://opencode.ai/docs/console/go/)，返回五小时、每周和每月窗口的状态、百分比和 UTC 重置时间，不发模型请求，不修改付费设置。退出码 0 表示未报告限流，2 表示至少一个窗口已满，1 表示无法确认。该检查不保证整个批次都有可用额度。

原始数据随文件摘要保存在 [docs/evals](../docs/evals/)，运行器和验收脚本在 [scripts/agent-matrix](../scripts/agent-matrix/)。这些路径参与既有实验的复算。新增报告请链接到对应的原始记录，列出模型、构建、样本、失败和预算，保留独立的复测记录。

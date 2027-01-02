# WorldBase 评测

[项目首页](../README.md) · [产品与开发文档](../docs/README.md) · [评分与复算](METHODOLOGY.md) · [题组说明](datasets/README.md) · [历史实验](archive/README.md)

这些评测比较各客户端在相同模型下交付的文件和程序。最新测试使用 OpenCode Go，保留各自的提示、工具和工作流程。[火山方舟 Agent Plan 1214](results/agent-ark.md)与早期未核验快照的记录独立列出。题组的任务、预算和重试规则不同，阅读成绩时需核对分母。

[C96 三轮泛化成绩](results/agent-generalization.md)对比 WorldBase、Pi 和 OpenCode 使用 DeepSeek V4.1 Flash 1214 的首次通过率、三轮稳定性与缓存。包括[主组 24 题](datasets/agent-blind.md)、[跨语言扩展 9 题](datasets/agent-poly.md)，另列[6 份三表公式任务](datasets/agent-reports.md)。[逐题同轮对照 CSV](../docs/evals/agent-holdouts-2026-12-27.csv)覆盖全部 351 次作业。

[Go 1214 版复测](results/agent-go-1214.md)在实跑前校验官方目录中的规范模型名，逐次保留响应型号和用量，提供[逐次提交表](../docs/evals/agent-go-1214-2026-12-27.csv)。

火山组可分别查看[仓库修复、复杂交付与多轮纠错](results/agent-ark.md)和[公式对照与直接编辑 XLSX](results/agent-ark-extra.md)。以下原表仍使用 OpenCode Go。

[本地记忆实测](results/local-memory.md)记录检索和跨端回答的阶段结果，单列尚未完成的实际工程复测。[复测步骤](../scripts/memory-eval/README.md)说明如何固定数据、模型、留出集与项目历史。

## 从这次结果继续优化

- **对照成绩**　用 [C96 三轮记录](results/agent-generalization.md#如何核对)对照首次通过率、三轮稳定性、修订、缓存和用量。优先核对[未通过的交付](results/agent-generalization.md#失分与逐题记录)，同时检查在其他仓库和任务上的误报。
- **重建版本**　[还原 C96](results/agent-reliability.md#还原实测源码)后，另建副本[还原 C97](results/agent-search.md#复算与重放)。C97 只有工具回放数据，线上同模型成绩仍对应 C96。
- **下一批评测**　保留已有计划、逐轮记录和校验值。使用新目录保存新构建、新题和首次启动记录。先固定客户端、预算与验收，再按[主组](datasets/agent-blind.md)、[跨语言](datasets/agent-poly.md)或[报表](datasets/agent-reports.md)的步骤运行。已看过结果的样本可做回归，新题成绩单列。

在仓库根目录运行以下命令即可离线核对本轮记录。前两条使用 Node.js 22，最后一条用 Python 3.9 及以上版本生成[可独立复算的压缩包](results/agent-generalization.md#离线核对包)，请指定未占用的输出文件名。

```sh
node scripts/agent-matrix/holdouts.mjs
node scripts/agent-matrix/patch-report.mjs
python3 -I scripts/agent-matrix/verify_holdouts.py --zip worldbase-1214-audit.zip
```

## 按工作类型查结果

| 任务 | WorldBase 首交 | 允许修订后的结果 | 九款客户端逐题对比 |
|---|---:|---:|---|
| [编程和办公各 50 题](results/agent-reliability.md) | C47 · 98/100 | 只计首次 | [900 条记录](../docs/evals/agent-reliability-2026-12-26/comparison-c47.csv) |
| [复杂编程与多文件交付](results/agent-challenge.md) | C47 · 17/20 | 18/20 | [180 条任务记录及修订](../docs/evals/agent-challenge-2026-12-26/comparison-c47.csv) |
| [多步任务和反馈纠错](results/agent-depth.md) | C47 · 7/8 | 8/8 | [逐次提交](../docs/evals/agent-depth-2026-12-26/comparison-c47.csv) |
| [修复 Flask、pytest 和 Django](results/agent-maintenance.md) | C39 · 4/5 | 4/5 | [首次对照](../docs/evals/agent-maintenance-2026-12-26/comparison.csv) |
| [JavaScript 和工作簿](results/agent-unseen.md) | C35 · 10/12 | 只计首次 | [108 条记录](../docs/evals/agent-unseen-2026-12-26/comparison.csv) |

这些编号标识实测时固定的本地构建。C47 百题复测比 Pi 多通过 4 道，缓存命中率高 6.86 个百分点，消耗的 token 多 2.56%。这些题曾用于开发。复杂交付组 WorldBase 修订后 18/20，Pi 和原始 OpenCode 对照均为 20/20。多步任务中 WorldBase 和 Pi 都从 7/8 提升到 8/8。

[编程与办公分项](results/agent-capabilities.md)按领域列出通过率、token 和缓存，覆盖十组已有对照。若把 12 道相关表格题合为 4 个模板并要求同一模板的三份输入全部通过，WorldBase 为 90/92，Pi 为 86/92。[下载分项 CSV](../docs/evals/agent-capabilities-2026-12-26.csv)。

[逐题对照](results/agent-comparison.md)列出哪些题只有一方通过，也可查看双方完成相同任务时的 token 和缓存用量。[下载逐题差异 CSV](../docs/evals/agent-comparison-2026-12-26.csv)。

[C97 补丁定位和回执复算](results/agent-search.md#补丁被拒绝后定位变动行)使用脚本控制真实 CLI，检查 308 份 Python 源文件及 251 份 C 源码、头文件和手册。只计工具行为，线上三轮对照仍为 C96。

## 复测和专项

- **三轮重复验证**　[五题三轮](results/agent-maintenance.md#c47-和-c49-的三轮仓库修复)中，C49 首交和最终均为 12/15，C47 均为 10/15。Pi 从 8/15 提升到 9/15，OpenCode 从 9/15 提升到 11/15。超限、超时和缺失用量均计入失分。

- **真实仓库**　[C46 与 Pi 的后续复测](results/agent-maintenance.md#c46-按原来的-10-次请求重测)中，WorldBase 首交 3/5，修订后 5/5。样本只有五道题，尚不能据此判断长期稳定性。
- **跨语言与办公**　[13 款客户端的首次记录](datasets/agent-additional.md)保留了 156 次交付和两次中断。[C47、Pi 和 OpenCode 的独立复测](results/agent-unseen.md)分别为 12/12、10/12 和 11/12。

- **工作簿**　[C45 整组复测](results/agent-unseen.md#c45-与-pi-的整组复测)中，WorldBase 办公部分的 18 份输出全部通过。另有[原生 Word、Excel 和 PowerPoint 专项](archive/agent-history.md#独立的-office-文件验收)，两者验收对象不同。
- **同名方法**　在[308 个 CPython 文件](results/agent-search.md#同名方法的定位)中，首次搜索能辨认所属类的方法从 315 个增加到 1,029 个。 行号移动后，[两种编辑方法](results/agent-search.md#按限定名修改移动后的方法)均改对 308 份。

- **工作簿续读**　在 [8 份长表](results/agent-worksheets.md#工作簿变化后的续读)中，原样传入续读参数后检出的文件改动从 0/16 提高到 16/16，重读均得到新值。

- **单格读取**　在[生成的 8 个长单元格](results/agent-worksheets.md#单个长单元格)中，值和公式完整读取从 0/8 提高到 8/8，2 个普通对照保持一致。
- **批量写入**　[UCI 共享单车月报](results/agent-worksheets.md#按月写入数据和公式)两版均完成 24/24，1,462 个公式结果一致。操作参数从 454,638 缩至 49,116 字节。

- **工作簿读取**　[600 份输入的逐格核对](results/agent-worksheets.md#三份输入的逐格核对)中，整份一致从 C66 的 579 份增加到 C67 的 588 份。按同题三份都一致计为 196/200。C68 在 [355 个选区](results/agent-worksheets.md#合并单元格和隐藏行列)中准确返回合并范围和隐藏行列。另保留 C61 和 C62 的抽样结果及 3 份回退。未使用模型。

- **段落编辑**　修改 [Word 和 PowerPoint](results/agent-paragraphs.md) 的同一段落时，文字仍对应原样式的段数从 C74 的 5/24 提升到 C75 的 24/24，可点击文字正确的链接从 3/12 提升到 12/12。两种格式使用相同样例，结果一致。[公开文档去重核对](results/agent-paragraphs.md#公开文件核对)中，草稿从 C75 的 45/51 增至 C76 的 51/51。[长文档续读](results/agent-paragraphs.md#长文档定位和续读)从 0/8 增至 8/8。另检查了[局部替换和失败重试](results/agent-paragraphs.md#只改一处原文)。未使用模型。[文件变化核对](results/agent-paragraphs.md#文件改动后的续读)中，C81 识别了 16/16 次跨页修改。

- **大型 Node 测试**　在[Unicode 的 4 组公开数据](datasets/agent-projects.md#大型-node-测试与交付)中，Node 直接运行通过 23,396 行。WorldBase 在 23 批通过的测试中允许交付的次数从 0 提升到 23。16 个异常对照均被拦下。

- **长日志**　在[8 次 Go 和 Rust 验证](datasets/agent-compiled.md#长日志与交付判定)中，唯一运行的测试通过后能完成交付的次数从 4/6 提升到 6/6，两个空跑对照仍被拦下。

- **项目验证**　[14 个项目的 pytest 回放](datasets/agent-python.md#验证是否真正运行)中，C69 将无普通测试通过却判成功的次数从 42/42 降至 0/42。按项目内文件与行号去重，定位了 240/240 处失败。[31 个项目的 unittest 核对](datasets/agent-python.md#标准库测试与长日志)中，项目内失败定位从 398/481 提升到 481/481。在 [35 个 Go 项目](datasets/agent-compiled.md)中，22 个发生崩溃的骨架定位从 0/22 提升到 22/22。在 [23 个 Rust 项目](datasets/agent-compiled.md#rust-崩溃行列与忽略用例)中，原样和临时启用被忽略用例后的定位分别为 20/20 与 23/23。在[并发启动压力测试](datasets/agent-projects.md#并发启动与退出码)中，900 条应失败的命令错误返回成功的次数从 108 降至 0。未使用模型。

- **Java 测试**　[47 个 Gradle 项目的 282 次验证](datasets/agent-compiled.md#java-与-gradle-任务)中，错误放行从 142 次降至 3 次，再降至 0 次。保留主环境中两个失败的参考运行，并以另一款 JVM 单独复验。

- **空测试**　[35 个 Go 和 23 个 Rust 项目](datasets/agent-compiled.md#go-和-rust-空测试)每版运行 174 次。在已执行测试命令却没有用例通过的 101 次中，误报整个项目成功从 100 次降至 0 次。57 次确有测试通过的结果全部保留，另 16 次在测试前失败。

- **桌面使用**　[多轮对话](results/agent-reliability.md#c47-的多轮桌面交付)检查临时改口、交接和项目修订。C47 在桌面对话后端通过 11/11 组、17/17 个交付节点。
- **复核证据**　查看[评分标准与命令](METHODOLOGY.md)、[原始记录](../docs/evals/)、[判题程序](../scripts/agent-matrix/)或[历次开发构建](archive/README.md)。

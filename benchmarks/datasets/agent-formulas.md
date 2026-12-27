# Excel 公式能否跟着数据变化

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

每题只展示第一张表，要求交付一套可重用的公式。验收会改变输入再计算三次，检查输出是否仍然正确。与[一次性交付结果值](../results/agent-unseen.md)的题号及判分方法均不同，分数分别报告。

[C62 与 C63 的离线核对](../results/agent-worksheets.md#批量填公式的离线核对)已在 8 份实际草稿上复算 216 个单元格。脚本输入参考公式，单独报告，不作 13 款客户端的模型成绩。

## 判分方法

13 款客户端分别处理同一组 8 道题，每题单次提交，输入为从 A1 开始的矩形 `sheet.json`，输出为按坐标索引的 `formulas.json`。另开 8 个全新会话，检查 WorldBase 的 `doc_parse` 和 `doc_draft` 能否直接处理 XLSX。两种模式的首张表含相同的原始值和空白目标格，原生组额外检查原文件和版式。两组不合并。

- 可见输入列要求首份数据全对，公开三份列要求三个公开变体全对，含换数列要求再通过一份本地变体。三列都要求按时正常结束，计量可核对，且只交指定文件。统一按 OpenCode Go `deepseek-v4.1-flash` 运行。每题至多 10 次请求，每请求上限 32,768 输出 token，限时 720 秒，无累计 token 限制。无判题反馈或再次提交。
- 按题号轮换先后次序，同时最多两组。[顺序、题面与计算逻辑](../../scripts/agent-matrix/formulas.mjs)和[预登记清单](../../docs/evals/agent-formulas-2026-12-26/manifest.json)包括实际构建、数据范围、代理和判题器指纹。工具及协议差异见[首批九款](../archive/agent-matrix.md)和[新增四款](agent-additional.md)。客户端有独立目录，模型只看到可见素材和自己的操作。正式计量包含失败，缓存读取计入输入，命中率为读取总数除以输入总数。缺计量则整组不显示用量。
- 单元格按实际重算对的数量单列，每组最多 54 × 4 = 216 格。即使最后没能正常结束也保留已经通过的格数。文件范围、格式、模板或任一公式校验失败时整个任务不计格数。
- 必须是普通单格公式，引用本表给定范围的输入格，最多 2,048 个可打印 ASCII 字符。函数限题面列出的集合，参数用英文逗号分隔。禁用外部引用、工作表前缀、名称、目标格引用和需数组方式录入的公式。结果区每个坐标必须恰好出现一次。文本精确比较，数字使用相对容差 1e−9、绝对容差 1e−10。逻辑值、数字、文本和空值不可互换。
- 原生检查使用两页模板。源文件按字节保护。只看最新草稿，核对工作表顺序、名称、范围、冻结窗格、合并、行列属性、各格样式与所有非目标格的类型和值。保留页包含原有公式和数字格式。除工作簿和工作表 XML 外的原始部件逐字节比较。没有验证像素级排版或 Excel 各版本的行为。

## 输入与留出变体

从 [SpreadsheetBench 的公开样本](https://github.com/RUCKBReasoning/SpreadsheetBench)选取新的八题，裁切到相关区域，清空示例答案，姓名列清空或换为编号。问题用英文重述，明确边界。每题的前三份预期值都由 [Python 独立算法](../../scripts/agent-matrix/formula_cases.py)从输入计算，并与答案簿的缓存结果逐格比对。第 4 份由第一份确定性变换，只用独立算法判分。题号 52532 第 3 份源表的 C3 为 483，答案簿中是 383，造成两个胜场数对不上。预检时按答案簿的输入把该处改为 383，再计算 7 人的胜场。此处是公开数据的本地适配。

| 题号 | 目标 | 操作 | 第 4 份变换 |
|---|---|---|---|
| 52233 | B7:B10 | 按列标题查公司，汇总三行 | 查询换序，引入负数和小数 |
| 52532 | H2:H8 | 统计各列最高分的次数 | 两场并列，改动另一场获胜者 |
| 18385 | M3:M21 | 对照答案逐项计分 | 同时改变答案和作答 |
| 40510 | J4:J6 | 对每个匹配格累加利率 | 同行重复、大小写与首尾空格 |
| 59358 | L7:L9 | 文本工单号匹配数字，按中心取首条 | 换工单和查询，修改首条描述 |
| 36236 | F2:F6 | 拼接名称去除同名重复 | 同名改异名及反向变化 |
| 58629 | B2:B11 | 计数逗号分隔条目 | 空值、无空格的分隔项 |
| 57026 | I2:I4 | 从文本去掉末两位，返回数字 | 前导零和结果为零 |

这是一组经人工选择的小样本，改了题面和输入形态。不能推出 SpreadsheetBench 官方成绩、整套 Excel 兼容性或复杂财务模型的正确性。四份全过也无法证明任意新数据均正确。

## 核对与复跑

[验收程序](../../scripts/agent-matrix/formula_check.py)只从提交物提取通过检查的公式。它把四份纯值矩阵和相同的公式写入一份全新的工作簿，运行[隔离的计算进程](../../scripts/agent-matrix/formula_calc.py)。不把客户端文件或原始公开工作簿交给计算引擎。每次使用新的临时用户配置，禁止联网，限制 CPU 时间和输出文件大小。[LibreOffice 的命令行参数说明](https://help.libreoffice.org/latest/en-US/text/shared/guide/start_parameters.html)包含无界面运行和转换参数。

离线核对已发布的记录、用量和比较表只需 Node.js 22 或以上版本。

```sh
node scripts/agent-matrix/formulas.mjs
```

按[原测配置](../archive/agent-matrix.md#从头复现)、[新增客户端](agent-additional.md#复现)和[源码还原](../results/agent-reliability.md#还原实测源码)准备 macOS arm64 环境。实测使用系统 Python 3.9.6、openpyxl 3.1.5 和 LibreOfficeDev 26.8.0.0.alpha0，构建号 `2c87e51eeaa2b413ff4ae097b2705eea1995d8e5`。计算器会核对构建号和可执行文件指纹，其他版本需独立登记。本仓库不分发计算引擎或数据集。预检应返回 32 组格数，共 216。最后一条将实际调用供应商，使用独立输出路径。中断后可在原命令上加 `--resume` 从上一个完整批次继续，构建和协议必须一致。

```sh
mkdir -p .tmp/agent-matrix
curl -fLsS https://raw.githubusercontent.com/RUCKBReasoning/SpreadsheetBench/main/data/sample_data_200.tar.gz -o .tmp/agent-matrix/ss.tar.gz
export WORLDBASE_CALC_BIN=/path/to/LibreOfficeDev.app/Contents/MacOS/soffice
export WORLDBASE_BENCH_BIN=/path/to/worldbase
node --test scripts/agent-matrix/formulas.test.mjs
node scripts/agent-matrix/run-formulas.mjs --verify
node scripts/agent-matrix/run-formulas.mjs --live --opencode-auth --out .tmp/agent-matrix/new-formulas.jsonl
```

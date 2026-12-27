# 读取工作簿的离线核对

[评测首页](../README.md) · [运行清单](../../docs/evals/agent-worksheets-2026-12-26/manifest.json) · [C61 逐文件记录](../../docs/evals/agent-worksheets-2026-12-26/c61.jsonl) · [C62 逐文件记录](../../docs/evals/agent-worksheets-2026-12-26/c62.jsonl)

C62 首次读取就能列出全部 200 份工作簿的表名。对较大的文件，模型可以继续按表名和范围取数。脚本指定每一次 `doc_parse` 调用，检查 CLI 返回给模型的实际内容和导入的工作簿。没有请求模型或使用答案文件。这项结果只反映读取工具，不能推断模型自己选区、解题和交付的成功率。

| 版本 | 首次可读全部表名 | 首次包含各表数据 | 抽样值一致 | 公式文本一致 | 多报公式 | 所有抽样项均一致的工作簿 |
|---|---:|---:|---:|---:|---:|---:|
| C61 | 184/200 | 184/200 | 16,892/16,980 | 784/810 | 0 | 186/200 |
| C62 | 200/200 | 187/200 | 16,962/16,980 | 810/810 | 0 | 196/200 |

## 怎样取样和核对

- 从 [SpreadsheetBench 的 200 题样本](https://github.com/RUCKBReasoning/SpreadsheetBench)每题读取第一份 `1_*_input.xlsx`。按文件字节数降序、同大小按路径排序。逐文件核对输入摘要，读取前后原件必须相同。
- 284 张工作表中 283 张有数据。非空单元格按行、列排序，取首个、中间偏前和末个。每个位置从上两行、左两列开始读 4 行 5 列，在表格边界内调整。共 849 个窗口，16,980 次单元格观察，重叠部分重复计入。空白、数字、布尔和文本按类型比较，数字容差为 `1e-10 × max(1, |参考值|)`。
- 参考值由 [openpyxl 3.1.5 和独立取样脚本](../../scripts/agent-matrix/worksheet_samples.py)读取，分别载入公式与缓存值。另查原始 XML 区分已缓存的空字符串和无缓存的公式。无缓存时比较带等号的表达式。另行逐字符核对去掉开头等号的公式并统计误报。这里没有重算公式。
- 前两列只看首次返回的 JSON。C61 有 16 份首次响应无法直接读出完整目录。C62 有 13 份首次仅返回目录和导入标识。其余列核对完整导入中的抽样内容，独立于首次能否展示。C62 另按指定范围读完全部 849 个窗口，逐个核对坐标、大小、值、公式和元数据范围，抽样内容均与同一文件的完整导入一致。每个版本各跑两次，逐文件记录完全相同。

## 仍有差异的文件

按所有抽样值和公式都一致计算，13 份由未通过改为通过，3 份回退，1 份两次都有差异。C62 的 18 处差异全部计入失分。

| 工作簿编号 | 观察数 | 差异 |
|---|---:|---|
| `99-24`、`275-49` | 10、2 | 未标记保留空格的纯空白内联字符串读成空串。见 [calamine 的空白处理变更](https://github.com/tafia/calamine/blob/master/Changelog.md) |
| `47766` | 3 | 内置格式 30 的数值读成日期。参考端给出序列号。见 [Microsoft 的本地化格式说明](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-oi29500/17d11129-219b-4e2c-88db-45844d21e528) |
| `35739` | 3 | 两版均有差异。负时间的参考文本为 1899 年的日期时间，C62 显示负数。见 [Excel 对负日期和负时间的说明](https://support.microsoft.com/en-us/excel/how-to-correct-a-error) |

读取日期或时间时可另取 `date_serials` 中的原始数值。上表仍严格比较返回值，未用序列值抵消失分。开发中曾发现工作簿 `32789` 的共享公式范围从 I5 开始，实际表达式写在 I8。最终版本按表达式所在的单元格平移。样本已用于调试，不能视为独立留出集。

## 三份输入的逐格核对

C67 把逐格一致的文件从 C66 的 **579/600** 提升到 **588/600**。200 道题各有 3 份输入，要求三份都一致时从 193 题增加到 196 题。检查范围只涉及读取。脚本给定每次调用，没有让模型答题或重算公式，也没有读取答案文件。

| 构建 | 参考位置的值一致 | 公式逐字符一致 | 额外位置 | 抽样一致的文件 | 逐格一致的文件 | 按内容去重 | 三份全部一致 |
|---|---:|---:|---:|---:|---:|---:|---:|
| C66 | 1,178,997/1,182,204 | 73,917/73,917 | 10 | 588/600 | 579/600 | 578/599 | 193/200 |
| C67 | 1,181,961/1,182,204 | 73,917/73,917 | 10 | 594/600 | 588/600 | 587/599 | 196/200 |

**取样与计分。** 同一份 [SpreadsheetBench 归档](https://github.com/RUCKBReasoning/SpreadsheetBench) 共 600 份输入、852 张工作表。`472-15` 的第 1 和第 3 份内容相同，按文件摘要去重后为 599 份。每份先运行一次实际 CLI 导入，核对所有工作表名称和原文件摘要，再读取 2,547 个窗口中的对应部分。窗口共 50,940 次单元格观察，全部与本版本完整导入一致。C66 在首组 200 份输入上的窗口结果与已发布 C62 逐条一致。完整核对还能发现窗口之外的差异。

使用 openpyxl 3.1.5 两次独立载入，按工作表和绝对坐标核对所有非空值及公式，保留上述空缓存规则和数值容差。公式有缓存时核对缓存值，无缓存时核对等号加表达式。再独立核对公式文本，检查额外单元格和多报公式。漏读、额外坐标、类型或数值不符、公式文本不同均使整份文件失分。空白区域没有按整个网格扩充分母。三组结果中，C66 每组 193/200，C67 每组 196/200。新覆盖的输入与首份输入属于相同模板，不是独立的新题集。

**哪些变化有效。** `524-2`、`99-24`、`275-49` 的 9 份输入由不一致变为一致，没有文件回退。C67 恢复了 2,964 处只含空白的内联文本。部分软件写入了空格但没有标记 `xml:space="preserve"`。[XML 空白处理规则](https://www.w3.org/TR/xml/#sec-white-space)允许应用选择默认处理方式。这里按精确匹配的需要保留字面值。仅在主解析器返回没有公式的空串时才做补充核对，限制在每份工作表 XML 16 MiB、65,536 个候选值和 2 MiB 文本内。无法确认、超过范围或富文本时保留主解析结果。

**剩余差异。** 243 处值不同，来自 `47766` 的 96 个本地化日期和 `35739` 的 147 个负时间。另有 10 个额外位置。`41978` 三份输入的合并区域 `A144:K144` 内均保存了 `B144` 的文本引用，`13894` 的三份输入共存了 7 个显式空串。参考端未返回这些值。评分保留这 12 份文件的失分，未删除底层记录。

[构建和输入摘要](../../docs/evals/agent-workbooks-2026-12-26/manifest.json) · [C66](../../docs/evals/agent-workbooks-2026-12-26/c66.jsonl) · [C67](../../docs/evals/agent-workbooks-2026-12-26/c67.jsonl) · [参考读取](../../scripts/agent-matrix/worksheet_variants.py) · [逐格核对](../../scripts/agent-matrix/worksheet-variants.mjs) · [记录校验](../../scripts/agent-matrix/worksheet-variants.test.mjs)

从项目根目录运行 `node scripts/agent-matrix/worksheet-variants-report.mjs` 离线复算。按下方步骤准备归档、openpyxl 与相应 CLI 后，设置 `WORLDBASE_BENCH_BIN` 并运行 `node scripts/agent-matrix/worksheet-variants.mjs` 可重跑全部 600 份。加 `--variant 2` 可单独检查第 2 份输入。

## 合并单元格和隐藏行列

C68 能识别被合并区域盖住的单元格。举例说，读取 C3:E6 时，若 B2:D4 已合并，布局会返回整个 B2:D4。要取合并值，需另读 B2。选择区域内的隐藏行仍会返回原值，调用方可以按任务决定是否计入。C67 可以返回选区数据，当时没有提供布局和工作表可见状态。

| 版本 | 目录标出可见状态且一致 | 选区有完整布局 | 布局与状态全部一致 |
| --- | ---: | ---: | ---: |
| C67 | 未提供 | 未提供 | 无法核对 |
| C68 | 284/284 | 355/355 | 355/355 |

沿用最初 200 个公开输入，含 284 张表，其中 16 张处于隐藏状态。每张表从 A1、首个合并区域的右下角、首个隐藏行列开始取最多 4 行 5 列，相同起点去重。首轮查了 354 个选区。发现一张表启用默认隐藏行后，在其最后定义行之后加取一个选区，再对两版从头各跑一遍。[微软对 `zeroHeight` 的说明](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.spreadsheet.sheetformatproperties?view=openxml-3.0.1)解释了为何 XML 未逐行记录的空行也可能隐藏。

355 个选区中有 94 个与合并区域相交，其中 54 个至少有一个合并区域左上角在页外。有隐藏行、隐藏列的选区分别为 14、24 个，各类可重合。[参考脚本](../../scripts/agent-matrix/worksheet_layout.py)用 openpyxl 3.1.5 读取状态、范围和隐藏标志。[命令行回放](../../scripts/agent-matrix/worksheet-layout.mjs)校验选区、原文件摘要和形状，再按页核对可见状态、合并地址、隐藏区间和数量。缺字段或仅有部分结果均不算匹配。它不模拟筛选、字体、零列宽等屏幕显示效果，也不评价模型能否自行找到这些区域。

[记录清单](../../docs/evals/agent-layout-2026-12-26/manifest.json)锁定输入包、运行程序、脚本与两版记录。[集成测试](../../scripts/agent-matrix/worksheet-layout.test.mjs)另测了深度隐藏表、选区外值隔离和 5,000 行分页。用下方同一套环境和构建方式复算，C67 按原有接口读取，C68 加 `include_layout`。

```sh
node scripts/agent-matrix/worksheet-layout-report.mjs
set -e
out=$(mktemp -d .tmp/agent-matrix/check-layout.XXXXXX)
WORLDBASE_BENCH_BIN="$WB_C67" node scripts/agent-matrix/worksheet-layout.mjs --baseline > "$out/c67.jsonl"
WORLDBASE_BENCH_BIN="$WB_C68" node scripts/agent-matrix/worksheet-layout.mjs > "$out/c68.jsonl"
for version in c67 c68; do
  cmp "$out/$version.jsonl" "docs/evals/agent-layout-2026-12-26/$version.jsonl"
done
```

## 工作簿变化后的续读

长表读到一半，源文件可能被替换。C84 的 `doc_parse` 会在需要续读时把 `workbook_version` 放进 `next`。下一次在相同路径原样传入这些参数。旧版本的 `next_range` 和 `next_sheet_start` 仍可单独使用，但省略版本就不会检查前后两次读取是否来自同一版本。版本按文件字节计算。即使只重新打包，文件内容字节变化也可能需要重读。

| 版本 | 原文件页数 | 逐格值一致 | 公式一致 | 有版本的续读参数 | 检出文件变化 | 重读找到新值 |
|---|---:|---:|---:|---:|---:|---:|
| C83 | 20 | 40,768/40,800 | 193/193 | 0/8 | 0/16 | 16/16 |
| C84 | 20 | 40,768/40,800 | 193/193 | 8/8 | 16/16 | 16/16 |

**取样。** 将上文 200 个第一份输入按字节数降序、归档路径升序排列。取前 20 份中首张工作表至少有 1,000 行和 6 列的全部 8 份。读取 `A1:F850`，按顺序交替启用和关闭布局。每页在新 CLI 中读取同一文件的副本，覆盖路径相同、内容相同、进程不同的情形。核对所有绝对坐标、页间衔接、公式和单元格值，不将空白格分母与上文非空值的分母混用。

**两种变化。** 在原件第一页之后，分别把 A1（已读）或 F850（未读）改成新的文本，每次只修改一个单元格。独立用 openpyxl 3.1.5 读回，确认选区只发生目标变化。用第一页给出的参数尝试续读，旧版只有 `next_range` 时继续沿用相同表名和布局选项。只有明确报告版本变化、提示从头开始且没有返回旧页数据时，才计为检出。随后每次从原始范围重新读完整份修改版并核对新值。8 份文件的 16 次改动是配对检查，不能视作 16 份独立样本。

**差异仍保留。** 工作簿 `47766` 的 32 处本地化日期读成日期文本，参考端返回数字。另查 `date_serials`，原始数值 32/32 一致。逐格得分仍按显示值计入 32 处差异。193 个公式核对文本，不重算。全程由脚本提供模型响应，未计入办公任务通过率。

[输入和代码摘要](../../docs/evals/agent-bookrev-2026-12-26/manifest.json) · [C83](../../docs/evals/agent-bookrev-2026-12-26/c83.jsonl) · [C84](../../docs/evals/agent-bookrev-2026-12-26/c84.jsonl) · [输入变体与参考值](../../scripts/agent-matrix/worksheet_versions.py) · [CLI 核对](../../scripts/agent-matrix/worksheet-versions.mjs)

第一行仅需 Node.js 和仓库记录。重跑使用本页相同归档、macOS arm64、Python 3、openpyxl 3.1.5、lxml、Node.js 22.18.0 和[还原的 CLI](agent-reliability.md#还原实测源码)。

```sh
node scripts/agent-matrix/worksheet-versions-report.mjs
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C83" node scripts/agent-matrix/worksheet-versions.mjs > "$out/c83.jsonl"
WORLDBASE_BENCH_BIN="$WB_C84" node scripts/agent-matrix/worksheet-versions.mjs > "$out/c84.jsonl"
cmp "$out/c83.jsonl" docs/evals/agent-bookrev-2026-12-26/c83.jsonl
cmp "$out/c84.jsonl" docs/evals/agent-bookrev-2026-12-26/c84.jsonl
WORLDBASE_BENCH_BIN="$WB_C84" node --test scripts/agent-matrix/worksheet-versions.test.mjs
```

## 单个长单元格

一个单元格也可能超过工具的单次响应长度。[Excel 的规格](https://support.microsoft.com/en-us/excel/excel-specifications-and-limits)允许每格最多 32,767 个字符。以单格地址读取时，C84 对本组 8 个长单元格均返回超限，C85 逐页读取后均与输入完全一致。两版普通单元格都保留原有行列结构。

| 构建 | 普通单元格 | 长单元格完整读取 | 有效页数 | 值的字符数 | 公式的字符数 | 阻止跨版本拼接 |
|---|---:|---:|---:|---:|---:|---:|
| C84 | 2/2 | 0/8 | 2 | 18 | 10 | 无续页 |
| C85 | 2/2 | 8/8 | 25 | 217,797 | 7,044 | 8/8 |

这组由脚本生成 10 个工作簿，逐个交给真实 CLI。覆盖 32,767 个 ASCII 字符、中文、引号和反斜杠、补充平面字符和组合符、分段文本、共享字符串、有缓存值的公式，以及值和公式都较长的情况。先以 openpyxl 分别按缓存值和公式两种模式读取，确认与生成时的原文相符。检查时按 Unicode 码点分别拼接值和公式，公式字符数不计开头的等号。比较全部字符、隐藏行、工作表名、地址和原文件字节，并检查相邻单元格的标记未出现在响应中。每个长样本另用替换过的文件尝试一次续读，计数单列。

这项回放使用固定工具调用和本地模拟响应，不调用模型。它验证的是单格读取与版本检查，未验证公式计算、模型自主选区或写入。逐格测量，没有把多页当成多个任务。

[记录与构建摘要](../../docs/evals/agent-celltext-2026-12-26/manifest.json) · [C84](../../docs/evals/agent-celltext-2026-12-26/c84.jsonl) · [C85](../../docs/evals/agent-celltext-2026-12-26/c85.jsonl) · [生成输入](../../scripts/agent-matrix/worksheet_text.py) · [逐页核对](../../scripts/agent-matrix/worksheet-text.mjs)

首行仅需 Node.js 和仓库内记录。重跑使用 macOS arm64、Python 3、openpyxl 3.1.5、lxml、Node.js 22.18.0 和[对应的 CLI](agent-reliability.md#还原实测源码)。

```sh
node scripts/agent-matrix/worksheet-text-report.mjs
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C84" node scripts/agent-matrix/worksheet-text.mjs > "$out/c84.jsonl"
WORLDBASE_BENCH_BIN="$WB_C85" node scripts/agent-matrix/worksheet-text.mjs > "$out/c85.jsonl"
cmp "$out/c84.jsonl" docs/evals/agent-celltext-2026-12-26/c84.jsonl
cmp "$out/c85.jsonl" docs/evals/agent-celltext-2026-12-26/c85.jsonl
WORLDBASE_BENCH_BIN="$WB_C85" node --test scripts/agent-matrix/worksheet-text.test.mjs
```

## 按月写入数据和公式

[清单](../../docs/evals/agent-bikes-2026-12-26/manifest.json) · [C87 逐格](../../docs/evals/agent-bikes-2026-12-26/c87.jsonl) · [C88 矩形](../../docs/evals/agent-bikes-2026-12-26/c88.jsonl)

将 H. Fanaee-T（2013）的 [Bike Sharing](https://doi.org/10.24432/C5W894) 日数据按月分成 24 份，覆盖 2011 年 1 月至 2012 年 12 月，包括闰日。原始数据来自 [UCI](https://archive.ics.uci.edu/dataset/275/bike+sharing+dataset)，采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。这里生成了有样式的模板，给编号补零，转换工作日标记，加上以等号开头的文本、需清空的旧字段和公式，未改动下载包。

| 构建 | 月报 | 数据格 | 新增公式 | 独立重算 | ops 条目 | ops JSON 字节 |
|---|---:|---:|---:|---:|---:|---:|
| C87 | 24/24 | 5,848 | 731 | 1,462 | 5,872 | 454,638 |
| C88 | 24/24 | 5,848 | 731 | 1,462 | 48 | 49,116 |

每月都只调用一次 `doc_draft`。两版把同一组数据写入 B 至 I 列，向 J 列填充按日求和公式。C87 用单格操作，C88 只需一块数据和一条填充规则。C88 重跑单格路径也逐月得到与 C87 一致的记录。表中统计紧凑序列化后的 `ops` 数组，字节数减少 89.2%。整个过程用固定请求回放，不衡量模型选择工具的能力、模型 token 或缓存。

逐格核对数值、字符串、布尔值、空值和公式，检查原文件字节、非目标值、样式、合并范围、冻结行列、筛选范围和隐藏状态。只将核对过的两列数字、求和公式和原 K 列差值公式放入新工作簿，在隔离的 LibreOffice 中计算。731 天的总量及注册用户数均与源表逐日相符，总租用次数为 3,292,679。未把模型写入的文件交给计算引擎。

在 macOS 配好 [LibreOffice 与 Python 环境](#离线复算与重跑)，按[构建说明](agent-reliability.md#还原实测源码)分别准备 C87 和 C88。仅复核已公开记录时只需第一条命令。完整重跑时把两个环境变量设为对应可执行文件的绝对路径，下载的 ZIP 由脚本先校验 SHA-256。

```sh
node scripts/agent-matrix/bike-months-report.mjs
curl -fL 'https://archive.ics.uci.edu/static/public/275/bike+sharing+dataset.zip' -o .tmp/agent-matrix/uci-bikes.zip
WORLDBASE_BENCH_BIN="$C87" node scripts/agent-matrix/bike-months.mjs > /tmp/bikes-c87.jsonl
WORLDBASE_BENCH_BIN="$C88" node scripts/agent-matrix/bike-months.mjs --bulk > /tmp/bikes-c88.jsonl
cmp /tmp/bikes-c87.jsonl docs/evals/agent-bikes-2026-12-26/c87.jsonl
cmp /tmp/bikes-c88.jsonl docs/evals/agent-bikes-2026-12-26/c88.jsonl
```

## 回读已保存的草稿

[CLI 回放脚本](../../scripts/agent-matrix/draft-preview.mjs) · [逐项记录](../../docs/evals/agent-preview-2026-12-27/results.json) · [真实模型结果](agent-ark-extra.md)

编写 Excel 后回读草稿是核查交付物的一种办法。在 C91 完整读取 `draftPath` 时，`doc_parse` 会把这个临时副本作为新的源文件导入。原件和草稿字节都没变，文档列表却多出一条指向临时文件的记录。C92 通过规范路径识别草稿，仅返回预览。已另存为的正式文件仍可正常导入。

| 构建 | 按区域回读通过 | 完整回读通过 | 完整回读后重复导入 | 完整回读通过后的重算 |
|---|---:|---:|---:|---:|
| C91 | 8/8 | 0/8 | 8/8 | 未进入重算 |
| C92 | 8/8 | 8/8 | 0/8 | 216/216 |

使用同样的 8 份公开模板，脚本提供已知公式。每份都在新目录执行两次独立流程，先打开、填公式，再按区域或完整读取刚生成的草稿。两种回读都逐字节核对源文件和草稿，要求原始文档仍关联同一份待确认草稿。通过文件范围检查后以四组输入重新计算公式。这个实验只定位多余导入。线上记录未保留具体工具参数，不能据此判定每次线上失分的原因。

```sh
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C91" node scripts/agent-matrix/draft-preview.mjs
WORLDBASE_BENCH_BIN="$WORLDBASE_BIN_C92" node scripts/agent-matrix/draft-preview.mjs
```

## 草稿定位与纠错

在 [Go 1214 的原生 Excel 组](agent-go-1214.md)中，C92 有一题耗尽请求仍未交付草稿。针对该问题，固定以 40510、52233、40510 的顺序单独复跑。三次均交付正确，各用 5、7、5 次请求。中间一次先按 ID 定位，随后换用源文件路径生成草稿。初次失分在这两次复跑中没有复现，无法从中确定其原因。诊断文件只留工具类别、接收结果分类和用量。分类由规则估计，成绩仍由文件验收决定。三个样本均不替换主表。

C94 对使用草稿工具的请求说明如何选择源文件、提交全部修改和预览。收到指定的错误时，下一次请求会提示检查文档标识或对应操作字段。遇到版本冲突，提示保留现有草稿并等待用户复核。权限拒绝仍优先处理。提示使用固定文字，不把文件内容或错误原文带入提示。

| 离线 CLI 回放 | C93 | C94 |
|---|---:|---:|
| 三种无效目标收到定位提示 | 0/3 | 3/3 |
| 无效区域和混用字段收到操作提示 | 0/2 | 2/2 |
| 正常编辑和预览的误报 | 0/2 | 0/2 |
| 脚本交付后原件不变、草稿通过四组重算 | 7/7 | 7/7 |

回放使用 52233 模板和真实文档工具。纠正操作由脚本提供，这里只能验证报错后的提示、提示在正确提交后消失，以及草稿本身的完整性。模型能否自行改正要看独立线上成绩。

[回放脚本](../../scripts/agent-matrix/draft-recovery.mjs) · [离线观测和摘要](../../docs/evals/agent-draft-recovery-2026-12-27/results.json) · [Go 诊断](../../docs/evals/agent-draft-recovery-2026-12-27/c92-diagnostic.jsonl) · [诊断脚本](../../scripts/agent-matrix/go-draft-diagnostics.mjs)

```sh
for version in "$WORLDBASE_BIN_C93" "$WORLDBASE_BIN_C94"; do
  WORLDBASE_BENCH_BIN="$version" node scripts/agent-matrix/draft-recovery.mjs
done
```

## 批量填公式的离线核对

在[公式专项](../datasets/agent-formulas.md)的 8 个模板上，由脚本提供已知公式。C62 逐格写，C63 每份只给出目标区域和左上角表达式。两版都在一次 `doc_draft` 调用中提交操作列表。验收端从实际草稿取回公式，逐格比对，另验原文件、其他页、目标区以外的单元格、样式和版式。两版各跑两遍，记录一致。

| 版本 | 操作 | 列表条目 | 操作列表字节 | 写入公式 | 重算结果正确 | 四组都正确的工作簿 |
|---|---|---:|---:|---:|---:|---:|
| C62 | xlsx_set_cell | 54 | 6,819 | 54 | 216/216 | 8/8 |
| C63 | xlsx_fill_formula | 8 | 1,165 | 54 | 216/216 | 8/8 |

同一组 54 个公式先在可见输入上计算，再换三组输入。独立验收端只把通过白名单检查的表达式放入新工作簿，用隔离的 LibreOffice Calc 重算，按业务规则检查 216 个结果。操作列表字节为紧凑 JSON 编码的 `ops` 数组 UTF-8 长度，未包括其他参数、工具说明、响应和模型思考。不能据此换算 token 或缓存命中率。两版的公式都来自脚本，未检验模型自己设计公式的能力。

另有[双向填充检查](../../scripts/agent-matrix/formula_fill_matrix.py)，覆盖 8 个 10 行 25 列的区域，包含相对、固定和混合引用，跨表、整行、整列、带引号表名和文本常量。2,000 个公式与 openpyxl 独立平移结果一致，保留冻结窗格、合并区、字体、数字格式、隐藏页和原有公式。这一项只核对表达式和保留项，未做数值重算。

[脚本](../../scripts/agent-matrix/formula-fill.mjs) · [运行清单](../../docs/evals/agent-fill-2026-12-26/manifest.json) · [C62 逐项记录](../../docs/evals/agent-fill-2026-12-26/c62.jsonl) · [C63 逐项记录](../../docs/evals/agent-fill-2026-12-26/c63.jsonl)

复算只需第一条命令。完整重跑按[公式专项的环境说明](../datasets/agent-formulas.md#核对与复跑)准备计算引擎并按[源码还原说明](agent-reliability.md#还原实测源码)设置两个 CLI 路径。

```sh
node scripts/agent-matrix/formula-fill-report.mjs
set -e
out=$(mktemp -d .tmp/agent-matrix/check-fill.XXXXXX)
WORLDBASE_BENCH_BIN="$WB_C62" node scripts/agent-matrix/formula-fill.mjs > "$out/c62.jsonl"
WORLDBASE_BENCH_BIN="$WB_C63" node scripts/agent-matrix/formula-fill.mjs --fill > "$out/c63.jsonl"
for version in c62 c63; do
  cmp "$out/$version.jsonl" "docs/evals/agent-fill-2026-12-26/$version.jsonl"
done
WORLDBASE_BENCH_BIN="$WB_C63" WORLDBASE_BENCH_CALC=1 node --test scripts/agent-matrix/formula-fill.test.mjs
```

## 离线复算与重跑

仅复算已发布记录时，从项目根目录执行第一条命令即可。第二条命令还检查缺行、重复、错序、类型和公式差异。提供本机 CLI 和输入压缩包时，额外回放前五份工作簿。

```sh
node scripts/agent-matrix/worksheet-report.mjs
node --test scripts/agent-matrix/worksheet.test.mjs
```

完整重跑使用 macOS arm64、Node.js 22、可加载 openpyxl 3.1.5 的 `/usr/bin/python3` 和[已校验的公开数据](../archive/agent-matrix.md#从头复现)。按[源码还原说明](agent-reliability.md#还原实测源码)分别还原 C61 和 C62，在两个构建目录保留独立 CLI，将路径设置为 `WB_C61` 和 `WB_C62`。C61 尚无按区读取，只有 C62 添加 `--ranges`。

```sh
set -e
mkdir -p .tmp/agent-matrix
curl -fLsS https://raw.githubusercontent.com/RUCKBReasoning/SpreadsheetBench/main/data/sample_data_200.tar.gz -o .tmp/agent-matrix/ss.tar.gz
out=$(mktemp -d .tmp/agent-matrix/check-worksheets.XXXXXX)
WORLDBASE_BENCH_BIN="$WB_C61" node scripts/agent-matrix/worksheet-check.mjs > "$out/c61.jsonl"
WORLDBASE_BENCH_BIN="$WB_C62" node scripts/agent-matrix/worksheet-check.mjs --ranges > "$out/c62.jsonl"
for version in c61 c62; do
  cmp "$out/$version.jsonl" "docs/evals/agent-worksheets-2026-12-26/$version.jsonl"
done
```

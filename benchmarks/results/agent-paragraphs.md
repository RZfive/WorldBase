# 修改同一段落中的多处文字

[评测首页](../README.md) · [运行方法](../METHODOLOGY.md) · [记录与摘要](../../docs/evals/agent-styles-2026-12-26/) · [样例与验收](../../scripts/agent-matrix/styled_paragraphs.py)

把「Q1 forecast • Read policy • 2024」改成「Q2 forecast • Read policy • 2025」，其中只有 “Read policy” 可点击。两个版本都改对了文字。C74 把中间的文本挪到了第一个改动的样式里，导致原本的链接标签为空。C75 分开修改季度与年份，中间的样式和链接保持原样。

## 逐段核对

| 版本 | 格式 | 整段文字 | 逐段样式 | 链接文字 | 单处 | 多处 | 链接边界 |
|---|---|---:|---:|---:|---:|---:|---:|
| C74 | docx | 24/24 | 5/24 | 3/12 | 4/4 | 0/16 | 1/4 |
| C74 | pptx | 24/24 | 5/24 | 3/12 | 4/4 | 0/16 | 1/4 |
| C75 | docx | 24/24 | 24/24 | 12/12 | 4/4 | 16/16 | 4/4 |
| C75 | pptx | 24/24 | 24/24 | 12/12 | 4/4 | 16/16 | 4/4 |

- 每种格式一份合成文件。Word 包含 24 段，PowerPoint 把相同的 24 段放在 5 页中。两种格式共享样例。最初 20 段含 4 段单处修改和 16 段多处修改，后来追加 4 段紧邻链接插字。最后三列分别统计各组样式正确的段数。两版都用相同的完整 24 段重跑。
- 样式正确要求每个原有文字片段的内容与预期逐字相同，原有字体、颜色、粗体、斜体、下划线等标记仍在原位。链接文字只统计含链接的段落。另用独立读取器检查整段可见文字。
- 脚本经本地模拟响应驱动真实 CLI 的 `doc_parse` 和 `doc_draft`。判题重新打开原件和草稿，核对压缩包完整性、原件字节、未编辑部件（包括链接关系）的内容，并在忽略文本节点内容及其 `xml:space` 后比较修改部件的规范化 XML。任何一项失败都中止报告。这四次均通过。
- 这是工具行为的开发回归，没有调用模型，不参与智能体排名或缓存、用量统计。也没有在 Word 和 PowerPoint 中目测分页或渲染效果。

## 适用范围

C75 在首尾公共文本之间按 Unicode 字符寻找仍相同的内容。链接和普通文本交界处新增文字，优先放在普通文本一侧。每处替换沿用首个被改片段的样式。若整段只有链接、内容有多种对齐方式或要改动的部分没有共同文字，仅凭新旧纯文本不能唯一推断期望样式。变化区任一边超过 4,096 个字符或两边长度乘积超过 1,048,576 时，退回一次替换，避免无界分配。

## 公开文件核对

从 [python-docx v1.2.0](https://github.com/python-openxml/python-docx/tree/v1.2.0) 和 [python-pptx v1.0.2](https://github.com/scanny/python-pptx/tree/v1.0.2) 的固定源码包取出全部 114 份 DOCX、PPTX 测试文件和默认模板。其中 python-pptx 也有一份用于嵌入的 Word 文件。两次测试使用相同输入和脚本，单独保存 [C75](../../docs/evals/agent-paragraphs-2026-12-26/c75.jsonl)、[C76](../../docs/evals/agent-paragraphs-2026-12-26/c76.jsonl) 与[构建和输入摘要](../../docs/evals/agent-paragraphs-2026-12-26/manifest.json)。

| 范围 | 构建 | 文件数 | 含正文的文件整份一致 | 非空段落 | 含制表符或换行的段落 | 零页模板 | 草稿 |
|---|---|---:|---:|---:|---:|---:|---:|
| Word | C75 | 47 | 30/31 | 189/192 | 0/3 | — | 29/30 |
| Word | C76 | 47 | 31/31 | 192/192 | 3/3 | — | 30/30 |
| PowerPoint | C75 | 67 | 18/23 | 105/116 | 0/11 | 0/10 | 18/23 |
| PowerPoint | C76 | 67 | 23/23 | 116/116 | 11/11 | 10/10 | 23/23 |
| 合计 | C75 | 114 | 48/54 | 294/308 | 0/14 | 0/10 | 47/53 |
| 合计 | C76 | 114 | 54/54 | 308/308 | 14/14 | 10/10 | 53/53 |
| 按文件内容去重 | C75 | 111 | 46/52 | 283/297 | 0/14 | 0/9 | 45/51 |
| 按文件内容去重 | C76 | 111 | 52/52 | 297/297 | 14/14 | 9/9 | 51/51 |

**读到了什么。** 独立读取器按 Word 主文档顺序、PowerPoint 演示顺序提取正文段落，保留空段落占用的索引。读取得分要求工具返回给模型的段落位置和文字同时正确。整份一致还要求页数正确，且没有多余段落。共 54 份有正文，50 份没有可见正文但有文档或页面结构，另 10 份为零页模板。默认不统计页眉、页脚、备注、图像文字和图表数据。

**改对了什么。** 在含可修改英文字母的文件中，用固定规则对每个可编辑文本节点首个英文字母切换大小写。原文锚点和目标来自独立解析器。草稿必须重开，改后 275 段和其余正文均须准确，除文字和 `xml:space` 外 XML 结构不变，其他部件和原件内容不变。按 SHA-256 去重后是 51 份、264 段。表格采用相同规则，各行有重叠。测试没有让模型自行生成修改方案，也不评价写作品质或视觉效果。

**漏读的原因。** 旧版拼接文本标签，忽略了 Word 段内的制表符和幻灯片的软换行。6 份文件中的 14 段受影响，原文匹配失败，均未生成草稿。C76 区分正文制表符和制表位，区分软换行和分页符，使用未剪裁的幻灯片编辑原文，保留字段及未修改的换行标记。对没有幻灯片的模板，读取时检查演示文稿和关系清单，遇到悬空引用仍报错。

### 复算公开文件

```sh
node scripts/agent-matrix/office-paragraphs-report.mjs
node --test scripts/agent-matrix/office-paragraphs.test.mjs
```

复现实际 CLI 运行需要与下文相同的环境和 `WORLDBASE_BENCH_BIN`。将两个固定版本源码包放入临时目录，脚本先校验摘要，只提取 Office 文件到本地临时目录。逐版运行后核对 JSON Lines 输出。使用 `--sample` 可只跑四个文件。

```sh
mkdir -p .tmp/agent-matrix
curl -fL https://codeload.github.com/python-openxml/python-docx/tar.gz/refs/tags/v1.2.0 -o .tmp/agent-matrix/python-docx-v1.2.0.tar.gz
curl -fL https://codeload.github.com/scanny/python-pptx/tar.gz/refs/tags/v1.0.2 -o .tmp/agent-matrix/python-pptx-v1.0.2.tar.gz
node scripts/agent-matrix/office-paragraphs.mjs
```

## 长文档定位和续读

C76 和 C77 使用真实 CLI 与脚本响应。这里只比较 `doc_parse` 的结构化输出和据此生成的文件。旧版回复可能有截断文本或指向本地完整结果的路径，本组没有让脚本改用其他工具找回内容。

| 构建 | 首次出现目标原文 | 首次可解析 | 仅长文件读完整 | 全部读完整 | 全文调用次数 | 单次查找回复字符数 | 定位后交付 |
|---|---:|---:|---:|---:|---:|---:|---:|
| C76 | 3/10 | 2/10 | 0/8 | 2/10 | 10 | 无此参数 | 2/10 |
| C77 | 4/10 | 10/10 | 8/8 | 10/10 | 22 | 396–422 | 10/10 |

[输入与独立验收](../../scripts/agent-matrix/office_windows.py)为 Word 和 PowerPoint 各生成五份文档。两种格式共享内容。短对照有 6 段，四个长文件分别有 280、825、353、18 段，最后一份包含一个超过单次回复上限的超长段落。样例也覆盖空段、Word 表格、幻灯片换页、引号、制表符、中文和表情。长文本用于检查读写和定位，没有验收投影或打印排版。

- **首次**分别看返回字符串是否出现目标标记，以及能否解析出结构化段落数据。C77 有 6 份首条回复看不到标记，需要继续读或查找。
- **读完整**要求逐次按 `next` 续读，核对 2,964 个非空段落的顺序、原文、页码和源索引。每次读取在新目录中使用相同的文件字节。C77 的 22 次全文读取中最长回复 26,988 个字符。字符数不等于 token。旧版没有续读参数，10 次后只有两份短文档满足检查。
- **定位后交付**是另一项检查。若工具声明支持 `find_text`，另做一次关键词查询。否则从能解析的结构化结果中查找原文。位置和原文均来自 CLI。仅在找到唯一目标时执行修改，重新打开草稿核对全文、页数、原件和未编辑部件。C76 发起 2 次修改，其余 8 次未发起。C77 发起 10 次并全部通过。查找和草稿阶段的调用不计在全文调用次数里。

[原始计数及摘要](../../docs/evals/agent-windows-2026-12-26/)包含规范化段落和坐标的摘要。使用下文相同环境，分别指定两个版本的 CLI 复跑。未调用模型，不参与智能体任务评分。

```sh
node scripts/agent-matrix/office-windows-report.mjs
node --test scripts/agent-matrix/office-windows.test.mjs
node scripts/agent-matrix/office-windows.mjs
```

## 文件改动后的续读

C81 为 `doc_parse` 的 Word 和 PowerPoint 续读增加了段落版本核对。按原路径透传 `next` 中的全部字段，若返回段落已变动的提示，丢弃先前分页，保留原查询并从头读取。**用旧页码直接请求当前文件仍然可行**，手动省略 `paragraph_version` 就没有跨页版本检查。

| 构建 | 仅重新打包仍能读全 | 全文读取次数 | 检出首段或末段变化 | 重新读取新版正确 |
|---|---:|---:|---:|---:|
| C80 | 8/8 | 20 | 0/16 | 16/16 |
| C81 | 8/8 | 20 | 16/16 | 16/16 |

取上文的 8 份长文件，包含 2,952 个有文字的段落。每份先读第一页，再分别把首段或末段的第一个字符替换成另一字符，从旧的 `next` 继续读取。仅当工具明确提示内容已变动、要求重新读取且未返回混合版本的段落时，才计为检出。随后从头读取新版本，逐项核对所有文字、页码和段落索引。另给 ZIP 容器改备注，保留全部段落，检查是否还能接续读完。各次调用使用独立 CLI 进程，原件字节保持不变。两个版本均未调用模型。

该标记根据解析出的段落文字、顺序、位置和相关元数据计算，忽略导入记录 ID 和容器时间。它只核对这次读取的段落视图，不覆盖图片内部变化或全部版式，也不替代草稿应用时对原文件的校验。

[清单](../../docs/evals/agent-versions-2026-12-26/manifest.json) · [C80](../../docs/evals/agent-versions-2026-12-26/c80.jsonl) · [C81](../../docs/evals/agent-versions-2026-12-26/c81.jsonl) · [样例构造](../../scripts/agent-matrix/office_versions.py)

首行用 Node.js 即可复算，重跑沿用上文长文档样例的依赖。按[还原说明](agent-reliability.md#还原实测源码)指定两版 CLI。

```sh
node scripts/agent-matrix/office-versions-report.mjs
out=$(mktemp -d)
WORLDBASE_BENCH_BIN="$WB_C80" node scripts/agent-matrix/office-versions.mjs > "$out/c80.jsonl"
WORLDBASE_BENCH_BIN="$WB_C81" node scripts/agent-matrix/office-versions.mjs > "$out/c81.jsonl"
cmp "$out/c80.jsonl" docs/evals/agent-versions-2026-12-26/c80.jsonl
cmp "$out/c81.jsonl" docs/evals/agent-versions-2026-12-26/c81.jsonl
WORLDBASE_BENCH_BIN="$WB_C81" node --test scripts/agent-matrix/office-versions.test.mjs
```

## 只改一处原文

C78 用 `doc_parse` 的 `find_text` 找到目标段落后，可以只传需要改动的原文与替换文字。搜索忽略英文字母大小写，`matchText` 给出实际拼写，`matchChar` 是段内从零起算的 Unicode 字符位置。`uniqueMatch` 指本段内查询词是否只出现一次。若有多段命中，应先确认页码和段落索引。

例如，先调用 `doc_parse` 查找待复核的项目。

```json
{"path":"review.pptx","find_text":"待复核"}
```

假设目标位于第 3 页，工具返回 `paragraphIndex` 为 5，`matchText` 为「待复核」，就可用 `doc_draft` 提交以下修改。

```json
{
  "file_path": "review.pptx",
  "kind": "pptx",
  "ops": [{
    "op": "pptx_replace_fragment",
    "slide": 3,
    "paragraphIndex": 5,
    "expectBefore": "待复核",
    "afterText": "已复核"
  }]
}
```

Word 使用 `docx_replace_fragment`，省略 `slide`。局部替换区分大小写和空白，要求原文非空白且在本段中恰好出现一次。若存在重叠匹配，例如在 `aaa` 中查找 `aa`，请补足两侧上下文，替换文字中也保留这些上下文。空的 `afterText` 表示删除匹配片段。原有 `docx_replace_text` 和 `pptx_replace_text` 仍然接收整段新文字。

[真实 CLI 的失败与重试检查](../../scripts/agent-matrix/office-fragments.test.mjs)对两种格式分别测试超长段落，目标文字位于首条回复之外。先提交有歧义的原文，再提交第二个操作找不到原文的一批修改，最后提交正确的局部替换。模型可看到失败位置与原因，前两次不能发布部分结果。每个格式最终只生成一份正确草稿，原件不变。行为由脚本驱动，无模型评分。

```sh
node --test scripts/agent-matrix/office-fragments.test.mjs
```

需要设置下文的 CLI 路径并安装读取依赖。

## 复算合成样例

```sh
node scripts/agent-matrix/styled-paragraphs-report.mjs
node --test scripts/agent-matrix/styled-paragraphs.test.mjs
```

前者校验脚本、构建及记录摘要并重新计数。后者还检查缺段、伪造指标和部件损坏。重新生成草稿需 macOS、[还原的 CLI](agent-reliability.md)、Node 和下列 Python 依赖。将 `WORLDBASE_BENCH_BIN` 设为待测 CLI 的绝对路径，分别选 C74、C75 执行末行，按版本比较两行输出。

```sh
/usr/bin/python3 -m pip install --target .tmp/agent-matrix/office-python python-docx==1.2.0 python-pptx==1.0.2 lxml==6.1.3
node scripts/agent-matrix/styled-paragraphs.mjs
```

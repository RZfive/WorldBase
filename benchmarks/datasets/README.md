# 题组与来源

[评测首页](../README.md) · [判分方法](../METHODOLOGY.md)

## 已有对照结果的题组

[查看三轮新题成绩与逐题用量](../results/agent-generalization.md)，含实际仓库修复、SQL、办公文件和三表公式。

| 问题 | 题目来源与验收 |
|---|---|
| 在新项目和陌生流程上能否重复完成 | [三轮泛化测试](agent-blind.md)覆盖 8 个真实仓库问题、8 个跨表问题和 8 个办公交付 |
| 其他语言的真实项目能否稳定修复 | [跨语言扩展组](agent-poly.md)对照 Java、C++、Go 各 3 个历史问题与 207 项检查 |
| 能否交付可重算的跨表办公任务 | [三表公式组](agent-reports.md)适配 FinQA 的 18 张公开报表，含原表和数值变体共 311 项检查 |
| 常规任务能否一次交付 | [首轮 26 题](../archive/agent-matrix.md#题目和判分)选取 HumanEval、MBPP、SpreadsheetBench 和自编任务。[百题报告](../results/agent-reliability.md)汇合扩展题、留出题、多文件工作流和公开缺陷修复 |
| 高难度程序能否通过隐藏断言 | [复杂任务](../results/agent-challenge.md#任务和验收)包括 Aider Polyglot 中的 Python 练习、自编跨模块程序和办公交付 |
| 收到反馈后能否修好整组文件 | [多步任务](../results/agent-depth.md#任务和验收)检查树结构、状态重放、预约回滚、排班和结算 |
| 能否修复已有工程并保留原有行为 | [真实仓库](../results/agent-maintenance.md#选题与对照)选取五个 SWE-bench Verified 历史问题，另列原代码与参考修复对照 |
| 换语言、换工作簿后是否仍能交付 | [JavaScript 与工作簿](../results/agent-unseen.md)分别按公开测试和三份表格输出验收 |

## 其他评测方案与专项核验

这些页面说明选题、运行条件和验收方式。参考修复、环境预检与单题诊断均不计入客户端总分。

| 方案 | 主要检查 |
|---|---|
| [另四款客户端](agent-additional.md) | Goose、Cline CLI、Crush 和 Aider 的接入方法与对照范围 |
| [文件处理](agent-files.md) | BigCodeBench-Hard 的文件与目录操作，含模拟测试与真实文件移动的差异 |
| [JavaScript 项目验证](agent-projects.md) | 对比只读写源码与允许执行本地测试两种工具配置 |
| [编译型语言项目验证](agent-compiled.md) | 35 个 Go 和 23 个 Rust 项目的静态检查、崩溃位置和构建结果 |
| [Python 项目验证](agent-python.md) | 六个项目，分别验收 67 个可见示例和 31 个留出测试 |
| [搜索与补读](../results/agent-search.md) | 22 个公开源码快照，按声明名与关键词搜索并核对实际可见的函数内容 |
| [段落编辑](../results/agent-paragraphs.md) | Word 和 PowerPoint 各 24 个合成样例，另检查 114 份公开文件的段落顺序、换行和原件保留 |
| [工作簿读取](../results/agent-worksheets.md) | 用 SpreadsheetBench 的 200 份输入检查工作表与按区读取，另用 8 份模板和四组输入重算批量填入的公式 |
| [可复用的 Excel 公式](agent-formulas.md) | 更换输入重新计算，另验原生工作簿是否保留其他页、样式和原件 |
| [Django 维护](agent-django.md) | 六个额外的 SWE-bench Verified 问题，单独核对缺陷复现和回归检查 |
| [pytest 维护](agent-pytest.md) | 四个额外的 SWE-bench Verified 问题，六项实际失败和 294 项回归检查 |

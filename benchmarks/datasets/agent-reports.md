# 公开报表的三表公式任务

[评测首页](../README.md) · [三轮成绩](../results/agent-generalization.md#三表公式补充测试) · [三轮测试方法](agent-blind.md) · [选题清单](../../scripts/agent-matrix/reports.lock.json) · [固定计划](../../docs/evals/agent-reports-2026-12-27/plan.json)

本组检查一个办公流程。客户端阅读三份独立表格，在一份 JSON 中交付三条可以随数据变化而重算的 Excel 公式。每份任务要求三条公式全部正确。使用 WorldBase C96、Pi 0.74.2 和 OpenCode 1.19.3，模型为 OpenCode Go DeepSeek V4.1 Flash 1214。每家独立做六份任务，每份三轮。全部 54 次按启动计分。

这组是对三轮主组的补充。它在另外两组启动之后单独登记，在任何一份本组作业开始前锁定。产品沿用同一个构建。计划文件 SHA-256 是 `07e6cedc1456717943a242694097e01c18bb87781e6e212defb1edf7b1fad015`。紧凑 JSON 摘要开头为 `f0fd574e`。每份作业的目录、出现顺序、时限、一次反馈修订和中断计分沿用[主组规则](agent-blind.md#统一条件与失败处理)。

## 选题和适配

使用 [FinQA](https://github.com/czyssrs/FinQA/tree/0f16e2867befa6840783e58be38c9efb9229d742) 的 [1,147 道公开测试题](https://github.com/czyssrs/FinQA/blob/0f16e2867befa6840783e58be38c9efb9229d742/dataset/test.json)。原任务要求对报告做数值推理。本组将其中的表内问题改写成可重算的公式任务，不能用来估算 FinQA 官方成绩。公司和表格出现在公开资料中，基础模型有可能见过。

[选题脚本](../../scripts/agent-matrix/report_tasks.py)按 `wb-reports-1:` 加问题编号的 SHA-256 排序。仅保留证据全部来自表格、表头不重复且矩阵不大于 33 × 12 的样本。首行和首列按文字处理，其余数字统一货币符号和括号负数。要求程序使用至少两步基础运算，输入数字在表内唯一对应，再按原始数据复算公开执行结果。允许原结果的数值舍入误差。

- 第一类合并至少三个不同数据格。第二类求均值或份额，除数不能来自已经相加的那些格。显式的常量 3 可以用于求平均。第三类按两个不同的输入值计算相对变化，分母为原值且严格为正。
- 三类候选分别有 14、8、100 道。依次各取前六道，跳过已出现的公司。每份任务三类各一题，按份轮换顺序。英文问题按原意重述，明确时间区间、正负号和单位。保留原始表格行列布局，不提供原计算程序、答案或参考坐标。
- 例如，原题某项三年平均值的计算程序以数字 3 作除数，某个输入也恰好是 3。数值相同不能说明除数应随该格变化。筛选排除了这种映射有歧义的情况。

| 任务 | A | B | C | 每次验收重算数 |
|---|---|---|---|---:|
| reports-1 | AON | MS | GS | 67 |
| reports-2 | MSI | ADI | BKR | 27 |
| reports-3 | BLL | V | K | 31 |
| reports-4 | HII | ZBH | ETR | 72 |
| reports-5 | BLK | UNP | JPM | 41 |
| reports-6 | AWK | AMT | UPS | 73 |

## 验收

- 向所有客户端只提供相同的 `A.json`、`B.json`、`C.json`。每个矩阵从 A1 开始。仅接受新增 `formulas.json`，必须恰有 A、B、C 三个键，值为用等号开头的公式。拒绝重复键、额外文件和源文件改动。
- [验收器](../../scripts/agent-matrix/report_check.py)限制本表内的 A1 地址、矩形区域、数字、括号、四则运算和 SUM、AVERAGE、ABS。每条不超过 256 个可打印 ASCII 字符、48 个引用和 12 层嵌套。所有表格均在验收端重建，文字输入不作为公式执行。使用[独立的 Calc 子进程](../../scripts/agent-matrix/formula_calc.py)禁网重算，与数字运算参考值比较。相对容差为 1e−9，绝对容差为 1e−10。
- 每题先算一次原表，再逐个扰动每个数值格，最后一起变动。按行优先给数值格从 1 编号，对每格在原值绝对值上加上编号及 0.25，负数保持负号。题面明确每个输入可独立变化，标记为汇总的输入同样处理。变体用来检查依赖关系，不能作为真实财务报表使用。有限次重算不能证明任意输入都正确。
- 18 道合计有 275 个数值输入。18 条参考公式通过 311 次重算，36 条错误公式各至少错一项，其中 18 条特意构造为原表上正确。三份输入全部通过才给一分。重算数不计作独立题量。
- 本组测算式和文件交付。与[直接修改 XLSX](agent-formulas.md)所需的工作簿读写和版式保留能力分开衡量。

## 复验

复跑需要主组的 macOS 及客户端设置，还有[公式评测的计算环境](agent-formulas.md#核对与复跑)。先下载公开原始数据，以下验证不调用模型。

```bash
set -e
d=.tmp/agent-matrix/fin-office
mkdir -p "$d"
curl -fsSL https://raw.githubusercontent.com/czyssrs/FinQA/0f16e2867befa6840783e58be38c9efb9229d742/dataset/test.json -o "$d/test.json"
/usr/bin/python3 -B scripts/agent-matrix/report_check.py verify "$d/test.json"
WORLDBASE_BENCH_CALC=1 node --test scripts/agent-matrix/reports.test.mjs
```

按[主组复跑说明](agent-blind.md#复现环境)设置 `WORLDBASE_BENCH_BIN` 和三个客户端。以下命令使用模型额度。请使用新的工作目录，已有的启动记录不能覆盖。

```bash
set -e
node scripts/agent-matrix/run-reports.mjs
for round in 1 2 3; do
  for lane in 0 1 2; do
    node scripts/agent-matrix/run-reports.mjs --live --opencode-auth --round "$round" --lane "$lane"
  done
done
```

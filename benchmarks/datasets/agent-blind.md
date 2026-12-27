# 三轮泛化测试的选题和验收

[评测首页](../README.md) · [三轮成绩](../results/agent-generalization.md#首交和修订) · [跨语言扩展组](agent-poly.md) · [固定计划](../../docs/evals/agent-blind-2026-12-27/plan.json) · [运行器](../../scripts/agent-matrix/run-blind.mjs) · [离线审计](../../scripts/agent-matrix/blind-audit.mjs)

**主要观察首次交付和重复成功。** WorldBase C96、Pi 0.74.2、OpenCode 1.19.3 各做 24 题，每题从头运行三轮。每家共 72 次作业，三家合计 216 次。三轮共享题面，不能把 72 次作业当成 72 道独立新题。

2026 年 12 月 27 日，先固定 [C96 的构建和源码](../results/agent-reliability.md#复算和复测)，再选题、验证参考答案并生成计划。计划包含 42 个执行与验收文件的 SHA-256、每题输入摘要、实际程序摘要、模型和全部顺序。计划文件的 SHA-256 是 `17aad093578790daa0abeba2be0d570db3522bb8f13efaa08f06944e62f1c186`。记录中的 `plan` 是同一对象按紧凑 JSON 编码后的摘要，开头为 `80d75663`。启动前逐项检查，拒绝在中途更换执行文件或题目。

“留出”表示这些任务没有用于本次 WorldBase 产品调试，测试过程中也不按得分修改产品。选择和评分程序由项目维护方编写。公开问题可能已出现在基础模型的训练数据中，评测者可以看到题面和参考解。没有外部机构见证计划时间或独立认证。

## 入选任务

| 题组 | 数量 | 交付与验收 |
|---|---:|---|
| 真实仓库 | 8 | Django、SymPy 各 4 个历史问题。在原始提交上修改源文件，运行 10 个缺陷检查和 299 个原有回归检查 |
| 跨表分析 | 8 | 基于 Spider 验证集的 8 个不同数据库，每题提交一个只读 SQL。在原库和两个隐藏数据变体上比较全部结果 |
| 办公交付 | 8 | 分馆调拨、评委计分、行程安排、开幕排程、组合报价、电表读数、字幕覆盖、巡展装箱。明细和摘要必须同时正确 |

### 真实仓库

来自 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 的 test 分区。之前的项目评测取过偏移 0、200、300 的页面。本次取 100 和 400 两页，另排除[原五题](../../scripts/agent-matrix/maintenance.lock.json)、[Django 扩展](../../scripts/agent-matrix/django.lock.json)和[pytest 扩展](../../scripts/agent-matrix/pytest.lock.json)已有编号。

[筛选程序](../../scripts/agent-matrix/blind_repo.py)按固定种子加问题 ID 的 SHA-256 排序。先限定原始标注有 1 至 6 项缺陷检查和 4 至 120 项回归检查，测试补丁涉及 1 至 3 个文件，修复补丁涉及 1 至 4 个非测试 Python 文件，补丁文本长 170 至 6,200 个字符。仅接受能唯一映射到目标测试的名称。各项目按顺序取前 4 道通过离线预检的题。未参考客户端表现。

- 在未修复代码上应用公开测试补丁，要求每项原有回归成功。逐个运行目标缺陷，要求观测到该测试确实失败。应用参考修复后，全组均须成功。
- [仓库清单](../../scripts/agent-matrix/blind-repo.lock.json)记录来源提交、归档和测试集合摘要。检查的 14 道候选中，3 道原始回归未通过或跳过，2 道未完整复现缺陷，1 道测试名无法唯一定位。未删除单项检查来保留题目。
- 只向模型提供原始问题与提交归档中的普通文件。允许修改包目录内最多 8 个已有 Python 源文件，每个不超过 256 KiB，测试和辅助测试文件只读。评测进程解开全新的副本，只复制合规改动，在 macOS Seatbelt 子进程中运行指定的完整测试集合。环境为 CPython 3.9、Django SQLite 测试配置或 SymPy 的 pytest 测试。只验证所列检查，未运行上游项目的全部 CI。

### 跨表分析

取 [Spider 原项目](https://yale-lily.github.io/spider)的[验证集](https://huggingface.co/datasets/xlangai/spider)，使用[官方评测仓库的表定义](https://github.com/taoyds/test-suite-sql-eval/blob/e97acc546ecbee8fa27fa8dbf025ef61493a876c/tables.json)和[固定版本的 SQLite 镜像](https://huggingface.co/datasets/lklimkiewicz/Spider-Raw/tree/43af96930212a8a6991d28bb477018363af88720/database)。这是本地执行结果评测，与官方测试套件及完整榜单不可互换。

[筛选与评分](../../scripts/agent-matrix/blind_sql.py)按固定种子加行号的摘要排序，要求有 JOIN，另含 HAVING、集合运算、NOT IN 或子查询，排除显式排序和 LIMIT。每个库取第一个可复现且原结果包含 1 至 128 行的题，共 8 个库。排除缺失、超过 4 MiB、表结构不一致的库，以及无法产生不同预期结果的题。详见[入选和排除记录](../../scripts/agent-matrix/blind-sql.lock.json)。

客户端只获得问题、表结构和输出约定。对有歧义的列序、取值拼法、去重范围等作了说明。实际库、标准 SQL 和结果保留在验收端。验收在内存中按一张表的行号余数删除一部分记录，连带删除失去原始关联的子记录，原有悬空关系不触发级联。以固定次序选两个变体，要求至少一个结果与原库不同。三次执行均须通过。列按指定次序，忽略行序，保留重数，数值按 11 位有效数字比较。只读[隔离进程](../../scripts/agent-matrix/blind_sql_child.py)限制语句长度、运算步数、内存和可用函数。替代数据能拦截常量答案，但有限样本不能证明两个查询对任意数据库都等价。

### 办公交付

[8 个自编任务](../../scripts/agent-matrix/blind-office.mjs)使用独立的小型 CSV 和 JSON 数据。验收器计算规则产生的完整明细与汇总。模型只看到输入和任务说明，需要生成 `detail.tsv` 和 `summary.json`。明细检查列名、行序、每一项数值与文字。接受 CRLF、UTF-8 BOM 及有无结尾换行。摘要按 JSON 值检查，忽略对象键顺序，保留数组次序和字段类型，拒绝重复键。多写文件、修改输入、使用链接或缺少任一交付物均失分。此组衡量信息处理和文件交付，不衡量排版或操作桌面办公软件的能力。

## 统一条件与失败处理

- 在 macOS arm64 上通过 [OpenCode Go 1214 通道](../results/agent-go-1214.md)执行。每批开头核验目录，后续每隔至少 5 分钟在下一项作业前重查。请求只发给指定接口，成功响应核对逻辑名或规范名。无法从别名取得服务端权重摘要。
- 每轮设三条互不重叠的队列，同一题的三家客户端依次完成。每题每家在第一、第二、第三位各出现一次。每轮全部结束后才开始下一轮。新任务使用空白用户目录和工作区，修订仅保留上一提交的工作文件。没有主动清除供应商缓存，也无法控制其淘汰策略。
- 每次提交上限为 24 次请求和 720 秒，网关将单次输出上限设为 32,768 token，不限累计 token。客户端保留自己的上下文管理、工具定义和系统提示。客户端仅能用本地文件工具，不能运行测试或直接访问网络。验收和环境准备不占模型时间。
- [本地适配配置](../../scripts/agent-matrix/agents.mjs)中，Pi 和 OpenCode 的窗口声明都是 128,000，单次输出声明为 8,192。[网关](../../scripts/agent-matrix/relay-long.mjs)对三家实际转发统一设置 32,768。C96 对这个模型在未指定窗口时[估计 256,000](../../harness-rs/crates/core/src/agent.rs)。各自的历史压缩时机、温度和推理设置可能不同。相同模型和网关上限并不保证三家能利用的历史长度相同。
- 首交通过要求首份产物正确、客户端正常结束、用量完整且未超限。对有计量的未完成、请求耗尽、缺少交付物或未通过验收等可修订情形，只给一次通用反馈。超时、越界、传输中断及程序错误不另抽样。最终成绩使用最后一次提交。首次、修订、失败、超时均记入原有分母。
- 每题首交及最终均以 0、1、2、3 次通过分布表示稳定性。主比较使用同题同轮配对，报告各自独过、共同通过和共同失分。以题为单位分析波动，避免把三轮当作独立样本。成本比较只在明确计量齐全的配对上进行。缓存命中率为总命中输入除以总输入。用量同时报告总 token 与未命中输入。
- [运行记录](../../scripts/agent-matrix/run-blind.mjs)只持久化元数据、计量、提交状态和消息字节数。字节数及相邻请求相同的字节前缀只用于诊断，不能直接换算成服务器缓存命中。密钥、消息正文、模型思考文本和补丁不会进入发布记录。这意味着读者可以重新计算报告、重跑任务，无法从已发布的用量记录重建原始提交。

## 复现环境

复算成绩本身只需要 Node 22 和仓库中的记录。重新生成验收环境需要 macOS、系统 Python 3.9、Git、curl 和 uv。以下命令从仓库根目录执行，下载公开数据，不请求模型。

```bash
set -e
d=.tmp/agent-matrix/holdout-1214
mkdir -p "$d"
uv pip install --no-config --no-cache --python /usr/bin/python3 --no-deps --only-binary :all: \
  --target "$d/packages" -r scripts/agent-matrix/maintenance.requirements.txt mpmath==1.3.0
/usr/bin/python3 -B scripts/agent-matrix/prepare_blind.py "$d"
/usr/bin/python3 -B scripts/agent-matrix/blind_repo.py verify "$d"
/usr/bin/python3 -B scripts/agent-matrix/blind_sql.py verify "$d"
/usr/bin/python3 -B scripts/agent-matrix/check_handoff.py repo "$d"
/usr/bin/python3 -B scripts/agent-matrix/check_handoff.py sql "$d"
node --test scripts/agent-matrix/blind.test.mjs scripts/agent-matrix/blind-report.test.mjs
```

[客户端下载与核对](../METHODOLOGY.md#客户端版本核对)和[构建还原](../results/agent-reliability.md#复算和复测)完成后，把 `WORLDBASE_BENCH_BIN` 指向锁定 CLI。`check-blind.mjs` 只连接回环地址的模拟服务。运行器要求与计划匹配的二进制摘要，其他编译环境生成的可执行文件可能不同。自行重建的不同构建需另设独立结果目录和计划，不能并入这一批。

```bash
node scripts/agent-matrix/check-blind.mjs
node scripts/agent-matrix/run-blind.mjs
```

下面的复跑会消耗模型额度，默认命令本身不请求线上模型。线上命令从 OpenCode 本机凭证读取已配置的 Go 密钥。按轮依次运行三个队列，或者在同轮内并发运行不同队列。记录位于 `.tmp/agent-matrix/holdout-1214/live`，请使用新目录开始独立复测，保留已完成记录。

```bash
set -e
for round in 1 2 3; do
  for lane in 0 1 2; do
    node scripts/agent-matrix/run-blind.mjs --live --opencode-auth --round "$round" --lane "$lane"
  done
done
```

每次开始先写启动记录。传输失败会留下计入成绩的记录并暂停队列，排除供应商问题后同一命令从下一项继续。若本机进程意外结束，确认原进程已停后用相同的轮次、队列参数，将 `--live --opencode-auth` 替换为 `--mark-interrupted`。已开始的作业不能重抽。

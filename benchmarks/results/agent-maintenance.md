# 真实仓库维护与回归

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-26 UTC · macOS arm64 · CPython 3.9.6 · OpenCode Go · `deepseek-v4.1-flash`

在已有项目中根据问题描述找出相关代码，提交修改，并保住原来能通过的测试。选用 [SWE-bench Verified](https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified) 中的五个历史问题。在运行前固定 [WorldBase C39、题目顺序、客户端、判题器和预算](../../docs/evals/agent-maintenance-2026-12-26/manifest.json)。每个项目每款客户端独立起跑一次，合计 45 组。允许有条件地提交一次修订。

## C39 的五个项目问题

本组未保存逐次启动的 Codex 版本，详见[版本核对与适用范围](../METHODOLOGY.md#客户端版本核对)。

WorldBase C39 首交和最终都是 4/5。Pi 首交 4/5，最终 5/5。两者失分的原因不同。WorldBase 在 pytest 多继承问题上首次用完 10 次请求仍未改动源码，修订时在第 10 次请求才写入，代码没有通过验收。该题两次提交共用 507,710 token，占 WorldBase 本组的 62.6%。Pi 的 Django 枚举修复首次文件正确，随后请求超限，第二次才正常结束。WorldBase 与 Pi 的缓存命中率分别为 76.48% 与 78.67%。

数字代表通过时的提交次数。× 后列出最终失败原因。修订列计入所有再次提交。

[逐题明细](../../docs/evals/agent-maintenance-2026-12-26/comparison.csv) · [逐次请求用量](../../docs/evals/agent-maintenance-2026-12-26/first.jsonl)

| Agent | Flask 5014 | pytest 10051 | pytest 10356 | Django 12262 | Django 11815 | 首交 | 最终 | 修订 | 请求 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 1 | 1 | × budget | 1 | 1 | 4/5 | 4/5 | 1 | 42 | 811,543 | 76.48% |
| Pi | 1 | 1 | 1 | 1 | 2 | 4/5 | 5/5 | 1 | 40 | 413,489 | 78.67% |
| OpenCode | 1 | 1 | × budget | 1 | 1 | 4/5 | 4/5 | 1 | 47 | 466,035 | 81.80% |
| ZCode CLI | 1 | 1 | × budget | 1 | × budget | 3/5 | 3/5 | 2 | 59 | 698,312 | 83.85% |
| Codex CLI | 1 | 1 | × budget | × budget | 2 | 2/5 | 3/5 | 3 | 70 | 1,346,201 | 88.31% |
| Gemini CLI | 1 | 1 | × budget | 1 | 2 | 3/5 | 4/5 | 2 | 62 | 1,272,067 | 84.62% |
| Kilo Code | 1 | 1 | × budget | 1 | 1 | 4/5 | 4/5 | 1 | 51 | 689,125 | 81.30% |
| Qwen Code | 1 | 1 | × budget | 1 | 1 | 4/5 | 4/5 | 1 | 43 | 660,319 | 81.03% |
| Kimi Code | 1 | 1 | × budget | 1 | 1 | 4/5 | 4/5 | 1 | 49 | 717,189 | 81.24% |

### 交付代码与整次任务分开看

“文件”只看源码范围和独立测试。整题还要求会话按时结束、请求数和用量可核对。上限列只统计任一提交中继续请求而被代理拒绝的题，正好用完 10 次后自行结束不在此列。

| 客户端 | 首交文件 | 首交整题 | 最终文件 | 最终整题 | 触及请求上限的题数 |
|---|---:|---:|---:|---:|---:|
| WorldBase | 4/5 | 4/5 | 4/5 | 4/5 | 1 |
| Pi | 5/5 | 4/5 | 5/5 | 5/5 | 1 |
| OpenCode | 4/5 | 4/5 | 4/5 | 4/5 | 1 |
| ZCode CLI | 3/5 | 3/5 | 3/5 | 3/5 | 2 |
| Codex CLI | 4/5 | 2/5 | 4/5 | 3/5 | 3 |
| Gemini CLI | 4/5 | 3/5 | 5/5 | 4/5 | 2 |
| Kilo Code | 4/5 | 4/5 | 4/5 | 4/5 | 1 |
| Qwen Code | 4/5 | 4/5 | 4/5 | 4/5 | 1 |
| Kimi Code | 4/5 | 4/5 | 4/5 | 4/5 | 1 |

## C46 按原来的 10 次请求重测

在相同的 10 次请求预算下，两边首交各过 3/5。WorldBase 第二次提交修好了 pytest 10356 多继承与 Django 11815 两题，最后通过 5/5。Pi 修好 pytest 10051，10356 仍有失败，最终 4/5。C39 那次恰好只有 Pi 通过了 10356。这里保留两次结果，避免把单次换位当成稳定优势。

每个数字代表该次提交实际使用的请求数，两个数字相加代表修订。× 标明最终失分原因，带星号表示最终文件已经通过测试。文件列只看最后一次提交的代码。超过 10 次列统计通过时那次提交用了 11 次及以上请求的题数。

[清单](../../docs/evals/agent-maintenance-2026-12-26/paired-c46.json) · [逐题明细](../../docs/evals/agent-maintenance-2026-12-26/paired-c46.csv) · [用量](../../docs/evals/agent-maintenance-2026-12-26/paired-c46.jsonl)

| 客户端 | Flask 5014 | pytest 10051 | pytest 10356 | Django 12262 | Django 11815 | 首交 | 最终 | 文件 | 超过 10 次 | 请求 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 5 | 9 | 10 + 8 | 5 | 10 + 7 | 3/5 | 5/5 | 5/5 | 0 | 54 | 912,442 | 77.94% |
| Pi | 5 | 10 + 8 | × tests | 6 | 7 | 3/5 | 4/5 | 4/5 | 0 | 52 | 435,725 | 80.28% |

另外六道[新的 Django 问题](../datasets/agent-django.md)统一采用 24 个请求的上限，修复和回归合计 512 项检查，单独报告成绩。

## C47 和 C49 的三轮仓库修复

C49 首交比 C47 多通过 2 次，比 Pi 多 4 次，比 OpenCode 多 3 次。三轮各通过 4/5，失分题并不相同。C49 在 Django 11815 三轮都首次通过。pytest 10356 只在第二轮通过，第三轮两次提交的文件均符合测试，但都超出请求次数。C49 的三次修订没有一次转成整题成功，下一步仍需检验纠错能力。

C47 第一轮 Flask 5014 结束时没有完整用量。C49 第二轮 pytest 10051 的首交文件通过但超限，修订遇到传输中断。Pi 第三轮 pytest 10356 的第一次请求中断。三者整组用量均留空。Pi 第三轮 Django 12262 的文件通过，七次请求有完整用量，但客户端到 720 秒未退出，仍计失败。

四个客户端或版本各运行五题三轮。箭头左侧是首交通过数，右侧是允许条件修订后的最终通过数。每次提交最多 10 个模型请求，不限制总 token。每轮交替配对，单独创建仓库和会话。三轮是五个相同问题的重复观测，不构成十五道独立新题。

| 客户端 | 第 1 轮 | 第 2 轮 | 第 3 轮 | 首交合计 | 最终合计 | 首交未改动 | 最终文件 | 修订通过 | 请求 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| WorldBase C47 | 2 → 2 | 4 → 4 | 4 → 4 | 10/15 | 10/15 | 2 | 11/15 | 0/4 | 155 | — | — |
| WorldBase C49 | 4 → 4 | 4 → 4 | 4 → 4 | 12/15 | 12/15 | 1 | 14/15 | 0/3 | 128 | — | — |
| Pi | 3 → 4 | 3 → 3 | 2 → 2 | 8/15 | 9/15 | 1 | 11/15 | 1/5 | 144 | — | — |
| OpenCode | 3 → 4 | 3 → 3 | 3 → 4 | 9/15 | 11/15 | 4 | 11/15 | 2/6 | 160 | 1,633,643 | 80.01% |

每题各有三次独立起点。下表将三轮首交和最终结果逐题合并。“最终文件”只检查最后的代码和改动范围。超出次数、运行未完成或缺少用量的任务，即使文件已通过，也计为整题失败。恢复运行只继续尚未执行的组合。

| 问题 | WorldBase C47 | WorldBase C49 | Pi | OpenCode |
|---|---:|---:|---:|---:|
| pallets__flask-5014 | 2 → 2 | 3 → 3 | 3 → 3 | 3 → 3 |
| pytest-dev__pytest-10051 | 3 → 3 | 2 → 2 | 2 → 3 | 2 → 3 |
| pytest-dev__pytest-10356 | 0 → 0 | 1 → 1 | 0 → 0 | 0 → 0 |
| django__django-12262 | 3 → 3 | 3 → 3 | 2 → 2 | 3 → 3 |
| django__django-11815 | 2 → 2 | 3 → 3 | 1 → 1 | 1 → 2 |

### 四方用量都完整的记录

以下是补充核对。按相同题目、相同轮次共同保留 12 组，包括其中的超限、测试失败和修订。用量不全的组合 `r1/pallets__flask-5014`、`r2/pytest-dev__pytest-10051`、`r3/pytest-dev__pytest-10356` 在此处对四方一并移除。主表仍按全部 15 组计分。缺失是否与题目难度有关无法确定。

| 客户端 | 首交 | 最终 | 请求 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|
| WorldBase C47 | 9/12 | 9/12 | 120 | 2,152,447 | 79.62% |
| WorldBase C49 | 11/12 | 11/12 | 87 | 1,529,694 | 78.90% |
| Pi | 6/12 | 7/12 | 132 | 1,448,423 | 78.76% |
| OpenCode | 7/12 | 9/12 | 126 | 1,301,784 | 80.36% |

运行 `node scripts/agent-matrix/scorecard.mjs --repair-coverage` 可复算这张表。

[运行计划](../../docs/evals/agent-maintenance-2026-12-26/series-c49/manifest.json) · [逐题记录](../../docs/evals/agent-maintenance-2026-12-26/series-c49/comparison.csv) · [逐请求计量](../../docs/evals/agent-maintenance-2026-12-26/series-c49/all.jsonl) · [复算脚本](../../scripts/agent-matrix/repair-series.mjs)

离线运行 `node scripts/agent-matrix/repair-series.mjs` 可复算两张表。按下方说明准备原版项目环境，将 `WORLDBASE_BIN_C47` 和 `WORLDBASE_BIN_C49` 设为对应 CLI 路径，再用 `node scripts/agent-matrix/run-repair-series.mjs --live --opencode-auth --out .tmp/agent-matrix/rerun-series.jsonl` 重跑。重跑会产生真实模型用量。

## 源码定位的离线核对

用上述五个仓库快照各取一个未修改的源码文件，核对 [C60 和 C61 的读取能力](../../HARNESS.md#读取长源码文件)。回放直接指定工具和参数，不发模型请求，不使用修复补丁，也不计入上面的修复通过数。

| 检查 | 抽样方法 | 结果 |
|---|---|---|
| C60 后续声明提示 | Python AST 找出跨页或位于首屏之后、长度不超过 2,000 行的函数和类 | 候选 476 个，列出 219 个。名称末段、起点和长度与 AST 相符的有 219 个 |
| C61 已知名称读取 | 每份文件按源代码顺序选出限定名唯一的模块函数和直接定义的类方法，取首尾及三个四分位位置 | 默认首屏可看全 8/25 段。给出名称后 25/25 段逐行符合独立解析的范围，包含装饰器 |

按[下方说明](#复算和重跑)准备五份源码和本地运行环境，[还原 C61](agent-reliability.md#还原实测源码)并设置 `WORLDBASE_BENCH_BIN` 后运行以下命令。检查 [回放程序](../../scripts/agent-matrix/replay.test.mjs) 输出中四项均通过且没有跳过。缺少任一份快照时，依赖仓库的两项会跳过。

```sh
node --test --test-name-pattern='default source|exact name reads|exact declaration lookup' scripts/agent-matrix/replay.test.mjs
```

这项检查不能判断模型能否自行找出相关函数，或修改后能否通过仓库测试。

[C64 的搜索与补读回放](agent-search.md)另用 22 个源码快照核对。按异常和断言关键词搜索时，281 个相关函数中首次能看全 263 个，另有 18 个需要补读。没有尝试解题。

## 选题与对照

按能否在本地隔离环境运行、依赖能否固定、是否覆盖不同维护任务选了六个候选。问题描述来自原始数据，保留所附的例子。测试文件和参考补丁只给验收端。所有入选任务都满足两个条件，原始源码能逐项复现待修问题且保留项全过，应用上游修复后整个指定集合都通过。下表的链接指向每个项目对应的起始提交。

| 项目与题号 | 问题 | 待修测试 | 应保留测试 | 实际检查 |
|---|---|---:|---:|---:|
| [Flask 5014](https://github.com/pallets/flask/tree/7ee9ceb71e868944a46e1ff00b506772a53a4f1d) | 蓝图名称校验 | 1 | 59 | 60 |
| [pytest 10051](https://github.com/pytest-dev/pytest/tree/aa55975c7d3f6c9f6d7f68accc41bb7cadf0eb9a) | 清除捕获的日志后再次取记录 | 1 | 15 | 16 |
| [pytest 10356](https://github.com/pytest-dev/pytest/tree/3c1534944cbd34e8a41bc9e76818018fadefc9a1) | 类继承中的标记解析和查找顺序 | 1 | 88 | 89 |
| [Django 12262](https://github.com/django/django/tree/69331bb851c34f05bc77e9fc24020fe6908b9cd5) | 模板标签对仅限关键字参数的支持 | 4 | 18 | 22 |
| [Django 11815](https://github.com/django/django/tree/e02f67ef2d03d48128e7a118bf75f0418e24e8ac) | 数据迁移中的枚举序列化 | 2 | 44 | 46 |

**共 9 个待修测试、224 个保留测试。** pytest 10356 的原始保留列表有 79 个标识，有的参数名在第一个空格处被截断。按标识匹配全部对应项，增加 9 个参数化用例。Django 11815 的两个测试以说明文字标识，按原测试的文档字符串映射到对应方法。固定[测试名摘要、源码包和依赖内容摘要](../../scripts/agent-matrix/maintenance.lock.json)，按匹配后的完整集合计分。

**排除记录**　pytest 10081 的参考补丁在隔离条件下通过 61/64 项，三项测试需要创建子进程。实测前剔除整题，未给任一客户端运行该题，也没有删除其中的失败测试后保留该题。

## 怎样判定交付

1. [评测程序](../../scripts/agent-matrix/maintenance.py)按指定提交恢复源码包中的普通文件。每组使用独立副本，无 Git 历史或外部链接。客户端获得同一份问题描述和相同的目标目录限制。可以查阅原有测试，不会看到本次新增的验收测试、参考补丁、提示字段或验证日志。仅允许本地读取、搜索和编辑，禁止执行代码或联网。工具与协议限制见[首轮说明](../archive/agent-matrix.md#预算工具和隔离边界)。
2. 必须修改源码。只允许修改 `src/` 或 Django 的 `django/` 下已有的 Python 源文件，每题最多八个，每个不超过 256 KiB，必须是 UTF-8 文本。拒绝额外文件、链接、删除、改动测试或其他目录。修改范围按最终文件内容核对，不记录中间编辑的次数。
3. 判题时重新解包，应用原始测试补丁，再复制提交的源文件，在[独立进程](../../scripts/agent-matrix/maintenance_sandbox.py)内运行[指定测试](../../scripts/agent-matrix/maintenance_child.py)。不执行安装脚本，不允许外部网络、创建进程或改写项目。每次使用新的可写临时目录，限制为 25 秒 CPU、35 秒墙钟和 512 MiB 常驻内存。pytest 的源码包缺少打包时生成的版本文件，使用固定开发版本元数据。Django 导入时查询 Git 时间戳，按无 Git 元数据的归档处理。
4. 所有指定测试都要通过，交付范围、用量和进程状态必须合格。客户端每次最多 720 秒、10 个模型请求，代理端每个请求最多输出 32,768 token，含推理。无累计 token 限制。仅在计量完整、状态为正常、明确未完成或请求超限时，单测未通过或未改动代码可获一次修订。如果文件已经合格但请求超限，仍需在第二次提交中限内完成。其余失败保留，不补跑。
5. [再次提交](../../scripts/agent-matrix/run-maintenance.mjs)保留同一目录，重开会话和配置。只报告未改源码、测试未全过或请求超限，不给测试名、错误内容或答案。每题按固定顺序轮换首发，至多两款并行。总用量包含第一轮、全部修订和失败，缓存读取已包含在输入中。命中率按总缓存读取除以总输入。缺任何计量时整组留空。

本地适配的五题只覆盖三个 Python 项目，公开问题可能被模型见过。环境、题目数量、工具、复查机制及计分条件与[官方评测](https://github.com/SWE-bench/SWE-bench)不同，不能据此换算成官方成绩。判定以测试观察到的行为为限，未审核补丁风格、算法复杂度或未覆盖的边界。

## 复算和重跑

只核对发布结果，用 Node.js 22 及以上版本即可。

```sh
node scripts/agent-matrix/maintenance.mjs
```

复跑使用 macOS arm64、系统 CPython 3.9.6、Git、uv、[九款客户端](../archive/agent-matrix.md#从头复现)和[还原构建](agent-reliability.md#还原实测源码)。在仓库根目录将公开数据下载至临时目录。原始问答、修复补丁和第三方仓库不包含在本项目中。依赖按指定版本安装到评测目录。若上游数据顺序或包内容变化，校验会拒绝运行。

```sh
d=.tmp/agent-matrix
mkdir -p "$d/maintenance"
for start in 0 200 300; do
  curl -fsSL "https://datasets-server.huggingface.co/rows?dataset=SWE-bench%2FSWE-bench_Verified&config=default&split=test&offset=$start&length=100" \
    -o "$d/verified-rows-$start.json"
done
python3 - <<'PY'
import json, pathlib, subprocess
cases = json.loads(pathlib.Path("scripts/agent-matrix/maintenance.lock.json").read_text())["cases"]
for name, meta in cases.items():
    target = pathlib.Path(".tmp/agent-matrix/maintenance") / (name + ".tgz")
    url = "https://codeload.github.com/" + meta["repo"] + "/tar.gz/" + meta["base"]
    subprocess.run(["curl", "-fsSL", url, "-o", str(target)], check=True)
PY
uv pip install --no-config --no-cache --python /usr/bin/python3 --no-deps --only-binary :all: \
  --target "$d/maintenance/packages" -r scripts/agent-matrix/maintenance.requirements.txt
python3 -B scripts/agent-matrix/maintenance.py prepare "$d"
python3 -B scripts/agent-matrix/maintenance.py verify "$d"
node --test scripts/agent-matrix/maintenance.test.mjs
node scripts/agent-matrix/run-maintenance.mjs
```

设置 `WORLDBASE_BENCH_BIN` 指向待复测的 CLI。下列命令使用本机已配置的 OpenCode Go 账户并产生模型用量。恢复时使用相同输出路径和 `--resume`，脚本核对版本与已写入的完整前缀。

```sh
out=$(mktemp -d .tmp/agent-matrix/repos.XXXXXX)
node scripts/agent-matrix/run-maintenance.mjs --live --opencode-auth --out "$out/first.jsonl"
```

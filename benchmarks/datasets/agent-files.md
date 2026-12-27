# 文件处理编程的首次交付

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-26 · macOS arm64 · OpenCode Go · `deepseek-v4.1-flash`

这组测试在隔离目录里运行生成的 Python 函数，检查它能否创建正确文件、读回数据、保留无关内容和处理异常。每题只启动一次。客户端提交的程序必须通过全部上游测试，同时满足交付范围、退出状态和用量记录要求。没有修订或按题挑选重跑结果。

## C38 的 11 道文件处理题

本组未保存逐次启动的 Codex 版本，详见[版本核对与适用范围](../METHODOLOGY.md#客户端版本核对)。

WorldBase C38 首交通过 5/11，与 OpenCode、ZCode CLI、Gemini CLI 和 Qwen Code 持平。Pi 为 4/11，最高的 Kilo Code 为 6/11。WorldBase 与 Pi 共同通过三题，WorldBase 单独通过 765 和 777，Pi 单独通过 854。九款均未通过 454、771、928 和 963。99 次启动都有完整计量。WorldBase 的总用量比 Pi 多 80,236 token，缓存命中率高 6.09 个百分点。

“文件通过测试”只统计验收程序通过的文件。首交分数还要求客户端按时正常结束，并满足交付与计量条件。

[逐题明细](../../docs/evals/agent-files-2026-12-26/comparison.csv) · [逐次请求用量](../../docs/evals/agent-files-2026-12-26/first.jsonl)

| Agent | 首交 | 文件通过测试 | 请求 | 总 token | 缓存命中率 | 未通过的题号和原因 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 5/11 | 5 | 45 | 209,465 | 70.87% | 454 (tests), 771 (tests), 800 (tests), 854 (tests), 928 (tests), 963 (tests) |
| Pi | 4/11 | 4 | 40 | 129,229 | 64.78% | 454 (tests), 765 (tests), 771 (tests), 777 (tests), 800 (tests), 928 (tests), 963 (tests) |
| OpenCode | 5/11 | 5 | 50 | 229,532 | 78.22% | 454 (tests), 765 (tests), 771 (tests), 800 (tests), 928 (tests), 963 (tests) |
| ZCode CLI | 5/11 | 5 | 39 | 307,579 | 71.58% | 454 (tests), 765 (tests), 771 (tests), 777 (tests), 928 (tests), 963 (tests) |
| Codex CLI | 4/11 | 4 | 36 | 420,693 | 87.08% | 454 (tests), 771 (tests), 777 (tests), 800 (tests), 854 (tests), 928 (tests), 963 (tests) |
| Gemini CLI | 5/11 | 5 | 33 | 280,325 | 72.47% | 454 (tests), 771 (tests), 777 (tests), 800 (tests), 928 (tests), 963 (tests) |
| Kilo Code | 6/11 | 6 | 51 | 320,797 | 75.67% | 454 (tests), 771 (tests), 777 (tests), 928 (tests), 963 (tests) |
| Qwen Code | 5/11 | 5 | 34 | 214,789 | 71.21% | 454 (tests), 771 (tests), 777 (tests), 800 (tests), 928 (tests), 963 (tests) |
| Kimi Code | 4/11 | 4 | 33 | 255,173 | 67.33% | 454 (tests), 765 (tests), 771 (tests), 777 (tests), 800 (tests), 928 (tests), 963 (tests) |

## 选题和环境检查

题目来自 [BigCodeBench-Hard v0.1.4](https://huggingface.co/datasets/bigcode/bigcodebench-hard/tree/298d2cc7b96612e15e47313c3603ee124cee0c1f/data) 的 Complete 格式。参见[上游项目](https://github.com/bigcode-project/bigcodebench)。从 148 个条目中挑选 12 个文件与数据处理案例，要求不依赖外部服务、第三方运行库或额外项目。一个案例在本机参考解自检时未通过，实测前已排除。最终 11 题共 65 个单测。样本按领域和环境兼容性选取，不能代表完整榜单。

| 题号 | 内容 | 上游单测 |
|---|---|---:|
| 19 | 按目录层级打包，避免把子目录文件装入归档 | 6 |
| 454 | 按扩展名移动文件，处理来源和目标目录 | 5 |
| 765 | 按清单检查文件状态并复制符合条件的文件 | 5 |
| 771 | 按模式匹配 CSV，生成新的输出文件 | 5 |
| 777 | 按命名规则选择压缩包并解压 | 5 |
| 800 | 读取、汇总和更新比赛统计表 | 5 |
| 854 | 全排列与逐项组合运算 | 5 |
| 906 | 识别已处理文件并归档 | 5 |
| 928 | 字符组合与映射 | 5 |
| 963 | 按扩展名和路径筛选归档内容 | 7 |
| 988 | 逐项判断目录项是否满足给定条件 | 12 |

**排除记录**　971 的参考解在 `test_case_6` 未通过。该断言要求创建时间不晚于修改时间。在本机四次诊断中，零字节文件返回的两个时间相差 17–35 微秒，顺序相反。保留原参考解、原断言和 12 题候选摘要，所有客户端都不运行 971。其余 11 题连续三轮全部接受参考解、拒绝未实现的原骨架。

## 统一条件

- [清单](../../docs/evals/agent-files-2026-12-26/manifest.json)固定 WorldBase C38、客户端顺序、数据版本和执行代码。所有客户端收到同一份 `solution.py`，含原函数签名、导入、文档和约定。要求只修改此文件，生成程序应执行的文件操作由验收端另行触发。客户端不接收测试、参考解或判题反馈。只准用本地文件工具。客户端间的工具差异见[隔离边界](../archive/agent-matrix.md#预算工具和隔离边界)。
- 每题每个客户端新建独立目录和配置，按题轮换启动顺序，至多两款并行。每次提交最多 720 秒、10 个请求，代理端每次请求输出最多 32,768 token，含推理。无累计 token 配额。报告的总 token 已含缓存读取，命中率按缓存读总量除以输入总量计算。缺少任意用量时不推算该组总量。超时后只等候已发出请求的计量，已启动的失败不补跑。
- [判题器](../../scripts/agent-matrix/files.mjs)拒绝额外文件、链接、非 UTF-8 和大于 64 KiB 的程序。候选代码、测试和参考实现都只在[独立的 Python 子进程](../../scripts/agent-matrix/file_sandbox.py)中执行。每次创建一个新的可读写临时目录，禁用网络，限制 CPU 时间、墙钟、单文件大小和内存。子进程没有模型密钥，不能访问客户端工作区。已用相邻目录的测试文件核对读写限制。
- 部分上游测试检查模拟对象的调用方式，同样的外部效果可能因实现不同而判失败。单测覆盖有限，客户端也可能在训练中接触过公开题。使用本地评分标准，结果不能直接与官方排名比较。

## 为什么第 454 题全部失分

九份提交的原始五项测试都未全过。评测后用保留的失败文件拆开重放，九份都通过其余四项，均未通过以模拟目录和移动函数检查调用的那一项。模拟用例替换了文件枚举、移动和路径存在判断，使用真实目录类型或文件类型检查的实现也可能失败。不能据此认定九个程序有相同缺陷。

另在新的临时目录下试了一次真实操作。要求只移动符合扩展名的文件，跳过同名目标，保留未匹配文件的内容，返回实际移动的完整路径，再跑一次不重复移动。参考实现与 WorldBase、Pi、OpenCode、Gemini CLI、Kilo Code、Qwen Code、Kimi Code 通过。ZCode CLI、Codex CLI 未通过。这是事后设计的一个场景，不改变原分数，也不说明其他输入都正确。

[子项与提交摘要](../../docs/evals/agent-files-2026-12-26/moves-454.csv) · [额外验证程序](../../scripts/agent-matrix/check_file_moves.py)

上表与这里的诊断使用同一批提交。公开数据包含 SHA-256 与判定，不再分发第三方原题或代码。若在本地复跑时用 `--keep-failures` 留下九份对应的失败文件，可运行 `python3 -B scripts/agent-matrix/check_file_moves.py 失败目录`。程序会核对原成绩，缺少文件或原始判定不同会终止。

## 两个可复现的失败

以下在首轮完成后用原文件诊断，未调用模型。两题在首轮都计失败。用例拆分和人工修改仅用于定位原因。

- **800，连续写入。** 五项测试在各自干净目录单跑均通过。在同一目录先跑第 2 项再跑第 3 项就失败。用一份临时文件写入 4 个进球和 1 次处罚，接着传入空数据，程序仍返回 4 和 1。换一个文件则返回 0 和 0。实现把上一次写入算进本次返回值，原断言要求当前批次的数值。题面同时提到从文件统计和更新文件，确有两种解读。

- **854，空输入。** 单独运行只有第 4 项失败。程序先做全长排列，再判断排列列表是否为空。空输入有一个长度为零的排列，因此这个分支没有执行。只在内存里把判断对象改成输入列表，同一套五项测试全部通过。[Python 排列语义](https://docs.python.org/3/library/itertools.html#itertools.permutations)

[原提交摘要与复核结果](../../docs/evals/agent-files-2026-12-26/trace-800-854.csv) · [沙盒诊断程序](../../scripts/agent-matrix/trace_file_cases.py)。程序只接受上述两份原提交的 SHA-256，避免将其他样本的结果混入这次诊断。

## 复查与复跑

离线核对已发布记录只需在仓库根目录运行 Node.js 22 及以上版本。

```sh
node scripts/agent-matrix/files.mjs
```

实测使用 macOS、CPython 3.9、[参测客户端](../archive/agent-matrix.md#从头复现)和[还原的 C38](../results/agent-reliability.md#还原实测源码)。不分发第三方试题。下列命令从公开数据服务取回指定版本，先验证选中条目的摘要，再运行参考解与负例。若上游内容变化，摘要校验会失败。`preflight` 可额外复查已排除的 971，可能返回非零状态。

```sh
d=.tmp/agent-matrix
mkdir -p "$d"
url='https://datasets-server.huggingface.co/rows?dataset=bigcode%2Fbigcodebench-hard&config=default&split=v0.1.4'
curl -fLsS "$url&offset=0&length=100" -o "$d/bcb-hard-0.json"
curl -fLsS "$url&offset=100&length=48" -o "$d/bcb-hard-100.json"
python3 scripts/agent-matrix/file_tasks.py verify "$d"
node --test scripts/agent-matrix/files.test.mjs
node scripts/agent-matrix/run-files.mjs
```

以下命令会使用本机 OpenCode Go 额度。请先设置 `WORLDBASE_BENCH_BIN`。保留原始记录，另选输出目录。中断后加 `--resume` 只会继续后续任务。

```sh
out=$(mktemp -d .tmp/agent-matrix/files.XXXXXX)
node scripts/agent-matrix/run-files.mjs --live --opencode-auth --out "$out/first.jsonl"
```

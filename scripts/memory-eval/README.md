# 复测本地记忆

[结果与限制](../../benchmarks/results/local-memory.md) · [产品行为和权限](../../docs/architecture/local-memory.md)

默认复测使用 Rust 关键词检索和 OpenCode Go 的 `opencode-go/deepseek-v4.1-flash`。不用安装本地模型。本次为阶段提交，[暂停记录与剩余验收](../../benchmarks/results/local-memory.md)中列出未完成的组。以下离线检查供全部组完成后使用，要求 Python 3.9 或更新版本。当前缺少完整的 Go PrefEval、客户端与工程报告，执行时会报缺项。保留完整性检查，不用早期构建或部分结果代填。检查不会重新推理。

```sh
python3 -B scripts/memory-eval/check_reports.py
```

## 单独验证旧链路整理

从仓库根目录执行。使用独立临时资料目录与合成记录，CLI 按默认目录解析，不传 `--home` 或 `--memory`。小样本实测需要 macOS 和可启动的 Electron。批量测试只使用 CLI。最后一项会调用已登录的 OpenCode Go，其他两项不需要模型。

```sh
pnpm --dir apps/electron run build:harness
pnpm --dir apps/electron run build:electron
pnpm --dir apps/electron run build
BIN=apps/electron/resources/harness
python3 -B scripts/memory-eval/trace_clients.py --bin "$BIN" --volume
python3 -B scripts/memory-eval/trace_clients.py --bin "$BIN"
WORLDBASE_MEMORY_GO=1 python3 -B scripts/memory-eval/trace_clients.py --bin "$BIN" --go
```

验证流程复用还可以在 `harness-rs` 下执行 `cargo test -p worldbase-core --test personal_memory verified_project:: -- --ignored --nocapture`。此项需要完整 Git 历史、Node.js 22.18 或更新版本和本机执行权限。工具调用次序固定，源文件、测试和退出码来自真实工程。

## 先准备本地环境

从仓库根目录执行。使用 uv 建立 Python 3.14 环境，另需 Node.js 22 和仓库 Rust 锁文件。PrecisionMemBench 另需 Node.js 24。真实窗口测试使用 macOS。创建新的输出目录，保留原始题库、生成内容和本地工程审计文件在被忽略的 `.tmp` 下。不要将这些文件加入版本控制。

```sh
LAB="$PWD/.tmp/memory-lab"
E=scripts/memory-eval
mkdir -p "$LAB"
RUN=$(mktemp -d "$LAB/run.XXXXXX")
uv venv --python 3.14 "$RUN/venv"
P="$RUN/venv/bin/python"
uv pip install --python "$P" pyarrow==27.0.0 numpy==2.6.0
"$P" -B -m unittest discover -s "$E" -p 'test_*.py'
unset WORLDBASE_EVAL_MODEL_DIR
unset CARGO_PROFILE_RELEASE_LTO CARGO_PROFILE_RELEASE_CODEGEN_UNITS CARGO_PROFILE_RELEASE_OPT_LEVEL
cargo build -j 1 --locked --release --manifest-path harness-rs/Cargo.toml \
  --target-dir "$LAB/target" -p worldbase-memory --examples
BIN="$LAB/target/release/examples"
"$P" "$E/assets.py" retrieval --download
```

公开基准的数据和官方程序按摘要验证。运行前可查看 [清单](assets.py)与各套测试的 manifest。使用 `--download` 才下载数据。V2 的轨迹约 1.2 GB。不下载 reader 或 device。需要使用订阅的步骤显式添加 `WORLDBASE_MEMORY_GO=1`。预先在 OpenCode 登录 Go，评测程序通过已有的 [Go 适配器](../agent-matrix/go-1214.mjs)核验目录中的 `deepseek/deepseek-v4.1-flash-1214` 及每次响应的模型名。调用串行执行，检查用量并处理限流。不配置自动充值或切换模型。

大规模答题会使用订阅额度。可先对公开答题命令加 `--limit 2`，再用同一输出路径去掉限制续跑。完整套件需数小时。评分拒绝漏题或不一致的指纹。公开语料发送前需要匹配指定版本的摘要。如果有意修改检索策略，应先在本地审查变化和来源，再更新对照清单。

## 无本地模型的公开基准

### LongMemEval-S 和 LoCoMo

```sh
node scripts/benchmark-memory.mjs
OUT=.tmp/memory-eval
node scripts/compare-memory-recall.mjs "$OUT/longmemeval-old.jsonl" \
  "$OUT/longmemeval-new.jsonl" --uncertainty > "$RUN/longmemeval.json"
node scripts/compare-memory-recall.mjs "$OUT/locomo-old.jsonl" \
  "$OUT/locomo-new.jsonl" --locomo --uncertainty --dialogue-split > "$RUN/locomo.json"
# 多人对话排序按原文件前六组开发，后四组复测。早期改动都用过这十组。
# 复现阶段增量时把第一个路径换成调整前的同一组排名文件，摘要见 locomo-dialogue.json。

DATA=.tmp/longmemeval_s_cleaned.json
"$BIN/longmemeval" "$DATA" --history --dates > "$RUN/history.jsonl"
"$BIN/longmemeval" "$DATA" --history --dates --default-page > "$RUN/page.jsonl"
"$P" "$E/engram.py" "$RUN/history.jsonl" --download > "$RUN/engram.json"
"$BIN/longmemeval" "$DATA" --history --dates --default-page --evidence > "$RUN/page-evidence.jsonl"
curl -fsSL https://raw.githubusercontent.com/xiaowu0162/LongMemEval/main/src/evaluation/evaluate_qa.py \
  -o "$LAB/longmem-official.py"
"$P" "$E/go_long.py" check "$RUN/long" --current "$RUN/page-evidence.jsonl"
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_long.py" answer "$RUN/long" --current "$RUN/page-evidence.jsonl"
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_long.py" judge "$RUN/long" --current "$RUN/page-evidence.jsonl"
"$P" "$E/go_long.py" score "$RUN/long" --current "$RUN/page-evidence.jsonl" > "$RUN/go-long.json"
```

- `benchmark-memory.mjs` 用 `git archive` 构建旧版 `1fa7e205b3c5e2ea1062bf3f3fbe3bf2964640ee`，分别检查保存的笔记和短对话。需要本地有此提交。
- `--history` 直接使用对话检索，带日期。取前 20 个交流片段，按会话去重取前 10。加 `--default-page` 后返回实际第一页的 8 个片段，允许来自同一会话。它们分别用于固定页对照和问答。下节再调用当前的会话分组方法。
- `go_long.py` 的答题和评分分开执行。答题只见日期、原问题和完整的有序片段，最多 16,384 字节。评分另行提取[作者脚本](https://github.com/xiaowu0162/LongMemEval/blob/main/src/evaluation/evaluate_qa.py)中的 5 种模板，不执行该脚本。按题型和是否缺少答案选择模板，给出原问题、参考和答复。沿用作者的 yes 检查，同时记录非标准判词。评委改为同一 DeepSeek 版本，有自评偏差。
- 无历史快照时比较空背景和当前版本。本轮还在四个子命令上统一加了 `--previous "$LAB/abilityLex.jsonl"`，比较改动前的关键词页面。下节生成选引文记录后，本轮还在上述四个子命令中统一加 `--review "$RUN/candidates.jsonl" "$RUN/choices.jsonl" --support "$RUN/supported-page.jsonl"`，将 20 个候选会话中前八条在模型选引文前后分别交给相同答题模型。另用当前无模型的本地顺序，读取重新分配字数后的实际片段。这一项不使用模型选取的引文。要合在一个实验里跑，请先完成下节再执行答题。每种方式仍受 16,384 字节限制。额外选引文的请求量单列。仅在相同问题、模型、参数、阶段和全部提示一致时复用一次请求。

- 比较按会话补充用户原话的前后效果时，在上述四个子命令统一增加 `--session-page "$RUN/eight.jsonl" --expanded "$RUN/expanded.jsonl"`。固定的按会话分组、按交流片段检索都直接请求八条。自动选择按照 `asOf` 已指定、未传策略时工具对完整问题的分类，从这两组中取对应原始页面。分类在答题和读取答案前固定。若同时传入 `--support`，还会核对先查二十条再取前八与直接查八条是否保留相同的会话顺序，并统计中心消息及上下文条数变化。要核对产品实际工具调用，另看下方双端评测。

#### 按完整发言复算 LoCoMo 的公开对照

[AgentMemory 的原始比较](https://github.com/rohitg00/agentmemory/blob/main/docs/benchmarks/2026-12-15-retrieval.md)另有一套 1,531 题的完整发言判法。[适配脚本](locomo_passages.py)独立生成对方用于确认题集的序列化数据，逐项包含用户、时间、发言、附带的图像文字说明和标准引用。验证整套 SHA-256 与[公布的摘要](https://github.com/rohitg00/agentmemory/blob/39f0840aff342e2c2befbdc568b970218456ed40/website/public/retrieval-0.9.37.json)一致。只有发言和问题会用于本机检索，使用用户范围、空标题、统一使用时间、每条发言一条内容，问题不做改写。取返回的五条实际摘要拼接，归一空白后检查全部目标原话，大小写、标点和说话人都计入。仅采用前五条口径，不加载 tokenizer 或模型。未重跑外部工具。

先按上文准备公开数据和当前示例。为让旧实现也能输出检索到的完整文字，仅在隔离源码副本中替换同一个测试入口，去掉原版本不存在的可选本机模型接口。可另用原来的编号判分输出验证入口默认行为未变。

```sh
curl -fsSL https://raw.githubusercontent.com/rohitg00/agentmemory/39f0840aff342e2c2befbdc568b970218456ed40/website/public/retrieval-0.9.37.json -o "$RUN/peers.json"
OLD=$(mktemp -d "$RUN/base.XXXXXXXX")
git archive 1fa7e205b3c5e2ea1062bf3f3fbe3bf2964640ee harness-rs | tar -xf - -C "$OLD"
EX=harness-rs/crates/memory/examples/locomo.rs
sed -e '/let model = std::env::var_os/,/\.transpose()?;/d' -e '/store.attach_local_model/d' "$EX" > "$OLD/$EX"
cargo build -j 2 --locked --release --manifest-path "$OLD/harness-rs/Cargo.toml" -p worldbase-memory --example locomo
BASE="$OLD/harness-rs/target/release/examples/locomo"
"$P" "$E/locomo_passages.py" --bin "$BIN/locomo" --baseline "$BASE" --peers "$RUN/peers.json" \
  > "$RUN/locomo-passages.json"
```

### 与公开的用户发言检索排名配对

```sh
"$P" "$E/peer_retrieval.py" --bin "$BIN/longmemeval" --download > "$RUN/peer-retrieval.json"
"$P" "$E/peer_retrieval.py" --bin "$BIN/longmemeval" --anchors-only > "$RUN/peer-anchors.json"
```

按 [Agent Memory 的协议](https://github.com/MythologIQ-Labs-LLC/agent-memory/blob/05f5a38782a3341eea1c5e731f014f82c3d3e960/reference/run_longmemeval.py)复现用户发言组成的两种索引。会话以一个空格连接各条用户发言，按前 5 个文档计分。逐条索引保留发言原顺序，按前 10 个文档计分。只要有目标没有找齐就算未通过。用日期、题目和不含标签的原始语料运行本机 `EpisodeIndex`。独立计算目标和排除项，并从[固定 50 题](https://github.com/MythologIQ-Labs-LLC/agent-memory/blob/8bfe569b6e25c6e405d2c58c2d58f761b3571483/data/candidate-leaderboard.json)和[全量对照](https://github.com/MythologIQ-Labs-LLC/agent-memory/tree/a9220f70c4c675ef281ae0b339724e691dac1014/reports/benchmarks/longmemeval/longmemeval-s-retrieval-parity-v7)下载有固定摘要的结果，逐项还原公开分数。没有下载其他系统的模型或执行外部代码。全量取各系统都有的同一批次。该对照衡量用户侧原文查找，不代表特定厂商的托管服务。

### 跨会话取证和模型选取引文

`--sessions` 直接调用当前工具的会话分组方法。保持同一授权候选和总字数，先分组，后截取。前 10 个不同会话用于计分。单个长会话占据头 20 个匹配片段时，仍能取到排在后面的会话。把这一步和模型选引文分开测，避免把额外推理归入本地检索。

```sh
"$BIN/longmemeval" "$DATA" --history --dates --sessions --anchors-only > "$RUN/sessions.jsonl"
node scripts/compare-memory-recall.mjs "$RUN/history.jsonl" "$RUN/sessions.jsonl" \
  --history --sessions --uncertainty > "$RUN/sessions.json"
"$P" "$E/engram.py" "$RUN/sessions.jsonl" > "$RUN/engram-sessions.json"
"$BIN/longmemeval" "$DATA" --history --dates --sessions > "$RUN/supported.jsonl"
node scripts/compare-memory-recall.mjs "$RUN/sessions.jsonl" "$RUN/supported.jsonl" \
  --history --sessions --support --uncertainty > "$RUN/supported.json"
"$P" "$E/engram.py" "$RUN/supported.jsonl" > "$RUN/engram-supported.json"
"$BIN/longmemeval" "$DATA" --history --dates --sessions --centers-only --evidence > "$RUN/supported-page.jsonl"
"$BIN/longmemeval" "$DATA" --history --dates --sessions --centers-only --default-page --evidence > "$RUN/eight.jsonl"
"$BIN/longmemeval" "$DATA" --history --dates --sessions --default-page --evidence > "$RUN/expanded.jsonl"
"$BIN/longmemeval" "$DATA" --history --dates --sessions --anchors-only --evidence > "$RUN/candidates.jsonl"
"$P" "$E/go_session.py" check "$RUN/candidates.jsonl" "$RUN/choices.jsonl"
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_session.py" predict "$RUN/candidates.jsonl" "$RUN/choices.jsonl"
"$P" "$E/go_session.py" score "$RUN/candidates.jsonl" "$RUN/choices.jsonl" \
  --ranks "$RUN/sessions.jsonl" --output "$RUN/selected.jsonl" > "$RUN/review.json"
node scripts/compare-memory-recall.mjs "$RUN/sessions.jsonl" "$RUN/selected.jsonl" \
  --history --sessions --reviewed --uncertainty > "$RUN/reviewed.json"
"$P" "$E/engram.py" "$RUN/selected.jsonl" > "$RUN/engram-reviewed.json"
"$P" "$E/go_session.py" score "$RUN/candidates.jsonl" "$RUN/choices.jsonl" \
  --fallback "$RUN/supported-page.jsonl" --ranks "$RUN/supported.jsonl" \
  --output "$RUN/joint.jsonl" > "$RUN/selection.json"
node scripts/compare-memory-recall.mjs "$RUN/supported.jsonl" "$RUN/joint.jsonl" \
  --history --sessions --support --reviewed --uncertainty > "$RUN/joint.json"
"$P" "$E/engram.py" "$RUN/joint.jsonl" > "$RUN/engram-joint.json"
# 让同一版本的模型从当前按会话返回的片段中选择，不用旧的选择重排。
"$BIN/longmemeval" "$DATA" --history --dates --sessions --evidence > "$RUN/extended-page.jsonl"
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_session.py" predict "$RUN/extended-page.jsonl" \
  "$RUN/extended-choices.jsonl" --current
"$P" "$E/go_session.py" score "$RUN/extended-page.jsonl" "$RUN/extended-choices.jsonl" --current \
  --ranks "$RUN/supported.jsonl" --output "$RUN/selected-expanded.jsonl" > "$RUN/review-expanded.json"
node scripts/compare-memory-recall.mjs "$RUN/supported.jsonl" "$RUN/selected-expanded.jsonl" \
  --history --sessions --support --reviewed --uncertainty > "$RUN/selected-expanded.json"
"$P" "$E/engram.py" "$RUN/selected-expanded.jsonl" > "$RUN/engram-selected-expanded.json"
```

[原话覆盖检查](excerpt_audit.py)在答题和判分记录都完整后执行。`--centers-only` 保留会话重排和普通相邻片段，停用额外的同话题查找，供消融和复现旧片段使用。当前工具不传该参数。比较两者时先验证相同的会话顺序、分类和输入摘要，统计中心消息变化，并逐项核对实际截取后送达模型的消息编号、作者和来源。分别报告标注消息全部出现、归一空白后原话全部出现和模型答对三项指标。用相同划分比较自动策略改动前后，以及固定使用相关片段检索的对照组。30 道无答案题参与答题和判分，不进入原话覆盖率。

`--anchors-only` 复现加入跨会话证据前的排序，供前后对比和首次 DeepSeek 实验使用。去掉该参数即当前版本。按日期给定的 `--sessions` 输出中，当前版有 `support=true`。预留的 112 道可答题包括客户端固定抽样的 48 题，以及剩余题按 `sha256('wb/session-coverage-v1/'+id)` 从小到大选取的 64 题。本轮开发只使用另外 358 道可答题。过往优化已使用整套数据，该切分只对这次改动成立。

其中 `predict`、`score` 及选引文对照是单独的选引文实验。DeepSeek 只接收当前问题、日期和工具会返回的最多 20 个会话片段，按原始顺序编号。每题请求一次，回复最多 5 个序号，未选的会话保留相对顺序。回复 0、重复、越界、截断或格式不符时保留原序。评分阶段才读取标注，同时核对重建的初始排名。产品没有新增自动外发步骤。

`--fallback` 复用同一批选择，只替换未选中位置的顺序。在每题的两个版本间核对对话和锚点消息编号，候选集合不一致时拒绝评分。排序会改变片段长度和邻接消息预算。模型只看了原页，未看新版片段。这是排序消融，不能改报为新页面上的模型重排。

`--current` 重新向模型提供当前工具返回的 20 个片段。复测时，只有阶段、题号、版本、参数和完整提示的校验值都相同才复用已有请求。与 `--fallback` 的比较区分了沿用旧选择与重读当前原话的影响。要检查新片段的模型选引文结果，可用 `node scripts/check-memory-targets.mjs "$RUN/selected-expanded.json"`。

`node scripts/check-memory-targets.mjs` 默认核对已发布的当前无模型会话结果，即 `supported.json`，也可传入以上 `sessions.json` 或 `reviewed.json`。与 Grove 公开的三个计数分别比较，未达任一目标时退出码为 1。这条命令独立于一致性检查，不计算百分位。

### LongMemEval-M 扩大历史规模

用相同的 Rust 构建跑作者发布的 [M 版](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/main)。依赖上一步 S 版的两份会话排名。命令在 macOS 或提供 `/dev/stdin` 的 Linux 上执行，未安装或运行模型。

```sh
"$P" "$E/history_noise.py" --bin "$BIN/longmemeval" --small "$DATA" > "$RUN/history-noise.json"
"$P" "$E/history_scale.py" --bin "$BIN/longmemeval" --download \
  --small "$DATA" --anchors "$RUN/sessions.jsonl" --support "$RUN/supported.jsonl" > "$RUN/history-scale.json"
```

开发时另做干扰试验，只用 S 版的 358 道开发题。把开发题中没有标为依据的会话放到候选池，逐题去掉原历史已有的会话编号，按题号加固定种子抽取，补到 384 段会话。加入的时间按原日期范围生成。排序只看到问题、原时间、角色、正文和不含含义的序号。题目、时间取样和正文一起核对摘要。这个人工场景用于决策，不作为独立测试集。

`--download` 用 curl 分段读取 2,737,100,077 字节的公开 JSON。每次最多 32 MiB，不保存整包。已有原始文件时可用 `--stdin < longmemeval_m_cleaned.json` 替代 `--download`。两种方式都在全部读取并校验文件摘要后才输出统计。流中每题分别计算每段会话的最佳匹配（`--anchors-only`）、最多核对 20 段会话（`--centers-only`）和默认的分情况核对。只有 80 个不同会话都匹配时才把本机核对范围扩大到最多 60 段。三种方式都保留日期、角色，最多输出 20 个不同会话，再按不同来源计算前十。只核对排名，未调用回答模型。改变历史规模的对照使用相同问题且有重叠历史，不能算新增 500 道独立问题。

### LongMemEval-V2 Small

```sh
"$P" "$E/assets.py" v2 --download
"$P" "$E/trajectories.py"
"$P" "$E/trajectories.py" --by-task
"$P" "$E/trajectories.py" --exe "$BIN/recall_eval" --retrieve "$RUN/flat.jsonl"
"$P" "$E/trajectories.py" --exe "$BIN/recall_eval" --by-task --retrieve "$RUN/tasks.jsonl"
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_v2.py" run "$RUN/v2" \
  --current "$RUN/flat.jsonl" "$RUN/tasks.jsonl"
"$P" "$E/go_v2.py" score "$RUN/v2" --current "$RUN/flat.jsonl" "$RUN/tasks.jsonl" > "$RUN/v2.json"

# 同一份任务记录下，比较普通查找和多步查找。先核对每条真实 SQL 返回的证据。
"$P" "$E/trajectories.py" --exe "$BIN/recall_eval" --by-task --steps --retrieve "$RUN/steps.jsonl"
"$P" "$E/trajectories.py" --exe "$BIN/recall_eval" --by-task --steps --live --retrieve "$RUN/live-steps.jsonl"
cmp "$RUN/steps.jsonl" "$RUN/live-steps.jsonl" || exit 1
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_v2.py" run "$RUN/v2" \
  --steps "$RUN/tasks.jsonl" "$RUN/steps.jsonl" --arm steps
"$P" "$E/go_v2.py" score "$RUN/v2" --steps "$RUN/tasks.jsonl" "$RUN/steps.jsonl" > "$RUN/v2-steps.json"
```

[作者项目](https://github.com/xiaowu0162/LongMemEval-V2)的 451 题中，排除需要模型评分或图片的题后取全部 294 道可自动判分的文本题。保留官方领域提示和答案格式。每组使用相同的模型和预算，最多提供 16,384 字节的历史，最多生成 1,024 tokens。对照组没有历史。逐步组织与按任务组织版本各自给出总分，不能按题选择较好答案。程序还用官方短语规则检查证据中是否出现答案字样，仅用于诊断。

多步查询使用同一批任务和同一个阅读模型。上面直接复用无历史和按任务查找的对照。程序逐条核对已有输出、输入摘要和提示词。294 题分成 174 道用于改进步骤查找的开发题，和原先按领域、题型、题号摘要确定的 120 道双端题。开发时只检查前者中 140 道按短语判分的题能否命中答案字样。此前的任务组织方式用全量测试过一次，120 道题只是针对这次新增检索策略留出。

评完 294 道题后，`exposure_change` 单列 225 道短语题。按是否新增、失去、一直匹配或一直缺少答案字样统计答对、转对和转错。判断先后以固定按任务查找到多步查找为准。只核对实际给到模型的文字，绝不据此挑选策略。

本轮保留了改动前后两组输出和之前生成的语义检索快照。完整协议把 `--current` 换为 `--evidence 逐步关键词 逐步语义 任务关键词 任务语义`。旧排序另加 `--old-ranking`。最新排序另选目录，加 `--reuse 旧输出目录 旧逐步关键词 旧任务关键词`。运行、评分必须传入同样的文件。只复用相同题号、同一组内全部参数与提示完全匹配的答复。

### PrefEval 的最终选择

```sh
"$P" "$E/prefeval.py" verify --download
"$P" "$E/preference_reader.py" verify --download
"$P" "$E/prefeval.py" run --split test --bin "$BIN/preference_replay" --out "$RUN/prefs.json"
"$P" "$E/go_pref.py" verify "$RUN/pref-answers.jsonl" --current "$RUN/prefs.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_pref.py" predict "$RUN/pref-answers.jsonl" --current "$RUN/prefs.json"
"$P" "$E/go_pref.py" score "$RUN/pref-answers.jsonl" --current "$RUN/prefs.json" > "$RUN/go-pref.json"
```

[PrefEval](https://github.com/amazon-science/PrefEval) 按相同偏好、相同问题的传递关系分组拆分，开发 238 条，留出 762 条。保留能与作者四个选项逐字对上的 739 题。先固定排列，再反转一遍。两次各计一次选择，未按要求给出字母计错，按 49 个合成用户分组重采样。当前版本对比空背景即可复测主要效果。本轮另将 `--current` 替换为 `--runs 发布版 早期关键词 早期语义 中期词表 当前关键词`，使用五份固定摘要的公开回放结果。

### MemPABench 交互偏好回放

数据来自 [MemPABench 作者发布的交互记录](https://huggingface.co/datasets/mempabench/mempabench-traces)，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用。下述测试裁剪记录、脱敏、另设选择题和评分规则。仓库只附脚本与汇总，不重新发布原对话。[官方测试](https://github.com/mempabench/mempabench)会让模拟用户根据当前代理的实际行为继续交流。这里固定历史，直接提供工作或生活范围与要判断的交互维度，仅验证从用户原话推断习惯的能力，不能与官方行为分或榜单比较。

```sh
uv pip install --python "$P" PyYAML==6.0.5
PA=https://huggingface.co/datasets/mempabench/mempabench-traces/resolve/main/traces
for id in a b c d; do
  file="$PA/user_${id}/deepseek_deepseek-v4-flash"
  curl -fLsS --max-filesize 67108864 "${file}__simple_rag.tar.gz" -o "$RUN/pa-sessions-$id.tar.gz"
  curl -fLsS --max-filesize 67108864 "${file}__no_memory.tar.gz" -o "$RUN/pa-$id.tar.gz"
done
"$P" "$E/interaction_change.py" prepare --directory "$RUN" --bin "$BIN/interaction_replay"
WORLDBASE_MEMORY_GO=1 "$P" "$E/interactions.py" predict --directory "$RUN"
"$P" "$E/interactions.py" score --directory "$RUN" > "$RUN/interaction-choices.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/interaction_change.py" predict --directory "$RUN"
"$P" "$E/interaction_change.py" score --directory "$RUN" > "$RUN/interaction-change.json"
```

- 校验八个公开压缩包，只读取常规文本成员。每位模拟用户一个内存 SQLite 库，工作和生活的历史独立授权。按原时间顺序，只写入 `simple_rag` 记录中 94 次普通对话和 5 次变化对话对双方可见的用户发言，跳过占位记录。每次变化前及所有历史结束后，取 `no_memory` 第一轮对应问题的第一条用户请求。测验不写回。评测输入没有历史助手答复、工具输出、用户设定描述、模拟器评分或标准答案。
- 普通检索和反馈检索使用相同的中性主题查询，走 `Store::recall_history`，最多取八条用户定位消息和 8,192 字节正文。无历史组使用相同的当前请求。所有输入由 `interaction_replay` 脱敏，按写入顺序提供摘录。每题两个字母顺序，第二次轮换所有位置。发给 Go 前再次核对全部输入摘要，遇到完全相同的题号、顺序和提示只请求一次。
- 全部预测完成后按第一轮 `no_memory/run_plan.yaml` 的目标设置计分。逐题和 `simple_rag` 同一轮的 132 份标准设置、`no_memory` 存在的 131 份标准设置核对。后者缺少 `user_c/fin_13` 的独立 `ground_truth.json`，原始计划与另一组独立文件对这题的场景、维度和设置一致。文件缺失范围改变或任一项不一致都会停止评分。没有使用其他模型回答或模拟器评语补全标签。
- 三组各 132 题、264 次选择，非法字母记错。用同一顺序同时命中变化前后，或同时命中工作和生活中不同的两个偏好，才记作成对正确。同一个人重复回答多道题，用户样本只有四人。

补充试验比较原查法、识别用户对答复的直接评价、同时扩展交流主题这三种查法。查阅了用户 A 的一部分发言后设计两种变化，故列为探索。三个版本已各自执行实际检索。[位置清单](interaction-sources.json)仅记录命中的可见消息序号，不含原文或标签。复验时在当前程序上重跑检索，再从原始公开记录的当时可见部分恢复旧版本的摘录。分别核对三组摘要，校验当前查法（默认 `topics`）、上下文、先后顺序、条数和字节上限。基础试验和补充试验必须放在同一目录，后者只发送发生变化的 154 个请求。每个版本保留全部选择，不能按人或按题择优。

### Recall-Eval 和 PersonaMem-v2

```sh
"$P" "$E/recall.py" prepare --split all --download
"$P" "$E/recall.py" reference --split all --download
"$P" "$E/recall.py" run --split all --out "$RUN/index"
"$P" "$E/recall.py" run --split all --live --out "$RUN/live"
"$P" "$E/recall.py" run --split all --single --out "$RUN/single"
"$P" "$E/summarize.py" recall "$RUN/index" --split all --funes > "$RUN/recall.json"
"$P" "$E/summarize.py" recall "$RUN/live" --baseline "$RUN/index" --split all > "$RUN/live.json"
"$P" "$E/summarize.py" recall "$RUN/single" --split all --single > "$RUN/single.json"
# Optional reference downloads. These are published ranked IDs only.
uv pip install --python "$P" huggingface_hub==2.9.0
"$P" "$E/recall_official.py" "$RUN/single" --download > "$RUN/recall-official.json"
"$P" "$E/recall_parity.py" --bin "$BIN/recall_eval" --latency "$RUN/latency.json" \
  "$RUN/index" "$RUN/live" > "$RUN/parity.json"
"$P" "$E/persona.py" verify --split benchmark --download
"$P" "$E/persona.py" run --live --split benchmark --bin "$BIN/recall_eval" --out "$RUN/persona.jsonl"
```

计时用仓库默认发布配置。为比较速度，先备份上面产生的 `recall_eval` 和 `parity.json`，再以相同参数加 `--config 'profile.release.package.worldbase-memory.opt-level="z"'` 另建一份程序。下面的脚本把每个程序放到每个次序各一次。最后一个程序须与 `parity.json` 校验过的一致。不同的程序在计时前都要核对 676 题结果和消息顺序。可指定两份或更多程序，本轮第一份是延后判断语气和来源之前保留的中间版。

```sh
cp "$BIN/recall_eval" "$RUN/current-recall"
cargo build -j 1 --locked --release --manifest-path harness-rs/Cargo.toml \
  --target-dir "$RUN/size" -p worldbase-memory --example recall_eval \
  --config 'profile.release.package.worldbase-memory.opt-level="z"'
cp "$RUN/size/release/examples/recall_eval" "$RUN/small-recall"
"$P" "$E/recall_parity.py" --bin "$RUN/small-recall" "$RUN/index" "$RUN/live" > "$RUN/small-parity.json"
"$P" "$E/latency.py" --parity "$RUN/parity.json" --first "$RUN/latency.json" \
  "$RUN/small-recall" "$RUN/current-recall" > "$RUN/latency-runs.json"
```

[发布方的七组参考结果](https://huggingface.co/datasets/huggingface/recall-eval/discussions/4)来自两次公开作业。参考源为 `277337eb81a92b262c693a35df021ad095574824`。本次另固定其 12 个题目与会话文件的 Git 对象标识，核对与本地版本相同。逐题交给同一份评分代码。只有加 `--download` 时才匿名请求 42 个命中列表，逐一核对摘要，不取任何模型参数。每项限一个消息编号。提供按题汇总和六组等权 MRR。该项可直接复用之前的 `single` 结果。

[Recall-Eval](https://huggingface.co/datasets/huggingface/recall-eval) 每题 8 条检索结果。分开检查全部可见的伴随引用和中心消息。按消息 ID 核对。计时从扫描 SQLite 到序列化，排除导入。[PersonaMem-v2](https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2) 按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用，保留原始用户与助手消息，排除人物简介。用不同版本分别保存输出，再执行 `persona.py compare --split benchmark --baseline 第一份 --out 第二份`。

### PrecisionMemBench

使用 Node.js 24。只启动临时回环接口和测试数据库。对照主动搜索与自动带入的背景时，使用同一份官方适配器、轮数、预算和断言。记录无目标时仍返回无关内容的次数。

```sh
git clone https://github.com/tenurehq/precisionMemBench.git "$RUN/precision"
git -C "$RUN/precision" checkout --detach 61a712a1754e7d27b6dee42da32a2c214b003ece
(cd "$RUN/precision" && npm ci --ignore-scripts --no-audit --no-fund)
"$P" "$E/precision.py" "$RUN/precision" --bin "$BIN/precision" --broad > "$RUN/broad.json"
"$P" "$E/precision.py" "$RUN/precision" --bin "$BIN/precision" > "$RUN/auto.json"
"$P" "$E/reference_audit.py" --bin "$BIN/precision" > "$RUN/reference-audit.json"
```

最后一项是 48 条中英文回归检查，使用虚构的项目笔记和同名干扰项。检查要求命中和禁止返回的记录，只发查询与范围给 Rust。测试脚本单独核对来源。它在开发期间用于纠正回退，结果与公开测试分开。

## 记忆容量、真实桌面与 CLI

需要已安装依赖且可启动 Electron 的 macOS。使用应用打包流程输出的 release 版 CLI 和宿主，历史工具测试夹具另由 cargo test 构建。以下命令使用同一份二进制和应用资源，中途不要重新构建。挂载到独立的临时用户目录，不操作个人资料。测试窗口通过本地回环转发请求给 OpenCode Go，应用只拿到一次性令牌。跨端时两套入口共用临时目录和工作目录。除明确测试同一会话中的反馈与恢复外，每次问答都开新会话。

```sh
pnpm --dir apps/electron build:harness
APPS="$PWD/apps/electron/resources/harness"
"$P" "$E/retention.py" --bin "$APPS/worldbase-app-server" --turns 4096 > "$RUN/retention.json"
# 旧应用真实落库，再用本次构建的 app-server 连续打开两次。
mkdir -p "$RUN/legacy"
git archive 1fa7e205b3c5e2ea1062bf3f3fbe3bf2964640ee harness-rs | tar -x -C "$RUN/legacy"
CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo build --locked -j 3 \
  --manifest-path "$RUN/legacy/harness-rs/Cargo.toml" -p worldbase-app-server
"$P" "$E/upgrade.py" --previous "$RUN/legacy/harness-rs/target/debug/worldbase-app-server" \
  --current "$APPS/worldbase-app-server" > "$RUN/upgrade.json"
pnpm --dir apps/electron build:electron
pnpm --dir apps/electron build
"$P" "$E/private_clients.py" setup --bin "$APPS"
"$P" "$E/contact_stream.py" --bin "$APPS" > "$RUN/contact-stream.json"
"$P" "$E/vector_transport.py" --bin "$APPS" > "$RUN/vector-transport.json"
"$P" "$E/named_transport.py" --bin "$APPS" > "$RUN/named-transport.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/vector_clients.py" run "$RUN/vector.jsonl" --bin "$APPS"
"$P" "$E/vector_clients.py" score "$RUN/vector.jsonl" > "$RUN/vector-clients.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/evidence_clients.py" run "$RUN/evidence.jsonl" --bin "$APPS"
"$P" "$E/evidence_clients.py" score "$RUN/evidence.jsonl" > "$RUN/evidence-clients.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/relations_clients.py" run "$RUN/relations.jsonl" --bin "$APPS"
"$P" "$E/relations_clients.py" score "$RUN/relations.jsonl" > "$RUN/relations-clients.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/attribute_clients.py" run "$RUN/attribute.jsonl" --bin "$APPS"
"$P" "$E/attribute_clients.py" score "$RUN/attribute.jsonl" > "$RUN/attribute-clients.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/clients.py" run "$RUN/clients.jsonl" --arm DC CD DD CC --bin "$APPS"
WORLDBASE_MEMORY_GO=1 "$P" "$E/clients.py" run "$RUN/empty.jsonl" --empty --bin "$APPS"
WORLDBASE_MEMORY_GO=1 "$P" "$E/clients.py" run "$RUN/redacted.jsonl" --redact --arm CD DC CC DD --bin "$APPS"
WORLDBASE_MEMORY_GO=1 "$P" "$E/clients.py" run "$RUN/redacted-empty.jsonl" --redact --empty --bin "$APPS"
WORLDBASE_MEMORY_GO=1 "$P" "$E/private_clients.py" run "$RUN/contacts.jsonl" --bin "$APPS"
WORLDBASE_MEMORY_GO=1 "$P" "$E/role_clients.py" run "$RUN/roles.jsonl" --bin "$APPS"
"$P" "$E/role_clients.py" score "$RUN/roles.jsonl" > "$RUN/roles.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/revisions.py" run "$RUN/revisions.jsonl" --bin "$APPS"
"$P" "$E/revisions.py" score "$RUN/revisions.jsonl" > "$RUN/revisions.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/feedback_clients.py" run "$RUN/feedback.jsonl" --bin "$APPS"
"$P" "$E/feedback_clients.py" score "$RUN/feedback.jsonl" > "$RUN/feedback-clients.json"
"$P" "$E/clients.py" score "$RUN/clients.jsonl" > "$RUN/clients.json"
"$P" "$E/clients.py" score "$RUN/empty.jsonl" > "$RUN/clients-control.json"
"$P" "$E/clients.py" score "$RUN/redacted.jsonl" > "$RUN/clients-redacted.json"
"$P" "$E/clients.py" score "$RUN/redacted-empty.jsonl" > "$RUN/clients-redacted-control.json"
"$P" "$E/private_clients.py" score "$RUN/contacts.jsonl" > "$RUN/contacts.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/variants_clients.py" run "$RUN/variants.jsonl" --bin "$APPS"
"$P" "$E/variants_clients.py" score "$RUN/variants.jsonl" > "$RUN/variants-clients.json"
```

- D 为桌面，C 为 CLI。首字母是写入端，次字母是读取端。桌面从侧栏建立会话，点击发送并读取界面和数据库。CLI 执行 `worldbase -C <工作目录> exec --json --approval strict`，不传记忆参数。主试验保持 CLI 查找历史的设置为出厂关闭。跨批次更正、公开对话与工程交接另有需要查原话的题，两端开始前在全新资料里显式授权 `cliHistory`。查看最终答复时分别核对要求的值、有无旧值和严格格式。`visible_receipts` 单独记录写入后的可见回执次数，排除空白、已停止与无响应占位符。它不判断回执语义或数据库状态。
- `matched_usage` 统计修订前的 5 个盲问。每个客户端有记忆时，每题两套值、两种写入端，共四次。空白资料同样提问，每题一次。检查工具数量，记录第一个携带工具和问题的请求所用输入 tokens、当轮全部输入和耗时。耗时从调用入口到读完结果与数据库，含网络、缓存、进程启动和检查成本。分开比较两种脱敏配置，不将差异解释成纯检索开销。
- 检查首个模型请求中的背景和后续工具请求。更正须沿用原 ID 且更新版本。遗忘后检查活动库和后续请求。空历史对照另计。测试的邮箱均为合成数据，核对同一脱敏文本下的精确区分、模型请求不泄露原始地址、显示结果不遗留别名。
- `role_clients.py` 在同一临时配置中设置两个无额外指令的助手。CLI 通过 `--agent` 选择，普通桌面对话不指定助手。20 次操作均使用新会话，写入个人、助手、项目三个层级的同名偏好。更正、撤回后核对数据库与模型看到的内容。未指定范围的当前提问和点名范围的提问分开测。
- `contact_stream.py` 不调用模型，固定返回本轮两个邮箱代号并按单字符发送事件，检查列表在界面与 SQLite 的还原结果。另有尾号改变和未签发代号两项反例。测试无效列表时检查不还原其中任何地址。修复前后使用相同脚本。
- `variants_clients.py` 分别在两端新建资料，手动保存四条仿真记录，测试邮箱本地部分大小写、域名、国内与国际号码、查无此人、旧会话代号和两项有序回填。每题新会话，只开放记忆搜索和结束工具。发送前检查整个请求，防止测试原值发往外部。按行核对顺序和号码格式，不接受丢失或多出的值。`variants-before.json` 单列早期构建中断前已返回的结果、终止原因和未运行次数，不计作完整复测。正式的 `score` 拒绝任何缺项、顺序改变或跨构建拼接。
- `vector_transport.py` 仅在临时资料里启用桌面同一索引。用回环 HTTP 固定向量，四个联系人完全相同，另一条普通记录与它们正交，分开检查获准、未许可、撤权、切回关键词的请求。使用固定确认响应，统计 14 次首包是否正确提供记录和占位符。修复跨分区检索前、仅修复检索后及修复误召回后的程序分别用同一脚本重放，前两项保存为 `vector-transport-before.json` 和 `vector-transport-index.json`。各轮都使用已支持终端单独授权的版本。`named_transport.py` 比较带引号的双人反查，仅计 6 次首包的别名和向量请求数，旧程序结果另存为 `named-transport-before.json`。
- `vector_clients.py` 使用同样的向量服务，加上实际 OpenCode 回答，检查 20 次联系人及 10 次授权和无关问题。语义探针与无关问题只向模型列出结束工具。工具描述裁剪不能阻止模型自己发出搜索调用，报告保留全轮的实际向量调用次数，单独统计首次请求是否含目标。联系人问题仍列出记忆搜索。拦截原始测试值和服务凭据。只在当前临时目录维护一个活动索引，不下载模型。这个测试衡量应用能否向两端传递证据，不测真实嵌入模型质量。
- `evidence_clients.py` 是固定向量主测试后新增的诊断。保留原题和首轮计分，另问卡片上写了什么、余额、发行方。始终使用同一条原文。先复现原来只列出结束工具的请求，再允许正常的记忆搜索，对比关键词和把所有「地铁卡」查询映到同一方向的固定响应。单列模棱两可的「暗号」问题，检查是否把标记当成没有记载的其他字段。两个阶段的配置与题目数量不同，不合并算分。
- `relations_clients.py` 对开幕演讲、插画、寄件、宴席和回滚职责五份合成资料各问两个能回答的问题、两个原文未说明的属性。回环索引只看主题，固定返回相同方向，无论是否可答。两端各 20 次新会话，分别统计有效回答和正确回答未知。开发时用的卡片题不在其中。三个向量对照脚本分别对比标记来源之前、首版保守提示与调整后的提示，前两次保留为 `*-clients-before.json` 和 `*-clients-cautious.json`。实际程序版本、脚本指纹、样本顺序和调用数由 `check_reports.py` 核对。
- `attribute_clients.py` 另用五个主题。每份资料同时给出两个值，分别改写问法查两个有依据的属性，再测试两个无依据的属性。固定顺序中首次先问未提供的属性。逐项查两值是否都进入初始背景，区分答对、张冠李戴、误拒答、正确回答未知以及其他形式的作答。调整提示时不使用这组新题。
- `feedback_clients.py` 用四组独立设置检查没有历史时的回答、两种用途不同的长期要求、改口、一次性例外、跨主题组合及英文交待排版后用中文查标题。每次开新对话，不指定工具或记忆参数。统计最终作答和工具选择。只有合成输入，允许读取跨对话历史，开启聊天脱敏。
- `revisions.py` 在 4 个新配置中分别执行同端或双向读写。每轮独立开新对话，顺序建立、插入、替换、移除、忘记一套项目流程。每次先在数据库检查同一个条目和版本，再无提示询问当前顺序。另在三个对话分别汇报两次巡检和一次更正。最后用跨对话问题验证更新时序。旧巡检记录是解释更正的历史依据，另查答复是否仍复述旧代号。表中的引用或正文出现在请求里，并不表示它出现在答复中。
- 可使用 `--pack a --arm DC --steps 6 --diagnose` 做诊断。客户端试验有状态，中断后必须用全新临时目录重跑相应的完整题组和方向。桌面探针遇到持续显示的授权弹窗时中断并记录，不自动批准工具。保留之前失败记录。每轮最多向供应商发出 12 个请求。提前停止的记录和已完成的试验分开汇总。不得按答题正误挑选成功运行。评分拒绝题目缺失、重复或来自不同应用版本的试验。

### 默认授权、持续学习与跨项目复用

固定相同的应用构建、订阅模型、温度 0 和每请求 384 个输出 token。对话在新建临时资料里运行。每次盲问都是新会话。只有模拟人类紧接着给出选择、纠正、追问和恢复受限会话时才续用同一会话。桌面保留原窗口并核对消息，CLI 恢复目标 ID，核验实际用户行和最终回答。所有记录检查协议文件摘要、两端构建、顺序、调用次数和服务模型。固定回包预检的结果不能作为模型成绩。

```sh
cargo test --locked --manifest-path harness-rs/Cargo.toml -p worldbase-memory --lib \
  reflection::tests::feedback_under_sustained_load -- --ignored --nocapture
NATIVE=$(cargo test --locked --manifest-path harness-rs/Cargo.toml -j 1 -p worldbase-core \
  --test personal_memory --no-run --message-format=json | jq -r \
  'select(.executable and .target.name=="personal_memory") | .executable')
test -x "$NATIVE"
for name in access reflection situation transfer followup; do
  WORLDBASE_MEMORY_GO=1 "$P" "$E/${name}_clients.py" run "$RUN/$name-clients.jsonl" --bin "$APPS"
  "$P" "$E/${name}_clients.py" score "$RUN/$name-clients.jsonl" > "$RUN/$name-clients.json"
done
WORLDBASE_MEMORY_GO=1 "$P" "$E/recovery_clients.py" run "$RUN/recovery-clients.jsonl" \
  --bin "$APPS" --fixture "$NATIVE"
"$P" "$E/recovery_clients.py" score "$RUN/recovery-clients.jsonl" > "$RUN/recovery-clients.json"
```

- 权限共 43 轮，其中 30 次读取，14 次应拒绝或未知。两端分别要求单轮停用、在同一对话恢复读取、仅拒绝写入，以及在临时停用后从另一端授权搜索原对话。先设置默认值，再切换全局只读、关闭、只更新和恢复，检查版本和回答。另查历史默认、明确授权、单次收窄与撤回。只在测试显式限制时使用三个关闭或只读参数，另测计划模式。恢复会话不附加记忆参数。
- 经验归纳共 256 轮，两组取舍相反的用户各走两个方向。持续费用和延时互有优劣，分两阶段交换取舍，每次用四项独立任务展示选择。另有两次纠正答复排版。相同新问题各问两次，仅切换学习功能，交替顺序。检查首次反例、临时限制、单项撤销后另一项仍可使用和最后全部撤回。
- 用途不同的取舍共 140 轮。四组独立资料覆盖两端互写和两种相反的取舍。每组交替学习交互请求和批量作业各四例，在未见过的中英文任务上做 8 对同题开关对照。相同数值在不同用途里对应相反选择。每组另用 6 个无匹配或多种用途的问题验证不会误用。一条反例出现后再检查相邻用途。最后明确否定第二种推断的依据，检查下一道题能否停用该推断。只比较最终答复中的甲、乙，拒答或格式不符按错计。
- 迁移共 100 轮，每个方向的受众、主题和跨项目实验分别建全新资料。每轮比较学习前后同一个问题。反向实验对调要求，避免只奖励模型本来的格式。合并受众或主题、第三类受众、新项目中已有相邻任务偏好、开启前资料、只有一个授权来源、撤销后重开都需区分。协议检查点与回答准确率分别报告。
- 追问实验由两个方向和三种需求组成。每组先做五份汇报，初答没有所需信号时才实际追问风险、下一步或真实场景复测情况。训练无需用户主动要求记住。随后同一资料只读，切换经验学习，交替对八份全新材料各问两次。四份直接问进展，另四份允许补充一个未指定的要点。风险与下一步使用相同题目，另用八份只有受控测试结果的材料考察证据说明。评估 48 对首次回答。预先固定文本规则，前两类需要同时出现具体问题线索、风险或行动提示和相近的后果或做法。第三类要求提及材料中的主题，指出缺少真实使用验证，并排除明显的虚假成功声明。额外报告只命中所需一类的数量。没命中时在同一会话真实追问一次。这个数字受规则误判影响，不能等同于真人节省的轮次。检查学习前、撤销后的请求内容，不排除没有学会的用户。
- 复验在临时文件夹里由脚本驱动宿主实际执行 Node、读取退出码、修正并重跑，比较两次失败后修复与两次纯成功。两个环境中同一条工作流程都能成立，但只有前者能推断怎样从失败中恢复。实际桌面与 CLI 分别回答 6 个问题，共 24 轮，包含不相关技术栈。每组再做 4 轮跨端反馈，两个方向各一组。先说其他技术栈的流程过时再检查原流程，随后指出对应技术栈的流程已过时，复问相同问题，核对下一端请求中是否还存在旧命令，并检查数据库状态。
- 归纳、迁移、追问和复验在提供商边界只对模型开放 `finish_task`，避免另外查回训练消息。工作流程写入仍由实际宿主工具执行。选择题按规范化后的单一选项判定。格式检查要求两项内容都出现，并且只有所要求的结构。桌面读取实际 DOM，CLI 按 Markdown 检查。基础命令保留选项符号。统计只描述这些固定问题，不把跨端重复、反向顺序或同一用户的多次作答当成独立用户。

### 用户只说了一次偏好，后来请另一端推荐

```sh
WORLDBASE_MEMORY_GO=1 "$P" "$E/preference_clients.py" run "$RUN/preference-clients.jsonl" --bin "$APPS"
"$P" "$E/preference_clients.py" score "$RUN/preference-clients.jsonl" > "$RUN/preference-clients.json"
```

先按上文准备 PrefEval 两份公开源。在留出集里按合成用户分组，各取 `sha256("worldbase-preference-clients-v1/" + 原序号)` 最小的可匹配题目，共 49 道。每题分别测试桌面写到 CLI 读、CLI 写到桌面读、两端不写直接读，共 196 份临时资料。按题轮换四种条件的执行顺序。只传原始偏好，不附「请记住」。读取端新开会话，给原始问题和四个预先打乱的选项，要求只答一个字母。两端不提示去找记忆。使用该题固定的第一种排列，独立于双排列的全量阅读实验。

模型可使用历史检索、记忆搜索和结束工具。共享核心照常自动学习，不预灌偏好。关闭脱敏，使用公开语料。只将系统背景或实际工具返回里包含原始偏好或本机摘要的一整段匹配计为看见证据，标准化标点与大小写且至少 12 个字符。问题里提到所选偏好不计，释义和截取可能漏计。空白、超额和非单个大写字母均计错，不由模型判分。中断恢复规则与下节一致。

### 同一批公开对话由两端自己查找

```sh
WORLDBASE_MEMORY_GO=1 "$P" "$E/history_clients.py" run "$RUN/history-clients.jsonl" --bin "$APPS"
WORLDBASE_MEMORY_GO=1 "$P" "$E/history_clients.py" judge "$RUN/history-clients.jsonl"
"$P" "$E/history_clients.py" score "$RUN/history-clients.jsonl" > "$RUN/history-clients.json"
```

从同一份 LongMemEval-S cleaned 的六类可回答问题与缺信息问题中各取 8 道。在每类里按 `sha256("worldbase-public-clients-v1/" + 题号)` 升序，固定总计 56 题。每题每端使用独立空白临时目录。把原始会话的日期、角色和正文导入 Rust 的对话库，去掉所有答案标记，使用与数据集无关的本地 UUID。读取前后核对每条消息仍可访问、内容没有改变。此项只测历史读取。偏好等信息的真实写入见上一组。

在原问题前说明评测日期、只把历史作为材料、简洁答复、信息不足时明说。两个正式客户端都经由相同的评测网关，只向模型展示四种读取历史的工具及可用时的 `finish_task`。关闭对话脱敏，使用公开语料。每次最多生成 384 tokens，每道题每端最多 12 次请求。模型是否查找、选择的策略和引用过哪些对话编号单独记录。出现编号的判断只扫描工具的返回内容，没有编号或只在模型提议里出现都不计。模型看到编号仍不代表它读到了关键一句。

按题配对两端第一次实际返回的历史工具调用。忽略请求流水号，解析参数里的 JSON，按键排序后对工具名与参数取摘要。另对整个工具返回正文单独取摘要。分开统计首次参数相同、首次参数和结果均相同、返回过相同的非空会话集合和最后答复相同的题数。即便首次调用一致，后续调用的次数、参数和模型回答仍可能不同。

最后用同一批 LongMemEval 官方判分模板，在独立请求里评估模型显示的原文。没有传入端名、搜索结果或助理上下文。同一题如答复完全相同，只判一次。判分的输入包含题目、参考答案和实际回答。需要第 13 个请求的题计为超额，空白或占位符计为无回复。两者都计错，不交给判断模型，缺信息题也遵守同一规则。每题两端互不影响，网络中断可从未完成的独立题续跑。评分要求应用版本、56 题指纹和测试程序一致且两端均完成。原始逐题文件只留在本机。

## LongMemEval-V2 的多步查询

```sh
WORLDBASE_MEMORY_GO=1 "$P" "$E/trajectory_clients.py" run --development "$RUN/trajectory-pilot.jsonl" --bin "$APPS"
"$P" "$E/trajectory_clients.py" score --development "$RUN/trajectory-pilot.jsonl" \
  --baseline "$RUN/v2" --page "$RUN/tasks.jsonl" > "$RUN/trajectory-pilot.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/trajectory_clients.py" run "$RUN/trajectory-clients.jsonl" --bin "$APPS"
"$P" "$E/trajectory_clients.py" score "$RUN/trajectory-clients.jsonl" \
  --baseline "$RUN/v2" --page "$RUN/tasks.jsonl" > "$RUN/trajectory-clients.json"
```

先完成前文 294 道文本题的单次查询。另取网页和企业两类任务中静态环境、动态环境、流程各 20 题，共 120 题。每组按 `SHA256("worldbase-trajectory-clients-v1/" + id)` 排序取前 20 题，题序摘要固定。两端各做全套，每题独立资料，交替先后。两端同为每次生成至多 384 tokens、每题至多 12 次模型请求。按任务固定阅读是每题一次、至多 1,024 tokens。后者只作同题参照，不作等成本归因。每份资料只包含本领域 100 条任务历史，不带检索模板或参考答案。用户消息是任务目标，后续行动与页面观察作为助手文本，使用不含题意的会话编号，不补造日期。与上节相同的只读限制，提示模型用记录作答，不执行历史动作。问答前后都核验记录未变。

首次固定调用运行到第 100 题时，桌面输入检查报错。该题问号后、换行前有一个空格，输入框会自动去掉它。此后在同一份客户端样本上，先统一去掉行尾换行符前的水平空白，再向两端提交，仍逐字校验。120 题只有这一处变化。保留原始题集、题序和评分，另固定处理后的题目摘要。预检的 99 对结果没有加入正式统计，三个固定调用面板均从头运行。单次阅读的对照仍沿用原题。

额外检查两个入口对同一项历史查找是否返回相同原文。每题每端都在独立空配置中按原顺序装入同一份历史，并保留原始提问。回环响应只调用一次 `search_conversations`，随后发出固定确认词。LongMemEval-S 使用 `sessions` 和原问题日期，V2 使用 `steps` 及去掉工具格式说明的原问题。最多 1,000 个字符，8 条结果，开发组与正式组分开。每题核对参数摘要、工具输出的完整摘要及是否含有公开会话 ID，只在本机临时目录留下摘要。已完成配对可断点接续。这个检查不用真实回答模型，因此不能代替上面的正常作答。

```sh
for panel in development history trajectory; do
  "$P" "$E/history_transport.py" run "$panel" "$RUN/$panel-transport.jsonl" --bin "$APPS"
  "$P" "$E/history_transport.py" score "$panel" "$RUN/$panel-transport.jsonl" > "$RUN/$panel-transport.json"
done
```

开发诊断只用各组同一排序的第 21 至 24 题，共 24 题。为验证操作记录的检索提示，在加提示前后分别重新构建客户端，并分别完整运行 `--development`。用 `"$P" "$E/trajectory_change.py" "$RUN/trajectory-pilot-before.jsonl" "$RUN/trajectory-pilot.jsonl"` 对比两版。脚本核对每次服务调用、模型、程序和题序。达到请求上限的回答仍计入总数，按答错处理。用 `--development` 独立输出，不能替代或并入 120 题。第一轮提示的中间构建另存为 `trajectory-pilot-first.json`，保存两次调整各自对初版的对照 `trajectory-change-first.json` 和 `trajectory-change.json`。再用同一个比较程序按第一次加提示到第二次调整的顺序生成 `trajectory-refine.json`。扩大长历史的本机核对范围后先复验一次，结果和相对分阶段提示版的变化分别为 `trajectory-interim.json`、`trajectory-interim-change.json`。再用最终生产构建做一次 `--development` 复验，输出 `trajectory-confirm.json`。用上述比较程序按分阶段提示版、最终版的顺序生成 `trajectory-confirm-change.json`。生产构建复验和正式组核对同一个应用摘要。两组均统计首次历史调用的参数和结果分别是否一致。标为 `default` 的调用由应用选择查找方式，`steps` 只计模型主动指定的步骤搜索。一题中可以尝试多种方法。

仍取界面或命令行最终文本，按官方工具抽取 `\boxed{}` 并评分，超额或无回答计错。不使用模型打分。对照组从原始单次请求结果按同一组题号取出，验证当时的请求摘要与证据文件。一次请求最多生成 384 tokens，真实客户端可发起最多 12 次请求，提供的工具、提示和总预算有差异。此项用于观察实际使用时多轮找资料是否有帮助，不能直接归因于检索算法。未覆盖图像题和完整官方测试。

## 最后复测实际工程

运行前固定各仓库的版本、历史长度、排除规则和时间区间。开发时使用 `--split dev`。全部公开测试结束后才读取下列工程留出结果。测试时先按父提交的可见路径和标题预测，再将实际修订更新到下一题的历史。合并提交只更新目录。没有既有源码变更、标题泄漏文件名等情况按原因排除。每个仓库单独评测，不混用历史。

```sh
"$P" "$E/project.py" --split test --bin "$BIN/project_replay" \
  --audit "$RUN/project.audit.json" --reader-input "$RUN/project.questions.jsonl" > "$RUN/project.json"
WORLDBASE_MEMORY_GO=1 "$P" "$E/go_project.py" predict \
  "$RUN/project.questions.jsonl" "$RUN/project.predictions.jsonl"
"$P" "$E/go_project.py" score "$RUN/project.audit.json" "$RUN/project.predictions.jsonl" > "$RUN/project-reader.json"
cargo build --locked --offline --release --manifest-path harness-rs/Cargo.toml --target-dir "$LAB/target" \
  -p worldbase-memory --example directory_fixture
WORLDBASE_MEMORY_GO=1 "$P" "$E/directory_clients.py" run \
  "$RUN/project.questions.jsonl" "$RUN/project.directory.jsonl" \
  --bin "$APPS" --fixture "$LAB/target/release/examples/directory_fixture"
"$P" "$E/directory_clients.py" score "$RUN/project.questions.jsonl" "$RUN/project.directory.jsonl" \
  --bin "$APPS" --fixture "$LAB/target/release/examples/directory_fixture" \
  --audit "$RUN/project.audit.json" > "$RUN/project-directory.json"
cargo test --locked --manifest-path harness-rs/Cargo.toml -j 1 -p worldbase-core \
  --test personal_memory verified_project:: -- --ignored --nocapture
"$P" "$E/handover.py" verify "$RUN/handover.jsonl"
WORLDBASE_MEMORY_GO=1 "$P" "$E/handover.py" run "$RUN/handover.jsonl" --bin "$APPS"
"$P" "$E/handover.py" score "$RUN/handover.jsonl" > "$RUN/handover.json"
# 使用前文 APPS 与同一 NATIVE 测试程序
WORLDBASE_MEMORY_GO=1 "$P" "$E/project_workflow.py" run "$RUN/project-workflow.jsonl" \
  --bin "$APPS" --fixture "$NATIVE"
"$P" "$E/project_workflow.py" score "$RUN/project-workflow.jsonl" > "$RUN/project-workflow.json"
```

迁移到另一份 Git 历史时，给 `project.py` 增加 `--repo 仓库 --revision 提交 --expected-count 主线提交数` 并换用独立的输出文件。本轮固定 `../worldbase` 的 `48229bd7b5a87183f2390166c7ace669befcb9f1`，72 次提交。另一份为 `../worldbase-admin` 的 `2a1976d8a935273a39376fc645e67488f40149ea`，62 次提交。没有对应仓库时可用其他项目独立复测。

- `file_listing` 同时比较文件名、近期修改、历史任务和错配历史。错配只平移任务标题，保留路径、频率和时序。前五全错时截断名次记作 6。排名改善不能直接换算成节约的时间。
- `policy_replay` 为每题使用独立的内存 SQLite。最近 48 次任务中，只有 14 天内的记录参与写入。已提交的改动按假设验证成功处理，用于衡量文件线索能提供多少帮助。Git 历史本身不证明测试成功。
- `go_project.py` 不向模型传任何文件、真实路径、提交标题、审计文件或标准答案。仅保留一份固定通用技术词表中的词，以及在当前题内重复出现的词的临时代号。每题最多 20 个候选，四组看相同选项，分别无提示、近期提示、相关任务提示和受权限时效约束的建议。选项正反各一次，候选池缺少正确项计错。以任务而非两次选项展示作为重采样单位。
- `directory_clients.py` 另从每个仓库按项目版本与序号的摘要取前 12 个留出任务，不足则全取。迁移时两个命令均增加与 `project.py` 相同的 `--repo` 和 `--revision`。不向客户端提供真实名称或代码。为每道题单独建立只有空文件的平面目录，名称由字母、同套通用技术标签和扩展名组成，历史提交也只保留投影后的标签。在临时库中用正式工作流接口把此前编辑当做已通过通用检查，依据限定在 14 天、48 个任务内。对照组使用相同候选和授权的空库。
- 两端只可调用列出工作区和完成回答的工具。先核对工具是否真的把完整文件列表交给模型，再核对它返回的单个字母指向的文件是否在当次提交中有修改。没有列目录、候选不含目标或答复不符合要求均计错。每题使用四套新资料，两端分别在空历史与导入历史下作答。抽样与回答记录完成后才读取审计文件计分。此项测的是匿名目录上的工具使用和文件定位，不模拟执行代码或完整修复。
- Rust 真实工具回归在临时工程运行历史版本的 Node 测试，预设模型动作，检查验证、归纳和隔离。双端续接另用真实模型。由 `handover.py` 核对两次历史修复前后的测试数，发送测试文件名、短提交号和计数，不发送源码。客户端在空工作目录写入、跨新会话追问，再与无历史对照。它测量能否续接工程状态。
- `project_workflow.py` 在隔离副本里固定依赖和新增测试，分别替换原始与当前模块，要求 4 个具名回归用例在旧版失败、在当前版通过。另用前面两个历史提交实际复现失败并通过验证，在新的测试资料中形成经验。两端在空白和有历史时，分别回答四个真实任务，交换两种时机选项的顺序。要求直接写出基础命令和时机。只发送简化的任务描述、可用的操作类别和正常客户端提示，工作区为空，不传源码。比较首个方案能否匹配已通过验证的命令和先复现后复验的顺序。实际检查由固定的测试程序完成，不把生成字符串送入 shell。两个顺序的 16 对答复来自 4 个不同任务，包含本轮增加和调试的功能，和按时间划分的文件定位留出集分开报告。

## 历史对照

本轮开始阶段在本机离线完成过一批对照。下方保留相关命令和可选资产说明，日常复测可以完全跳过。因保留的是历史时期的汇总和实验摘要，当前检出版本再次运行不一定能逐字复现旧版输出。已停止并清理本轮使用的本地权重。

<details>
<summary>展开可选的本机语义和历史离线答题操作</summary>

### 环境

本次使用 Apple Silicon、Python 3.14.7、Node.js 22、仓库 Rust 锁文件。模型、公开数据及第三方评分代码只在显式指定 `--download` 时下载，按清单的字节长度和 SHA-256 校验。会运行固定版本的第三方评分代码，复测前可先审查它们。普通 Rust 测试无需这些模型。完整复测建议预留 15 GB 以上，另计项目自身的编译缓存。固定阅读模型用 MLX，仅在受支持的设备上做这部分。

```sh
LAB="$PWD/.tmp/memory-lab"
E=scripts/memory-eval
mkdir -p "$LAB"
python3 -m venv "$LAB/venv"
P="$LAB/venv/bin/python"
"$P" -m pip install pyarrow==27.0.0 numpy==2.6.0
"$P" -B -m unittest discover -s "$E" -p 'test_*.py'
"$P" "$E/assets.py" retrieval device --download
MODEL="$LAB/models/combined"
export VECLIB_MAXIMUM_THREADS=2
export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
cargo build -j 1 --locked --release --manifest-path harness-rs/Cargo.toml \
  --target-dir "$LAB/target" -p worldbase-memory --examples
BIN="$LAB/target/release/examples"
unset WORLDBASE_EVAL_MODEL_DIR
```

### 笔记检索与跨会话搜索

`benchmark-memory.mjs` 需要本地保有 `1fa7e205b3c5e2ea1062bf3f3fbe3bf2964640ee`，使用 `git archive` 单独构建旧版。两个版本各跑同一份 LongMemEval-S 和 LoCoMo。以空环境变量启动程序时请用 `unset`，空字符串也是一个路径。

```sh
node scripts/benchmark-memory.mjs
WORLDBASE_EVAL_MODEL_DIR="$MODEL" node scripts/benchmark-memory.mjs
OUT=.tmp/memory-eval-device
node scripts/compare-memory-recall.mjs "$OUT/longmemeval-old.jsonl" \
  "$OUT/longmemeval-new.jsonl" --uncertainty > "$LAB/longmemeval.json"
node scripts/compare-memory-recall.mjs "$OUT/locomo-old.jsonl" \
  "$OUT/locomo-new.jsonl" --locomo --uncertainty > "$LAB/locomo.json"
```

`--history --dates` 直接使用生产的会话索引、用户和助手的消息顺序、会话日期及题目参考日期。检索 20 个交流片段后取去重的前 10 个会话。该路径单独比较相同输入下的关键词模式与本机语义模式。不得把笔记分块模式的结果当作该路径的对照。

```sh
"$BIN/longmemeval" .tmp/longmemeval_s_cleaned.json --history --dates > "$LAB/history-lex.jsonl"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$BIN/longmemeval" \
  .tmp/longmemeval_s_cleaned.json --history --dates > "$LAB/history-device.jsonl"
node scripts/compare-memory-recall.mjs "$LAB/history-lex.jsonl" \
  "$LAB/history-device.jsonl" --history --uncertainty > "$LAB/history.json"
```

使用 [Engram 公开的 2026 年 9 月逐题名次](https://github.com/raya-ac/engram/blob/main/docs/assets/benchmarks/2026-09-20-session-rankings.json)作独立对照。先完成上面的检索，再加载对方的结果。校验题库及公开文件摘要、每个题号、题型、会话范围、标注集合和所有公开的对应得分。只要求前十个会话名次有效，不要求排完所有干扰会话。程序单列未排序的干扰项数量。统计区间只表示配对题目的差异，不是公开排名。

```sh
"$P" -B "$E/engram.py" "$LAB/history-device.jsonl" --download > "$LAB/engram.json"
```

同一份对话再运行默认的八个位置，不把重复命中的同一对话免费补到八个新对话。只在首次出现的位置计分。

```sh
"$BIN/longmemeval" .tmp/longmemeval_s_cleaned.json --history --dates --default-page > "$LAB/page-lex.jsonl"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$BIN/longmemeval" \
  .tmp/longmemeval_s_cleaned.json --history --dates --default-page > "$LAB/page-device.jsonl"
node scripts/compare-memory-recall.mjs "$LAB/page-lex.jsonl" \
  "$LAB/page-device.jsonl" --history --default-page --uncertainty > "$LAB/page.json"
node scripts/check-memory-targets.mjs "$LAB/history.json"
```

### 明确偏好的学习与找回

用 [PrefEval](https://github.com/amazon-science/PrefEval) 的 [1,000 条显式偏好](https://huggingface.co/datasets/siyanzhao/prefeval_explicit) 单独检验不调用大模型的写入、归并和检索。相同问题或相同偏好都放在同一个分组，包括传递关系。以分组首行编号的哈希取模，开发集 238 条，留出集 762 条。将每个主题至多一条偏好组合成合成用户，独立打乱保存和提问顺序。主题、答案及解释不会传给检索器。使用单独的临时 SQLite 库，走生产的 `ingest_workspace_memories` 和 `recall_workspace_memories`。保存的证据必须是原始陈述的一段。取前 40 条候选，报告前 1、2、5 条中是否含有正确来源。没有成功保存也计入分母。`returned_without_target2` 是有返回但前两条没有目标来源的题占比。`other_source2` 表示前两条包含其他来源或无法复核的来源，允许同时命中目标。这两项用于检查额外带入的内容，均以全体问题为分母。

另移除每组约四分之一的主题，再询问这些问题，衡量找不到直接依据时是否还返回内容。不同主题也可能相关，这个数不能直接当作误报率。两组均按合成用户做 5,000 次配对自助抽样。这项测试只核对来源，无法判定最终回答是否遵守偏好。

```sh
"$P" "$E/prefeval.py" verify --download
BASE=$(mktemp -d "$LAB/prefeval-baseline.XXXXXX")
git archive 1fa7e205b3c5e2ea1062bf3f3fbe3bf2964640ee harness-rs | tar -x -C "$BASE"
ADAPTER=harness-rs/crates/memory/examples/preference_replay.rs
sed '/DEVICE START/,/DEVICE END/d' "$ADAPTER" > "$BASE/$ADAPTER"
cargo build --locked --release --manifest-path "$BASE/harness-rs/Cargo.toml" \
  --target-dir "$BASE/target" -p worldbase-memory --example preference_replay
"$P" "$E/prefeval.py" run --split test --bin "$BASE/target/release/examples/preference_replay" --out "$LAB/pref-old.json"
"$P" "$E/prefeval.py" run --split test --bin "$BIN/preference_replay" --out "$LAB/pref-lex.json"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$P" "$E/prefeval.py" run --split test \
  --bin "$BIN/preference_replay" --out "$LAB/pref-device.json"
"$P" "$E/prefeval.py" compare --split test --baseline "$LAB/pref-old.json" \
  --out "$LAB/pref-device.json" > "$LAB/prefeval.json"
"$P" "$E/prefeval.py" compare --split test --baseline "$LAB/pref-lex.json" \
  --out "$LAB/pref-device.json" > "$LAB/prefeval-device.json"
```

### Recall-Eval

[数据和官方评分器](https://huggingface.co/datasets/huggingface/recall-eval)固定为 `e47b98d531af993bfc3fc290000dd8c80851b44f`。准备阶段使用会话清单、消息和题目。Rust 进程只接收可见的用户与助手消息、题号和问题，不接收答案、目标会话或证据位置。检索完成后独立评分。开发阶段用 `dev`，冻结后再运行 `all`，其中葡语 SWE 和 pi 会话是本次保留的两个分组。已用过的测试组不能在下一次调优中继续声称未见。

```sh
"$P" "$E/recall.py" prepare --split all --download
"$P" "$E/recall.py" run --split all --out "$LAB/lex"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$P" "$E/recall.py" run --split all --out "$LAB/device"
"$P" "$E/summarize.py" recall "$LAB/device" --baseline "$LAB/lex" --split all > "$LAB/recall.json"
"$P" "$E/recall.py" run --split all --single --out "$LAB/lex-single"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$P" "$E/recall.py" run --split all --single --out "$LAB/device-single"
"$P" "$E/summarize.py" recall "$LAB/device-single" --baseline "$LAB/lex-single" \
  --split all --single > "$LAB/recall-single.json"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$P" "$E/recall.py" run --split all --live --out "$LAB/live"
"$P" "$E/summarize.py" recall "$LAB/live" --baseline "$LAB/device" --split all > "$LAB/recall-live.json"
"$P" "$E/recall.py" reference --split all --download
"$P" "$E/summarize.py" recall "$LAB/device" --split all --funes > "$LAB/recall-funes.json"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$BIN/recall_eval" --latency < "$LAB/inputs/swe-zh.jsonl"
```

默认每次可返回 8 个交流片段，每个片段包含中心消息及最多 4 段关联内容。命中按返回的消息 ID 计算，该消息的节选可能没有覆盖答案字样。`--single` 只返回独立中心消息。`--live` 在独立 SQLite 实例导入同一份语料，调用生产查询，对返回的本地消息 ID 逐条回查原消息和会话。无来源时间的记录不使用导入日期参与排序。`--latency` 单独实测从 SQLite 扫描、筛选、搜索到序列化。计时排除导入和模型加载，最后重复第一题检查预热前后结果一致。

`--funes` 在本机检索完成后才加载 [Funes 1.14.0 发布的六份结果](https://huggingface.co/datasets/dacorvo/funes-recall-eval/tree/e0750c5650cb09e09314188a6a5e273eaf34e667/results)，由清单固定下载版本、长度与 SHA-256。两方都用官方评分器核对题号、会话与命中。Funes 的原始上下文允许消息在多个结果中重复，部分引用不在本机仅含用户和助手可见文本的输入流中。保留其原样评分，不能用它来放宽本机结果的来源检查。单列中心引用、字符数和消息引用数，按问题配对报告差异。开发中接触过的题很多，这种对照没有盲测排名含义。

### 对话中的隐含偏好和撤回

[PersonaMem-v2 数据和论文入口](https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2)来自 bowen-upenn，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用。脚本选用 32k 文本历史，按原始顺序只保留用户和助手的可见消息，不提供系统人物简介、原答案或定位标签。验证时从与 benchmark 不重复的人物中按哈希选 60 人。冻结后用 benchmark 全部 200 人的 5,000 道题。题干去掉序列化的角色外壳，按原消息精确对齐证据，分别报告可对齐数与总数。每次查询最多八个交流片段。不同消息可能复述同一件事，未引用目标消息不保证内容绝对没有泄漏。

```sh
"$P" "$E/persona.py" verify --split val --download
"$P" "$E/persona.py" verify --split benchmark --download
"$P" "$E/persona.py" run --live --split benchmark --bin "$BIN/recall_eval" --out "$LAB/pm-lex.jsonl"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$P" "$E/persona.py" run --live --split benchmark \
  --bin "$BIN/recall_eval" --out "$LAB/pm-device.jsonl"
"$P" "$E/persona.py" compare --split benchmark --baseline "$LAB/pm-lex.jsonl" \
  --out "$LAB/pm-device.jsonl" > "$LAB/persona.json"
```

`ask_to_forget` 再以撤回前第一条用户消息的前 200 个字符做单独的定向探测。这次探测不计入通常查找的成绩。命中已撤回交流或包含撤回内容的通知分别计数，越低越好。置信区间按人物重采样。这几项衡量证据定位和撤回，不等同于论文的选项判断正确率。

### 自动带入背景时会附带多少无关信息

[PrecisionMemBench](https://github.com/tenurehq/precisionMemBench/tree/61a712a1754e7d27b6dee42da32a2c214b003ece) 的外部服务评测使用 Node 24、AVA 和 Python 标准库。脚本会核验两套评测程序、适配器、用例和依赖清单的内容摘要。临时副本只添加本机服务的配置，运行原版 `retrieval.external.eval.test.ts` 和 `session-retrieval.external.eval.test.ts`。评分框架把不满足预期的用例标为失败，因此单独核查报告完整性、退出状态与服务错误。检索服务只接收原适配器发出的数据，查询时没有参考答案。首次运行需安装锁定的测评依赖。

```sh
git clone https://github.com/tenurehq/precisionMemBench.git "$LAB/precision"
git -C "$LAB/precision" checkout --detach 61a712a1754e7d27b6dee42da32a2c214b003ece
(cd "$LAB/precision" && npm ci --ignore-scripts --no-audit --no-fund)
cargo build --locked --manifest-path harness-rs/Cargo.toml -j 1 -p worldbase-memory --example precision
unset WORLDBASE_EVAL_MODEL_DIR
"$P" "$E/precision.py" "$LAB/precision" --broad > "$LAB/background-search.json"
"$P" "$E/precision.py" "$LAB/precision" > "$LAB/background-auto.json"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$P" "$E/precision.py" "$LAB/precision" --broad > "$LAB/background-search-semantic.json"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$P" "$E/precision.py" "$LAB/precision" > "$LAB/background-auto-semantic.json"
```

`--raw` 后加一个尚不存在的目录可保存原始报告。每套测试从空 SQLite 库开始。适配器提供的首个字段用作标题，文本入摘要，别名入标签，用户和范围共同决定命名空间。查询经过生产库的自动背景筛选。对照组 `--broad` 使用同一库的主动搜索。置顶、关系扩展、问题路由和预算仍由官方适配器负责。单轮适配器没有传入是否被替代、是否已解决等完整元数据。不能凭记录编号推断这些状态。单轮汇总将作者评分中 `retrievalRecall` 有值的 43 项单列，并单独检查明确要求结果为空的用例。多轮部分同时报告通过的轮数和完整会话数。

### 用固定模型答题

[LongMemEval-V2](https://github.com/xiaowu0162/LongMemEval-V2) 的 Small 轨迹体积约 1.2 GB。[MLX 社区版 Qwen3.5-9B 4 bit](https://huggingface.co/mlx-community/Qwen3.5-9B-4bit) 文件约 6 GB。只使用确定性可评分的 294 道文本题，包含动态事实和操作步骤。未运行完整的官方代理、视觉输入和裁判模型。

```sh
python3 -m venv "$LAB/readervenv"
R="$LAB/readervenv/bin/python"
"$R" -m pip install mlx==0.33.0 mlx-lm==0.32.2 transformers==5.27.1 tokenizers==0.23.3
"$P" "$E/assets.py" v2 reader --download
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 TOKENIZERS_PARALLELISM=false
export HF_HOME="$LAB/reader-hfcache"
"$R" "$E/trajectories.py"
"$R" "$E/trajectories.py" --retrieve "$LAB/lexical.jsonl"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$R" "$E/trajectories.py" --retrieve "$LAB/semantic.jsonl"
"$R" "$E/reader.py" predict "$LAB/empty.jsonl" --boxed-prefix
"$R" "$E/reader.py" predict "$LAB/keywords.jsonl" --boxed-prefix --evidence "$LAB/lexical.jsonl"
"$R" "$E/reader.py" predict "$LAB/answers.jsonl" --boxed-prefix --evidence "$LAB/semantic.jsonl"
"$P" "$E/summarize.py" reader "$LAB/empty.jsonl" "$LAB/answers.jsonl" > "$LAB/reader.json"
"$P" "$E/summarize.py" reader "$LAB/keywords.jsonl" "$LAB/answers.jsonl" --lexical > "$LAB/reader-lexical.json"
```

`--boxed-prefix` 给所有组预填相同的 `\boxed{` 开头。另用全新输出文件移除各组的该参数，可复测自主生成格式。两种格式必须分别成对报告。最长证据 4,096 tokens，最多生成 1,024 tokens，贪心解码。断点续跑校验模型及完整提示的摘要。`--limit 2` 可以预检推理环境，缺少任意题目时无法发布统计。

#### 看到相似记录后是否仍能识别信息不足

从 LongMemEval-S 的默认八个位置输出公开题的实际片段。使用全部 30 道不可答题，另取 29 道同编号可答题和 1 道同类型可答题。缺少同编号对照时，在尚未配对的同类问题中按编号 JSON 的 SHA-256 升序取第一道。只把问题、日期、原文片段及两个选项传给阅读模型。片段预算 2,048 tokens，依返回顺序保留完整内容。每组正反顺序各一次，比较两种判断所对应字母的平均对数概率。按题对做 5,000 次自助抽样。仅在生成结束后，通过 `--audit-history` 检查标记为 `has_answer` 的消息编号和规范空白后的完整原文是否还在送入模型的窗口中。该实验检验能否区分可答和不可答，不评价最终生成的具体答案。

```sh
"$BIN/longmemeval" .tmp/longmemeval_s_cleaned.json \
  --history --dates --default-page --evidence > "$LAB/ability-keywords.jsonl"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$BIN/longmemeval" .tmp/longmemeval_s_cleaned.json \
  --history --dates --default-page --evidence > "$LAB/ability-device.jsonl"
"$R" "$E/answerability.py" prepare "$LAB/ability-keywords.jsonl" "$LAB/ability-device.jsonl" \
  "$LAB/ability.choices.jsonl"
"$R" "$E/answerability.py" predict "$LAB/ability.choices.jsonl" "$LAB/ability.predictions.jsonl"
"$R" "$E/answerability.py" score "$LAB/ability-keywords.jsonl" "$LAB/ability-device.jsonl" \
  "$LAB/ability.predictions.jsonl" --audit-history .tmp/longmemeval_s_cleaned.json > "$LAB/answerability.json"
```

#### 相同模型是否更遵守偏好

沿用上面固定的模型和 PrefEval 三份检索输出，按主题、偏好原文、问题原文三个字段与 [作者的四选一题](https://github.com/amazon-science/PrefEval/tree/50795054b5ff5f418d2b768a331d71e480f93331) 精确对齐。762 道留出题里能对齐 739 道，另 23 道在建题时排除。先打乱选项，答案位置仅供事后评分。每题按打乱后的顺序及逆序各推理一次，取候选字母的平均对数概率决定答案。四组分别无提示、旧版、当前关键词和当前设备模型。后三组各用生产检索返回的前两条摘要，不提供原始偏好列表。该设置评估本地记忆对选项判断的影响，没有模拟论文的完整长对话。分组统计按合成用户抽样。

```sh
"$P" "$E/preference_reader.py" verify --download
"$P" "$E/preference_reader.py" prepare --split test \
  --runs "$LAB/pref-old.json" "$LAB/pref-lex.json" "$LAB/pref-device.json" "$LAB/pref.choices.jsonl"
"$R" "$E/preference_reader.py" predict "$LAB/pref.choices.jsonl" "$LAB/pref.predictions.jsonl"
"$P" "$E/preference_reader.py" score --split test \
  --runs "$LAB/pref-old.json" "$LAB/pref-lex.json" "$LAB/pref-device.json" \
  "$LAB/pref.predictions.jsonl" > "$LAB/prefeval-choices.json"
```

#### 另一种 LongMemEval-V2 轨迹组织

```sh
"$R" "$E/trajectories.py" --by-task
"$R" "$E/trajectories.py" --by-task --retrieve "$LAB/task-keywords.jsonl"
WORLDBASE_EVAL_MODEL_DIR="$MODEL" "$R" "$E/trajectories.py" --by-task --retrieve "$LAB/task-device.jsonl"
```

按任务组织时，只有任务目标属于用户陈述，网页观察和动作由助手提供。原始逐步版本保留每次操作前后的页面状态。用新输出文件替换上述答题命令的证据文件重新评分。两种适配器分别报告，不能按单题择优。可选 `reader.py predict --reuse <旧预测文件>` 只在完整提示、模型与生成参数指纹一致时跳过重复推理。

</details>

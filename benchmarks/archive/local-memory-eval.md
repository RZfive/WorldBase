# 本地 Agent 记忆设计与实测

[评测首页](../README.md) · [评测方法](../METHODOLOGY.md) · [原始记录](../../docs/evals/)

2026-12-24 · WorldBase · 基线 `f7b9c2b53b0466cf552658d3a304338cc6e1d007`

## 结论和比较范围

这次对照评估了两个问题。给定已存入的对话，能否在前几条找到所需证据？在真实本地写入流程里，改口、拒绝保存和反复确认是否产生正确的长期状态？

在无外部模型的本地检索中，LongMemEval-S 前五条找齐证据的题数由 **337 增至 415**，LoCoMo 由 **594 增至 897**。最明显的剩余缺口是涉及多个会话、时间顺序和隐含关系的问题。

| 测试集 | 指标 | 旧版 | 本轮 | 改善题数 | 退步题数 |
| --- | --- | ---: | ---: | ---: | ---: |
| [LongMemEval-S · 470 题](../../docs/evals/memory-longmemeval-s.json) | Hit@1 | 75.53% | 89.57% | 73 | 7 |
| | Hit@5 | 88.72% | 98.09% | 45 | 1 |
| | All@5 | 71.70% | 88.30% | 80 | 2 |
| | Recall@5 | 80.49% | 94.24% | 108 | 5 |
| | All@10 | 82.55% | 93.62% | 56 | 4 |
| | nDCG@10 | 79.36% | 93.16% | 188 | 11 |
| [LoCoMo · 1,527 题](../../docs/evals/memory-locomo.json) | Hit@1 | 28.16% | 46.69% | 370 | 87 |
| | Hit@5 | 48.07% | 71.32% | 409 | 54 |
| | All@5 | 38.90% | 58.74% | 336 | 33 |
| | Recall@5 | 42.76% | 64.21% | 460 | 63 |
| | All@10 | 44.86% | 65.03% | 334 | 26 |

LongMemEval-S 的偏好题前五找齐从 12/30 升至 26/30，知识更新从 68/72 升至 71/72。跨会话从 65/121 升至 96/121，时间推理从 81/127 升至 102/127。这两类仍缺 50 题。LoCoMo 如果把有标注、但存在无法匹配编号的题也计入分母，前五找齐从 594/1,536（38.67%）升至 897/1,536（58.40%）。两套数据的拒答或对抗题中，两版都没有返回空检索。

**不能据此给出所有 Agent 中的百分位。** 未找到同时覆盖各主流 Agent、固定数据版本、读写权限、候选预算、模型和评分器的统一榜单。OpenAI 公开介绍了 Codex 的本地记忆、按会话控制及后台整理，以及 ChatGPT 的记忆管理。所查资料没有可按下表直接复算的 Codex 成绩。[Codex 记忆说明](https://developers.openai.com/codex/memories/) · [ChatGPT 记忆说明](https://help.openai.com/en/articles/8590148-memory-in-chatgpt)

### 公开参照

以下是其他项目自行报告的 LongMemEval-S 470 道可答题会话检索数据。记录单位、分块、模型和索引成本各有差异。这里采用相同的命中定义做差距分析，未从这些项目抽取或推算行业排名。

| 项目和配置 | 前五至少一条 | 前五找齐 | 前十找齐 |
| --- | ---: | ---: | ---: |
| [AgentMemory 本地 BM25](https://www.agent-memory.dev/benchmarks) | 96.2% | 84.7% | — |
| [MemHouse 默认](https://memhouse.org/docs/benchmarks/) | 99.1% | 91.7% | 97.2% |
| [Grove 事实提取和混合检索](https://x-arc.ai/research/grove/benchmark/grove-longmemeval-xarc.pdf?v=20261022) | 99.36% | 96.17% | — |

以 Grove 的公开计数作为阶段性追赶目标。运行 `node scripts/check-memory-targets.mjs` 读取固定报告，或传入新的 `.tmp/memory-eval/longmemeval.json`。前五至少命中 467 题、前五找齐 452 题、前十至少命中 469 题须同时达标，未通过时返回非零状态。本次分别为 461、415、467 题，仍差 6、37、2 题。达标也只表示达到该报告的三项指标。验证前 5% 还需要有代表性的对手集合、预先固定的主指标、同条件盲测和可核查的逐题结果。只有 20 个参评对象时，一个名次就差 5 个百分点。

## 测试方法

- [LongMemEval 论文](https://arxiv.org/abs/2410.10813)覆盖信息提取、跨会话推理、时间、知识更新和拒答。使用[作者的 cleaned S 数据](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/main)，500 题分别新建内存 SQLite 库。用户与助手正文按会话顺序合并，按 UTF-8 边界分为最多 8,192 字节的 41,968 个片段。对前 100 个片段按首次出现的原始会话 ID 去重，保留前 10 个会话。30 个 `_abs` 只统计空检索次数。双角色索引保留询问助手发言的题，符合[作者对过滤问题的说明](https://github.com/xiaowu0162/LongMemEval/issues/16)。
- [LoCoMo 论文](https://aclanthology.org/2024.acl-long.747/)和[原始数据](https://github.com/snap-research/locomo)提供长时、多轮、多说话人场景。10 组对话共 5,882 条发言。每条用原说话人及正文入库，记录所属场次。每条结果只给自己的对话编号计分。没有加入图片、人工摘要或相邻发言正文。共执行 1,986 个问题，其中 446 个对抗题单列，4 题没有证据，9 题至少有一个证据编号无法按原样匹配。主表分析 1,527 道可核对题，另给 1,536 道有标注题的保守结果，不补写或猜测编号。
- 两个版本共用同一份 Rust 适配器和原始数据。人工知识条目只用于提供统一的原始材料。排序调用生产代码 `Store::recall_workspace_memories`，不把题型、答案、证据标记、数据集 ID 输入检索器。没有调用模型、外部向量服务或用户真实对话。公开英文题用于迭代和回归，结果不代表未见测试集或中文端到端准确率。
- Hit@k / Any@k 表示前 k 条中有任一证据，All@k 要求全部证据，Recall@5 是每题已找到的证据比例再取平均。MRR@10 取首条正确结果的倒数排名，前十未命中记 0。LongMemEval 的 nDCG 采用[官方评分代码](https://github.com/xiaowu0162/LongMemEval/blob/main/src/retrieval/eval_utils.py)的折扣，第 1 和第 2 名等权。3 道题各需 6 个会话，前五不可能全部找齐。这些题仍计入分母。
- 无答案题可能有相关会话。空检索次数和正确拒答是两个不同的量。要验证最终回答，还需固定阅读模型、提示、上下文预算和裁判，补测拒答、错误引用及中文交互。本轮不对回答速度、拒答率、自动抽取覆盖全部历史或云端优劣作推断。

### 可复现命令

需要 Node.js 22、pnpm、Rust、Git、tar，以及基线提交对应的 Git 对象。首次运行需要取得以下公开数据和 Cargo 依赖。脚本校验两个文件的 SHA-256，单独编译旧版与当前版，比较样本 ID、标签数量、返回名次和历史长度，任一主要指标低于旧版或已提交报告则失败。

```sh
mkdir -p .tmp
curl -fLsS 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json?download=true' -o .tmp/longmemeval_s_cleaned.json
curl -fLsS 'https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json' -o .tmp/locomo10.json
pnpm test:memory-bench
node scripts/check-memory-targets.mjs .tmp/memory-eval/longmemeval.json
```

逐题名次及汇总在 `.tmp/memory-eval/`。只复算时可直接运行下面两条命令。

```sh
node scripts/compare-memory-recall.mjs .tmp/memory-eval/longmemeval-{old,new}.jsonl
node scripts/compare-memory-recall.mjs .tmp/memory-eval/locomo-{old,new}.jsonl --locomo
```

### 实际写入与界面验证

[本地交互回放](../../scripts/probe-memory.mjs)启动隔离的 app-server，使用真实 RPC 和 SQLite，不接触个人数据。旧版通过 5/23，新版通过 23/23。连续输入 200 种不同的工具顺序，旧版留下 200 条，新版保留 48 条。覆盖中英文偏好、带点号的技术名词、整轮拒绝保存、撤销称呼、否定与同轮改口、引用和假设、敏感信息、来源原句、置顶保持、删除与作用范围。更多测试用真实临时数据库验证撤销后的 FTS、待索引任务及向量清除。

```sh
cargo build --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
node scripts/probe-memory.mjs --check
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-memory
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core -p worldbase-tools --lib -- memory user_fact personal_question_prompt user_scope_knowledge
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --test e2e memory
WORLDBASE_RUST_HARNESS="$PWD/harness-rs/target/debug/worldbase-app-server" pnpm --dir apps/electron test:memory-recall
pnpm --dir apps/electron test:ui --memory-settings --screenshots
(cd apps/mobile && flutter test test/memory_workspace_test.dart)
```

## 关键设计取舍

1. **以明确陈述为准。** [Memora](https://arxiv.org/abs/2604.20006)关注偏好变化和陈旧记忆。当前实现限制自动采集来源，按语言、回复详略、称呼和同一偏好对象区分冲突与并存。后一次明确修正替换同键的未保护旧值，重置证据次数。重复确认增加权重，同一显式会话 ID 的重放不重复计数。拒绝保存可抑制整轮自动采集和后续直接工具写入，不能追溯撤销已完成的独立工具调用。明确撤销沟通偏好只移除对应用户、可核对原话且未置顶的自动项。手动和置顶条目由用户管理。
2. **按来源和任务取证。** [IMPRINT](https://arxiv.org/abs/2612.30095)和[分层整理研究](https://arxiv.org/abs/2610.39790)提示应同时保留细节与归纳结论。这里保留事实和最小原话，分开处理常驻沟通偏好、临时任务证据及项目约定。先检查授权范围、生命周期和来源，再用 FTS、中文相邻字组、英文词形和候选集内词频重排。英文第一人称陈述优先。对带说话人前缀的知识条目，用同范围、同会话、相邻存储行间的问答关系辅助排序，不合并或冒认他人原话。相邻存储行只是线索，删除、导入及插入顺序都可能使其不完整。
3. **控制错误强化。** 真正放入提示的条目才更新最近使用时间，每小时合并记录。使用不算确认。用户直接确认和成功工具轨迹单独计数，自动工具步骤至少重复两次才进入提示。启用向量后可合并语义命中并过滤弱相关向量，默认离线关键词路径独立工作。相似度阈值未针对每种外部模型单独校准。
4. **让用户能检查、修正和删除。** 桌面端在「设置 → 个性化 → 记忆」，移动端在「我的 → Agent 工作区 → 记忆」。来源、范围、置顶、检索和整理配置分别显示。手动改写事实时清除旧引用，保存时检查记录版本。相关记忆可能随对话发给当前模型，配置外部向量或整理模型后，相应内容也会发送给所选服务。

### 容量与隐私边界

| 对象 | 新增写入或读取时的限制 |
| --- | --- |
| 单条长期记忆 | 序列化后最多 16 KiB，每轮最多写入 32 条自动观察 |
| 单个范围 | 共 1,024 条，未置顶自动记录每种最多 256 条，步骤为 48 条 |
| 整个本地记忆库 | 8,192 条。自动写入优先淘汰同范围同类型的弱、旧、少用记录。不会挤掉手动、置顶和其他范围的数据，无法腾出空间时拒绝新增 |
| 向量与事件 | 同文档、同代只保留当前任务，淘汰过时向量表，最多保留两代已退休元数据及最近 2,048 条记忆事件 |
| 对话上下文 | 常驻沟通偏好最多 3 条，个人置顶最多 4 条，个人区共最多 10 条和 3,000 字符，全部记忆正文共 8,000 字符，标题及系统指引另计。工具检索约 24 KiB |

上限约束逻辑条目和派生索引。已有超额数据不做批量破坏性清理，取消置顶也不触发立即删减。SQLite 可以复用空闲页，数据库文件未必立即缩小。聊天历史、独立目标和宿主日志各自管理。删除一条记忆不会删除原始对话，原对话仍可能保留在聊天记录中。

### 向量脱敏、精确检索与旧数据修复

同一句话里的两个不同邮箱都可能变成 `[REDACTED_email]`。单靠向量分数就可能把两个联系人排在同一位置。新版分开处理检索证据和传输副本。

- **本地保留可核实的原文。** 已保存的记录、权限和有效状态由本机数据库管理。普通问题沿用词法和语义召回。含完整、可识别的邮箱、中国大陆手机号、身份证号或银行卡号的问题只在授权范围内核对原文。先筛候选，再核对允许引用的字段，最后排序。邮箱仅统一域名大小写，保留用户名、点号和加号标签。手机号码允许常见的国家码、空格和连字符。多个标识可分别命中不同的记录，返回结果附上该条实际匹配的查询标识。超过 32 个不同标识的查询或未解析的旧标记停止检索。
- **向量输入独立保护。** 即使关闭聊天脱敏，也会对索引内容和普通查询的发送副本做类型替换。同批识别带标签的凭据及其裸值，再做 HTTP 分批。超过单次凭据核对容量时停止该批发送。桌面长期目标 Bot 与 Rust 共用本地检查，比较时只返回该批有效的临时编号。未配置向量服务时沿用本机查找。升级到 `pp-v2-typed-redaction` 后，已启用的语义索引会重新计算，可能消耗所配置服务的额度。重建期间旧向量不会参与新查询，原文仍可检索。
- **聊天脱敏单独控制。** 开启时，只允许内置 `memory_search` 在本机将本次请求提供的四类完整标记用于查询。结果再次脱敏后发送给模型。凭据、未知标记、残缺标记均不能通过该接口还原。聊天脱敏关闭时，当前聊天模型仍可能看到原文。规则匹配有误差，未识别的格式和其余上下文仍可能被发送。无法撤回先前发出的网络请求。
- **记录维护。** 工具写入不接受敏感信息或未解析的掩码。AI 整理跳过个人、置顶和识别出敏感信息的条目，写入前复核内容和版本。若旧记录只剩占位符，本地记忆列表显示“待修复”，暂停召回。对照原文更正后可恢复使用。没有原文的值无法从向量或通用占位符反推。

对照改动前的本地检索输出，LongMemEval-S 共 500 条和 LoCoMo 共 1,986 条逐题记录相同，含不计入可答题指标的记录。两套评测没有调用外部向量服务。联系人隔离与模型往返另用临时库、合成数据和本机测试服务验证，覆盖不同邮箱产生相同脱敏文本、140 条置顶干扰、清空最近脱敏记录、重启、切换开关、删除、跨批重复凭据、旧索引升级、模型返回错误标记及编辑修复入口。

从仓库根目录可运行以下专项测试。桌面跨进程用例需要先构建本机引擎并指定路径。

```sh
cargo test --locked --manifest-path harness-rs/Cargo.toml -p worldbase-memory --test privacy_recall --test embedding_http_batching
cargo test --locked --manifest-path harness-rs/Cargo.toml -p worldbase-core --test privacy_redaction
cargo test --locked --manifest-path harness-rs/Cargo.toml -p worldbase-core --test e2e memory
cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
WORLDBASE_RUST_HARNESS="$PWD/harness-rs/target/debug/worldbase-app-server" pnpm --dir apps/electron test:bot
```

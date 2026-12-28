# OpenCode 缓存与用量核验

## 影响缓存的两个环节

OpenCode Go 要求客户端发送稳定的 `x-opencode-session`。项目原有的适配器已在 `opencode.ai` 请求里附带会话标识和 WorldBase 的 User-Agent。相同路由仍需要相同的请求前缀。DeepSeek 只复用已保存且匹配的前缀单元，服务端最终是否命中还受缓存保留情况影响。[OpenCode Go 接入说明](https://opencode.ai/docs/console/go/#where-can-i-use-it) · [DeepSeek 上下文缓存说明](https://api-docs.deepseek.com/guides/kv_cache/)

旧版脱敏器对每次模型请求都生成新随机值。早期工具结果或系统提示中只要出现一次脱敏，重发历史时的第一处替换就会变化。新版通过会话独立的本机随机密钥，按敏感类型和原值生成稳定标记。仅有当前请求命中的内容可还原，只有本次出现于本地路径的标记才能用作路径。没有会话的单独请求仍使用一次性标记。

还有三处独立的长任务改动。恢复工作区工具时保持已发现工具相对常驻工具的位置。一次性压缩提示移至保留历史末尾。压缩检查点的 64 位历史摘要按完整位模式写入 SQLite，避免高位为 1 时丢失检查点。上下文窗口按包含缓存读写的完整输入校准。

另一类问题出在用量计数。OpenCode 的完整 `usage.opencode.tokens` 将读、两种写入、普通输入分开，输出已包含推理。原生 OpenAI 输入通常已包含读取，Anthropic 则将读取和写入分开。优先使用完整且非空的 OpenCode 分项，缺项时回退原协议，并识别 DeepSeek 的 `prompt_cache_hit_tokens`。[OpenCode 用量字段](https://opencode.ai/docs/console/api/inference/#cost) · [DeepSeek Chat API](https://api-docs.deepseek.com/api/create-chat-completion/)

## 离线回放

在项目根目录运行以下命令。回放只会在临时目录中写入合成文件，通过本机回环 HTTP 服务模拟 Chat Completions，不需要模型密钥。

```sh
cargo build --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
node scripts/probe-cache-prefix.mjs
```

脚本也接受一个或多个 app-server 二进制文件路径，适合对比新旧构建。每轮 5 个主请求，依次读 4 个不同的文件。每对相邻请求都比较前一份完整的 messages 数组和下一份去掉新追加消息后的对应数组，另比对 tools。观察 `preserved` 和每对请求的 `prefixBytes`、`previousBytes`、`toolsEqual`。这里计量的是序列化后的字节数，不能换算成线上 token 命中率。

本次本地回放采用相同的合成手机号、邮箱、文件与工具集合。相邻请求的工具定义均保持相同。随机标记的数字长度和临时路径会影响实际字节数。

| 构建 | 自动脱敏 | 完整保留前缀 | 最后一次匹配字节 / 上次消息字节 |
| --- | --- | --- | --- |
| 修改前 | 关闭 | 4/4 | 60,208 / 60,208 |
| 修改前 | 开启 | 0/4 | 4,981 / 60,583 |
| 修改后 | 关闭 | 4/4 | 60,208 / 60,208 |
| 修改后 | 开启 | 4/4 | 60,628 / 60,628 |

另用桌面原生回调测试关闭并重新启动 app-server。旧命中记录已清空，继续同一会话时测试密码仍得到相同标记，开新会话则获得不同标记。数据库测试覆盖删除后重建同名会话的密钥隔离。

## 脱敏任务回放

在仓库根目录运行以下检查。脚本使用临时工作区和本机回环服务，输入均为合成数据。

```sh
cargo build --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
node scripts/probe-redaction-task.mjs
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-privacy
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --test harness_eval offline_replay_and_negative_controls -- --nocapture
```

读写脚本在开关两种状态下，分别从模型实际收到的 TypeScript 文件内容构造编辑参数，检查工具回执、再次读取的源码、最终磁盘内容及测试凭据的遮盖情况。`lostLines` 列出首次读取时被改写的行号。脚本也可按顺序传入旧版、新版两个 app-server 路径，允许旧版开启脱敏时复现误判。

离线任务集对同一组不含敏感字段的任务逐请求比对系统提示、动态后缀、消息及工具定义，并检查最终文件。离线回放使用固定模型响应，能发现输入或执行结果的变化。实测模型成功率需要另外运行会产生费用的 `live_harness_eval`，用同一模型、题目和次数分别设置 `WORLDBASE_EVAL_REDACTION=false` 和 `true`，按输出记录中的 `redaction` 分组。

## 用量页

缓存命中率为缓存读取量除以完整输入量。聚合时先合并各项 token 再求比值。输入包括未缓存输入、缓存读取和缓存写入。输出不参与命中率分母。当供应商未返回缓存计数时，现有接口无法区分未上报和确实零命中。历史只保留汇总数据，无法事后重建漏报的缓存读取。

桌面端的 90 天热力图按本地日历排列，颜色按有用量日期的输入加输出总量分档。筛选供应商或模型会同步改变热力图、选定日期范围的总计、趋势和明细。选择方格或日柱可查看当天的小时分布。手机端的历史记录若缺少缓存列，会保留原有总量并从缓存率分母中排除。

```sh
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-memory --lib aliases_survive_restart
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --test privacy_redaction
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-providers
pnpm --dir apps/electron test:ui --usage-settings --screenshots
WORLDBASE_RUST_HARNESS="$PWD/harness-rs/target/debug/worldbase-app-server" pnpm --dir apps/electron test:rust-harness-host-callbacks
(cd apps/mobile && flutter test test/usage_page_test.dart test/redaction_section_test.dart)
```

## 三表任务的请求级动态注释回放（DeepSeek Chat Completions）

已有四文件只读探针主要验证稳定脱敏、工具顺序和普通读取前缀。三表对账会额外触发本地小计、匹配行、写入验证提示和跨轮资料有效性检查；这些内容以前只修改单次 provider 副本，下一次请求还原原始回执，形成中间历史失配。

新路径保留原有校验逻辑、原始回执及所有动态字段。对 DeepSeek 的 OpenAI Chat Completions 直连工作区运行，先提取经允许的新增字段及本地来源检查，再以显式归属、限于当次请求的注释放到请求尾部。过去已经发送的注释仅在原始前缀完全匹配、对话/模型/账号/工作区/权限/系统提示/工具表/隐私设置同一作用域时，从有界进程内历史重放；不写入会话数据库。历史中的检查仅代表当时的证据，新请求照常重新检查。当上下文预算紧张、来源未知、策略或历史改变时，回退原有安全路径。

离线复现：

```bash
cargo build --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
python3 scripts/probe-ledger-cache-prefix.py harness-rs/target/debug/worldbase-app-server /tmp/wb-ledger-prefix.json
cargo test --manifest-path harness-rs/Cargo.toml -p worldbase-core --lib request_annotations
```

探针使用现有 `local_ledger` 合成用例，固定本地 SSE 模拟器的工具选择，每轮核对产物和原件，记录首个不同消息及字段名，不调用真实模型、不输出请求正文或密钥。它能证明组装和回放性质，不能证明实际模型正确率、缓存命中率或速度；仍应使用同一模型交错重复运行真实评测并保持未命中 Token、正确率和总用量一起验收。

真实流式回包还包含 DeepSeek 的工具调用推理字段和原始参数字符串。请求线上的工具参数来自解析后的 JSON，而会话存储不会保留原始参数文本和 OpenAI-compatible 的临时推理字段。仅用内存结构直接做摘要，在下一用户轮次重载历史时会误判其为已编辑的上下文。

第二次修订以 DeepSeek 实际使用的结构字段作为匹配依据（保留消息角色、原始工具回执、调用 ID 和解析后参数），忽略仅存在于流解析器的原始参数串和诊断字段。已发送的工具调用推理字段仅在同一作用域、完全匹配的原始前缀下从有界进程内缓存原样回放；不写盘、不输出、不跨权限或对话恢复。历史真实修改仍会使锚点失效。该路径限定于本节所述直连工作区聊天；未改变 Responses、Anthropic、独立代码模式、隐私/授权检查或上下文压缩策略。

```sh
python3 scripts/probe-ledger-cache-prefix.py harness-rs/target/debug/worldbase-app-server /tmp/wb-reasoning-prefix.json --reasoning --assert-full-prefix
python3 scripts/probe-ledger-cache-prefix.py harness-rs/target/debug/worldbase-app-server /tmp/wb-reasoning-source-change.json --reasoning --changed-source --assert-full-prefix
```

缓存前缀完整性不等于供应商实际缓存命中率：供应商路由、冷启动、粒度和过期都可能使相同前缀未命中。真实验收需同时观察缓存读取量、未缓存输入、输出、成本、工具调用数、时延以及任务客观结果。

## 实验性：输出长度上限安全恢复

真实 Datadog 源代码任务在相同 4096 输出 Token 上限下，模型通过多次读取后提出超长响应，供应商以 length 结束。原路径未执行截断的工具调用，但也未完成代码修复。此实验对 DeepSeek 直连工作区工具型任务、已有完成的工具轮次且具备有效写/编辑工具的情况，最多追加两次小步骤重试。被截断的调用和文字不写历史、不执行，提示仅要求依据已有已验证结果，拆分为完整且获授权的小编辑；授权、预算、过滤、超时、持久推理等原有门禁仍生效。不是普遍对内容过滤或预算边界的重试。

```sh
python3 scripts/probe-ledger-cache-prefix.py harness-rs/target/debug/worldbase-app-server /tmp/wb-length-recovery.json --reasoning --length-recovery
```

该测试人为截断一次包含合法写入参数的调用，再截断普通文本，确认两次都不执行未完成的操作，随后成功完成原任务。仍需相同真实模型重新评测 Datadog 才能判定质量提升；不能以离线模拟代替真实通过率。

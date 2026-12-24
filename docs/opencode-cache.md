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

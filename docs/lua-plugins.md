# 内嵌 Lua 插件系统

WorldBase 支持用 Lua 5.4 编写通用插件。第一版（`luaApiVersion: 1`）实现 `kind: "provider"` 的供应商协议插件：把任意上游 HTTP/SSE 接口的请求构造和响应解析交给插件，Rust 宿主负责联网、SSE 解析、重试、取消和工具调用累积。插件通过 `apiProtocol = "plugin:<id>"` 接入供应商。

插件在**对话里**添加和编写：设置 → 智能 →「插件」页只做查看和管理（列表、只读源码、配置、测试、日志、打开目录、启停、删除），「让 AI 生成插件」/「让 AI 修改」会跳回聊天并新开一个对话，输入框挂 `[[plugin:<id>|<label>]]` 胶囊 tag，由现有对话 Agent 用 `manage_plugins` / `manage_providers` 工具生成、校验并接入供应商。

## 组成

| 位置 | 作用 |
|---|---|
| `harness-rs/crates/plugins` (`worldbase-plugins`) | manifest / 配置校验、`$WORLDBASE_HOME/plugins/<id>/` 读写、沙箱 Lua 宿主与专用工作线程、`PluginRegistry`、日志、离线测试 |
| `harness-rs/crates/providers` (`lua_provider.rs` 等) | `LuaChatProvider: Provider`；`plugin:<id>` 协议识别；带插件的协议探测与远程模型目录 |
| `harness-rs/crates/core`、`crates/tools`、`crates/protocol` | `plugin.*` RPC、`manage_plugins` 内置工具、权限摘要 / plan 模式 / 子 agent 防护、供应商构建时注入插件配置 |
| `apps/electron/electron` | 插件 IPC（`plugins:*` → `plugin.*`）、`plugins:changed` 广播、`PLUGIN_AUTHORING_PROMPT` 注入、`manage_providers` 支持 `plugin:<id>`、协议规范化 |
| `apps/electron/src/renderer` | 设置 → 智能 →「插件」页 `PluginManager.vue`；`ProviderPanel.vue` 的插件协议选项；聊天输入框插件 tag 与跳转 |

插件目录：`$WORLDBASE_HOME/plugins/<id>/`（未设置 `WORLDBASE_HOME` 时为 `$HOME/.the-world/plugins/<id>/`），包含 `plugin.json` 和源码文件。状态（启用、配置、来源）保存在 Rust Store 的 `plugins` 设置项中，不信任 manifest 里的声明。

## manifest (`plugin.json`)

```json
{
  "schemaVersion": 1,
  "id": "demo-chat",
  "name": "Demo Chat",
  "version": "1.0.0",
  "description": "Example OpenAI-compatible provider plugin",
  "kind": "provider",
  "capabilities": ["provider.chat", "provider.models"],
  "luaApiVersion": 1,
  "entry": "main.lua",
  "configSchema": {
    "type": "object",
    "properties": {
      "apiVersion": { "type": "string", "title": "API 版本", "default": "2024-01-01", "enum": ["2024-01-01", "2023-06-01"] },
      "timeoutSeconds": { "type": "integer", "title": "超时（秒）", "default": 30, "minimum": 1, "maximum": 600 }
    },
    "required": ["apiVersion"]
  }
}
```

- `id`：`^[a-z][a-z0-9-]{1,40}$`。`kind` v1 支持 `"provider"`；`capabilities` 支持 `provider.chat`、`provider.models`（开放字段，便于以后扩展其他 kind）。
- `configSchema` 是 JSON Schema 子集：`type` 为 `object`，属性类型 `string` / `number` / `integer` / `boolean` / `enum`，支持 `title`、`description`、`default`、`enum`、`minimum`、`maximum`，以及 `required`。保存配置时校验并只保留 schema 中的字段，读取时合并默认值。
- 文件限制：允许 `.lua`、`.json`、`.md`、`.txt`；最多 64 个文件，单文件 ≤ 256 KiB，总计 ≤ 1 MiB；只允许相对路径（`/` 分隔、无 `..`、无前导 `/`）；`plugin.json` 为保留名；拒绝任何符号链接。

## Lua 沙箱

- Lua 5.4（mlua，vendored），每个插件宿主有一条专用工作线程。
- 可用：`string`、`table`、`math`、`utf8`、`coroutine`、基础库、`json.encode/decode`、`log.info/warn/error`、受限 `require`（只允许插件目录内的 `.lua` 文件，拒绝绝对路径、`..`、符号链接）。
- 不可用：`io`、`os`、`package`、`debug`、`load*`、`dofile`、`string.dump`、`collectgarbage`。插件不直接联网或读文件，HTTP/SSE/重试/取消由 Rust 宿主执行。
- 限制：每次 hook 默认 5 秒墙钟超时、2000 万条指令上限、返回值 JSON 序列化 ≤ 2 MiB；超时返回 `plugin_timeout`，资源超限返回 `plugin_resource_limit`，非法输出返回 `plugin_invalid_output`。
- 入口文件可以定义全局 hook 函数，也可以 `return { chat_build_request = ..., ... }` 表。

## Hook 契约

`ctx` 表：

```lua
{
  provider = { id = "demo-chat", base_url = "https://api.example.com/v1", api_key = "...", model = "demo-model" },
  config = { apiVersion = "2024-01-01", timeoutSeconds = 30 },   -- 已合并默认值的插件配置
  request = {                    -- chat hooks 才有
    model = "demo-model",
    system = "You are helpful.", -- 可能为 nil
    messages = { ... },          -- LlmMessage 的 serde_json 值（content block type: text/image_url/thinking/redacted_thinking/open_ai_reasoning/open_ai_response_id/tool_use/tool_result）
    tools = { ... },             -- LlmTool 的 serde_json 值（name / description / input_schema）
    max_tokens = 4096,
    options = { temperature = 0.7, enable_thinking = false, reasoning_effort = nil, session_id = nil, persistent_reasoning = false }
  }
}
```

返回值均为表：

- `chat_build_request(ctx)` → 请求描述：`{ method?, path, headers?, body? }`。`path` 相对 `base_url`、必须以 `/` 开头，禁止绝对 URL / 换 host / CRLF；`body` 为 table 时 JSON 发送、string 原样发送。
- `chat_parse_event(ctx, event)`（SSE，每条事件调用，`event = { event?, data }`，包含 `[DONE]`）→ `{ text_delta?, thinking_delta?, tool_call_deltas? = { { index?, id?, name?, arguments_delta? } }, finish_reason?, usage? = { input_tokens?, output_tokens?, cache_read_tokens?, cache_creation_tokens? }, done? }`。
- `chat_parse_response(ctx, body)`（非 SSE，body 为解析后的 JSON 或原始字符串）→ `{ text?, thinking?, tool_calls? = { { id?, name?, arguments? } }, finish_reason?, usage? }`。
- `models_list(ctx)`（ctx 无 `request`）→ 请求描述（同 `chat_build_request`）。
- `models_parse(ctx, body)` → `{ models = { "model-a", { id = "model-b", name = "Model B" } } }`。
- `classify_error(ctx, status, body_text)`（可选）→ `{ message?, retryable?, context_overflow? }`。

工具调用按 `index` 累积，缺少 id 时宿主生成一个；参数不是合法 JSON 时保留 `raw_input` 并记录 `input_error`。

## RPC

| 方法 | 参数 | 结果 |
|---|---|---|
| `plugin.list` | `{}` | `{ plugins: PluginSummary[] }` |
| `plugin.get` | `{ id }` | `{ plugin: PluginDetail }`（含原始 manifest 与全部源码文件） |
| `plugin.save` | `{ manifest, files, source? }` | `{ plugin: PluginSummary }`（校验后写盘，失败不改磁盘） |
| `plugin.validate` | `{ manifest, files }` | `{ ok, errors }` |
| `plugin.delete` | `{ id }` | `{ ok: true }` |
| `plugin.setEnabled` | `{ id, enabled }` | `{ plugin: PluginSummary }` |
| `plugin.setConfig` | `{ id, config }` | `{ plugin: PluginSummary }` |
| `plugin.test` | `{ id, mode?: "offline" \| "live", providerId?, model? }` | `PluginTestResult` |
| `plugin.logs` | `{ id }` | `{ entries: PluginLogEntry[] }` |

所有插件错误消息带错误码前缀（如 `invalid_config: ...`、`plugin_timeout: ...`）。Electron 主进程把 `plugin.*` 包装成 `window.electronAPI.plugins.*`，变更后广播 `plugins:changed`。

## `manage_plugins` 工具

Rust 内置工具（`electron_native`，桌面端正常对话可见），让对话 Agent 在聊天里生成/修改插件：

- `list`、`get`（含 manifest、全部源码、配置）、`validate`、`save`、`delete`、`set_enabled`、`set_config`、`test`（offline / live）。
- `list`/`save` 返回摘要时隐藏 `config`；`get` 返回配置供修改时参考。
- 权限确认时的摘要只显示动作、插件元信息、文件路径与大小，敏感配置字段脱敏，绝不显示 Lua 源码全文。
- Plan 模式阻挡 `save`/`delete`/`set_enabled`/`set_config`/`test`；在默认 `allow` 策略下这些动作会降级为 `ask`；子 agent 不提供该工具；非插件作者对话（侧边聊天、群聊、IM 频道等）在 Electron 侧用 `deniedToolNames` 兜底拒绝。

生成插件并接入供应商的典型流程（`PLUGIN_AUTHORING_PROMPT` 会告诉 Agent）：查看/编写源码 → `validate` → `save` → 用 `manage_providers` 把某个供应商的 `apiProtocol` 设为 `plugin:<id>`（或提示用户到设置 → 模型服务里选择插件协议）→ `test` 离线/在线验证。

## 供应商接入与界面

- `ProviderEntry.apiProtocol` 接受 `plugin:<id>`；`Hub::provider_from_entry` 从 `PluginRegistry` 取已启用的插件运行时与配置注入 `LuaChatProvider`（没有 api_key 也不会回退 MockProvider）。
- 协议自动探测先探测内置三种协议，再按 id 顺序探测已启用、可加载的 `provider.chat` 插件；结果协议字符串为 `plugin:<id>`。
- 远程模型目录：`plugin.models_list` / `plugin.models_parse` 生成 catalog 后沿用统一的 `parse_remote_models`。
- 设置 → 智能 →「插件」：列表、搜索、启停、只读源码、按 schema 渲染的配置表单、离线/在线测试、日志、在文件夹中显示、删除确认、「让 AI 生成插件」与每行「让 AI 修改」。
- 设置 → 模型服务：协议下拉里出现已安装的供应商插件，选择后显示 `插件：<name>` 与提示；`provider-config-tool.ts` 的 `manage_providers` 同样接受并校验 `plugin:<id>`。
- 对话框：插件 tag 渲染为胶囊，发送时展开为「插件任务」提示块并清空草稿条目；点击「让 AI 生成插件 / 修改」会新开对话、写入 tag 与初始提示、聚焦输入框。

## 测试

- Rust：`cd harness-rs && unset ANTHROPIC_API_KEY && nice -n 10 cargo test -j 4 -p worldbase-plugins -p worldbase-providers -p worldbase-core -p worldbase-tools -p worldbase-protocol -p worldbase-app-server --lib -- --test-threads=4`
- Electron：`pnpm --dir apps/electron typecheck`，以及 `apps/electron/tests` 里的 `plugin-*.test.mjs`、`provider-config-tool.test.mjs`、`provider-panel.test.mjs`、`provider-sync.test.mjs`、`settings-navigation.test.mjs`、`locale-messages.test.mjs`（`node --experimental-strip-types --import ./tests/register-ts-hooks.mjs --test <files>`）。

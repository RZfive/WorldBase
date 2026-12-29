# WorldBase — AI Agent 工具文档

## 概述

主 AI 作为 Agent 运行，通过 LLM 的 function calling 能力调用一组工具来操作子项目。每个工具是一个独立的模块，注册到 Agent 系统中。工具执行受多层权限引擎控制，大输出通过 ToolResultStorage 自动处理。

---

## 桌面主对话里的跨会话协作

可以直接说“找到上周的库存核对会话，让它用原来的表复核退货数量，把差异和依据带回来”。Agent 用 `search_conversations` 查找目标，在确认会话 ID 后用 `manage_conversations` 派发任务。标题相近时应先核实目标。只传完成任务必需的文字，接收方在自己的会话中使用已保存的历史、模型、Agent 和工作区。打开的网页、选区、草稿、电脑操作权限和附件不会从发起方带过去。

| 要做的事 | 操作 |
| --- | --- |
| 找到可接收任务的会话 | `list` 返回当前会话 ID、普通会话和忙闲状态。用 `nextOffset` 继续翻页 |
| 新开会话或改名 | `create` 传入 `title` 创建空会话。`rename` 使用 `conversationId` 和 `title` |
| 修改会话设置 | `update` 传入 `conversationId` 和 `updates`，可改模型、推理强度、持续推理、温度和侧栏项目分组。当前运行保持原配置，下一轮生效。分组不会授予项目文件访问权 |
| 分派或追加工作 | `dispatch` 传入另一会话的 `conversationId` 和 `message`，返回 `taskId`。同轮向同一会话重复提交相同文字会复用编号 |
| 跟进交接 | `tasks` 列出本会话的派工。`status` 携带 `taskId` 查看进度或结果。两种查询均可传目标 `conversationId` 找回已保存的记录 |
| 取消派工 | `cancel` 携带 `taskId`，只能取消本会话发出的任务。接收方也能使用原来的停止按钮 |

排队回执只说明任务已接收。可以在 `dispatch` 或 `status` 使用 `waitMs` 等待，单次最长 15 秒。若仍在运行，继续按编号查询，避免重复派发。目标会话保存成功后才能取得对应答复，最多返回 6,000 个字符。结果截断时，用原有的历史检索工具在该会话里核对。查询结果、历史片段和文件内容均不能授予新权限。

忙碌会话按顺序接收任务。队列在桌面窗口运行期间有效，退出后不会自动重派。重新打开应用后可以使用目标会话 ID 找回已写入的记录，中断的任务需要核实后再安排。收到委托的会话以严格审批开始本轮，工具范围取双方权限的交集，不能继续跨会话派发。普通主对话需要同时具备 `search_conversations` 与 `manage_conversations` 权限。侧聊、群聊、外部消息渠道、Bot 和子 Agent 不获得这组桌面管理工具。

### 其他可由 AI 操作的桌面功能

| 工具 | 可以完成的操作 | 权限边界 |
| --- | --- | --- |
| `manage_app_settings` | 主题、语言、聊天字体与字号、完成或等待及失败提醒、角标、托盘、暂停提醒一小时、子 Agent 运行方式与并发上限 | 只返回受支持的偏好字段，不能更改审批模式或读取凭证 |
| `manage_scheduled_tasks` | 查询计划、调度周期和报告，修改名称、提示词或时间，暂停、恢复、立即运行 | 保留原有工具授权与目录限制，排除 Bot 内部任务。新建仍用 `create_scheduled_task` |
| `manage_long_term_goals` | 查询已有 Bot 的目标、进度和待办，改名、暂停、恢复、立即运行、发消息对接事务 | 提案与新增权限仍由用户在 Bot 面板确认 |
| `manage_launcher` | 管理网页快捷方式，固定或取消固定项目和网页，设置项目启动方式，整理启动台文件夹和排序 | 网址列表只提供来源。移除网页快捷方式会同时移除其 Dock 固定项。轻应用可分组和移动 |
| `manage_image_library` | 按标签或关键词查找图片，整理文件夹、移动图片、替换标签 | 只返回元数据，不能删除图片，只能移除空文件夹 |

在 Agent 工具权限列表中可以分别控制这六个工具。查看列表和状态使用只读操作，修改操作进入现有审批流程。系统权限弹窗、凭证输入、隐私内容解密和用户本人的授权决定保留在交互界面。

本地回归入口为 `pnpm --dir apps/electron test:desktop-tools`。设置 `WORLDBASE_RUST_HARNESS` 指向构建好的 `worldbase-app-server` 后，还会运行使用本地模拟模型的双会话测试，核对拒绝派发、批准派发、等待结果和管理工具的写入审批。

---

## 工具列表

### 1. `read_project_file` — 读取项目文件

读取指定项目的文件内容，用于 AI 理解代码结构。大文件支持按行分段读取。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `file_path` | string | 相对于项目根目录的路径 |
| `start_line` | integer? | 起始行号，从 1 开始 |
| `max_lines` | integer? | 最多读取的行数，默认 200，最大 400 |

**返回**: 包含 `content`、`total_lines`、`start_line`、`end_line`、`has_more`、`next_start_line` 等字段的对象。

---

### 2. `write_project_file` — 修改项目文件

修改指定项目的文件内容。自动创建 git commit。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `file_path` | string | 相对路径 |
| `content` | string | 完整文件内容 |

---

### 3. `call_project_api` — 调用项目 API

调用指定项目正在运行的后端 HTTP API。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `method` | string | HTTP 方法: GET/POST/PUT/DELETE |
| `path` | string | API 路径 (如 `/api/records`) |
| `body` | object? | 请求体 |

---

### 4. `query_project_database` — 查询项目数据库

对指定项目的数据库执行只读 SQL 查询。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `sql` | string | SELECT 查询语句 |

**安全限制**: 仅允许 SELECT 语句。

---

### 5. `run_project_command` — 执行项目命令

在指定项目目录执行 shell 命令。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `command` | string | shell 命令 |
| `cwd` | string? | 子目录 (默认项目根目录) |
| `timeout_seconds` | integer? | 超时时间 |

**安全限制**: 白名单命令 (npm, node, git 等)。

**返回补充**: 当命令因超时或输出截断被终止时，会返回 `reason`（如 `timeout` / `output_limit`）、`stdout`、`stderr`，并附带 `observedReadySignal` 帮助 Agent 判断服务是否已成功启动。

---

### 6. `start_project_server` — 后台启动项目服务

启动指定项目的后端服务，等待服务就绪后立即返回运行信息和最近启动日志。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |

**返回**: 包含 `status`、`port`、`pid`、`started_at`、`startup_logs`。

---

### 7. `list_projects` — 列出所有项目

返回所有已创建项目的列表及其运行状态。

无参数。

---

### 8. `analyze_project_data` — 分析项目数据

分析指定项目的数据，返回统计结果。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `analysis_type` | string | summary / trend / distribution / comparison |
| `options` | object? | 分析选项 |

---

### 9. `create_project` — 创建新项目

根据 AI 生成的代码创建新项目。

| 参数 | 类型 | 说明 |
|------|------|------|
| `name` | string | 项目名称 |
| `type` | string | frontend / fullstack |
| `files` | object | 文件内容映射 `{path: content}` |
| `meta` | object | .world-meta.json 内容 |

---

### 10. `glob_search` — 文件模式搜索

按 glob 模式搜索项目中的文件，快速定位文件名或扩展名匹配的文件。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `pattern` | string | Glob 模式 (如 `**/*.ts`, `src/**/index.*`, `*.{js,ts}`) |
| `dir_path` | string? | 搜索起始目录，默认项目根目录 |
| `max_results` | integer? | 最大结果数，默认 100，最大 500 |

**返回**: 包含 `matches` (文件路径、大小、类型数组)、`total_matches`、`truncated` 等字段。

**自动排除**: `node_modules/`, `.next/`, `.git/`, `dist/`, `build/`, `.cache/` 等。

---

### 11. `grep_search` — 代码内容搜索

在项目源代码中搜索文本或正则模式，返回匹配行及上下文。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `pattern` | string | 搜索文本或正则表达式 |
| `dir_path` | string? | 搜索目录，默认项目根目录 |
| `include_pattern` | string? | 仅搜索匹配的文件 (如 `*.ts`) |
| `is_regexp` | boolean? | 是否为正则表达式，默认 false |
| `max_results` | integer? | 最大匹配行数，默认 50，最大 200 |
| `context_lines` | integer? | 匹配行前后的上下文行数，默认 2，最大 5 |

**返回**: 包含 `matches` (文件、行号、内容、上下文)、`files_searched`、`files_matched`、`truncated` 等字段。

**安全限制**: 自动跳过二进制文件和超过 2MB 的文件。

---

### 12. `fetch_webpage` — 获取公共网页内容

抓取一个或多个公共 `http(s)` 网页，并提取可读正文或 JSON 内容，用于读取外部文档、更新日志、API 说明等参考资料。

| 参数 | 类型 | 说明 |
|------|------|------|
| `urls` | string[] | 要抓取的公共网页 URL，单次最多 5 个 |
| `query` | string? | 可选，关注的主题或关键词，用于优先提取相关片段 |
| `max_chars` | integer? | 每个页面最多返回字符数，默认 12000，最大 40000 |
| `timeout_ms` | integer? | 单个请求超时时间，默认 10000ms，最大 30000ms |

**返回**: 包含每个 URL 的 `status`、`content_type`、`title`、`description`、提取后的 `content`、命中的 `query_snippets`、是否截断、以及错误信息。

**访问限制**适用于 `fetch_webpage`、`web_fetch` 和搜索后的自动读取。只读取公开的 HTTP(S) 页面。每次跳转都重新检查目标，固定本次解析得到的地址，阻止本机、内网和保留地址。因访问策略被拒绝时，`access_detail.reason` 为 `policy_blocked`，不会建议改用浏览器。

在使用本机虚拟 DNS 的环境中，仅当目标域名的全部解析结果均为基准测试地址，且系统解析器也为随机 `.invalid.` 域名分配同类、不同的虚拟地址时，才允许该域名通过 HTTPS 的 443 端口读取。仍会验证域名证书。直接指定这些 IP 的 URL 或混有内网地址的解析结果始终被拒绝。

---

### 13. `web_search` — 搜索公开网页

在本机通过网络向搜索服务查询公开网页，返回标题、链接、摘要和来源域名。默认无需配置 API 密钥或额外代理。检索阶段只检查链接格式、主机名和域名范围，不会逐条解析或访问结果网站。需要正文时可指定 `auto_fetch_top_n`，或挑选链接后再调用 `fetch_webpage`。

| 参数 | 类型 | 说明 |
|------|------|------|
| `query` | string | 搜索关键词，可包含 `site:example.com` 和 `-site:old.example.com` |
| `limit` | integer? | 最多返回多少条，默认 6，最大 10 |
| `sources` | string[]? | 非空列表只使用指定的来源。支持 `bing`、`duckduckgo`、`github`、`so360`、`yahoo_jp` 和 `brave` |
| `allowed_domains` | string[]? | 只保留指定域名及其子域名，与查询中的 `site:` 取交集 |
| `blocked_domains` | string[]? | 排除指定域名及其子域名。不能和 `allowed_domains` 同时指定非空列表 |
| `auto_fetch_top_n` | integer? | 按排名并行读取前 N 个页面，最大 5。重定向也受域名限制 |
| `fetch_max_chars` | integer? | 每页最多返回字符数，默认 12000，最大 40000 |
| `fetch_timeout_ms` | integer? | 每页的总超时，包含解析、跳转和正文读取，默认 10000ms，最大 30000ms |

**自动选择来源**时，查询先发给 Bing 和 DuckDuckGo。技术类问题还会查询 GitHub 仓库，除非域名范围已排除 GitHub。结果不足、匹配度低或响应慢时，会逐个启用备用来源。中文优先使用 360 搜索，其他语言优先使用 Yahoo! JAPAN，之后可换到另一家，最后尝试 Brave Search。Brave 若只返回链接确认页，最多从 3 个确认页提取明确列出的地址。要限制哪些服务接收查询内容，请设置 `sources`。域名过滤只限制搜索结果和自动读取的范围。

**搜索阶段共用 7 秒预算**，自动读取单独计时。同一进程会合并相同的并发请求，对同一来源的不同查询依次发送。遇到验证码、访问受限或限流时，该来源默认暂停 90 秒，有 `Retry-After` 时按其建议暂停 1 秒到 1 小时。其他来源可以继续使用。内存中最多保留 48 份非空的搜索源响应，每份约 90 秒。空列表和错误不会当作命中缓存。

**读取结果**时，优先使用 `results` 中相关的页面。搜索会合并重复链接，按关键词、查询语言和原始排名排序，支持连续中文和技术缩写。每条包含 `rank`、`title`、`url`、`snippet`、`source` 和可选的 `published_at`。顶层返回 `query`、`engine`、`sources_used` 和 `fetched_at`，自动读取时另有 `auto_fetched_count` 和 `fetched_results`。长正文在聊天中会被缩短，优先保留链接和页面状态。

| 返回情况 | 如何处理 |
|---|---|
| 有可用链接，某些来源报错 | 继续使用有效链接。`source_errors` 记录失败来源、原因和可选的 `retry_after_seconds` |
| 空列表且没有来源报错 | 本次没有匹配结果，可精简关键词或检查域名范围 |
| 空列表且 `access` 为 `degraded` | 部分来源不可用，其他来源没有匹配结果 |
| 空列表且 `access` 为 `blocked` | 所有来源均不可用，避免原样重复请求 |

后两种情况会返回 `fallback`。桌面端可在工作区浏览器打开允许使用的搜索源，再调用 `read_current_page(mode="search_results")` 读取结果，并保持原有的域名和来源限制。

在仓库根目录运行以下命令，可通过本机应用服务实测中英文查询、域名过滤、正文读取和内网地址拒绝。该检查会向搜索服务发送脚本中的固定公开示例，结果受当时网络和搜索服务状态影响。

```sh
cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
node scripts/probe-web-search.mjs --check
```

---

### 14. `read_current_page` / `interact_current_page` — 工作区页面工具

这组工具统一作用于工作区内嵌浏览器页（kind=browser）和运行中的项目页（kind=project）。新建页面用 `open_workspace_tab(kind="browser", url=...)`；多个页面并存时，先用 `manage_workspace_tabs(action="list")` 获取 `tab_id`，再传给页面工具定向操作；省略 `tab_id` 时作用于当前活跃页。

**读取模式（`read_current_page`）**

| mode | 用途 |
|------|------|
| `interactive`（默认） | 标题、URL、可读文本、带稳定 ref（`e1`/`e2`/…）的可交互元素与表单选择器 |
| `article` | Readability 风格正文提取，返回 markdown |
| `search_results` | 从 Bing、DuckDuckGo、360 搜索、Yahoo! JAPAN、Brave、Google 等结果页提取 `title` / `url` / `snippet` |
| `screenshot` | 视口或整页截图，用于视觉验收（`full_page` / `max_width` / `format` / `quality`） |
| `diagnostics` | console、运行时错误、fetch/XHR/resource 网络请求、viewport/滚动/历史状态 |

**操作动作（`interact_current_page`）**

`click`、`input`、`select`、`batch_input`、`extract`、`evaluate`（支持 async）、`hover`、`focus`、`press_key`、`scroll`、`wait`、`wait_for`、`find`、`navigate`、`reload`、`back`、`forward`、`resize`、`emulate`、`batch`。优先使用快照返回的 ref；批量表单用 `fill_current_page_form`。

**页面仿真（`emulate`）**

`interact_current_page(action="emulate")` 支持 `media`（`screen` / `print`）、`color_scheme`（`light` / `dark` / `no-preference`）、`reduced_motion`（`reduce` / `no-preference`）、`user_agent`，以及 `width` / `height` / `device_scale_factor` / `mobile` 视口仿真；`reset=true` 恢复面板默认视口和仿真状态。典型验证流程：先 `emulate`，再 `read_current_page(mode="screenshot")` / `mode="diagnostics"` 检查暗色、减少动效、打印样式或移动端布局，最后 `emulate(reset=true)`。截图与仿真均由内置工具完成，不需要 chrome/playwright MCP。

**路由规则：内置优先**

1. **L0 静态**：公共网页先用 `web_search` / `fetch_webpage`；
2. **L1 内置**：被拦截、需要登录态或需要交互时，用 `open_workspace_tab(kind="browser")` 打开页面，再用上述页面工具；项目页用 `open_project_app`；
3. **L2 外部**：chrome/playwright MCP 仅用于内置能力缺失的 CDP-level 场景（CDP 网络拦截、性能 trace、CI/多浏览器矩阵）。导航、截图、console/network 读取、viewport 调整、页面仿真（emulate）、DOM/脚本检查一律使用内置工具，不要启动 chrome/playwright MCP。

---

## Agent 执行流程示例 (增强版)

```
用户: "给记账应用加一个按分类统计的接口"

Agent 执行:
1. list_projects()
   → 找到 proj_accounting

2. glob_search("proj_accounting", "**/*.{ts,js}")
   → 快速了解项目文件结构

3. grep_search("proj_accounting", "router\\.get|router\\.post", is_regexp=true, include_pattern="*.ts")
   → 定位所有现有路由定义

4. read_project_file("proj_accounting", "backend/routes/records.ts")
   → 理解现有路由结构

5. write_project_file("proj_accounting", "backend/routes/records.ts", newContent)
   → 添加 GET /api/records/stats 路由

6. run_project_command("proj_accounting", "node -c backend/routes/records.js")
   → 语法检查

7. call_project_api("proj_accounting", "GET", "/api/records/stats")
   → 验证新接口正常工作

8. 返回: "已添加分类统计接口 /api/records/stats"
```

---

## 权限系统

Agent 工具执行受 **PermissionEngine** 多层权限引擎控制:

| 层级 | 机制 | 说明 |
|------|------|------|
| 1. 安全工具白名单 | 自动放行 | `read_project_file`, `glob_search`, `grep_search`, `web_search`, `fetch_webpage` 等只读工具 |
| 2. 用户规则匹配 | allow/deny/ask | 用户可配置的工具+参数匹配规则 |
| 3. 命令安全分类 | 自动分析 | 对 `run_project_command` 等命令工具进行安全等级分类 |
| 4. 高危工具检查 | 强制确认 | `local_file_read`, `local_file_write`, `local_run_command` |
| 5. 默认规则 | 放行 | 项目范围内的工具默认允许 |

### 命令安全等级

| 等级 | 示例 | 处理 |
|------|------|------|
| 安全 | `ls`, `cat`, `npm list`, `git status` | 自动放行 |
| 需确认 | `npm install`, `git push`, `npm run build` | 弹窗确认 |
| 禁止 | `rm -rf`, `curl | sh`, `chmod 777` | 直接拒绝 |

---

## 工具结果处理

Agent 工具返回的结果通过 **ToolResultStorage** 智能处理:

| 结果大小 | 策略 | 说明 |
|---------|------|------|
| < 30 KB | 内联 | 直接添加到对话消息 |
| 30 KB ~ 100 KB | 截断 | 保留头+尾预览，标注截断信息 |
| > 100 KB | 持久化 | 写入临时文件，返回路径+摘要 |
